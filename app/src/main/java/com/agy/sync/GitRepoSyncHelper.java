package com.agy.sync;

import android.util.Base64;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;
import java.util.concurrent.Callable;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Direct GitHub Repository sync engine for individual Antigravity projects.
 * Features:
 *  - Native Git Blob SHA-1 hashing + CRLF/LF alignment (no manifest clutter in user repos)
 *  - Persistent stat cache (mtime + size -> sha1) for 10x-50x faster unchanged scans
 *  - Parallel branch head pre-check & 4-way concurrent small-file transfers (<256 KB)
 *  - Resumable batched commits (small files commit first; checkpoint saved after every batch)
 *  - Full retry/backoff on transient 401/429/5xx/Broken pipe + remote blob SHA deduplication
 *  - Immediate Stop/cancel support + per-project maxFileSizeMb & customIgnores overrides
 */
public final class GitRepoSyncHelper {

    private static final String API_BASE = "https://api.github.com";
    private static final int SMALL_CONCURRENCY = 4;
    private static final long LARGE_FILE_BYTES = 256L * 1024L;
    private static final int BATCH_MAX_FILES = 20;
    private static final long BATCH_MAX_BYTES = 4L * 1024L * 1024L;
    private static final long RACY_MTIME_WINDOW_MS = 2000L;
    private static final Pattern GITHUB_REMOTE_PATTERN = Pattern.compile(
            "(?:https?://(?:[^@\\s]+@)?github\\.com/|ssh://git@github\\.com/|git@github\\.com:)([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+?)(?:\\.git)?\\s*$"
    );

    public static final class DiscoveredRepo {
        public final String githubRepo;
        public final String githubBranch;

        public DiscoveredRepo(String githubRepo, String githubBranch) {
            this.githubRepo = githubRepo;
            this.githubBranch = githubBranch;
        }
    }

    public static final class PrefetchedHead {
        public final boolean ok;
        public final String headSha;

        public PrefetchedHead(boolean ok, String headSha) {
            this.ok = ok;
            this.headSha = headSha;
        }
    }

    public interface CheckpointCallback {
        void onCheckpoint();
    }

    private static final class PushItem {
        final String key;
        final LocalSyncScanner.LocalItem item;
        final long estSize;

        PushItem(String key, LocalSyncScanner.LocalItem item, long estSize) {
            this.key = key;
            this.item = item;
            this.estSize = estSize;
        }
    }

    private GitRepoSyncHelper() {
    }

    /** Computes standard Git blob SHA-1: sha1("blob " + length + "\0" + bytes). */
    public static String gitBlobSha1(byte[] bytes) throws Exception {
        MessageDigest md = MessageDigest.getInstance("SHA-1");
        byte[] header = ("blob " + bytes.length + "\0").getBytes(StandardCharsets.US_ASCII);
        md.update(header);
        md.update(bytes);
        byte[] hash = md.digest();
        StringBuilder sb = new StringBuilder(hash.length * 2);
        for (byte b : hash) {
            sb.append(Character.forDigit((b >> 4) & 0xF, 16));
            sb.append(Character.forDigit(b & 0xF, 16));
        }
        return sb.toString();
    }

    /** Inspects <projectDir>/.git/config & HEAD to auto-detect GitHub owner/repo and branch. */
    public static DiscoveredRepo detectGitHubRemote(File projectDir) {
        if (projectDir == null || !projectDir.isDirectory()) return null;
        File gitDir = new File(projectDir, ".git");
        if (!gitDir.isDirectory()) return null;

        String repo = null;
        File configFile = new File(gitDir, "config");
        if (configFile.isFile()) {
            boolean inOrigin = false;
            String anyRepo = null;
            try (BufferedReader br = new BufferedReader(
                    new InputStreamReader(new FileInputStream(configFile), StandardCharsets.UTF_8))) {
                String line;
                while ((line = br.readLine()) != null) {
                    String trimmed = line.trim();
                    if (trimmed.startsWith("[")) {
                        inOrigin = trimmed.equalsIgnoreCase("[remote \"origin\"]");
                        continue;
                    }
                    if (trimmed.toLowerCase(Locale.US).startsWith("url") && trimmed.contains("=")) {
                        String urlVal = trimmed.substring(trimmed.indexOf('=') + 1).trim();
                        Matcher m = GITHUB_REMOTE_PATTERN.matcher(urlVal);
                        if (m.find()) {
                            String candidate = m.group(1) + "/" + m.group(2);
                            if (inOrigin) {
                                repo = candidate;
                                break;
                            }
                            if (anyRepo == null) anyRepo = candidate;
                        }
                    }
                }
            } catch (Exception ignored) {
            }
            if (repo == null) repo = anyRepo;
        }
        if (repo == null || repo.isEmpty()) return null;

        String branch = "main";
        File headFile = new File(gitDir, "HEAD");
        if (headFile.isFile()) {
            try (BufferedReader br = new BufferedReader(
                    new InputStreamReader(new FileInputStream(headFile), StandardCharsets.UTF_8))) {
                String first = br.readLine();
                if (first != null && first.trim().startsWith("ref: refs/heads/")) {
                    String parsed = first.trim().substring("ref: refs/heads/".length()).trim();
                    if (!parsed.isEmpty()) branch = parsed;
                }
            } catch (Exception ignored) {
            }
        }
        return new DiscoveredRepo(repo, branch);
    }

    public static SyncProvider.TestResult testProjectRepo(SyncConfig cfg, SyncConfig.ProjectMapping project) {
        try {
            String token = cfg.effectiveTokenFor(project);
            SyncConfig sub = new SyncConfig();
            sub.githubRepo = project.githubRepo;
            sub.githubBranch = project.githubBranch;
            sub.githubBasePath = project.githubBasePath;
            sub.githubToken = token;
            return new GitHubSyncProvider(sub).testConnection();
        } catch (Exception e) {
            return new SyncProvider.TestResult(false, e.getMessage());
        }
    }

    /**
     * Concurrently prefetches remote branch HEAD SHAs for multiple projects so Sync All checks
     * all unchanged repos in ~1 RTT instead of sequentially.
     */
    public static Map<String, PrefetchedHead> prefetchProjectHeads(
            final SyncConfig cfg,
            final List<SyncConfig.ProjectMapping> projects,
            final AtomicBoolean cancelFlag
    ) {
        final Map<String, PrefetchedHead> out = new ConcurrentHashMap<>();
        if (projects == null || projects.size() < 2) return out;
        int threads = Math.min(SMALL_CONCURRENCY, projects.size());
        ExecutorService pool = Executors.newFixedThreadPool(threads);
        try {
            List<Future<?>> futures = new ArrayList<>();
            for (final SyncConfig.ProjectMapping proj : projects) {
                futures.add(pool.submit(new Runnable() {
                    @Override
                    public void run() {
                        if (cancelFlag != null && cancelFlag.get()) return;
                        try {
                            String token = cfg.effectiveTokenFor(proj);
                            if (token.isEmpty() || !proj.hasDedicatedRepo()) return;
                            String[] ownerRepo = parseOwnerRepo(proj.githubRepo);
                            AtomicBoolean av = new AtomicBoolean(false);
                            String headSha = getBranchHeadSha(ownerRepo[0], ownerRepo[1], proj.githubBranch, token, av, cancelFlag);
                            out.put(proj.name, new PrefetchedHead(true, headSha));
                        } catch (Exception ignored) {
                        }
                    }
                }));
            }
            for (Future<?> f : futures) {
                try {
                    f.get();
                } catch (Exception ignored) {
                }
            }
        } finally {
            pool.shutdownNow();
        }
        return out;
    }

    public static JSONObject syncSingleProject(
            SyncConfig cfg,
            SyncConfig.ProjectMapping project,
            File projectDir,
            LocalSyncScanner scanner,
            SyncManifest.ProjectState projectState,
            String direction,
            boolean dryRun,
            SyncProvider.ProgressCallback progress
    ) {
        return syncSingleProject(cfg, project, projectDir, scanner, projectState, direction, dryRun, progress, null, null, null);
    }

    /**
     * Performs a full 3-way sync (or dry-run preview) for a single project directly
     * against its dedicated GitHub repository using Git Blob SHA-1 digests.
     */
    public static JSONObject syncSingleProject(
            final SyncConfig cfg,
            final SyncConfig.ProjectMapping project,
            final File projectDir,
            final LocalSyncScanner scanner,
            final SyncManifest.ProjectState projectState,
            final String direction,
            final boolean dryRun,
            final SyncProvider.ProgressCallback progress,
            final PrefetchedHead prefetchedHead,
            final AtomicBoolean cancelFlag,
            final CheckpointCallback checkpoint
    ) {
        final JSONObject result = new JSONObject();
        final AtomicBoolean authVerified = new AtomicBoolean(false);
        try {
            checkCancelled(cancelFlag);
            result.put("name", project.name);
            result.put("repo", project.githubRepo);
            result.put("branch", project.githubBranch);

            final String token = cfg.effectiveTokenFor(project);
            if (token.isEmpty()) {
                throw new IOException("GitHub Personal Access Token is required (set global PAT or per-project PAT)");
            }
            final String[] ownerRepo = parseOwnerRepo(project.githubRepo);
            final String owner = ownerRepo[0];
            final String repo = ownerRepo[1];
            final String branch = project.githubBranch;
            final String basePrefix = project.githubBasePath != null ? project.githubBasePath.trim() : "";
            final int effectiveMaxMb = cfg.effectiveMaxFileSizeMb(project);
            final List<String> projCustomIgnores = project.customIgnores;

            // Reset baseline if the local project directory changed or is empty while baseEntries remembers an old folder.
            final String currentLocalDir = projectDir != null ? projectDir.getAbsolutePath() : "";
            boolean dirChanged = projectState.lastLocalDir != null && !projectState.lastLocalDir.isEmpty()
                    && !projectState.lastLocalDir.equals(currentLocalDir);
            boolean dirEmpty = (projectDir == null || !projectDir.isDirectory()
                    || projectDir.listFiles() == null || projectDir.listFiles().length == 0);
            if (dirChanged || (dirEmpty && !projectState.baseEntries.isEmpty())) {
                projectState.baseEntries.clear();
                projectState.statCache.clear();
                projectState.lastCommitSha = "";
            }

            // 1. Fetch remote branch head (or reuse parallel-prefetched head!) & check commit fast-path!
            String headSha;
            if (prefetchedHead != null && prefetchedHead.ok) {
                headSha = prefetchedHead.headSha;
                authVerified.set(true);
            } else {
                headSha = getBranchHeadSha(owner, repo, branch, token, authVerified, cancelFlag);
            }

            Map<String, SyncManifest.Entry> baseEntries = projectState.baseEntries;
            if (headSha != null && projectState.lastCommitSha != null
                    && headSha.equals(projectState.lastCommitSha)
                    && !baseEntries.isEmpty()
                    && project.githubRepo.equals(projectState.githubRepo)) {
                if (SyncPlanner.DIR_PULL_NEW.equals(direction)) {
                    // Remote branch HEAD has not moved since last sync — nothing new to pull!
                    SyncPlanner.Plan emptyPlan = new SyncPlanner.Plan();
                    emptyPlan.unchangedCount = baseEntries.size();
                    result.put("ok", true);
                    result.put("dryRun", dryRun);
                    result.put("plan", emptyPlan.toJson());
                    if (!dryRun) {
                        projectState.lastSyncAt = System.currentTimeMillis();
                        projectState.lastSummary = "Up to date (" + baseEntries.size() + " files)";
                        projectState.lastError = "";
                    }
                    result.put("message", project.name + ": Up to date (" + baseEntries.size() + " files)");
                    return result;
                }
                List<String> quickIgnores = SyncPathRules.mergeGitIgnorePatterns(projectDir, cfg.ignorePatterns, projCustomIgnores);
                Map<String, String> quickLfShas = new HashMap<>();
                Map<String, SyncManifest.StatCacheEntry> nextQuickStatCache = new TreeMap<>();
                Map<String, LocalSyncScanner.LocalItem> quickLocal = scanProjectWithGitSha1(
                        projectDir, project.name, cfg, quickIgnores, quickLfShas, null,
                        projectState.statCache, nextQuickStatCache, effectiveMaxMb);
                alignLineEndingShas(quickLocal, quickLfShas, baseEntries, baseEntries);
                if (quickLocal.size() == baseEntries.size()) {
                    boolean allMatch = true;
                    for (Map.Entry<String, SyncManifest.Entry> be : baseEntries.entrySet()) {
                        LocalSyncScanner.LocalItem li = quickLocal.get(be.getKey());
                        if (li == null || !be.getValue().sha256.equals(li.entry.sha256)) {
                            allMatch = false;
                            break;
                        }
                    }
                    if (allMatch) {
                        SyncPlanner.Plan emptyPlan = new SyncPlanner.Plan();
                        emptyPlan.unchangedCount = baseEntries.size();
                        result.put("ok", true);
                        result.put("dryRun", dryRun);
                        result.put("plan", emptyPlan.toJson());
                        if (!dryRun) {
                            projectState.lastSyncAt = System.currentTimeMillis();
                            projectState.lastSummary = "Up to date (" + baseEntries.size() + " files)";
                            projectState.lastError = "";
                            projectState.statCache.clear();
                            projectState.statCache.putAll(nextQuickStatCache);
                        }
                        result.put("message", project.name + ": Up to date (" + baseEntries.size() + " files)");
                        return result;
                    }
                }
            }

            final SyncProvider.RichProgressCallback rich = (progress instanceof SyncProvider.RichProgressCallback)
                    ? (SyncProvider.RichProgressCallback) progress : null;

            final Map<String, String> remoteBlobShas = new TreeMap<>();
            final Set<String> remoteAllBlobShas = Collections.newSetFromMap(new ConcurrentHashMap<String, Boolean>());
            final Map<String, SyncManifest.Entry> remoteEntries = new TreeMap<>();
            long remoteCommitTimeMs = 0L;
            String baseTreeSha = null;
            List<String> effectiveIgnores = SyncPathRules.mergeGitIgnorePatterns(projectDir, cfg.ignorePatterns, projCustomIgnores);
            int[] skippedRemoteLarge = new int[]{0};

            if (headSha != null) {
                JSONObject commitObj = fetchCommit(owner, repo, headSha, token, authVerified, cancelFlag);
                baseTreeSha = commitObj.getJSONObject("tree").getString("sha");
                remoteCommitTimeMs = parseCommitTimestampMs(commitObj);
                effectiveIgnores = loadTreeBlobs(owner, repo, baseTreeSha, token, basePrefix, project.name,
                        cfg, effectiveMaxMb, projectDir, effectiveIgnores, projCustomIgnores,
                        remoteCommitTimeMs, remoteBlobShas, remoteAllBlobShas, remoteEntries,
                        skippedRemoteLarge, authVerified, cancelFlag);
            }

            // 2. Scan local project folder using Git Blob SHA-1 + stat cache + CRLF/LF alignment
            Map<String, String> localLfShas = new HashMap<>();
            Set<String> protectedLocalKeys = new HashSet<>();
            final Map<String, SyncManifest.StatCacheEntry> nextStatCache = new ConcurrentHashMap<>();
            final Map<String, LocalSyncScanner.LocalItem> localItems = scanProjectWithGitSha1(
                    projectDir, project.name, cfg, effectiveIgnores, localLfShas, protectedLocalKeys,
                    projectState.statCache, nextStatCache, effectiveMaxMb);
            alignLineEndingShas(localItems, localLfShas, remoteEntries, baseEntries);
            Map<String, SyncManifest.Entry> localEntries = new TreeMap<>();
            for (Map.Entry<String, LocalSyncScanner.LocalItem> e : localItems.entrySet()) {
                localEntries.put(e.getKey(), e.getValue().entry);
            }

            if (skippedRemoteLarge[0] > 0 && rich != null) {
                rich.onLog("[Skip] [" + project.name + "] Skipped " + skippedRemoteLarge[0]
                        + " file(s) larger than " + effectiveMaxMb
                        + " MB (raise Max File Size in Settings or per-project limit to include them)");
            }

            // Safety guard: never wipe an entire remote GitHub repo when local folder is empty
            if (localEntries.isEmpty() && !remoteEntries.isEmpty() && !projectState.baseEntries.isEmpty()) {
                projectState.baseEntries.clear();
                projectState.lastCommitSha = "";
            }

            // 3. Plan 3-way merge (only files category)
            SyncConfig filesOnlyCfg = cloneFilesOnlyConfig(cfg);
            SyncPlanner.Plan plan = SyncPlanner.plan(
                    projectState.baseEntries,
                    localEntries,
                    remoteEntries,
                    filesOnlyCfg,
                    direction,
                    null,
                    protectedLocalKeys
            );

            result.put("ok", true);
            result.put("dryRun", dryRun);
            result.put("plan", plan.toJson());

            if (dryRun) {
                result.put("message", project.name + ": " + plan.summaryText() + " (" + plan.unchangedCount + " unchanged)");
                return result;
            }

            if (!plan.hasChanges()) {
                Map<String, SyncManifest.Entry> prevBaseCopy = new LinkedHashMap<>();
                for (Map.Entry<String, SyncManifest.Entry> e : projectState.baseEntries.entrySet()) {
                    prevBaseCopy.put(e.getKey(), e.getValue().copy());
                }
                projectState.lastSyncAt = System.currentTimeMillis();
                projectState.githubRepo = project.githubRepo;
                projectState.githubBranch = branch;
                if (plan.deferredKeys.isEmpty()) {
                    projectState.lastCommitSha = headSha != null ? headSha : "";
                }
                projectState.lastLocalDir = currentLocalDir;
                projectState.lastSummary = plan.deferredKeys.isEmpty()
                        ? ("Up to date (" + plan.unchangedCount + " files)")
                        : (plan.deferredKeys.size() + " file(s) need manual Sync to merge");
                projectState.lastError = "";
                projectState.baseEntries.clear();
                for (Map.Entry<String, SyncManifest.Entry> e : remoteEntries.entrySet()) {
                    String k = e.getKey();
                    if (protectedLocalKeys.contains(k)) continue;
                    if (plan.deferredKeys.contains(k)) {
                        SyncManifest.Entry oldB = prevBaseCopy.get(k);
                        if (oldB != null) projectState.baseEntries.put(k, oldB);
                        continue;
                    }
                    projectState.baseEntries.put(k, e.getValue().copy());
                }
                projectState.statCache.clear();
                projectState.statCache.putAll(nextStatCache);
                result.put("message", project.name + ": " + projectState.lastSummary);
                return result;
            }

            final Map<String, SyncPlanner.Conflict> conflictMap = new LinkedHashMap<>();
            for (SyncPlanner.Conflict c : plan.conflicts) conflictMap.put(c.key, c);

            final Map<String, SyncManifest.Entry> nextBase = new ConcurrentHashMap<>();
            for (Map.Entry<String, SyncManifest.Entry> e : remoteEntries.entrySet()) {
                String k = e.getKey();
                if (protectedLocalKeys.contains(k)) continue;
                if (plan.deferredKeys.contains(k)) {
                    SyncManifest.Entry oldB = projectState.baseEntries.get(k);
                    if (oldB != null) nextBase.put(k, oldB.copy());
                    continue;
                }
                nextBase.put(k, e.getValue().copy());
            }

            // 3b. Attempt clean 3-way line-level auto-merge for concurrently edited text/code files!
            int autoMergedCount = 0;
            if (!plan.conflicts.isEmpty() && SyncPlanner.DIR_BIDIRECTIONAL.equals(direction)) {
                List<SyncPlanner.Conflict> remainingConflicts = new ArrayList<>();
                for (SyncPlanner.Conflict c : plan.conflicts) {
                    checkCancelled(cancelFlag);
                    String key = c.key;
                    SyncManifest.Entry baseEntry = projectState.baseEntries.get(key);
                    String remoteSha = remoteBlobShas.get(key);
                    LocalSyncScanner.LocalItem localItem = localItems.get(key);
                    boolean mergedCleanly = false;
                    if (baseEntry != null && baseEntry.sha256 != null && !baseEntry.sha256.isEmpty()
                            && remoteSha != null && localItem != null) {
                        try {
                            byte[] localBytes = localItem.readBytes();
                            if (SyncPathRules.isLikelyTextBytes(localBytes) && localBytes.length <= 2 * 1024 * 1024) {
                                byte[] baseBytes = downloadBlob(owner, repo, baseEntry.sha256, token, authVerified, cancelFlag, null);
                                byte[] remoteBytes = downloadBlob(owner, repo, remoteSha, token, authVerified, cancelFlag, null);
                                TextThreeWayMerge.MergeResult m = TextThreeWayMerge.merge(baseBytes, localBytes, remoteBytes);
                                if (m.ok && m.mergedBytes != null) {
                                    long now = System.currentTimeMillis();
                                    scanner.writePulledItem(key, m.mergedBytes, now, cfg);
                                    String mergedSha = gitBlobSha1(m.mergedBytes);
                                    SyncManifest.Entry updatedEntry = localItem.entry.copy();
                                    updatedEntry.sha256 = mergedSha;
                                    updatedEntry.size = m.mergedBytes.length;
                                    updatedEntry.mtimeMs = now;
                                    localItems.put(key, new LocalSyncScanner.LocalItem(updatedEntry, null, m.mergedBytes));
                                    nextStatCache.put(key, new SyncManifest.StatCacheEntry(m.mergedBytes.length, now, mergedSha, mergedSha));
                                    plan.toPull.remove(key);
                                    if (!mergedSha.equals(remoteSha)) {
                                        if (!plan.toPush.contains(key)) plan.toPush.add(key);
                                    } else {
                                        plan.toPush.remove(key);
                                    }
                                    conflictMap.remove(key);
                                    autoMergedCount++;
                                    mergedCleanly = true;
                                    if (rich != null) {
                                        rich.onLog("[Merge] [" + project.name + "] Auto-merged " + shortKey(key)
                                                + " (" + m.localHunks + " local + " + m.remoteHunks + " remote edit(s))");
                                    }
                                }
                            }
                        } catch (Exception ignored) {
                        }
                    }
                    if (!mergedCleanly) remainingConflicts.add(c);
                }
                plan.conflicts.clear();
                plan.conflicts.addAll(remainingConflicts);
                JSONObject updatedPlan = plan.toJson();
                updatedPlan.put("mergeCount", autoMergedCount);
                result.put("plan", updatedPlan);
            }

            final int totalOps = plan.toPull.size() + plan.toDeleteLocal.size() + plan.toPush.size() + plan.toDeleteRemote.size();
            final AtomicInteger stepCounter = new AtomicInteger(0);
            final long finalRemoteCommitTimeMs = remoteCommitTimeMs > 0 ? remoteCommitTimeMs : System.currentTimeMillis();

            // 4. Pull remote files (small <256 KB concurrently via 4 threads; large sequentially)
            List<String> smallPulls = new ArrayList<>();
            List<String> largePulls = new ArrayList<>();
            for (String key : plan.toPull) {
                SyncManifest.Entry re = remoteEntries.get(key);
                long estSize = re != null ? re.size : 0L;
                if (estSize >= LARGE_FILE_BYTES) largePulls.add(key);
                else smallPulls.add(key);
            }

            if (!smallPulls.isEmpty()) {
                runConcurrentPulls(smallPulls, owner, repo, token, project, cfg, scanner,
                        remoteEntries, remoteBlobShas, conflictMap, localItems, nextStatCache,
                        finalRemoteCommitTimeMs, totalOps, stepCounter, progress, rich, authVerified, cancelFlag);
            }
            for (String key : largePulls) {
                pullSingleFile(key, owner, repo, token, project, cfg, scanner,
                        remoteEntries, remoteBlobShas, conflictMap, localItems, nextStatCache,
                        finalRemoteCommitTimeMs, totalOps, stepCounter, progress, rich, authVerified, cancelFlag);
            }

            // 5. Apply local deletions safely (via .sync-trash)
            for (String key : plan.toDeleteLocal) {
                checkCancelled(cancelFlag);
                int curStep = stepCounter.incrementAndGet();
                if (progress != null) progress.onProgress("[" + project.name + "] Removing local " + shortKey(key), curStep, totalOps);
                scanner.trashLocalItem(key, cfg);
                nextBase.remove(key);
                nextStatCache.remove(key);
            }

            // 6. Push local additions/modifications/deletions in resumable atomic Git commits!
            if (!plan.toPush.isEmpty() || !plan.toDeleteRemote.isEmpty()) {
                checkCancelled(cancelFlag);
                if (headSha == null) {
                    headSha = bootstrapEmptyRepo(owner, repo, branch, token, authVerified, cancelFlag);
                    JSONObject commitObj = fetchCommit(owner, repo, headSha, token, authVerified, cancelFlag);
                    baseTreeSha = commitObj.getJSONObject("tree").getString("sha");
                } else if (baseTreeSha == null || baseTreeSha.isEmpty()) {
                    JSONObject commitObj = fetchCommit(owner, repo, headSha, token, authVerified, cancelFlag);
                    baseTreeSha = commitObj.getJSONObject("tree").getString("sha");
                }

                // Sort pushes smallest-first and split into resumable batches (small files commit first!)
                List<PushItem> pushPrepared = new ArrayList<>();
                for (String key : plan.toPush) {
                    LocalSyncScanner.LocalItem item = localItems.get(key);
                    if (item == null) continue;
                    pushPrepared.add(new PushItem(key, item, item.entry.size));
                }
                Collections.sort(pushPrepared, new Comparator<PushItem>() {
                    @Override
                    public int compare(PushItem a, PushItem b) {
                        return Long.compare(a.estSize, b.estSize);
                    }
                });

                List<List<PushItem>> pushBatches = new ArrayList<>();
                List<PushItem> curBatch = new ArrayList<>();
                long curBytes = 0L;
                for (PushItem p : pushPrepared) {
                    boolean boundary = !curBatch.isEmpty() && (
                            curBatch.size() >= BATCH_MAX_FILES
                            || curBytes + p.estSize > BATCH_MAX_BYTES
                            || (curBytes < LARGE_FILE_BYTES && p.estSize >= LARGE_FILE_BYTES)
                    );
                    if (boundary) {
                        pushBatches.add(curBatch);
                        curBatch = new ArrayList<>();
                        curBytes = 0L;
                    }
                    curBatch.add(p);
                    curBytes += p.estSize;
                }
                if (!curBatch.isEmpty() || pushBatches.isEmpty()) {
                    pushBatches.add(curBatch);
                }

                for (int bIdx = 0; bIdx < pushBatches.size(); bIdx++) {
                    checkCancelled(cancelFlag);
                    List<PushItem> batch = pushBatches.get(bIdx);
                    boolean isLastBatch = (bIdx == pushBatches.size() - 1);
                    final String batchPrefix = pushBatches.size() > 1
                            ? ("[Batch " + (bIdx + 1) + "/" + pushBatches.size() + "] ") : "";
                    final List<JSONObject> treeItemList = Collections.synchronizedList(new ArrayList<JSONObject>());

                    List<PushItem> smallUploads = new ArrayList<>();
                    List<PushItem> largeUploads = new ArrayList<>();
                    for (PushItem p : batch) {
                        if (p.estSize >= LARGE_FILE_BYTES) largeUploads.add(p);
                        else smallUploads.add(p);
                    }

                    if (!smallUploads.isEmpty()) {
                        runConcurrentUploads(smallUploads, owner, repo, token, basePrefix, batchPrefix, project, cfg,
                                scanner, remoteBlobShas, remoteAllBlobShas, conflictMap, nextBase, treeItemList,
                                totalOps, stepCounter, progress, rich, authVerified, cancelFlag);
                    }
                    for (PushItem p : largeUploads) {
                        uploadSingleFile(p, owner, repo, token, basePrefix, batchPrefix, project, cfg,
                                scanner, remoteBlobShas, remoteAllBlobShas, conflictMap, nextBase, treeItemList,
                                totalOps, stepCounter, progress, rich, authVerified, cancelFlag);
                    }

                    if (isLastBatch) {
                        for (String delKey : plan.toDeleteRemote) {
                            checkCancelled(cancelFlag);
                            int curStep = stepCounter.incrementAndGet();
                            if (progress != null) progress.onProgress("[" + project.name + "] Deleting remote " + shortKey(delKey), curStep, totalOps);
                            if (remoteBlobShas.containsKey(delKey)) {
                                String relPath = keyToRepoPath(delKey, project.name, basePrefix);
                                JSONObject tItem = new JSONObject();
                                tItem.put("path", relPath);
                                tItem.put("mode", "100644");
                                tItem.put("type", "blob");
                                tItem.put("sha", JSONObject.NULL);
                                treeItemList.add(tItem);
                            }
                            nextBase.remove(delKey);
                        }
                    }

                    if (!treeItemList.isEmpty()) {
                        JSONArray treeItems = new JSONArray();
                        for (JSONObject ti : treeItemList) treeItems.put(ti);
                        String commitMsg = "sync(" + cfg.deviceName + "): " + plan.summaryText()
                                + (pushBatches.size() > 1 ? (" (" + (bIdx + 1) + "/" + pushBatches.size() + ")") : "");
                        String[] committed = commitTreeAndFastForward(
                                owner, repo, branch, token, headSha, baseTreeSha, treeItems, commitMsg, authVerified, cancelFlag);
                        headSha = committed[0];
                        baseTreeSha = committed[1];

                        // Save durable checkpoint after EVERY batch so interrupted pushes resume cleanly!
                        projectState.lastCommitSha = headSha;
                        projectState.githubRepo = project.githubRepo;
                        projectState.githubBranch = branch;
                        projectState.lastLocalDir = currentLocalDir;
                        projectState.baseEntries.clear();
                        projectState.baseEntries.putAll(nextBase);
                        projectState.statCache.clear();
                        projectState.statCache.putAll(nextStatCache);
                        if (checkpoint != null) {
                            try { checkpoint.onCheckpoint(); } catch (Exception ignored) {}
                        }
                        if (rich != null && pushBatches.size() > 1) {
                            rich.onLog("✓ [" + project.name + "] Saved batch " + (bIdx + 1) + "/" + pushBatches.size() + " to GitHub");
                        }
                    }
                }
            }

            String sumTxt = plan.summaryText() + (autoMergedCount > 0 ? (", " + autoMergedCount + " merged") : "");
            projectState.lastSyncAt = System.currentTimeMillis();
            projectState.githubRepo = project.githubRepo;
            projectState.githubBranch = branch;
            if (plan.deferredKeys.isEmpty()) {
                projectState.lastCommitSha = headSha != null ? headSha : "";
            }
            projectState.lastLocalDir = currentLocalDir;
            projectState.lastSummary = sumTxt;
            projectState.lastError = "";
            projectState.baseEntries.clear();
            projectState.baseEntries.putAll(nextBase);
            projectState.statCache.clear();
            projectState.statCache.putAll(nextStatCache);

            result.put("message", project.name + ": " + sumTxt);
        } catch (Exception e) {
            boolean wasCancelled = (cancelFlag != null && cancelFlag.get());
            String err = wasCancelled
                    ? "Sync cancelled by user"
                    : (e.getMessage() != null ? e.getMessage() : e.getClass().getSimpleName());
            if (!wasCancelled) {
                projectState.lastError = err;
            }
            try {
                result.put("ok", false);
                result.put("error", err);
                result.put("cancelled", wasCancelled);
                result.put("message", wasCancelled ? (project.name + " cancelled") : (project.name + " failed: " + err));
            } catch (Exception ignored) {
            }
        }
        return result;
    }

    private static void pullSingleFile(
            final String key,
            final String owner, final String repo, final String token,
            final SyncConfig.ProjectMapping project, final SyncConfig cfg,
            final LocalSyncScanner scanner,
            final Map<String, SyncManifest.Entry> remoteEntries,
            final Map<String, String> remoteBlobShas,
            final Map<String, SyncPlanner.Conflict> conflictMap,
            final Map<String, LocalSyncScanner.LocalItem> localItems,
            final Map<String, SyncManifest.StatCacheEntry> nextStatCache,
            final long remoteCommitTimeMs,
            final int totalOps,
            final AtomicInteger stepCounter,
            final SyncProvider.ProgressCallback progress,
            final SyncProvider.RichProgressCallback rich,
            final AtomicBoolean authVerified,
            final AtomicBoolean cancelFlag
    ) throws Exception {
        checkCancelled(cancelFlag);
        final int curStep = stepCounter.incrementAndGet();
        final String relName = shortKey(key);
        final SyncManifest.Entry re = remoteEntries.get(key);
        final long estSize = re != null ? re.size : 0L;
        if (rich != null) {
            rich.onFileProgress("[" + project.name + "] Pulling " + relName, curStep, totalOps,
                    "pull", project.name + "/" + relName, 0L, estSize, 0);
        } else if (progress != null) {
            progress.onProgress("[" + project.name + "] Pulling " + relName, curStep, totalOps);
        }
        String blobSha = remoteBlobShas.get(key);
        if (blobSha == null) return;
        byte[] bytes = downloadBlob(owner, repo, blobSha, token, authVerified, cancelFlag,
                rich == null ? null : new SyncHttp.TransferListener() {
                    @Override
                    public void onBytes(long loaded, long total) {
                        long denom = total > 0 ? total : (estSize > 0 ? estSize : loaded);
                        int pct = denom > 0 ? (int) Math.min(100L, (loaded * 100L) / denom) : 0;
                        rich.onFileProgress("[" + project.name + "] Pulling " + relName, curStep, totalOps,
                                "pull", project.name + "/" + relName, loaded, denom, pct);
                    }
                });

        SyncPlanner.Conflict conflict = conflictMap.get(key);
        LocalSyncScanner.LocalItem localBefore = localItems.get(key);
        if (conflict != null && localBefore != null) {
            boolean inlineSibling = "keep_both".equals(conflict.resolution);
            scanner.saveConflictBackup(key, localBefore.readBytes(), inlineSibling, cfg.deviceName, cfg);
        }

        scanner.writePulledItem(key, bytes, remoteCommitTimeMs, cfg);
        String pulledSha = gitBlobSha1(bytes);
        nextStatCache.put(key, new SyncManifest.StatCacheEntry(bytes.length, remoteCommitTimeMs, pulledSha, pulledSha));
        if (rich != null) {
            rich.onFileProgress("[" + project.name + "] Pulled " + relName, curStep, totalOps,
                    "pull", project.name + "/" + relName, bytes.length, bytes.length, 100);
            rich.onLog("↓ [" + project.name + "] Pulled " + relName + " (" + SyncHttp.formatBytes(bytes.length) + ") [" + curStep + "/" + totalOps + "]");
        }
    }

    private static void runConcurrentPulls(
            final List<String> keys,
            final String owner, final String repo, final String token,
            final SyncConfig.ProjectMapping project, final SyncConfig cfg,
            final LocalSyncScanner scanner,
            final Map<String, SyncManifest.Entry> remoteEntries,
            final Map<String, String> remoteBlobShas,
            final Map<String, SyncPlanner.Conflict> conflictMap,
            final Map<String, LocalSyncScanner.LocalItem> localItems,
            final Map<String, SyncManifest.StatCacheEntry> nextStatCache,
            final long remoteCommitTimeMs,
            final int totalOps,
            final AtomicInteger stepCounter,
            final SyncProvider.ProgressCallback progress,
            final SyncProvider.RichProgressCallback rich,
            final AtomicBoolean authVerified,
            final AtomicBoolean cancelFlag
    ) throws Exception {
        int threads = Math.min(SMALL_CONCURRENCY, keys.size());
        if (threads <= 1) {
            for (String key : keys) {
                pullSingleFile(key, owner, repo, token, project, cfg, scanner, remoteEntries, remoteBlobShas,
                        conflictMap, localItems, nextStatCache, remoteCommitTimeMs, totalOps, stepCounter,
                        progress, rich, authVerified, cancelFlag);
            }
            return;
        }
        ExecutorService pool = Executors.newFixedThreadPool(threads);
        try {
            List<Future<Void>> futures = new ArrayList<>();
            for (final String key : keys) {
                futures.add(pool.submit(new Callable<Void>() {
                    @Override
                    public Void call() throws Exception {
                        pullSingleFile(key, owner, repo, token, project, cfg, scanner, remoteEntries, remoteBlobShas,
                                conflictMap, localItems, nextStatCache, remoteCommitTimeMs, totalOps, stepCounter,
                                progress, rich, authVerified, cancelFlag);
                        return null;
                    }
                }));
            }
            for (Future<Void> f : futures) {
                try {
                    f.get();
                } catch (java.util.concurrent.ExecutionException ee) {
                    Throwable cause = ee.getCause();
                    if (cause instanceof Exception) throw (Exception) cause;
                    throw new IOException(cause != null ? cause.getMessage() : ee.getMessage(), cause);
                }
            }
        } finally {
            pool.shutdownNow();
        }
    }

    private static void uploadSingleFile(
            final PushItem p,
            final String owner, final String repo, final String token,
            final String basePrefix, final String batchPrefix,
            final SyncConfig.ProjectMapping project, final SyncConfig cfg,
            final LocalSyncScanner scanner,
            final Map<String, String> remoteBlobShas,
            final Set<String> remoteAllBlobShas,
            final Map<String, SyncPlanner.Conflict> conflictMap,
            final Map<String, SyncManifest.Entry> nextBase,
            final List<JSONObject> treeItemList,
            final int totalOps,
            final AtomicInteger stepCounter,
            final SyncProvider.ProgressCallback progress,
            final SyncProvider.RichProgressCallback rich,
            final AtomicBoolean authVerified,
            final AtomicBoolean cancelFlag
    ) throws Exception {
        checkCancelled(cancelFlag);
        final String key = p.key;
        final LocalSyncScanner.LocalItem item = p.item;
        final int curStep = stepCounter.incrementAndGet();
        final String relName = shortKey(key);

        SyncPlanner.Conflict conflict = conflictMap.get(key);
        if (conflict != null && "local_wins".equals(conflict.resolution)) {
            String remoteSha = remoteBlobShas.get(key);
            if (remoteSha != null) {
                try {
                    byte[] losing = downloadBlob(owner, repo, remoteSha, token, authVerified, cancelFlag, null);
                    scanner.saveConflictBackup(key, losing, false, "remote", cfg);
                } catch (Exception ignored) {
                }
            }
        }

        final byte[] bytes = item.readBytes();
        if (rich != null) {
            rich.onFileProgress(batchPrefix + "[" + project.name + "] Uploading " + relName, curStep, totalOps,
                    "upload", project.name + "/" + relName, 0L, bytes.length, 0);
        } else if (progress != null) {
            progress.onProgress(batchPrefix + "[" + project.name + "] Uploading " + relName, curStep, totalOps);
        }

        String rawSha = gitBlobSha1(bytes);
        String blobSha;
        if (remoteAllBlobShas.contains(rawSha)) {
            // Exact blob SHA already lives on GitHub — reuse directly with zero upload!
            blobSha = rawSha;
        } else {
            blobSha = createBlob(owner, repo, token, relName, bytes, authVerified, cancelFlag,
                    rich == null ? null : new SyncHttp.TransferListener() {
                        @Override
                        public void onBytes(long sent, long jsonTotal) {
                            int pct = jsonTotal > 0 ? (int) Math.min(100L, (sent * 100L) / jsonTotal) : 0;
                            long mapped = (pct * (long) bytes.length) / 100L;
                            rich.onFileProgress(batchPrefix + "[" + project.name + "] Uploading " + relName, curStep, totalOps,
                                    "upload", project.name + "/" + relName, mapped, bytes.length, pct);
                        }
                    });
            remoteAllBlobShas.add(blobSha);
        }

        if (rich != null) {
            rich.onFileProgress(batchPrefix + "[" + project.name + "] Uploaded " + relName, curStep, totalOps,
                    "upload", project.name + "/" + relName, bytes.length, bytes.length, 100);
            rich.onLog("↑ [" + project.name + "] Uploaded " + relName + " (" + SyncHttp.formatBytes(bytes.length) + ") [" + curStep + "/" + totalOps + "]");
        }
        String relPath = keyToRepoPath(key, project.name, basePrefix);
        JSONObject tItem = new JSONObject();
        tItem.put("path", relPath);
        tItem.put("mode", "100644");
        tItem.put("type", "blob");
        tItem.put("sha", blobSha);
        treeItemList.add(tItem);

        SyncManifest.Entry updated = item.entry.copy();
        updated.sha256 = blobSha;
        nextBase.put(key, updated);
    }

    private static void runConcurrentUploads(
            final List<PushItem> items,
            final String owner, final String repo, final String token,
            final String basePrefix, final String batchPrefix,
            final SyncConfig.ProjectMapping project, final SyncConfig cfg,
            final LocalSyncScanner scanner,
            final Map<String, String> remoteBlobShas,
            final Set<String> remoteAllBlobShas,
            final Map<String, SyncPlanner.Conflict> conflictMap,
            final Map<String, SyncManifest.Entry> nextBase,
            final List<JSONObject> treeItemList,
            final int totalOps,
            final AtomicInteger stepCounter,
            final SyncProvider.ProgressCallback progress,
            final SyncProvider.RichProgressCallback rich,
            final AtomicBoolean authVerified,
            final AtomicBoolean cancelFlag
    ) throws Exception {
        int threads = Math.min(SMALL_CONCURRENCY, items.size());
        if (threads <= 1) {
            for (PushItem p : items) {
                uploadSingleFile(p, owner, repo, token, basePrefix, batchPrefix, project, cfg,
                        scanner, remoteBlobShas, remoteAllBlobShas, conflictMap, nextBase, treeItemList,
                        totalOps, stepCounter, progress, rich, authVerified, cancelFlag);
            }
            return;
        }
        ExecutorService pool = Executors.newFixedThreadPool(threads);
        try {
            List<Future<Void>> futures = new ArrayList<>();
            for (final PushItem p : items) {
                futures.add(pool.submit(new Callable<Void>() {
                    @Override
                    public Void call() throws Exception {
                        uploadSingleFile(p, owner, repo, token, basePrefix, batchPrefix, project, cfg,
                                scanner, remoteBlobShas, remoteAllBlobShas, conflictMap, nextBase, treeItemList,
                                totalOps, stepCounter, progress, rich, authVerified, cancelFlag);
                        return null;
                    }
                }));
            }
            for (Future<Void> f : futures) {
                try {
                    f.get();
                } catch (java.util.concurrent.ExecutionException ee) {
                    Throwable cause = ee.getCause();
                    if (cause instanceof Exception) throw (Exception) cause;
                    throw new IOException(cause != null ? cause.getMessage() : ee.getMessage(), cause);
                }
            }
        } finally {
            pool.shutdownNow();
        }
    }

    public static Map<String, LocalSyncScanner.LocalItem> scanProjectWithGitSha1(
            File projectDir, String projectName, SyncConfig cfg,
            List<String> ignores, Map<String, String> outLfShas,
            Set<String> outProtectedKeys,
            Map<String, SyncManifest.StatCacheEntry> prevStatCache,
            Map<String, SyncManifest.StatCacheEntry> outStatCache,
            int maxFileSizeMbOverride) {
        Map<String, LocalSyncScanner.LocalItem> out = new TreeMap<>();
        if (projectDir == null || !projectDir.isDirectory()) return out;
        long limitMb = maxFileSizeMbOverride > 0 ? maxFileSizeMbOverride : Math.max(1L, cfg.maxFileSizeMb);
        long maxBytes = limitMb * 1024L * 1024L;
        long nowMs = System.currentTimeMillis();
        walkGitProject(projectDir, projectName, "", ignores, maxBytes, cfg.deviceId,
                nowMs, prevStatCache, outStatCache, out, outLfShas, outProtectedKeys);
        return out;
    }

    private static void walkGitProject(File dir, String projectName, String relDir,
                                       List<String> ignores, long maxBytes, String deviceId,
                                       long nowMs,
                                       Map<String, SyncManifest.StatCacheEntry> prevStatCache,
                                       Map<String, SyncManifest.StatCacheEntry> outStatCache,
                                       Map<String, LocalSyncScanner.LocalItem> out,
                                       Map<String, String> outLfShas,
                                       Set<String> outProtectedKeys) {
        File[] children = dir.listFiles();
        if (children == null) return;
        for (File child : children) {
            String rel = relDir.isEmpty() ? child.getName() : (relDir + "/" + child.getName());
            if (SyncPathRules.isIgnoredFile(rel, ignores)) continue;
            if (child.isDirectory()) {
                walkGitProject(child, projectName, rel, ignores, maxBytes, deviceId,
                        nowMs, prevStatCache, outStatCache, out, outLfShas, outProtectedKeys);
            } else if (child.isFile()) {
                String key = SyncPathRules.FILES_PREFIX + projectName + "/" + rel;
                if (!SyncPathRules.isValidSyncKey(key)) continue;
                long len = child.length();
                if (len > maxBytes) {
                    if (outProtectedKeys != null) outProtectedKeys.add(key);
                    continue;
                }
                long mtime = child.lastModified();
                SyncManifest.StatCacheEntry cached = prevStatCache != null ? prevStatCache.get(key) : null;
                boolean canReuse = cached != null
                        && cached.rawSha != null && !cached.rawSha.isEmpty()
                        && cached.size == len
                        && Math.abs(cached.mtimeMs - mtime) <= 1L
                        && (nowMs - mtime) >= RACY_MTIME_WINDOW_MS;
                try {
                    String gitSha;
                    String lfSha;
                    if (canReuse) {
                        gitSha = cached.rawSha;
                        lfSha = (cached.lfSha != null && !cached.lfSha.isEmpty()) ? cached.lfSha : gitSha;
                    } else {
                        byte[] bytes = SqliteSyncHelper.readAllBytes(child);
                        len = bytes.length;
                        gitSha = gitBlobSha1(bytes);
                        lfSha = gitSha;
                        if (SyncPathRules.isLikelyTextBytes(bytes)) {
                            byte[] norm = SyncPathRules.normalizeLineEndings(bytes);
                            if (norm.length != bytes.length) {
                                lfSha = gitBlobSha1(norm);
                            }
                        }
                    }
                    if (outLfShas != null && !lfSha.equals(gitSha)) {
                        outLfShas.put(key, lfSha);
                    }
                    if (outStatCache != null) {
                        outStatCache.put(key, new SyncManifest.StatCacheEntry(len, mtime, gitSha, lfSha));
                    }
                    SyncManifest.Entry entry = new SyncManifest.Entry(
                            key, gitSha, len, mtime, false, deviceId, "files", projectName);
                    out.put(key, new LocalSyncScanner.LocalItem(entry, child, null));
                } catch (Exception ignored) {
                    if (outProtectedKeys != null) outProtectedKeys.add(key);
                }
            }
        }
    }

    public static void alignLineEndingShas(Map<String, LocalSyncScanner.LocalItem> localItems,
                                           Map<String, String> localLfShas,
                                           Map<String, SyncManifest.Entry> remoteEntries,
                                           Map<String, SyncManifest.Entry> baseEntries) {
        if (localLfShas == null || localLfShas.isEmpty()) return;
        for (Map.Entry<String, String> le : localLfShas.entrySet()) {
            String key = le.getKey();
            String lfSha = le.getValue();
            LocalSyncScanner.LocalItem item = localItems.get(key);
            if (item == null || lfSha == null || lfSha.equals(item.entry.sha256)) continue;
            SyncManifest.Entry r = remoteEntries != null ? remoteEntries.get(key) : null;
            SyncManifest.Entry b = baseEntries != null ? baseEntries.get(key) : null;
            if (r != null && lfSha.equals(r.sha256)) {
                item.entry.sha256 = r.sha256;
            } else if (b != null && lfSha.equals(b.sha256)) {
                item.entry.sha256 = b.sha256;
            }
        }
    }

    private static List<String> loadTreeBlobs(
            String owner, String repo, String treeSha, String token,
            String basePrefix, String projectName, SyncConfig cfg, int effectiveMaxMb, File projectDir,
            List<String> initialIgnores, List<String> projCustomIgnores,
            long commitTimeMs,
            Map<String, String> outBlobShas,
            Set<String> outAllBlobShas,
            Map<String, SyncManifest.Entry> outEntries,
            int[] outSkippedLarge,
            AtomicBoolean authVerified,
            AtomicBoolean cancelFlag
    ) throws IOException {
        long maxBytes = Math.max(1L, (long) effectiveMaxMb) * 1024L * 1024L;
        SyncHttp.Response r = ghRequest(
                "GET", repoUrl(owner, repo, "/git/trees/" + treeSha + "?recursive=1"),
                authHeaders(token), null, null, authVerified, cancelFlag, null, null, 3);
        if (!r.is2xx()) {
            throw new IOException("GitHub tree fetch failed (" + r.code + "): " + r.text());
        }
        List<String> ignores = initialIgnores;
        String prefixSlash = (basePrefix != null && !basePrefix.isEmpty()) ? (basePrefix + "/") : "";
        try {
            JSONArray tree = new JSONObject(r.text()).optJSONArray("tree");
            if (tree == null) return ignores;

            // Pre-load remote .gitignore if local .gitignore doesn't exist yet (first pull)
            if (projectDir != null && !new File(projectDir, ".gitignore").isFile()) {
                String remoteGiPath = prefixSlash.isEmpty() ? ".gitignore" : (prefixSlash + ".gitignore");
                for (int i = 0; i < tree.length(); i++) {
                    JSONObject item = tree.optJSONObject(i);
                    if (item != null && "blob".equals(item.optString("type"))
                            && remoteGiPath.equals(item.optString("path", ""))) {
                        String giSha = item.optString("sha", "");
                        if (!giSha.isEmpty()) {
                            try {
                                byte[] giBytes = downloadBlob(owner, repo, giSha, token, authVerified, cancelFlag, null);
                                ignores = SyncPathRules.parseGitIgnoreText(
                                        new String(giBytes, StandardCharsets.UTF_8), ignores, "");
                                if (projCustomIgnores != null && !projCustomIgnores.isEmpty()) {
                                    ignores.addAll(projCustomIgnores);
                                }
                            } catch (Exception ignored) {
                            }
                        }
                        break;
                    }
                }
            }

            for (int i = 0; i < tree.length(); i++) {
                JSONObject item = tree.optJSONObject(i);
                if (item == null || !"blob".equals(item.optString("type"))) continue;
                String repoPath = item.optString("path", "");
                String sha = item.optString("sha", "");
                long size = item.optLong("size", 0L);
                if (repoPath.isEmpty() || sha.isEmpty()) continue;
                if (outAllBlobShas != null) outAllBlobShas.add(sha);

                String relPath;
                if (!prefixSlash.isEmpty()) {
                    if (!repoPath.startsWith(prefixSlash)) continue;
                    relPath = repoPath.substring(prefixSlash.length());
                } else {
                    relPath = repoPath;
                }
                if (relPath.isEmpty() || SyncPathRules.isIgnoredFile(relPath, ignores)) continue;
                if (size > maxBytes) {
                    if (outSkippedLarge != null && outSkippedLarge.length > 0) outSkippedLarge[0]++;
                    continue;
                }

                String key = SyncPathRules.FILES_PREFIX + projectName + "/" + relPath;
                if (!SyncPathRules.isValidSyncKey(key)) continue;
                outBlobShas.put(key, sha);
                outEntries.put(key, new SyncManifest.Entry(
                        key, sha, size, commitTimeMs, false, "github", "files", projectName));
            }
            return ignores;
        } catch (Exception e) {
            throw new IOException("Malformed GitHub tree response: " + e.getMessage(), e);
        }
    }

    private static void checkCancelled(AtomicBoolean cancelFlag) throws IOException {
        if (cancelFlag != null && cancelFlag.get()) {
            throw new IOException("Sync cancelled by user");
        }
    }

    private static SyncHttp.Response ghRequest(
            String method,
            String url,
            Map<String, String> headers,
            byte[] body,
            String contentType,
            AtomicBoolean authVerified,
            AtomicBoolean cancelFlag,
            SyncHttp.TransferListener uploadListener,
            SyncHttp.TransferListener downloadListener,
            int maxRetries
    ) throws IOException {
        IOException lastEx = null;
        SyncHttp.Response lastResp = null;
        for (int attempt = 0; attempt <= maxRetries; attempt++) {
            checkCancelled(cancelFlag);
            try {
                SyncHttp.Response r = SyncHttp.request(method, url, headers, body, contentType,
                        uploadListener, downloadListener);
                lastResp = r;
                if (r.is2xx()) {
                    if (authVerified != null) authVerified.set(true);
                    return r;
                }
                boolean transient401 = (r.code == 401 && authVerified != null && authVerified.get());
                String lowerText = r.text().toLowerCase(Locale.US);
                boolean retryable = transient401 || r.code == 429 || r.code >= 500
                        || (r.code == 403 && (lowerText.contains("rate limit") || lowerText.contains("abuse") || lowerText.contains("secondary")));
                if (!retryable || attempt == maxRetries) {
                    return r;
                }
                long waitMs = (transient401 ? 3500L : 2000L) * (attempt + 1);
                sleepCancellable(waitMs, cancelFlag);
            } catch (IOException io) {
                checkCancelled(cancelFlag);
                lastEx = io;
                if (attempt == maxRetries) throw io;
                sleepCancellable(2000L * (attempt + 1), cancelFlag);
            }
        }
        if (lastResp != null) return lastResp;
        throw lastEx != null ? lastEx : new IOException("GitHub request failed");
    }

    private static void sleepCancellable(long totalMs, AtomicBoolean cancelFlag) throws IOException {
        long deadline = System.currentTimeMillis() + totalMs;
        while (System.currentTimeMillis() < deadline) {
            checkCancelled(cancelFlag);
            long step = Math.min(200L, Math.max(20L, deadline - System.currentTimeMillis()));
            try {
                Thread.sleep(step);
            } catch (InterruptedException ie) {
                Thread.currentThread().interrupt();
                throw new IOException("Sync cancelled by user", ie);
            }
        }
    }

    private static String keyToRepoPath(String key, String projectName, String basePrefix) {
        String prefix = SyncPathRules.FILES_PREFIX + projectName + "/";
        String rel = key.startsWith(prefix) ? key.substring(prefix.length()) : key;
        if (basePrefix == null || basePrefix.isEmpty()) return rel;
        return basePrefix + "/" + rel;
    }

    private static String shortKey(String key) {
        if (key == null) return "";
        int secondSlash = key.indexOf('/', SyncPathRules.FILES_PREFIX.length());
        return secondSlash > 0 ? key.substring(secondSlash + 1) : key;
    }

    private static SyncConfig cloneFilesOnlyConfig(SyncConfig src) {
        SyncConfig c = new SyncConfig();
        c.syncChats = false;
        c.syncFiles = true;
        c.conflictPolicy = src.conflictPolicy;
        c.propagateDeletes = src.propagateDeletes;
        c.propagateChatDeletes = false;
        return c;
    }

    private static String[] parseOwnerRepo(String raw) throws IOException {
        String s = raw != null ? raw.trim() : "";
        if (s.startsWith("https://github.com/")) s = s.substring("https://github.com/".length());
        else if (s.startsWith("http://github.com/")) s = s.substring("http://github.com/".length());
        if (s.endsWith(".git")) s = s.substring(0, s.length() - 4);
        while (s.startsWith("/")) s = s.substring(1);
        while (s.endsWith("/")) s = s.substring(0, s.length() - 1);
        String[] parts = s.split("/");
        if (parts.length < 2 || parts[0].isEmpty() || parts[1].isEmpty()) {
            throw new IOException("Invalid GitHub repo '" + raw + "' (expected owner/repo)");
        }
        return new String[]{parts[0], parts[1]};
    }

    private static Map<String, String> authHeaders(String token) {
        Map<String, String> h = new HashMap<>();
        h.put("Authorization", "Bearer " + token);
        h.put("Accept", "application/vnd.github+json");
        h.put("X-GitHub-Api-Version", "2022-11-28");
        return h;
    }

    private static String repoUrl(String owner, String repo, String suffix) {
        return API_BASE + "/repos/" + SyncHttp.urlEncode(owner) + "/" + SyncHttp.urlEncode(repo) + suffix;
    }

    private static String getBranchHeadSha(String owner, String repo, String branch, String token,
                                           AtomicBoolean authVerified, AtomicBoolean cancelFlag) throws IOException {
        SyncHttp.Response r = ghRequest(
                "GET", repoUrl(owner, repo, "/git/ref/heads/" + SyncHttp.encodePath(branch)),
                authHeaders(token), null, null, authVerified, cancelFlag, null, null, 3);
        if (r.code == 404 || r.code == 409) return null;
        if (!r.is2xx()) throw new IOException("GitHub ref lookup failed (" + r.code + "): " + r.text());
        try {
            return new JSONObject(r.text()).getJSONObject("object").getString("sha");
        } catch (Exception e) {
            throw new IOException("Invalid GitHub ref payload", e);
        }
    }

    private static String bootstrapEmptyRepo(String owner, String repo, String branch, String token,
                                             AtomicBoolean authVerified, AtomicBoolean cancelFlag) throws IOException {
        SyncHttp.Response info = ghRequest("GET", repoUrl(owner, repo, ""), authHeaders(token),
                null, null, authVerified, cancelFlag, null, null, 2);
        if (info.is2xx()) {
            try {
                String defBranch = new JSONObject(info.text()).optString("default_branch", "main");
                if (!defBranch.equals(branch)) {
                    String defSha = getBranchHeadSha(owner, repo, defBranch, token, authVerified, cancelFlag);
                    if (defSha != null) {
                        JSONObject cr = new JSONObject();
                        cr.put("ref", "refs/heads/" + branch);
                        cr.put("sha", defSha);
                        SyncHttp.Response res = ghRequest(
                                "POST", repoUrl(owner, repo, "/git/refs"), authHeaders(token),
                                cr.toString().getBytes(StandardCharsets.UTF_8), "application/json",
                                authVerified, cancelFlag, null, null, 2);
                        if (res.is2xx()) return defSha;
                    }
                }
            } catch (Exception ignored) {
            }
        }
        JSONObject putBody = new JSONObject();
        try {
            putBody.put("message", "Initialize repository");
            putBody.put("content", Base64.encodeToString(
                    ("# " + repo + "\n").getBytes(StandardCharsets.UTF_8), Base64.NO_WRAP));
            putBody.put("branch", branch);
        } catch (Exception ignored) {
        }
        SyncHttp.Response initResp = ghRequest(
                "PUT", repoUrl(owner, repo, "/contents/README.md"), authHeaders(token),
                putBody.toString().getBytes(StandardCharsets.UTF_8), "application/json",
                authVerified, cancelFlag, null, null, 2);
        if (!initResp.is2xx()) {
            throw new IOException("Failed initializing empty repo (" + initResp.code + "): " + initResp.text());
        }
        String head = getBranchHeadSha(owner, repo, branch, token, authVerified, cancelFlag);
        if (head == null) throw new IOException("Could not resolve branch '" + branch + "' after init");
        return head;
    }

    private static JSONObject fetchCommit(String owner, String repo, String sha, String token,
                                          AtomicBoolean authVerified, AtomicBoolean cancelFlag) throws IOException {
        SyncHttp.Response r = ghRequest(
                "GET", repoUrl(owner, repo, "/git/commits/" + sha), authHeaders(token),
                null, null, authVerified, cancelFlag, null, null, 3);
        if (!r.is2xx()) throw new IOException("GitHub commit fetch failed (" + r.code + "): " + r.text());
        try {
            return new JSONObject(r.text());
        } catch (Exception e) {
            throw new IOException("Malformed commit JSON", e);
        }
    }

    private static long parseCommitTimestampMs(JSONObject commitObj) {
        try {
            JSONObject committer = commitObj.optJSONObject("committer");
            if (committer == null) committer = commitObj.optJSONObject("author");
            String iso = committer != null ? committer.optString("date", "") : "";
            if (!iso.isEmpty()) {
                java.text.SimpleDateFormat sdf = new java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", Locale.US);
                sdf.setTimeZone(java.util.TimeZone.getTimeZone("UTC"));
                return sdf.parse(iso).getTime();
            }
        } catch (Exception ignored) {
        }
        return System.currentTimeMillis();
    }

    private static byte[] downloadBlob(String owner, String repo, String sha, String token,
                                       AtomicBoolean authVerified, AtomicBoolean cancelFlag,
                                       SyncHttp.TransferListener listener) throws IOException {
        Map<String, String> headers = authHeaders(token);
        headers.put("Accept", "application/vnd.github.raw+json");
        SyncHttp.Response r = ghRequest(
                "GET", repoUrl(owner, repo, "/git/blobs/" + sha), headers,
                null, null, authVerified, cancelFlag, null, listener, 3);
        if (!r.is2xx()) throw new IOException("GitHub blob fetch failed (" + r.code + ")");
        String ct = r.contentType != null ? r.contentType.toLowerCase(Locale.US) : "";
        if (!ct.contains("application/vnd.github+json") && !ct.contains("application/json")) {
            return r.body;
        }
        try {
            JSONObject obj = new JSONObject(r.text());
            if ("base64".equals(obj.optString("encoding", "")) && obj.has("content")) {
                String content = obj.optString("content", "");
                return Base64.decode(content.replace("\n", "").replace("\r", ""), Base64.DEFAULT);
            }
            return r.body;
        } catch (Exception e) {
            return r.body;
        }
    }

    private static String createBlob(String owner, String repo, String token, String relName, byte[] data,
                                     AtomicBoolean authVerified, AtomicBoolean cancelFlag,
                                     SyncHttp.TransferListener uploadListener) throws IOException {
        JSONObject req = new JSONObject();
        try {
            req.put("content", Base64.encodeToString(data, Base64.NO_WRAP));
            req.put("encoding", "base64");
        } catch (Exception ignored) {
        }
        byte[] payload = req.toString().getBytes(StandardCharsets.UTF_8);
        SyncHttp.Response r;
        try {
            r = ghRequest(
                    "POST", repoUrl(owner, repo, "/git/blobs"), authHeaders(token),
                    payload, "application/json", authVerified, cancelFlag, uploadListener, null, 4);
        } catch (IOException io) {
            if (cancelFlag != null && cancelFlag.get()) throw io;
            String sizeTxt = SyncHttp.formatBytes(data.length);
            throw new IOException("Upload failed for " + relName + " (" + sizeTxt + "): " + io.getMessage()
                    + " — slow mobile uplink can trigger GitHub's 60s timeout on large files; enable Home Wi-Fi LAN Project Sync or lower this project's Max File Size.", io);
        }
        if (!r.is2xx()) {
            String sizeTxt = SyncHttp.formatBytes(data.length);
            String hint;
            if (r.code == 401) {
                hint = (authVerified != null && authVerified.get())
                        ? (" (Transient GitHub 401 while uploading " + relName + " [" + sizeTxt
                           + "] — tap Sync again to resume, enable Home Wi-Fi LAN Project Sync, or check Fine-Grained PAT access for " + owner + "/" + repo + ")")
                        : (" (Check that your GitHub PAT is valid and has Contents: Read & Write on " + owner + "/" + repo + ")");
            } else if (r.code == 403 || r.code == 404) {
                hint = " (Check that your GitHub PAT grants Contents: Read & Write on " + owner + "/" + repo + ")";
            } else if (r.code >= 500) {
                hint = " (GitHub proxy timed out/reset while uploading " + relName + " [" + sizeTxt
                        + "] — tap Sync to resume, or enable Home Wi-Fi LAN Project Sync for large files)";
            } else {
                hint = "";
            }
            throw new IOException("GitHub blob upload failed (" + r.code + ") for " + relName + ": " + r.text() + hint);
        }
        try {
            return new JSONObject(r.text()).getString("sha");
        } catch (Exception e) {
            throw new IOException("Missing sha from blob upload", e);
        }
    }

    /** Returns {newCommitSha, newTreeSha}. */
    private static String[] commitTreeAndFastForward(
            String owner, String repo, String branch, String token,
            String headSha, String baseTreeSha, JSONArray treeItems, String message,
            AtomicBoolean authVerified, AtomicBoolean cancelFlag
    ) throws IOException {
        try {
            JSONObject treeReq = new JSONObject();
            treeReq.put("base_tree", baseTreeSha);
            treeReq.put("tree", treeItems);
            SyncHttp.Response tr = ghRequest(
                    "POST", repoUrl(owner, repo, "/git/trees"), authHeaders(token),
                    treeReq.toString().getBytes(StandardCharsets.UTF_8), "application/json",
                    authVerified, cancelFlag, null, null, 3);
            if (!tr.is2xx()) {
                String hint = (tr.code == 403 || tr.code == 404)
                        ? " (Check that your GitHub PAT has Contents: Read & Write permission on " + owner + "/" + repo
                          + ", or set this project to Receive Only)"
                        : "";
                throw new IOException("GitHub create tree failed (" + tr.code + "): " + tr.text() + hint);
            }
            String newTreeSha = new JSONObject(tr.text()).getString("sha");

            JSONObject commitReq = new JSONObject();
            commitReq.put("message", message);
            commitReq.put("tree", newTreeSha);
            JSONArray parents = new JSONArray();
            parents.put(headSha);
            commitReq.put("parents", parents);
            SyncHttp.Response cr = ghRequest(
                    "POST", repoUrl(owner, repo, "/git/commits"), authHeaders(token),
                    commitReq.toString().getBytes(StandardCharsets.UTF_8), "application/json",
                    authVerified, cancelFlag, null, null, 3);
            if (!cr.is2xx()) throw new IOException("GitHub create commit failed (" + cr.code + "): " + cr.text());
            String newCommitSha = new JSONObject(cr.text()).getString("sha");

            JSONObject refReq = new JSONObject();
            refReq.put("sha", newCommitSha);
            refReq.put("force", false);
            SyncHttp.Response rr = ghRequest(
                    "PATCH", repoUrl(owner, repo, "/git/refs/heads/" + SyncHttp.encodePath(branch)),
                    authHeaders(token), refReq.toString().getBytes(StandardCharsets.UTF_8), "application/json",
                    authVerified, cancelFlag, null, null, 3);
            if (!rr.is2xx()) {
                throw new IOException("GitHub ref update failed (" + rr.code + " — remote changed; re-run sync)");
            }
            return new String[]{newCommitSha, newTreeSha};
        } catch (IOException io) {
            throw io;
        } catch (Exception e) {
            throw new IOException("Commit failed: " + e.getMessage(), e);
        }
    }
}
