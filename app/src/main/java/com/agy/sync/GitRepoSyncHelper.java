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
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Direct GitHub Repository sync engine for individual Antigravity projects.
 * Uses native Git Blob SHA-1 hashing so projects stay clean standard GitHub
 * repositories (files live directly at repo root with ZERO sync-manifest.json
 * clutter) while still supporting full 3-way merge, conflict backups, and
 * single-commit atomic pushes.
 */
public final class GitRepoSyncHelper {

    private static final String API_BASE = "https://api.github.com";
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
                    if (trimmed.toLowerCase().startsWith("url") && trimmed.contains("=")) {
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
     * Performs a full 3-way sync (or dry-run preview) for a single project directly
     * against its dedicated GitHub repository using Git Blob SHA-1 digests.
     */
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
        JSONObject result = new JSONObject();
        try {
            result.put("name", project.name);
            result.put("repo", project.githubRepo);
            result.put("branch", project.githubBranch);

            String token = cfg.effectiveTokenFor(project);
            if (token.isEmpty()) {
                throw new IOException("GitHub Personal Access Token is required (set global PAT or per-project PAT)");
            }
            String[] ownerRepo = parseOwnerRepo(project.githubRepo);
            String owner = ownerRepo[0];
            String repo = ownerRepo[1];
            String branch = project.githubBranch;
            String basePrefix = project.githubBasePath != null ? project.githubBasePath.trim() : "";

            // Reset baseline if the local project directory changed (e.g., user picked a new save folder!)
            // or if the local directory is completely empty while baseEntries still remembers an old folder.
            String currentLocalDir = projectDir != null ? projectDir.getAbsolutePath() : "";
            boolean dirChanged = projectState.lastLocalDir != null && !projectState.lastLocalDir.isEmpty()
                    && !projectState.lastLocalDir.equals(currentLocalDir);
            boolean dirEmpty = (projectDir == null || !projectDir.isDirectory()
                    || projectDir.listFiles() == null || projectDir.listFiles().length == 0);
            if (dirChanged || (dirEmpty && !projectState.baseEntries.isEmpty())) {
                projectState.baseEntries.clear();
                projectState.lastCommitSha = "";
            }

            // 1. Fetch remote branch head & check commit fast-path!
            String headSha = getBranchHeadSha(owner, repo, branch, token);
            Map<String, SyncManifest.Entry> baseEntries = projectState.baseEntries;
            if (headSha != null && projectState.lastCommitSha != null
                    && headSha.equals(projectState.lastCommitSha)
                    && !baseEntries.isEmpty()
                    && project.githubRepo.equals(projectState.githubRepo)) {
                List<String> quickIgnores = SyncPathRules.mergeGitIgnorePatterns(projectDir, cfg.ignorePatterns);
                Map<String, String> quickLfShas = new HashMap<>();
                Map<String, LocalSyncScanner.LocalItem> quickLocal = scanProjectWithGitSha1(
                        projectDir, project.name, cfg, quickIgnores, quickLfShas);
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
                        }
                        result.put("message", project.name + ": Up to date (" + baseEntries.size() + " files)");
                        return result;
                    }
                }
            }

            Map<String, String> remoteBlobShas = new TreeMap<>();
            Map<String, SyncManifest.Entry> remoteEntries = new TreeMap<>();
            long remoteCommitTimeMs = 0L;
            List<String> effectiveIgnores = SyncPathRules.mergeGitIgnorePatterns(projectDir, cfg.ignorePatterns);

            if (headSha != null) {
                JSONObject commitObj = fetchCommit(owner, repo, headSha, token);
                String treeSha = commitObj.getJSONObject("tree").getString("sha");
                remoteCommitTimeMs = parseCommitTimestampMs(commitObj);
                effectiveIgnores = loadTreeBlobs(owner, repo, treeSha, token, basePrefix, project.name,
                        cfg, projectDir, effectiveIgnores, remoteCommitTimeMs, remoteBlobShas, remoteEntries);
            }

            // 2. Scan local project folder using Git Blob SHA-1 + CRLF/LF normalization alignment
            Map<String, String> localLfShas = new HashMap<>();
            Map<String, LocalSyncScanner.LocalItem> localItems = scanProjectWithGitSha1(
                    projectDir, project.name, cfg, effectiveIgnores, localLfShas);
            alignLineEndingShas(localItems, localLfShas, remoteEntries, baseEntries);
            Map<String, SyncManifest.Entry> localEntries = new TreeMap<>();
            for (Map.Entry<String, LocalSyncScanner.LocalItem> e : localItems.entrySet()) {
                localEntries.put(e.getKey(), e.getValue().entry);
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
                    direction
            );

            result.put("ok", true);
            result.put("dryRun", dryRun);
            result.put("plan", plan.toJson());

            if (dryRun) {
                result.put("message", project.name + ": " + plan.summaryText() + " (" + plan.unchangedCount + " unchanged)");
                return result;
            }

            if (!plan.hasChanges()) {
                projectState.lastSyncAt = System.currentTimeMillis();
                projectState.githubRepo = project.githubRepo;
                projectState.githubBranch = branch;
                projectState.lastCommitSha = headSha != null ? headSha : "";
                projectState.lastLocalDir = currentLocalDir;
                projectState.lastSummary = "Up to date (" + plan.unchangedCount + " files)";
                projectState.lastError = "";
                projectState.baseEntries.clear();
                for (Map.Entry<String, SyncManifest.Entry> e : remoteEntries.entrySet()) {
                    projectState.baseEntries.put(e.getKey(), e.getValue().copy());
                }
                result.put("message", project.name + ": " + projectState.lastSummary);
                return result;
            }

            Map<String, SyncPlanner.Conflict> conflictMap = new LinkedHashMap<>();
            for (SyncPlanner.Conflict c : plan.conflicts) conflictMap.put(c.key, c);

            // Track next base snapshot starting from remoteEntries
            Map<String, SyncManifest.Entry> nextBase = new TreeMap<>();
            for (Map.Entry<String, SyncManifest.Entry> e : remoteEntries.entrySet()) {
                nextBase.put(e.getKey(), e.getValue().copy());
            }

            SyncProvider.RichProgressCallback rich = (progress instanceof SyncProvider.RichProgressCallback)
                    ? (SyncProvider.RichProgressCallback) progress : null;

            // 3b. Attempt clean 3-way line-level auto-merge for concurrently edited text/code files!
            int autoMergedCount = 0;
            if (!plan.conflicts.isEmpty() && SyncPlanner.DIR_BIDIRECTIONAL.equals(direction)) {
                List<SyncPlanner.Conflict> remainingConflicts = new ArrayList<>();
                for (SyncPlanner.Conflict c : plan.conflicts) {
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
                                byte[] baseBytes = downloadBlob(owner, repo, baseEntry.sha256, token, null);
                                byte[] remoteBytes = downloadBlob(owner, repo, remoteSha, token, null);
                                TextThreeWayMerge.MergeResult m = TextThreeWayMerge.merge(baseBytes, localBytes, remoteBytes);
                                if (m.ok && m.mergedBytes != null) {
                                    scanner.writePulledItem(key, m.mergedBytes, System.currentTimeMillis(), cfg);
                                    String mergedSha = gitBlobSha1(m.mergedBytes);
                                    SyncManifest.Entry updatedEntry = localItem.entry.copy();
                                    updatedEntry.sha256 = mergedSha;
                                    updatedEntry.size = m.mergedBytes.length;
                                    updatedEntry.mtimeMs = System.currentTimeMillis();
                                    localItems.put(key, new LocalSyncScanner.LocalItem(updatedEntry, null, m.mergedBytes));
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

            int totalOps = plan.toPull.size() + plan.toDeleteLocal.size() + plan.toPush.size() + plan.toDeleteRemote.size();
            int step = 0;

            // 4. Pull remote files
            for (final String key : plan.toPull) {
                step++;
                final int curStep = step;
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
                if (blobSha == null) continue;
                byte[] bytes = downloadBlob(owner, repo, blobSha, token, rich == null ? null : new SyncHttp.TransferListener() {
                    @Override
                    public void onBytes(long loaded, long total) {
                        long denom = total > 0 ? total : (estSize > 0 ? (long) (estSize * 1.35) : loaded);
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

                scanner.writePulledItem(key, bytes, remoteCommitTimeMs > 0 ? remoteCommitTimeMs : System.currentTimeMillis(), cfg);
                if (rich != null) {
                    rich.onFileProgress("[" + project.name + "] Pulled " + relName, curStep, totalOps,
                            "pull", project.name + "/" + relName, bytes.length, bytes.length, 100);
                    rich.onLog("↓ [" + project.name + "] Pulled " + relName + " (" + SyncHttp.formatBytes(bytes.length) + ") [" + curStep + "/" + totalOps + "]");
                }
            }

            // 5. Apply local deletions safely (via .sync-trash)
            for (String key : plan.toDeleteLocal) {
                step++;
                if (progress != null) progress.onProgress("[" + project.name + "] Removing local " + shortKey(key), step, totalOps);
                scanner.trashLocalItem(key, cfg);
                nextBase.remove(key);
            }

            // 6. Push local additions/modifications/deletions in ONE clean atomic Git commit!
            if (!plan.toPush.isEmpty() || !plan.toDeleteRemote.isEmpty()) {
                if (headSha == null) {
                    headSha = bootstrapEmptyRepo(owner, repo, branch, token);
                }
                JSONObject commitObj = fetchCommit(owner, repo, headSha, token);
                String baseTreeSha = commitObj.getJSONObject("tree").getString("sha");

                JSONArray treeItems = new JSONArray();
                for (final String key : plan.toPush) {
                    step++;
                    final int curStep = step;
                    final String relName = shortKey(key);
                    LocalSyncScanner.LocalItem item = localItems.get(key);
                    if (item == null) continue;

                    SyncPlanner.Conflict conflict = conflictMap.get(key);
                    if (conflict != null && "local_wins".equals(conflict.resolution)) {
                        String remoteSha = remoteBlobShas.get(key);
                        if (remoteSha != null) {
                            try {
                                byte[] losing = downloadBlob(owner, repo, remoteSha, token, null);
                                scanner.saveConflictBackup(key, losing, false, "remote", cfg);
                            } catch (Exception ignored) {
                            }
                        }
                    }

                    final byte[] bytes = item.readBytes();
                    if (rich != null) {
                        rich.onFileProgress("[" + project.name + "] Uploading " + relName, curStep, totalOps,
                                "upload", project.name + "/" + relName, 0L, bytes.length, 0);
                    } else if (progress != null) {
                        progress.onProgress("[" + project.name + "] Uploading " + relName, curStep, totalOps);
                    }
                    String blobSha = createBlob(owner, repo, token, bytes, rich == null ? null : new SyncHttp.TransferListener() {
                        @Override
                        public void onBytes(long sent, long jsonTotal) {
                            int pct = jsonTotal > 0 ? (int) Math.min(100L, (sent * 100L) / jsonTotal) : 0;
                            long mapped = (pct * (long) bytes.length) / 100L;
                            rich.onFileProgress("[" + project.name + "] Uploading " + relName, curStep, totalOps,
                                    "upload", project.name + "/" + relName, mapped, bytes.length, pct);
                        }
                    });
                    if (rich != null) {
                        rich.onFileProgress("[" + project.name + "] Uploaded " + relName, curStep, totalOps,
                                "upload", project.name + "/" + relName, bytes.length, bytes.length, 100);
                        rich.onLog("↑ [" + project.name + "] Uploaded " + relName + " (" + SyncHttp.formatBytes(bytes.length) + ") [" + curStep + "/" + totalOps + "]");
                    }
                    String relPath = keyToRepoPath(key, project.name, basePrefix);
                    JSONObject tItem = new JSONObject();
                    tItem.put("path", relPath);
                    tItem.put("mode", "100644");
                    tItem.put("type", "blob");
                    tItem.put("sha", blobSha);
                    treeItems.put(tItem);

                    SyncManifest.Entry updated = item.entry.copy();
                    updated.sha256 = blobSha;
                    nextBase.put(key, updated);
                }

                for (String delKey : plan.toDeleteRemote) {
                    step++;
                    if (progress != null) progress.onProgress("[" + project.name + "] Deleting remote " + shortKey(delKey), step, totalOps);
                    if (remoteBlobShas.containsKey(delKey)) {
                        String relPath = keyToRepoPath(delKey, project.name, basePrefix);
                        JSONObject tItem = new JSONObject();
                        tItem.put("path", relPath);
                        tItem.put("mode", "100644");
                        tItem.put("type", "blob");
                        tItem.put("sha", JSONObject.NULL);
                        treeItems.put(tItem);
                    }
                    nextBase.remove(delKey);
                }

                if (treeItems.length() > 0) {
                    String commitMsg = "sync(" + cfg.deviceName + "): " + plan.summaryText();
                    headSha = commitTreeAndFastForward(owner, repo, branch, token, headSha, baseTreeSha, treeItems, commitMsg);
                }
            }

            String sumTxt = plan.summaryText() + (autoMergedCount > 0 ? (", " + autoMergedCount + " merged") : "");
            projectState.lastSyncAt = System.currentTimeMillis();
            projectState.githubRepo = project.githubRepo;
            projectState.githubBranch = branch;
            projectState.lastCommitSha = headSha != null ? headSha : "";
            projectState.lastLocalDir = currentLocalDir;
            projectState.lastSummary = sumTxt;
            projectState.lastError = "";
            projectState.baseEntries.clear();
            projectState.baseEntries.putAll(nextBase);

            result.put("message", project.name + ": " + sumTxt);
        } catch (Exception e) {
            String err = e.getMessage() != null ? e.getMessage() : e.getClass().getSimpleName();
            projectState.lastError = err;
            try {
                result.put("ok", false);
                result.put("error", err);
                result.put("message", project.name + " failed: " + err);
            } catch (Exception ignored) {
            }
        }
        return result;
    }

    private static Map<String, LocalSyncScanner.LocalItem> scanProjectWithGitSha1(
            File projectDir, String projectName, SyncConfig cfg,
            List<String> ignores, Map<String, String> outLfShas) {
        Map<String, LocalSyncScanner.LocalItem> out = new TreeMap<>();
        if (projectDir == null || !projectDir.isDirectory()) return out;
        long maxBytes = Math.max(1L, cfg.maxFileSizeMb) * 1024L * 1024L;
        walkGitProject(projectDir, projectName, "", ignores, maxBytes, cfg.deviceId, out, outLfShas);
        return out;
    }

    private static void walkGitProject(File dir, String projectName, String relDir,
                                       List<String> ignores, long maxBytes, String deviceId,
                                       Map<String, LocalSyncScanner.LocalItem> out,
                                       Map<String, String> outLfShas) {
        File[] children = dir.listFiles();
        if (children == null) return;
        for (File child : children) {
            String rel = relDir.isEmpty() ? child.getName() : (relDir + "/" + child.getName());
            if (SyncPathRules.isIgnoredFile(rel, ignores)) continue;
            if (child.isDirectory()) {
                walkGitProject(child, projectName, rel, ignores, maxBytes, deviceId, out, outLfShas);
            } else if (child.isFile()) {
                if (child.length() > maxBytes) continue;
                String key = SyncPathRules.FILES_PREFIX + projectName + "/" + rel;
                if (!SyncPathRules.isValidSyncKey(key)) continue;
                try {
                    byte[] bytes = SqliteSyncHelper.readAllBytes(child);
                    String gitSha = gitBlobSha1(bytes);
                    if (outLfShas != null && SyncPathRules.isLikelyTextBytes(bytes)) {
                        byte[] norm = SyncPathRules.normalizeLineEndings(bytes);
                        if (norm.length != bytes.length) {
                            outLfShas.put(key, gitBlobSha1(norm));
                        }
                    }
                    SyncManifest.Entry entry = new SyncManifest.Entry(
                            key, gitSha, bytes.length, child.lastModified(),
                            false, deviceId, "files", projectName);
                    out.put(key, new LocalSyncScanner.LocalItem(entry, child, null));
                } catch (Exception ignored) {
                }
            }
        }
    }

    private static void alignLineEndingShas(Map<String, LocalSyncScanner.LocalItem> localItems,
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

    private static List<String> mergeRemoteGitIgnore(String text, List<String> basePatterns) {
        List<String> merged = new ArrayList<>(basePatterns);
        if (text == null || text.isEmpty()) return merged;
        for (String line : text.split("\\r?\\n")) {
            String t = line.trim();
            if (t.isEmpty() || t.startsWith("#") || t.startsWith("!")) continue;
            if (t.startsWith("/")) t = t.substring(1);
            if (t.endsWith("/")) t = t.substring(0, t.length() - 1);
            if (!t.isEmpty()) merged.add(t);
        }
        return merged;
    }

    private static List<String> loadTreeBlobs(
            String owner, String repo, String treeSha, String token,
            String basePrefix, String projectName, SyncConfig cfg, File projectDir,
            List<String> initialIgnores,
            long commitTimeMs,
            Map<String, String> outBlobShas,
            Map<String, SyncManifest.Entry> outEntries
    ) throws IOException {
        SyncHttp.Response r = SyncHttp.request(
                "GET", repoUrl(owner, repo, "/git/trees/" + treeSha + "?recursive=1"),
                authHeaders(token), null, null);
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
                                byte[] giBytes = downloadBlob(owner, repo, giSha, token);
                                ignores = mergeRemoteGitIgnore(new String(giBytes, StandardCharsets.UTF_8), ignores);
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

                String relPath;
                if (!prefixSlash.isEmpty()) {
                    if (!repoPath.startsWith(prefixSlash)) continue;
                    relPath = repoPath.substring(prefixSlash.length());
                } else {
                    relPath = repoPath;
                }
                if (relPath.isEmpty() || SyncPathRules.isIgnoredFile(relPath, ignores)) continue;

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

    private static String getBranchHeadSha(String owner, String repo, String branch, String token) throws IOException {
        SyncHttp.Response r = SyncHttp.request(
                "GET", repoUrl(owner, repo, "/git/ref/heads/" + SyncHttp.encodePath(branch)),
                authHeaders(token), null, null);
        if (r.code == 404 || r.code == 409) return null;
        if (!r.is2xx()) throw new IOException("GitHub ref lookup failed (" + r.code + "): " + r.text());
        try {
            return new JSONObject(r.text()).getJSONObject("object").getString("sha");
        } catch (Exception e) {
            throw new IOException("Invalid GitHub ref payload", e);
        }
    }

    private static String bootstrapEmptyRepo(String owner, String repo, String branch, String token) throws IOException {
        // Branch off default branch if it exists
        SyncHttp.Response info = SyncHttp.request("GET", repoUrl(owner, repo, ""), authHeaders(token), null, null);
        if (info.is2xx()) {
            try {
                String defBranch = new JSONObject(info.text()).optString("default_branch", "main");
                if (!defBranch.equals(branch)) {
                    String defSha = getBranchHeadSha(owner, repo, defBranch, token);
                    if (defSha != null) {
                        JSONObject cr = new JSONObject();
                        cr.put("ref", "refs/heads/" + branch);
                        cr.put("sha", defSha);
                        SyncHttp.Response res = SyncHttp.request(
                                "POST", repoUrl(owner, repo, "/git/refs"), authHeaders(token),
                                cr.toString().getBytes(StandardCharsets.UTF_8), "application/json");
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
        SyncHttp.Response initResp = SyncHttp.request(
                "PUT", repoUrl(owner, repo, "/contents/README.md"), authHeaders(token),
                putBody.toString().getBytes(StandardCharsets.UTF_8), "application/json");
        if (!initResp.is2xx()) {
            throw new IOException("Failed initializing empty repo (" + initResp.code + "): " + initResp.text());
        }
        String head = getBranchHeadSha(owner, repo, branch, token);
        if (head == null) throw new IOException("Could not resolve branch '" + branch + "' after init");
        return head;
    }

    private static JSONObject fetchCommit(String owner, String repo, String sha, String token) throws IOException {
        SyncHttp.Response r = SyncHttp.request(
                "GET", repoUrl(owner, repo, "/git/commits/" + sha), authHeaders(token), null, null);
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
                java.text.SimpleDateFormat sdf = new java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", java.util.Locale.US);
                sdf.setTimeZone(java.util.TimeZone.getTimeZone("UTC"));
                return sdf.parse(iso).getTime();
            }
        } catch (Exception ignored) {
        }
        return System.currentTimeMillis();
    }

    private static byte[] downloadBlob(String owner, String repo, String sha, String token) throws IOException {
        return downloadBlob(owner, repo, sha, token, null);
    }

    private static byte[] downloadBlob(String owner, String repo, String sha, String token,
                                       SyncHttp.TransferListener listener) throws IOException {
        SyncHttp.Response r = SyncHttp.request(
                "GET", repoUrl(owner, repo, "/git/blobs/" + sha), authHeaders(token), null, null, null, listener);
        if (!r.is2xx()) throw new IOException("GitHub blob fetch failed (" + r.code + ")");
        try {
            String content = new JSONObject(r.text()).optString("content", "");
            return Base64.decode(content.replace("\n", "").replace("\r", ""), Base64.DEFAULT);
        } catch (Exception e) {
            throw new IOException("Malformed blob payload", e);
        }
    }

    private static String createBlob(String owner, String repo, String token, byte[] data,
                                     SyncHttp.TransferListener uploadListener) throws IOException {
        JSONObject req = new JSONObject();
        try {
            req.put("content", Base64.encodeToString(data, Base64.NO_WRAP));
            req.put("encoding", "base64");
        } catch (Exception ignored) {
        }
        SyncHttp.Response r = SyncHttp.request(
                "POST", repoUrl(owner, repo, "/git/blobs"), authHeaders(token),
                req.toString().getBytes(StandardCharsets.UTF_8), "application/json", uploadListener, null);
        if (!r.is2xx()) throw new IOException("GitHub blob upload failed (" + r.code + "): " + r.text());
        try {
            return new JSONObject(r.text()).getString("sha");
        } catch (Exception e) {
            throw new IOException("Missing sha from blob upload", e);
        }
    }

    private static String commitTreeAndFastForward(
            String owner, String repo, String branch, String token,
            String headSha, String baseTreeSha, JSONArray treeItems, String message
    ) throws IOException {
        try {
            JSONObject treeReq = new JSONObject();
            treeReq.put("base_tree", baseTreeSha);
            treeReq.put("tree", treeItems);
            SyncHttp.Response tr = SyncHttp.request(
                    "POST", repoUrl(owner, repo, "/git/trees"), authHeaders(token),
                    treeReq.toString().getBytes(StandardCharsets.UTF_8), "application/json");
            if (!tr.is2xx()) {
                String hint = tr.code == 404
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
            SyncHttp.Response cr = SyncHttp.request(
                    "POST", repoUrl(owner, repo, "/git/commits"), authHeaders(token),
                    commitReq.toString().getBytes(StandardCharsets.UTF_8), "application/json");
            if (!cr.is2xx()) throw new IOException("GitHub create commit failed (" + cr.code + "): " + cr.text());
            String newCommitSha = new JSONObject(cr.text()).getString("sha");

            JSONObject refReq = new JSONObject();
            refReq.put("sha", newCommitSha);
            refReq.put("force", false);
            SyncHttp.Response rr = SyncHttp.request(
                    "PATCH", repoUrl(owner, repo, "/git/refs/heads/" + SyncHttp.encodePath(branch)),
                    authHeaders(token), refReq.toString().getBytes(StandardCharsets.UTF_8), "application/json");
            if (!rr.is2xx()) {
                throw new IOException("GitHub ref update failed (" + rr.code + " — remote changed; re-run sync)");
            }
            return newCommitSha;
        } catch (IOException io) {
            throw io;
        } catch (Exception e) {
            throw new IOException("Commit failed: " + e.getMessage(), e);
        }
    }
}
