package com.agy.sync;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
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
import java.util.zip.GZIPInputStream;
import java.util.zip.GZIPOutputStream;

/**
 * Direct Home Wi-Fi (LAN) Fast-Sync provider for Android.
 * Connects directly to the laptop's token-authenticated LanSyncServer over private RFC-1918 Wi-Fi
 * (millisecond transfers, zero GitHub API limits) while keeping Android's global
 * cleartextTrafficPermitted=false policy intact for all public traffic.
 */
public final class LanSyncProvider implements SyncProvider {

    public static final int LAN_DISCOVERY_PORT = 45172;
    private static final String LAN_DISCOVER_MAGIC = "AGY_LAN_DISCOVER";
    private static final int GZIP_MIN_BYTES = 16 * 1024;
    private static final int SMALL_CONCURRENCY = 4;
    private static final long LARGE_FILE_BYTES = 256L * 1024L;
    private static final Set<Socket> ACTIVE_SOCKETS =
            Collections.newSetFromMap(new ConcurrentHashMap<Socket, Boolean>());

    /** Immediately closes all in-flight LAN sockets when the user clicks Stop. */
    public static void abortActiveSockets() {
        for (Socket s : ACTIVE_SOCKETS) {
            try { s.close(); } catch (Exception ignored) {}
        }
        ACTIVE_SOCKETS.clear();
    }

    public static final class PairCodeInfo {
        public final String url;
        public final String secret;
        public final String deviceName;

        public PairCodeInfo(String url, String secret, String deviceName) {
            this.url = url;
            this.secret = secret;
            this.deviceName = deviceName;
        }
    }

    /** Parses a 1-tap pairing code: agysync://pair?u=<url>&s=<secret>&n=<deviceName> */
    public static PairCodeInfo parsePairCode(String raw) {
        if (raw == null) return null;
        String s = raw.trim();
        if (s.isEmpty()) return null;
        int q = s.indexOf('?');
        String query = q >= 0 ? s.substring(q + 1) : s;
        String url = "";
        String secret = "";
        String name = "";
        for (String part : query.split("&")) {
            int eq = part.indexOf('=');
            if (eq <= 0) continue;
            String k = part.substring(0, eq).trim().toLowerCase(Locale.US);
            String v = part.substring(eq + 1).trim();
            try { v = URLDecoder.decode(v, "UTF-8"); } catch (Exception ignored) {}
            if ("u".equals(k) || "url".equals(k)) url = cleanUrl(v);
            else if ("s".equals(k) || "secret".equals(k)) secret = v.trim();
            else if ("n".equals(k) || "name".equals(k)) name = v.trim();
        }
        if (url.isEmpty() || secret.isEmpty()) return null;
        return new PairCodeInfo(url, secret, name);
    }

    public static final class PingResult {
        public final boolean ok;
        public final String deviceName;
        public final long latencyMs;
        public final String message;
        public final boolean supportsProjectSync;

        public PingResult(boolean ok, String deviceName, long latencyMs, String message) {
            this(ok, deviceName, latencyMs, message, false);
        }

        public PingResult(boolean ok, String deviceName, long latencyMs, String message, boolean supportsProjectSync) {
            this.ok = ok;
            this.deviceName = deviceName;
            this.latencyMs = latencyMs;
            this.message = message;
            this.supportsProjectSync = supportsProjectSync;
        }
    }

    private static final class RawHttpResp {
        final int status;
        final Map<String, String> headers;
        final byte[] body;

        RawHttpResp(int status, Map<String, String> headers, byte[] body) {
            this.status = status;
            this.headers = headers;
            this.body = body;
        }
    }

    private final String baseUrl;
    private final String secret;
    private final String deviceName;

    public LanSyncProvider(SyncConfig cfg) {
        this.baseUrl = cleanUrl(cfg != null ? cfg.lanPeerUrl : "");
        this.secret = cfg != null && cfg.lanSyncSecret != null ? cfg.lanSyncSecret.trim() : "";
        this.deviceName = cfg != null && cfg.deviceName != null && !cfg.deviceName.isEmpty()
                ? cfg.deviceName : "Android";
    }

    public LanSyncProvider(String baseUrl, String secret, String deviceName) {
        this.baseUrl = cleanUrl(baseUrl);
        this.secret = secret != null ? secret.trim() : "";
        this.deviceName = deviceName != null && !deviceName.isEmpty() ? deviceName : "Android";
    }

    @Override
    public String id() {
        return "lan";
    }

    public boolean isConfigured() {
        return !baseUrl.isEmpty() && !secret.isEmpty();
    }

    public PingResult pingFast(int timeoutMs) {
        if (!isConfigured()) {
            return new PingResult(false, "", 0L, "LAN peer URL or pairing secret is not set");
        }
        long start = System.currentTimeMillis();
        try {
            RawHttpResp resp = sendLanRequest("GET", "/lan/ping", null, null, timeoutMs, timeoutMs, null);
            long elapsed = Math.max(1L, System.currentTimeMillis() - start);
            String body = new String(resp.body, StandardCharsets.UTF_8);
            if (resp.status == 401) {
                return new PingResult(false, "", elapsed, "LAN pairing secret rejected (401) — check secret on PC");
            }
            if (resp.status < 200 || resp.status >= 300) {
                return new PingResult(false, "", elapsed, "LAN server returned HTTP " + resp.status);
            }
            JSONObject obj = new JSONObject(body);
            String peer = obj.optString("deviceName", "Laptop");
            boolean projOk = obj.optBoolean("supportsProjectSync", false);
            return new PingResult(true, peer, elapsed,
                    "Connected to " + peer + " over Wi-Fi LAN (" + elapsed + " ms"
                            + (projOk ? ", chats + projects" : ", chats") + ")",
                    projOk);
        } catch (Exception e) {
            return new PingResult(false, "", System.currentTimeMillis() - start,
                    "LAN unreachable: " + (e.getMessage() != null ? e.getMessage() : e.getClass().getSimpleName()));
        }
    }

    @Override
    public TestResult testConnection() {
        PingResult pr = pingFast(3000);
        return new TestResult(pr.ok, pr.message);
    }

    @Override
    public SyncManifest fetchRemoteManifest() throws IOException {
        RawHttpResp resp = sendLanRequest("GET", "/lan/manifest", null, null, 4000, 30000, null);
        String body = new String(resp.body, StandardCharsets.UTF_8);
        if (resp.status < 200 || resp.status >= 300) {
            throw new IOException("LAN manifest fetch failed (" + resp.status + "): " + body);
        }
        return SyncManifest.fromJsonString(body);
    }

    @Override
    public byte[] downloadFile(String key, SyncManifest.Entry entry) throws IOException {
        return downloadFile(key, entry, null);
    }

    public byte[] downloadFile(String key, SyncManifest.Entry entry, SyncHttp.TransferListener listener) throws IOException {
        try {
            JSONObject reqBody = new JSONObject();
            reqBody.put("key", key);
            Map<String, String> headers = new LinkedHashMap<>();
            headers.put("Content-Type", "application/json; charset=utf-8");
            headers.put("Accept-Encoding", "gzip");
            RawHttpResp resp = sendLanRequest(
                    "POST", "/lan/download", headers,
                    reqBody.toString().getBytes(StandardCharsets.UTF_8),
                    4000, 60000, listener);
            if (resp.status < 200 || resp.status >= 300) {
                String err = new String(resp.body, StandardCharsets.UTF_8);
                throw new IOException("LAN download failed (" + resp.status + ") for " + key + ": " + err);
            }
            String ce = resp.headers.get("content-encoding");
            if ("gzip".equalsIgnoreCase(ce)) {
                return gunzip(resp.body);
            }
            return resp.body;
        } catch (IOException io) {
            throw io;
        } catch (Exception e) {
            throw new IOException("LAN download error: " + e.getMessage(), e);
        }
    }

    /** Optional on-the-fly delta download directly from PC for large .db chats over LAN. */
    public byte[] tryDownloadDelta(String key, int fromStep, String fromHash) {
        try {
            JSONObject reqBody = new JSONObject();
            reqBody.put("key", key);
            reqBody.put("fromStep", fromStep);
            reqBody.put("fromHash", fromHash != null ? fromHash : "");
            Map<String, String> headers = new LinkedHashMap<>();
            headers.put("Content-Type", "application/json; charset=utf-8");
            RawHttpResp resp = sendLanRequest(
                    "POST", "/lan/delta-download", headers,
                    reqBody.toString().getBytes(StandardCharsets.UTF_8),
                    3000, 20000, null);
            if (resp.status != 200 || resp.body.length == 0) return null;
            return resp.body;
        } catch (Exception ignored) {
            return null;
        }
    }

    @Override
    public void applyBatch(
            SyncManifest newManifest,
            Map<String, byte[]> uploads,
            List<String> deletes,
            String summaryMessage,
            ProgressCallback progress
    ) throws IOException {
        RichProgressCallback rich = (progress instanceof RichProgressCallback) ? (RichProgressCallback) progress : null;
        int total = (uploads != null ? uploads.size() : 0) + (deletes != null ? deletes.size() : 0);
        int cur = 0;

        if (uploads != null) {
            for (Map.Entry<String, byte[]> e : uploads.entrySet()) {
                cur++;
                String key = e.getKey();
                byte[] raw = e.getValue();
                if (raw == null) continue;
                SyncManifest.Entry me = (newManifest != null && newManifest.entries != null)
                        ? newManifest.entries.get(key) : null;
                long mtime = (me != null && me.mtimeMs > 0) ? me.mtimeMs : System.currentTimeMillis();

                boolean isDelta = SyncPathRules.isChatDeltaKey(key);
                byte[] wire = raw;
                String enc = "";
                if (!isDelta && raw.length >= GZIP_MIN_BYTES) {
                    byte[] gz = tryGzip(raw);
                    if (gz != null && gz.length < (raw.length * 9) / 10) {
                        wire = gz;
                        enc = "gzip";
                    }
                }
                if (rich != null) {
                    rich.onFileProgress("LAN upload " + key, cur, total, "push", key, 0L, wire.length, 0);
                } else if (progress != null) {
                    progress.onProgress("LAN upload " + key, cur, total);
                }
                uploadSingle(key, wire, enc, mtime);
                if (rich != null) {
                    rich.onFileProgress("LAN uploaded " + key, cur, total, "push", key, wire.length, wire.length, 100);
                }
            }
        }

        if (deletes != null) {
            for (String delKey : deletes) {
                cur++;
                if (SyncPathRules.isChatDeltaKey(delKey)) continue;
                if (progress != null) progress.onProgress("LAN delete " + delKey, cur, total);
                deleteSingle(delKey);
            }
        }
    }

    private void uploadSingle(String key, byte[] wire, String encoding, long mtimeMs) throws IOException {
        Map<String, String> headers = new LinkedHashMap<>();
        headers.put("Content-Type", "application/octet-stream");
        headers.put("X-Agy-Key", URLEncoder.encode(key, "UTF-8").replace("+", "%20"));
        headers.put("X-Agy-Mtime", String.valueOf(mtimeMs));
        headers.put("X-Agy-Device-Name", deviceName);
        if (encoding != null && !encoding.isEmpty()) {
            headers.put("X-Agy-Encoding", encoding);
        }
        RawHttpResp resp = sendLanRequest("POST", "/lan/upload", headers, wire, 4000, 60000, null);
        if (resp.status < 200 || resp.status >= 300) {
            String err = new String(resp.body, StandardCharsets.UTF_8);
            throw new IOException("LAN upload failed (" + resp.status + ") for " + key + ": " + err);
        }
    }

    private void deleteSingle(String key) throws IOException {
        try {
            JSONObject obj = new JSONObject();
            obj.put("key", key);
            Map<String, String> headers = new LinkedHashMap<>();
            headers.put("Content-Type", "application/json; charset=utf-8");
            RawHttpResp resp = sendLanRequest(
                    "POST", "/lan/delete", headers,
                    obj.toString().getBytes(StandardCharsets.UTF_8),
                    4000, 15000, null);
            if (resp.status < 200 || resp.status >= 300) {
                String err = new String(resp.body, StandardCharsets.UTF_8);
                throw new IOException("LAN delete failed (" + resp.status + "): " + err);
            }
        } catch (IOException io) {
            throw io;
        } catch (Exception e) {
            throw new IOException("LAN delete error: " + e.getMessage(), e);
        }
    }

    // ---- Direct LAN Project File Sync (30-80 MB/s, zero GitHub timeouts) ----

    public JSONObject syncSingleProjectOverLan(
            final SyncConfig cfg,
            final SyncConfig.ProjectMapping project,
            final File projectDir,
            final LocalSyncScanner scanner,
            final SyncManifest.ProjectState projectState,
            final String direction,
            final boolean dryRun,
            final SyncProvider.ProgressCallback progress,
            final AtomicBoolean cancelFlag
    ) {
        final JSONObject result = new JSONObject();
        try {
            if (cancelFlag != null && cancelFlag.get()) throw new IOException("Sync cancelled by user");
            result.put("name", project.name);
            result.put("repo", project.githubRepo);
            result.put("branch", project.githubBranch);
            result.put("viaLan", true);

            String currentLocalDir = projectDir != null ? projectDir.getAbsolutePath() : "";
            boolean dirChanged = projectState.lastLocalDir != null && !projectState.lastLocalDir.isEmpty()
                    && !projectState.lastLocalDir.equals(currentLocalDir);
            boolean dirEmpty = (projectDir == null || !projectDir.isDirectory()
                    || projectDir.listFiles() == null || projectDir.listFiles().length == 0);
            if (dirChanged || (dirEmpty && !projectState.baseEntries.isEmpty())) {
                projectState.baseEntries.clear();
                projectState.statCache.clear();
                projectState.lastCommitSha = "";
            }

            // 1. Fetch PC's live project manifest over LAN
            String encName = URLEncoder.encode(project.name, "UTF-8").replace("+", "%20");
            RawHttpResp mfResp = sendLanRequest("GET", "/lan/project/manifest?name=" + encName,
                    null, null, 4000, 30000, null);
            if (mfResp.status == 404) {
                result.put("ok", false);
                result.put("lanFallback", true);
                result.put("error", "Project '" + project.name + "' not found on PC LAN peer");
                result.put("message", project.name + ": not on PC LAN peer");
                return result;
            }
            if (mfResp.status < 200 || mfResp.status >= 300) {
                throw new IOException("LAN project manifest failed (" + mfResp.status + "): "
                        + new String(mfResp.body, StandardCharsets.UTF_8));
            }
            JSONObject mfJson = new JSONObject(new String(mfResp.body, StandardCharsets.UTF_8));
            final Map<String, SyncManifest.Entry> remoteEntries = new TreeMap<>();
            long remoteTimeMs = mfJson.optLong("updatedAt", System.currentTimeMillis());
            JSONObject entriesObj = mfJson.optJSONObject("entries");
            int effectiveMaxMb = cfg.effectiveMaxFileSizeMb(project);
            long maxBytes = Math.max(1L, (long) effectiveMaxMb) * 1024L * 1024L;
            List<String> effectiveIgnores = SyncPathRules.mergeGitIgnorePatterns(projectDir, cfg.ignorePatterns, project.customIgnores);
            if (entriesObj != null) {
                Iterator<String> keys = entriesObj.keys();
                while (keys.hasNext()) {
                    String k = keys.next();
                    if (!SyncPathRules.isValidSyncKey(k)) continue;
                    String rel = shortProjectKey(k, project.name);
                    if (rel.isEmpty() || SyncPathRules.isIgnoredFile(rel, effectiveIgnores)) continue;
                    SyncManifest.Entry e = SyncManifest.Entry.fromJson(k, entriesObj.optJSONObject(k));
                    if (e != null && !e.deleted && e.size <= maxBytes) {
                        remoteEntries.put(k, e);
                    }
                }
            }

            // 2. Scan local project with stat cache + CRLF/LF alignment
            Map<String, String> localLfShas = new HashMap<>();
            Set<String> protectedLocalKeys = new HashSet<>();
            final Map<String, SyncManifest.StatCacheEntry> nextStatCache = new ConcurrentHashMap<>();
            final Map<String, LocalSyncScanner.LocalItem> localItems = GitRepoSyncHelper.scanProjectWithGitSha1(
                    projectDir, project.name, cfg, effectiveIgnores, localLfShas, protectedLocalKeys,
                    projectState.statCache, nextStatCache, effectiveMaxMb);
            GitRepoSyncHelper.alignLineEndingShas(localItems, localLfShas, remoteEntries, projectState.baseEntries);
            Map<String, SyncManifest.Entry> localEntries = new TreeMap<>();
            for (Map.Entry<String, LocalSyncScanner.LocalItem> e : localItems.entrySet()) {
                localEntries.put(e.getKey(), e.getValue().entry);
            }

            if (localEntries.isEmpty() && !remoteEntries.isEmpty() && !projectState.baseEntries.isEmpty()) {
                projectState.baseEntries.clear();
                projectState.lastCommitSha = "";
            }

            SyncConfig filesOnlyCfg = new SyncConfig();
            filesOnlyCfg.syncChats = false;
            filesOnlyCfg.syncFiles = true;
            filesOnlyCfg.conflictPolicy = cfg.conflictPolicy;
            filesOnlyCfg.propagateDeletes = cfg.propagateDeletes;
            filesOnlyCfg.propagateChatDeletes = false;

            SyncPlanner.Plan plan = SyncPlanner.plan(
                    projectState.baseEntries, localEntries, remoteEntries, filesOnlyCfg,
                    direction, null, protectedLocalKeys);

            result.put("ok", true);
            result.put("dryRun", dryRun);
            result.put("plan", plan.toJson());
            if (dryRun) {
                result.put("message", project.name + " [LAN]: " + plan.summaryText() + " (" + plan.unchangedCount + " unchanged)");
                return result;
            }
            if (!plan.hasChanges()) {
                Map<String, SyncManifest.Entry> prevBaseCopy = new LinkedHashMap<>();
                for (Map.Entry<String, SyncManifest.Entry> e : projectState.baseEntries.entrySet()) {
                    prevBaseCopy.put(e.getKey(), e.getValue().copy());
                }
                projectState.lastSyncAt = System.currentTimeMillis();
                projectState.lastLocalDir = currentLocalDir;
                projectState.lastSummary = plan.deferredKeys.isEmpty()
                        ? ("Up to date via LAN (" + plan.unchangedCount + " files)")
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
            final SyncProvider.RichProgressCallback rich = (progress instanceof SyncProvider.RichProgressCallback)
                    ? (SyncProvider.RichProgressCallback) progress : null;
            final int totalOps = plan.toPull.size() + plan.toDeleteLocal.size() + plan.toPush.size() + plan.toDeleteRemote.size();
            final AtomicInteger stepCounter = new AtomicInteger(0);
            final long finalRemoteTimeMs = remoteTimeMs;

            // Pull from PC over LAN (small concurrent, large sequential)
            List<String> smallPulls = new ArrayList<>();
            List<String> largePulls = new ArrayList<>();
            for (String key : plan.toPull) {
                SyncManifest.Entry re = remoteEntries.get(key);
                if (re != null && re.size >= LARGE_FILE_BYTES) largePulls.add(key);
                else smallPulls.add(key);
            }
            if (!smallPulls.isEmpty()) {
                runLanProjectPool(smallPulls, cancelFlag, new LanKeyWorker() {
                    @Override
                    public void run(String key) throws Exception {
                        pullProjectFileOverLan(project, cfg, scanner, key, remoteEntries.get(key),
                                conflictMap.get(key), localItems.get(key), nextStatCache, finalRemoteTimeMs,
                                totalOps, stepCounter, progress, rich, cancelFlag);
                    }
                });
            }
            for (String key : largePulls) {
                pullProjectFileOverLan(project, cfg, scanner, key, remoteEntries.get(key),
                        conflictMap.get(key), localItems.get(key), nextStatCache, finalRemoteTimeMs,
                        totalOps, stepCounter, progress, rich, cancelFlag);
            }

            // Local deletes
            for (String key : plan.toDeleteLocal) {
                if (cancelFlag != null && cancelFlag.get()) throw new IOException("Sync cancelled by user");
                int cur = stepCounter.incrementAndGet();
                if (progress != null) progress.onProgress("[LAN " + project.name + "] Removing " + shortProjectKey(key, project.name), cur, totalOps);
                scanner.trashLocalItem(key, cfg);
                nextBase.remove(key);
                nextStatCache.remove(key);
            }

            // Push to PC over LAN (small concurrent, large sequential)
            List<String> smallPushes = new ArrayList<>();
            List<String> largePushes = new ArrayList<>();
            for (String key : plan.toPush) {
                LocalSyncScanner.LocalItem li = localItems.get(key);
                if (li == null) continue;
                if (li.entry.size >= LARGE_FILE_BYTES) largePushes.add(key);
                else smallPushes.add(key);
            }
            if (!smallPushes.isEmpty()) {
                runLanProjectPool(smallPushes, cancelFlag, new LanKeyWorker() {
                    @Override
                    public void run(String key) throws Exception {
                        pushProjectFileOverLan(project, localItems.get(key), nextBase,
                                totalOps, stepCounter, progress, rich, cancelFlag);
                    }
                });
            }
            for (String key : largePushes) {
                pushProjectFileOverLan(project, localItems.get(key), nextBase,
                        totalOps, stepCounter, progress, rich, cancelFlag);
            }

            // Remote deletes on PC over LAN
            for (String delKey : plan.toDeleteRemote) {
                if (cancelFlag != null && cancelFlag.get()) throw new IOException("Sync cancelled by user");
                int cur = stepCounter.incrementAndGet();
                if (progress != null) progress.onProgress("[LAN " + project.name + "] Deleting on PC " + shortProjectKey(delKey, project.name), cur, totalOps);
                deleteProjectFileOverLan(project.name, delKey);
                nextBase.remove(delKey);
            }

            String sumTxt = plan.summaryText() + " via LAN";
            projectState.lastSyncAt = System.currentTimeMillis();
            projectState.lastLocalDir = currentLocalDir;
            // Clear lastCommitSha after LAN edits so a future GitHub sync compares actual Git blob SHAs cleanly
            projectState.lastCommitSha = "";
            projectState.lastSummary = sumTxt;
            projectState.lastError = "";
            projectState.baseEntries.clear();
            projectState.baseEntries.putAll(nextBase);
            projectState.statCache.clear();
            projectState.statCache.putAll(nextStatCache);
            result.put("message", project.name + ": " + sumTxt);
        } catch (Exception e) {
            String err = (cancelFlag != null && cancelFlag.get())
                    ? "Sync cancelled by user"
                    : (e.getMessage() != null ? e.getMessage() : e.getClass().getSimpleName());
            projectState.lastError = err;
            try {
                result.put("ok", false);
                result.put("error", err);
                result.put("cancelled", cancelFlag != null && cancelFlag.get());
                result.put("message", project.name + " [LAN] failed: " + err);
            } catch (Exception ignored) {
            }
        }
        return result;
    }

    private interface LanKeyWorker {
        void run(String key) throws Exception;
    }

    private void runLanProjectPool(List<String> keys, final AtomicBoolean cancelFlag, final LanKeyWorker worker) throws Exception {
        int threads = Math.min(SMALL_CONCURRENCY, keys.size());
        if (threads <= 1) {
            for (String k : keys) worker.run(k);
            return;
        }
        ExecutorService pool = Executors.newFixedThreadPool(threads);
        try {
            List<Future<Void>> futures = new ArrayList<>();
            for (final String key : keys) {
                futures.add(pool.submit(new Callable<Void>() {
                    @Override
                    public Void call() throws Exception {
                        if (cancelFlag != null && cancelFlag.get()) throw new IOException("Sync cancelled by user");
                        worker.run(key);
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

    private void pullProjectFileOverLan(
            final SyncConfig.ProjectMapping project, final SyncConfig cfg, final LocalSyncScanner scanner,
            final String key, final SyncManifest.Entry remoteEntry,
            final SyncPlanner.Conflict conflict, final LocalSyncScanner.LocalItem localBefore,
            final Map<String, SyncManifest.StatCacheEntry> nextStatCache, final long remoteTimeMs,
            final int totalOps, final AtomicInteger stepCounter,
            final SyncProvider.ProgressCallback progress, final SyncProvider.RichProgressCallback rich,
            final AtomicBoolean cancelFlag
    ) throws Exception {
        if (cancelFlag != null && cancelFlag.get()) throw new IOException("Sync cancelled by user");
        final int curStep = stepCounter.incrementAndGet();
        final String rel = shortProjectKey(key, project.name);
        final long estSize = remoteEntry != null ? remoteEntry.size : 0L;
        if (rich != null) {
            rich.onFileProgress("[LAN " + project.name + "] Pulling " + rel, curStep, totalOps,
                    "pull", project.name + "/" + rel, 0L, estSize, 0);
        } else if (progress != null) {
            progress.onProgress("[LAN " + project.name + "] Pulling " + rel, curStep, totalOps);
        }
        JSONObject reqBody = new JSONObject();
        reqBody.put("project", project.name);
        reqBody.put("key", key);
        Map<String, String> headers = new LinkedHashMap<>();
        headers.put("Content-Type", "application/json; charset=utf-8");
        headers.put("Accept-Encoding", "gzip");
        RawHttpResp resp = sendLanRequest(
                "POST", "/lan/project/download", headers,
                reqBody.toString().getBytes(StandardCharsets.UTF_8),
                4000, 120000,
                rich == null ? null : new SyncHttp.TransferListener() {
                    @Override
                    public void onBytes(long loaded, long total) {
                        long denom = total > 0 ? total : (estSize > 0 ? estSize : loaded);
                        int pct = denom > 0 ? (int) Math.min(100L, (loaded * 100L) / denom) : 0;
                        rich.onFileProgress("[LAN " + project.name + "] Pulling " + rel, curStep, totalOps,
                                "pull", project.name + "/" + rel, loaded, denom, pct);
                    }
                });
        if (resp.status < 200 || resp.status >= 300) {
            throw new IOException("LAN project download failed (" + resp.status + ") for " + rel);
        }
        byte[] bytes = "gzip".equalsIgnoreCase(resp.headers.get("content-encoding")) ? gunzip(resp.body) : resp.body;
        if (conflict != null && localBefore != null) {
            scanner.saveConflictBackup(key, localBefore.readBytes(), "keep_both".equals(conflict.resolution), cfg.deviceName, cfg);
        }
        long writeTime = (remoteEntry != null && remoteEntry.mtimeMs > 0) ? remoteEntry.mtimeMs : remoteTimeMs;
        scanner.writePulledItem(key, bytes, writeTime, cfg);
        String pulledSha = GitRepoSyncHelper.gitBlobSha1(bytes);
        nextStatCache.put(key, new SyncManifest.StatCacheEntry(bytes.length, writeTime, pulledSha, pulledSha));
        if (rich != null) {
            rich.onFileProgress("[LAN " + project.name + "] Pulled " + rel, curStep, totalOps,
                    "pull", project.name + "/" + rel, bytes.length, bytes.length, 100);
            rich.onLog("↓ [LAN " + project.name + "] Pulled " + rel + " (" + SyncHttp.formatBytes(bytes.length) + ") [" + curStep + "/" + totalOps + "]");
        }
    }

    private void pushProjectFileOverLan(
            final SyncConfig.ProjectMapping project, final LocalSyncScanner.LocalItem item,
            final Map<String, SyncManifest.Entry> nextBase,
            final int totalOps, final AtomicInteger stepCounter,
            final SyncProvider.ProgressCallback progress, final SyncProvider.RichProgressCallback rich,
            final AtomicBoolean cancelFlag
    ) throws Exception {
        if (cancelFlag != null && cancelFlag.get()) throw new IOException("Sync cancelled by user");
        final int curStep = stepCounter.incrementAndGet();
        final String key = item.entry.key;
        final String rel = shortProjectKey(key, project.name);
        final byte[] raw = item.readBytes();
        byte[] wire = raw;
        String enc = "";
        String lowerRel = rel.toLowerCase(Locale.US);
        boolean alreadyCompressed = lowerRel.endsWith(".zip") || lowerRel.endsWith(".gz") || lowerRel.endsWith(".jar")
                || lowerRel.endsWith(".apk") || lowerRel.endsWith(".png") || lowerRel.endsWith(".jpg");
        if (!alreadyCompressed && raw.length >= GZIP_MIN_BYTES) {
            byte[] gz = tryGzip(raw);
            if (gz != null && gz.length < (raw.length * 9) / 10) {
                wire = gz;
                enc = "gzip";
            }
        }
        if (rich != null) {
            rich.onFileProgress("[LAN " + project.name + "] Uploading " + rel, curStep, totalOps,
                    "upload", project.name + "/" + rel, 0L, wire.length, 0);
        } else if (progress != null) {
            progress.onProgress("[LAN " + project.name + "] Uploading " + rel, curStep, totalOps);
        }
        Map<String, String> headers = new LinkedHashMap<>();
        headers.put("Content-Type", "application/octet-stream");
        headers.put("X-Agy-Project", URLEncoder.encode(project.name, "UTF-8").replace("+", "%20"));
        headers.put("X-Agy-Key", URLEncoder.encode(key, "UTF-8").replace("+", "%20"));
        headers.put("X-Agy-Mtime", String.valueOf(item.entry.mtimeMs > 0 ? item.entry.mtimeMs : System.currentTimeMillis()));
        headers.put("X-Agy-Device-Name", deviceName);
        if (!enc.isEmpty()) headers.put("X-Agy-Encoding", enc);
        RawHttpResp resp = sendLanRequest("POST", "/lan/project/upload", headers, wire, 4000, 120000, null);
        if (resp.status < 200 || resp.status >= 300) {
            throw new IOException("LAN project upload failed (" + resp.status + ") for " + rel + ": "
                    + new String(resp.body, StandardCharsets.UTF_8));
        }
        SyncManifest.Entry updated = item.entry.copy();
        updated.sha256 = GitRepoSyncHelper.gitBlobSha1(raw);
        nextBase.put(key, updated);
        if (rich != null) {
            rich.onFileProgress("[LAN " + project.name + "] Uploaded " + rel, curStep, totalOps,
                    "upload", project.name + "/" + rel, raw.length, raw.length, 100);
            rich.onLog("↑ [LAN " + project.name + "] Uploaded " + rel + " (" + SyncHttp.formatBytes(raw.length) + ") [" + curStep + "/" + totalOps + "]");
        }
    }

    private void deleteProjectFileOverLan(String projectName, String key) throws IOException {
        try {
            JSONObject obj = new JSONObject();
            obj.put("project", projectName);
            obj.put("key", key);
            Map<String, String> headers = new LinkedHashMap<>();
            headers.put("Content-Type", "application/json; charset=utf-8");
            RawHttpResp resp = sendLanRequest("POST", "/lan/project/delete", headers,
                    obj.toString().getBytes(StandardCharsets.UTF_8), 4000, 15000, null);
            if (resp.status < 200 || resp.status >= 300) {
                throw new IOException("LAN project delete failed (" + resp.status + ")");
            }
        } catch (IOException io) {
            throw io;
        } catch (Exception e) {
            throw new IOException("LAN project delete error: " + e.getMessage(), e);
        }
    }

    private static String shortProjectKey(String key, String projectName) {
        String prefix = SyncPathRules.FILES_PREFIX + projectName + "/";
        return key != null && key.startsWith(prefix) ? key.substring(prefix.length()) : (key != null ? key : "");
    }

    /**
     * Broadcasts a UDP discovery ping on local Wi-Fi to automatically find the PC's
     * LAN Fast-Sync URL (zero secrets transmitted).
     */
    public static JSONObject discoverLanPeers(int timeoutMs) {
        JSONObject out = new JSONObject();
        Map<String, JSONObject> peers = new LinkedHashMap<>();
        DatagramSocket sock = null;
        try {
            sock = new DatagramSocket();
            sock.setBroadcast(true);
            sock.setSoTimeout(Math.max(300, Math.min(3000, timeoutMs)));
            byte[] req = LAN_DISCOVER_MAGIC.getBytes(StandardCharsets.UTF_8);
            DatagramPacket pkt = new DatagramPacket(
                    req, req.length, InetAddress.getByName("255.255.255.255"), LAN_DISCOVERY_PORT);
            sock.send(pkt);

            long deadline = System.currentTimeMillis() + Math.max(400, timeoutMs);
            byte[] buf = new byte[4096];
            while (System.currentTimeMillis() < deadline) {
                int remain = (int) Math.max(100, deadline - System.currentTimeMillis());
                sock.setSoTimeout(remain);
                DatagramPacket resp = new DatagramPacket(buf, buf.length);
                try {
                    sock.receive(resp);
                    String txt = new String(resp.getData(), 0, resp.getLength(), StandardCharsets.UTF_8);
                    JSONObject obj = new JSONObject(txt);
                    if (!obj.optBoolean("ok", false)) continue;
                    String senderIp = resp.getAddress().getHostAddress();
                    int port = obj.optInt("port", 45171);
                    String primaryUrl = "http://" + senderIp + ":" + port;
                    JSONObject peer = new JSONObject();
                    peer.put("url", primaryUrl);
                    peer.put("deviceName", obj.optString("deviceName", "Laptop"));
                    peer.put("platform", obj.optString("platform", "windows"));
                    peer.put("port", port);
                    peers.put(primaryUrl, peer);
                } catch (SocketTimeoutException ste) {
                    break;
                }
            }
            JSONArray arr = new JSONArray();
            for (JSONObject p : peers.values()) arr.put(p);
            out.put("ok", true);
            out.put("peers", arr);
            out.put("message", arr.length() > 0
                    ? ("Found " + arr.length() + " laptop(s) on local Wi-Fi")
                    : "No Antigravity PC LAN sync server found on Wi-Fi (enable LAN Fast-Sync on your PC first)");
        } catch (Exception e) {
            try {
                out.put("ok", false);
                out.put("peers", new JSONArray());
                out.put("error", "LAN discovery failed: " + e.getMessage());
            } catch (Exception ignored) {
            }
        } finally {
            if (sock != null) {
                try { sock.close(); } catch (Exception ignored) {}
            }
        }
        return out;
    }

    /** Only permits private LAN / loopback addresses so pairing tokens never leave the local network. */
    private static boolean isPrivateLanAddress(InetAddress addr) {
        if (addr == null) return false;
        return addr.isLoopbackAddress() || addr.isSiteLocalAddress() || addr.isLinkLocalAddress();
    }

    private RawHttpResp sendLanRequest(
            String method,
            String path,
            Map<String, String> extraHeaders,
            byte[] reqBody,
            int connectMs,
            int readMs,
            SyncHttp.TransferListener downloadListener
    ) throws IOException {
        URL u = new URL(baseUrl + path);
        String host = u.getHost();
        int port = u.getPort() > 0 ? u.getPort() : ("https".equalsIgnoreCase(u.getProtocol()) ? 443 : 80);
        InetAddress resolved = InetAddress.getByName(host);
        if (!isPrivateLanAddress(resolved)) {
            throw new IOException("LAN Fast-Sync only allows local Wi-Fi / private IP addresses (refused " + host + ")");
        }

        Socket sock = new Socket();
        ACTIVE_SOCKETS.add(sock);
        try {
            sock.connect(new InetSocketAddress(resolved, port), connectMs);
            sock.setSoTimeout(readMs);
            sock.setTcpNoDelay(true);

            StringBuilder head = new StringBuilder();
            head.append(method).append(' ').append(u.getFile()).append(" HTTP/1.1\r\n");
            head.append("Host: ").append(host).append(':').append(port).append("\r\n");
            head.append("Connection: close\r\n");
            head.append("X-Agy-Lan-Token: ").append(secret).append("\r\n");
            head.append("User-Agent: Antigravity-Android-LAN/1.0\r\n");
            if (extraHeaders != null) {
                for (Map.Entry<String, String> h : extraHeaders.entrySet()) {
                    head.append(h.getKey()).append(": ").append(h.getValue()).append("\r\n");
                }
            }
            if (reqBody != null) {
                head.append("Content-Length: ").append(reqBody.length).append("\r\n");
            }
            head.append("\r\n");

            OutputStream os = sock.getOutputStream();
            os.write(head.toString().getBytes(StandardCharsets.US_ASCII));
            if (reqBody != null && reqBody.length > 0) {
                os.write(reqBody);
            }
            os.flush();

            BufferedInputStream in = new BufferedInputStream(sock.getInputStream(), 32 * 1024);
            String statusLine = readAsciiLine(in);
            if (statusLine == null || !statusLine.startsWith("HTTP/")) {
                throw new IOException("Invalid HTTP response from LAN peer");
            }
            String[] statusParts = statusLine.split(" ");
            int statusCode = statusParts.length >= 2 ? Integer.parseInt(statusParts[1]) : 500;

            Map<String, String> respHeaders = new HashMap<>();
            String line;
            while ((line = readAsciiLine(in)) != null && !line.isEmpty()) {
                int colon = line.indexOf(':');
                if (colon > 0) {
                    respHeaders.put(line.substring(0, colon).trim().toLowerCase(Locale.US),
                            line.substring(colon + 1).trim());
                }
            }

            byte[] bodyBytes;
            if (statusCode == 204 || statusCode == 304) {
                bodyBytes = new byte[0];
            } else if ("chunked".equalsIgnoreCase(respHeaders.get("transfer-encoding"))) {
                bodyBytes = readChunkedBody(in, downloadListener);
            } else {
                long contentLen = -1L;
                String clStr = respHeaders.get("content-length");
                if (clStr != null) {
                    try { contentLen = Long.parseLong(clStr.trim()); } catch (Exception ignored) {}
                }
                bodyBytes = readFixedOrEofBody(in, contentLen, downloadListener);
            }
            return new RawHttpResp(statusCode, respHeaders, bodyBytes);
        } finally {
            ACTIVE_SOCKETS.remove(sock);
            try { sock.close(); } catch (Exception ignored) {}
        }
    }

    private static String readAsciiLine(InputStream in) throws IOException {
        ByteArrayOutputStream baos = new ByteArrayOutputStream(128);
        int b;
        while ((b = in.read()) != -1) {
            if (b == '\n') break;
            if (b != '\r') baos.write(b);
        }
        if (b == -1 && baos.size() == 0) return null;
        return baos.toString("ISO-8859-1");
    }

    private static byte[] readFixedOrEofBody(InputStream in, long expectedLen, SyncHttp.TransferListener listener) throws IOException {
        ByteArrayOutputStream baos = new ByteArrayOutputStream(expectedLen > 0 && expectedLen < 8_000_000 ? (int) expectedLen : 16384);
        byte[] buf = new byte[32 * 1024];
        long loaded = 0L;
        long lastEmit = 0L;
        while (expectedLen < 0 || loaded < expectedLen) {
            int maxRead = expectedLen > 0 ? (int) Math.min(buf.length, expectedLen - loaded) : buf.length;
            int n = in.read(buf, 0, maxRead);
            if (n < 0) break;
            baos.write(buf, 0, n);
            loaded += n;
            if (listener != null) {
                long now = System.currentTimeMillis();
                if (now - lastEmit >= 120) {
                    lastEmit = now;
                    listener.onBytes(loaded, expectedLen > 0 ? expectedLen : loaded);
                }
            }
        }
        if (listener != null) listener.onBytes(loaded, expectedLen > 0 ? expectedLen : loaded);
        return baos.toByteArray();
    }

    private static byte[] readChunkedBody(InputStream in, SyncHttp.TransferListener listener) throws IOException {
        ByteArrayOutputStream baos = new ByteArrayOutputStream(16384);
        long loaded = 0L;
        while (true) {
            String sizeLine = readAsciiLine(in);
            if (sizeLine == null) break;
            int semi = sizeLine.indexOf(';');
            if (semi >= 0) sizeLine = sizeLine.substring(0, semi);
            int chunkLen = Integer.parseInt(sizeLine.trim(), 16);
            if (chunkLen <= 0) {
                readAsciiLine(in);
                break;
            }
            byte[] buf = new byte[Math.min(chunkLen, 32 * 1024)];
            int rem = chunkLen;
            while (rem > 0) {
                int n = in.read(buf, 0, Math.min(buf.length, rem));
                if (n < 0) throw new IOException("Unexpected EOF in chunked LAN response");
                baos.write(buf, 0, n);
                rem -= n;
                loaded += n;
            }
            readAsciiLine(in); // trailing CRLF
            if (listener != null) listener.onBytes(loaded, loaded);
        }
        return baos.toByteArray();
    }

    private static String cleanUrl(String url) {
        if (url == null) return "";
        String s = url.trim();
        while (s.endsWith("/")) s = s.substring(0, s.length() - 1);
        return s;
    }

    private static byte[] tryGzip(byte[] raw) {
        try {
            ByteArrayOutputStream baos = new ByteArrayOutputStream(raw.length / 2);
            try (GZIPOutputStream gz = new GZIPOutputStream(baos)) {
                gz.write(raw);
            }
            return baos.toByteArray();
        } catch (Exception e) {
            return null;
        }
    }

    private static byte[] gunzip(byte[] gz) throws IOException {
        try (GZIPInputStream gis = new GZIPInputStream(new ByteArrayInputStream(gz))) {
            ByteArrayOutputStream baos = new ByteArrayOutputStream(gz.length * 2);
            byte[] buf = new byte[16 * 1024];
            int n;
            while ((n = gis.read(buf)) > 0) baos.write(buf, 0, n);
            return baos.toByteArray();
        }
    }
}
