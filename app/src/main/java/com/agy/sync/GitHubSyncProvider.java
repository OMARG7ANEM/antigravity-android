package com.agy.sync;

import android.util.Base64;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.zip.GZIPInputStream;
import java.util.zip.GZIPOutputStream;

/**
 * GitHub Repository sync provider over GitHub REST API v3 + Git Data API.
 * Uploads all changed chats/files + sync-manifest.json in a SINGLE atomic Git commit
 * and downloads blobs via Git Blob API (supports files up to 100 MB, private repos,
 * and automatic empty-repo initialization).
 */
public final class GitHubSyncProvider implements SyncProvider {

    private static final String API_BASE = "https://api.github.com";

    private final String owner;
    private final String repo;
    private final String branch;
    private final String basePath;
    private final String token;

    /** Cached repo path -> git blob sha from the latest recursive tree fetch. */
    private final Map<String, String> remoteTreeShas = new HashMap<>();
    private SyncManifest lastRemoteManifest = new SyncManifest();
    private String lastHeadSha = "";
    private boolean treeLoaded = false;
    private boolean usedFastPath = false;
    private volatile boolean authVerified = false;
    private volatile java.util.concurrent.atomic.AtomicBoolean cancelFlag = null;
    private static final int BATCH_MAX_FILES = 20;
    private static final long BATCH_MAX_BYTES = 4L * 1024L * 1024L;
    private static final int CHUNK_SIZE_BYTES = 512 * 1024;
    private static final int GZIP_MIN_BYTES = 32 * 1024;

    private static String chunkSuffix(int idx) {
        return String.format(java.util.Locale.US, ".agychunk.%03d", idx);
    }

    public GitHubSyncProvider(SyncConfig cfg) throws IOException {
        String rawRepo = cfg.githubRepo != null ? cfg.githubRepo.trim() : "";
        if (rawRepo.startsWith("https://github.com/")) {
            rawRepo = rawRepo.substring("https://github.com/".length());
        } else if (rawRepo.startsWith("http://github.com/")) {
            rawRepo = rawRepo.substring("http://github.com/".length());
        }
        if (rawRepo.endsWith(".git")) {
            rawRepo = rawRepo.substring(0, rawRepo.length() - 4);
        }
        while (rawRepo.startsWith("/")) rawRepo = rawRepo.substring(1);
        while (rawRepo.endsWith("/")) rawRepo = rawRepo.substring(0, rawRepo.length() - 1);

        String[] parts = rawRepo.split("/");
        if (parts.length < 2 || parts[0].isEmpty() || parts[1].isEmpty()) {
            throw new IOException("GitHub repository must be in 'owner/repo' format");
        }
        this.owner = parts[0];
        this.repo = parts[1];
        this.branch = (cfg.githubBranch == null || cfg.githubBranch.trim().isEmpty())
                ? "main" : cfg.githubBranch.trim();
        this.basePath = cfg.githubBasePath != null ? cfg.githubBasePath.trim() : "antigravity-sync";
        this.token = cfg.githubToken != null ? cfg.githubToken.trim() : "";
        if (this.token.isEmpty()) {
            throw new IOException("GitHub Personal Access Token (PAT) is required");
        }
    }

    @Override
    public String id() {
        return SyncConfig.PROVIDER_GITHUB;
    }

    public void setCancelFlag(java.util.concurrent.atomic.AtomicBoolean flag) {
        this.cancelFlag = flag;
    }

    public String getStoreCacheKey() {
        return "github:" + owner + "/" + repo + "@" + branch + "/" + basePath;
    }

    public String getLastHeadSha() {
        return lastHeadSha;
    }

    public SyncManifest getLastRemoteManifest() {
        return lastRemoteManifest;
    }

    public boolean didUseFastPath() {
        return usedFastPath;
    }

    private Map<String, String> authHeaders() {
        Map<String, String> h = new HashMap<>();
        h.put("Authorization", "Bearer " + token);
        h.put("Accept", "application/vnd.github+json");
        h.put("X-GitHub-Api-Version", "2022-11-28");
        return h;
    }

    private String repoUrl(String suffix) {
        return API_BASE + "/repos/" + SyncHttp.urlEncode(owner) + "/" + SyncHttp.urlEncode(repo) + suffix;
    }

    private String repoFilePath(String relPath) {
        if (basePath.isEmpty()) return relPath;
        return basePath + "/" + relPath;
    }

    @Override
    public TestResult testConnection() {
        try {
            SyncHttp.Response r = SyncHttp.request("GET", repoUrl(""), authHeaders(), null, null);
            if (!r.is2xx()) {
                return new TestResult(false, "GitHub API HTTP " + r.code + ": " + extractApiMessage(r.text()));
            }
            JSONObject obj = new JSONObject(r.text());
            JSONObject perms = obj.optJSONObject("permissions");
            if (perms != null && !perms.optBoolean("push", true)) {
                return new TestResult(false, "Token lacks write (push) permission to " + owner + "/" + repo);
            }
            boolean isPrivate = obj.optBoolean("private", false);
            return new TestResult(true, "Connected to " + owner + "/" + repo
                    + (isPrivate ? " (private)" : " (public)") + " on branch '" + branch + "'");
        } catch (Exception e) {
            return new TestResult(false, "GitHub connection failed: " + e.getMessage());
        }
    }

    private void ensureTreeLoaded() throws IOException {
        if (treeLoaded || lastHeadSha == null || lastHeadSha.isEmpty()) return;
        String treeSha = getCommitTreeSha(lastHeadSha);
        loadRecursiveTree(treeSha);
        treeLoaded = true;
    }

    @Override
    public SyncManifest fetchRemoteManifest() throws IOException {
        return fetchRemoteManifest("", null);
    }

    public SyncManifest fetchRemoteManifest(String cachedHeadSha, SyncManifest cachedManifest) throws IOException {
        remoteTreeShas.clear();
        treeLoaded = false;
        usedFastPath = false;
        String commitSha = getBranchHeadSha();
        lastHeadSha = commitSha != null ? commitSha : "";
        if (commitSha == null) {
            // Empty repository or branch doesn't exist yet
            lastRemoteManifest = new SyncManifest();
            return lastRemoteManifest;
        }
        if (cachedHeadSha != null && !cachedHeadSha.isEmpty()
                && commitSha.equals(cachedHeadSha) && cachedManifest != null) {
            lastRemoteManifest = cachedManifest;
            usedFastPath = true;
            return lastRemoteManifest;
        }
        ensureTreeLoaded();

        String manifestRepoPath = repoFilePath(SyncManifest.MANIFEST_FILENAME);
        String blobSha = remoteTreeShas.get(manifestRepoPath);
        if (blobSha == null) {
            lastRemoteManifest = new SyncManifest();
            return lastRemoteManifest;
        }
        byte[] manifestBytes = downloadBlobBySha(blobSha);
        lastRemoteManifest = SyncManifest.fromJsonString(new String(manifestBytes, StandardCharsets.UTF_8));
        return lastRemoteManifest;
    }

    private SyncHttp.Response ghRequest(String method, String url, byte[] body, String contentType,
                                        SyncHttp.TransferListener uploadListener,
                                        SyncHttp.TransferListener downloadListener) throws IOException {
        IOException lastEx = null;
        SyncHttp.Response lastResp = null;
        for (int attempt = 0; attempt <= 3; attempt++) {
            if (cancelFlag != null && cancelFlag.get()) {
                throw new IOException("Sync cancelled by user");
            }
            try {
                SyncHttp.Response r = SyncHttp.request(method, url, authHeaders(), body, contentType,
                        uploadListener, downloadListener);
                lastResp = r;
                if (r.is2xx()) {
                    authVerified = true;
                    return r;
                }
                boolean transient401 = (r.code == 401 && authVerified);
                boolean retryable = transient401 || r.code == 429 || r.code >= 500
                        || (r.code == 403 && r.text().toLowerCase(java.util.Locale.US).contains("rate limit"));
                if (!retryable || attempt == 3) return r;
                try {
                    Thread.sleep((transient401 ? 3500L : 2000L) * (attempt + 1));
                } catch (InterruptedException ie) {
                    Thread.currentThread().interrupt();
                    throw new IOException("Sync interrupted", ie);
                }
            } catch (IOException io) {
                if (cancelFlag != null && cancelFlag.get()) {
                    throw new IOException("Sync cancelled by user", io);
                }
                lastEx = io;
                if (attempt == 3) throw io;
                try {
                    Thread.sleep(2000L * (attempt + 1));
                } catch (InterruptedException ie) {
                    Thread.currentThread().interrupt();
                    throw new IOException("Sync interrupted", ie);
                }
            }
        }
        if (lastResp != null) return lastResp;
        throw lastEx != null ? lastEx : new IOException("GitHub request failed");
    }

    @Override
    public byte[] downloadFile(String key, SyncManifest.Entry entry) throws IOException {
        return downloadFile(key, entry, null);
    }

    private byte[] downloadSingleRepoPath(String repoPath, String label, SyncHttp.TransferListener listener) throws IOException {
        if (!treeLoaded && lastHeadSha != null && !lastHeadSha.isEmpty()) {
            ensureTreeLoaded();
        }
        String blobSha = remoteTreeShas.get(repoPath);
        if (blobSha != null) {
            return downloadBlobBySha(blobSha, listener);
        }
        String url = repoUrl("/contents/" + SyncHttp.encodePath(repoPath) + "?ref=" + SyncHttp.urlEncode(branch));
        SyncHttp.Response r = ghRequest("GET", url, null, null, null, listener);
        if (!r.is2xx()) {
            throw new IOException("GitHub download failed (" + r.code + ") for " + label + ": " + extractApiMessage(r.text()));
        }
        try {
            JSONObject obj = new JSONObject(r.text());
            String content = obj.optString("content", "");
            if (!content.isEmpty() && "base64".equalsIgnoreCase(obj.optString("encoding", ""))) {
                return Base64.decode(content.replace("\n", "").replace("\r", ""), Base64.DEFAULT);
            }
            String sha = obj.optString("sha", "");
            if (!sha.isEmpty()) {
                return downloadBlobBySha(sha, listener);
            }
            throw new IOException("No content returned for " + label);
        } catch (IOException io) {
            throw io;
        } catch (Exception e) {
            throw new IOException("Malformed GitHub response for " + label + ": " + e.getMessage(), e);
        }
    }

    public byte[] downloadFile(String key, SyncManifest.Entry entry, final SyncHttp.TransferListener listener) throws IOException {
        int numChunks = entry != null ? entry.chunks : 0;
        byte[] raw;
        if (numChunks > 1) {
            ByteArrayOutputStream assembled = new ByteArrayOutputStream(numChunks * CHUNK_SIZE_BYTES);
            boolean isGz = entry != null && "gzip".equalsIgnoreCase(entry.encoding);
            long declaredWire = entry != null ? entry.wireSize : 0L;
            // Report actual compressed wire transfer size instead of uncompressed DB size!
            final long estTotal = declaredWire > 0L
                    ? declaredWire
                    : (isGz
                        ? Math.max(1L, (long) (numChunks - 1) * CHUNK_SIZE_BYTES + (CHUNK_SIZE_BYTES / 2L))
                        : Math.max((long) numChunks * CHUNK_SIZE_BYTES, entry != null ? entry.size : 0L));
            final long[] completedBytes = new long[]{0L};
            for (int c = 0; c < numChunks; c++) {
                if (cancelFlag != null && cancelFlag.get()) {
                    throw new IOException("Sync cancelled by user");
                }
                String rp = repoFilePath(SyncManifest.PAYLOAD_PREFIX + key + chunkSuffix(c));
                byte[] part = downloadSingleRepoPath(rp, key + " [part " + (c + 1) + "/" + numChunks + "]",
                        listener == null ? null : new SyncHttp.TransferListener() {
                            @Override
                            public void onBytes(long loaded, long total) {
                                long approx = (long) (loaded * 0.74);
                                long curTotal = Math.max(estTotal, completedBytes[0] + approx);
                                long curLoaded = Math.min(curTotal, completedBytes[0] + approx);
                                listener.onBytes(curLoaded, curTotal);
                            }
                        });
                assembled.write(part);
                completedBytes[0] += part.length;
                if (listener != null) {
                    boolean isFinal = (c == numChunks - 1);
                    long curTotal = isFinal ? completedBytes[0] : Math.max(completedBytes[0], estTotal);
                    listener.onBytes(completedBytes[0], curTotal);
                }
            }
            raw = assembled.toByteArray();
        } else {
            String repoPath = repoFilePath(SyncManifest.PAYLOAD_PREFIX + key);
            raw = downloadSingleRepoPath(repoPath, key, listener);
        }
        if (entry != null && "gzip".equalsIgnoreCase(entry.encoding)
                && raw.length >= 2 && (raw[0] & 0xff) == 0x1f && (raw[1] & 0xff) == 0x8b) {
            return gunzipBytes(raw);
        }
        return raw;
    }

    @Override
    public void applyBatch(
            SyncManifest newManifest,
            Map<String, byte[]> uploads,
            List<String> deletes,
            String summaryMessage,
            ProgressCallback progress
    ) throws IOException {
        if (!treeLoaded && lastHeadSha != null && !lastHeadSha.isEmpty()) {
            ensureTreeLoaded();
        }
        String headSha = getBranchHeadSha();
        if (headSha == null) {
            headSha = bootstrapBranch();
        }
        String baseTreeSha = getCommitTreeSha(headSha);

        // Compress payloads > 32 KB transparently with gzip and sort priority/small files first
        java.util.List<PreparedUpload> prepared = new java.util.ArrayList<>();
        if (uploads != null) {
            for (Map.Entry<String, byte[]> up : uploads.entrySet()) {
                byte[] raw = up.getValue() != null ? up.getValue() : new byte[0];
                byte[] wire = raw;
                String enc = "";
                boolean alreadyGzip = raw.length >= 2 && (raw[0] & 0xff) == 0x1f && (raw[1] & 0xff) == 0x8b;
                if (raw.length >= GZIP_MIN_BYTES && !alreadyGzip) {
                    byte[] gz = tryGzipBytes(raw);
                    if (gz != null && gz.length < (raw.length * 9L) / 10L) {
                        wire = gz;
                        enc = "gzip";
                    }
                }
                SyncManifest.Entry me = newManifest.entries.get(up.getKey());
                int chunks = wire.length > CHUNK_SIZE_BYTES
                        ? ((wire.length + CHUNK_SIZE_BYTES - 1) / CHUNK_SIZE_BYTES) : 0;
                if (me != null) {
                    me.encoding = enc;
                    me.chunks = chunks > 1 ? chunks : 0;
                    me.wireSize = (!enc.isEmpty() || chunks > 1) ? wire.length : 0L;
                } else if (SyncPathRules.isChatDeltaKey(up.getKey())) {
                    String parentConvKey = SyncPathRules.convKeyFromDeltaKey(up.getKey());
                    SyncManifest.Entry parentEntry = !parentConvKey.isEmpty() ? newManifest.entries.get(parentConvKey) : null;
                    if (parentEntry != null && parentEntry.deltas != null) {
                        for (SyncManifest.ChatDeltaRef ref : parentEntry.deltas) {
                            if (ref != null && up.getKey().equals(ref.key)) {
                                ref.chunks = chunks > 1 ? chunks : 0;
                                break;
                            }
                        }
                    }
                }
                prepared.add(new PreparedUpload(up.getKey(), wire, enc, chunks));
            }
        }
        java.util.Collections.sort(prepared, new java.util.Comparator<PreparedUpload>() {
            @Override
            public int compare(PreparedUpload a, PreparedUpload b) {
                int pa = isPriorityKey(a.key) ? 0 : 1;
                int pb = isPriorityKey(b.key) ? 0 : 1;
                if (pa != pb) return pa - pb;
                return Integer.compare(a.wireBytes.length, b.wireBytes.length);
            }
        });

        // Split into resumable commit batches (max 25 files or 8 MB compressed per commit)
        java.util.List<java.util.List<PreparedUpload>> batches = new java.util.ArrayList<>();
        java.util.List<PreparedUpload> current = new java.util.ArrayList<>();
        long currentBytes = 0L;
        for (PreparedUpload up : prepared) {
            long sz = up.wireBytes.length;
            if (!current.isEmpty() && (current.size() >= BATCH_MAX_FILES || currentBytes + sz > BATCH_MAX_BYTES)) {
                batches.add(current);
                current = new java.util.ArrayList<>();
                currentBytes = 0L;
            }
            current.add(up);
            currentBytes += sz;
        }
        if (!current.isEmpty() || batches.isEmpty()) {
            batches.add(current);
        }

        SyncManifest progressive = new SyncManifest();
        progressive.updatedAt = newManifest.updatedAt;
        progressive.updatedByDeviceId = newManifest.updatedByDeviceId;
        progressive.updatedByDeviceName = newManifest.updatedByDeviceName;
        progressive.updatedByPlatform = newManifest.updatedByPlatform;
        if (lastRemoteManifest != null) {
            for (Map.Entry<String, SyncManifest.Entry> e : lastRemoteManifest.entries.entrySet()) {
                progressive.entries.put(e.getKey(), e.getValue().copy());
            }
        }

        int totalOps = prepared.size();
        int done = 0;
        final RichProgressCallback rich = (progress instanceof RichProgressCallback) ? (RichProgressCallback) progress : null;

        for (int bIdx = 0; bIdx < batches.size(); bIdx++) {
            java.util.List<PreparedUpload> batch = batches.get(bIdx);
            boolean isLast = (bIdx == batches.size() - 1);
            final String prefix = batches.size() > 1 ? ("[Batch " + (bIdx + 1) + "/" + batches.size() + "] ") : "";
            JSONArray treeItems = new JSONArray();

            for (final PreparedUpload up : batch) {
                final int fileIndex = done;
                final int wireLen = up.wireBytes.length;
                final String sizeTag = SyncHttp.formatBytes(wireLen) + ("gzip".equals(up.encoding) ? " gz" : "");
                SyncManifest.Entry prevEntry = lastRemoteManifest != null ? lastRemoteManifest.entries.get(up.key) : null;
                int prevChunks = prevEntry != null ? prevEntry.chunks : 0;

                if (up.chunks > 1) {
                    for (int c = 0; c < up.chunks; c++) {
                        final int start = c * CHUNK_SIZE_BYTES;
                        final int end = Math.min(start + CHUNK_SIZE_BYTES, wireLen);
                        final int chunkLen = end - start;
                        final String partLabel = up.key + " [part " + (c + 1) + "/" + up.chunks + "]";
                        byte[] chunkBytes = new byte[chunkLen];
                        System.arraycopy(up.wireBytes, start, chunkBytes, 0, chunkLen);

                        if (rich != null) {
                            int basePct = (int) ((start * 100L) / wireLen);
                            rich.onFileProgress(prefix + "Uploading " + partLabel, fileIndex, totalOps,
                                    "upload", partLabel, start, wireLen, basePct);
                        } else if (progress != null) {
                            progress.onProgress(prefix + "Uploading " + partLabel, fileIndex, totalOps);
                        }

                        String chunkSha = createBlob(chunkBytes, rich == null ? null : new SyncHttp.TransferListener() {
                            @Override
                            public void onBytes(long sent, long jsonTotal) {
                                double frac = jsonTotal > 0 ? Math.min(1.0, (double) sent / (double) jsonTotal) : 0.0;
                                long loaded = Math.min((long) wireLen, start + (long) (frac * chunkLen));
                                int pct = (int) Math.min(100L, (loaded * 100L) / wireLen);
                                rich.onFileProgress(prefix + "Uploading " + partLabel, fileIndex, totalOps,
                                        "upload", partLabel, loaded, wireLen, pct);
                            }
                        });
                        JSONObject item = new JSONObject();
                        try {
                            item.put("path", repoFilePath(SyncManifest.PAYLOAD_PREFIX + up.key + chunkSuffix(c)));
                            item.put("mode", "100644");
                            item.put("type", "blob");
                            item.put("sha", chunkSha);
                        } catch (Exception ignored) {
                        }
                        treeItems.put(item);
                    }
                    String oldSingle = repoFilePath(SyncManifest.PAYLOAD_PREFIX + up.key);
                    if (remoteTreeShas.containsKey(oldSingle)) {
                        addTreeDelete(treeItems, oldSingle);
                    }
                    for (int oc = up.chunks; oc < prevChunks; oc++) {
                        String oldCp = repoFilePath(SyncManifest.PAYLOAD_PREFIX + up.key + chunkSuffix(oc));
                        if (remoteTreeShas.containsKey(oldCp)) addTreeDelete(treeItems, oldCp);
                    }
                } else {
                    if (rich != null) {
                        rich.onFileProgress(prefix + "Uploading " + up.key, fileIndex, totalOps,
                                "upload", up.key, 0L, wireLen, 0);
                    } else if (progress != null) {
                        progress.onProgress(prefix + "Uploading " + up.key, fileIndex, totalOps);
                    }
                    String blobSha = createBlob(up.wireBytes, rich == null ? null : new SyncHttp.TransferListener() {
                        @Override
                        public void onBytes(long sent, long jsonTotal) {
                            int pct = jsonTotal > 0 ? (int) Math.min(100L, (sent * 100L) / jsonTotal) : 0;
                            long mapped = (pct * (long) wireLen) / 100L;
                            rich.onFileProgress(prefix + "Uploading " + up.key, fileIndex, totalOps,
                                    "upload", up.key, mapped, wireLen, pct);
                        }
                    });
                    JSONObject item = new JSONObject();
                    try {
                        item.put("path", repoFilePath(SyncManifest.PAYLOAD_PREFIX + up.key));
                        item.put("mode", "100644");
                        item.put("type", "blob");
                        item.put("sha", blobSha);
                    } catch (Exception ignored) {
                    }
                    treeItems.put(item);
                    for (int oc = 0; oc < prevChunks; oc++) {
                        String oldCp = repoFilePath(SyncManifest.PAYLOAD_PREFIX + up.key + chunkSuffix(oc));
                        if (remoteTreeShas.containsKey(oldCp)) addTreeDelete(treeItems, oldCp);
                    }
                }
                done++;
                if (rich != null) {
                    rich.onFileProgress(prefix + "Uploaded " + up.key, done, totalOps,
                            "upload", up.key, wireLen, wireLen, 100);
                    String chunkNote = up.chunks > 1 ? (", " + up.chunks + " parts") : "";
                    rich.onLog("↑ Uploaded " + up.key + " (" + sizeTag + chunkNote + ") [" + done + "/" + totalOps + "]");
                }
                SyncManifest.Entry me = newManifest.entries.get(up.key);
                if (me != null) {
                    progressive.entries.put(up.key, me.copy());
                } else if (SyncPathRules.isChatDeltaKey(up.key)) {
                    String parentConvKey = SyncPathRules.convKeyFromDeltaKey(up.key);
                    SyncManifest.Entry parentEntry = !parentConvKey.isEmpty() ? newManifest.entries.get(parentConvKey) : null;
                    if (parentEntry != null) {
                        progressive.entries.put(parentConvKey, parentEntry.copy());
                    }
                }
            }

            if (isLast && deletes != null) {
                for (String delKey : deletes) {
                    String repoPath = repoFilePath(SyncManifest.PAYLOAD_PREFIX + delKey);
                    if (remoteTreeShas.isEmpty() || remoteTreeShas.containsKey(repoPath)) {
                        addTreeDelete(treeItems, repoPath);
                    }
                    SyncManifest.Entry prevDel = lastRemoteManifest != null ? lastRemoteManifest.entries.get(delKey) : null;
                    int prevDelChunks = prevDel != null ? prevDel.chunks : 0;
                    if (prevDelChunks <= 1 && SyncPathRules.isChatDeltaKey(delKey) && lastRemoteManifest != null) {
                        String parentConvKey = SyncPathRules.convKeyFromDeltaKey(delKey);
                        SyncManifest.Entry parentPrev = !parentConvKey.isEmpty() ? lastRemoteManifest.entries.get(parentConvKey) : null;
                        if (parentPrev != null && parentPrev.deltas != null) {
                            for (SyncManifest.ChatDeltaRef ref : parentPrev.deltas) {
                                if (ref != null && delKey.equals(ref.key) && ref.chunks > 1) {
                                    prevDelChunks = ref.chunks;
                                    break;
                                }
                            }
                        }
                    }
                    for (int oc = 0; oc < prevDelChunks; oc++) {
                        String oldCp = repoFilePath(SyncManifest.PAYLOAD_PREFIX + delKey + chunkSuffix(oc));
                        if (remoteTreeShas.isEmpty() || remoteTreeShas.containsKey(oldCp)) {
                            addTreeDelete(treeItems, oldCp);
                        }
                    }
                }
                progressive.entries.clear();
                for (Map.Entry<String, SyncManifest.Entry> e : newManifest.entries.entrySet()) {
                    progressive.entries.put(e.getKey(), e.getValue().copy());
                }
            }

            if (progress != null) {
                progress.onProgress(prefix + "Committing batch (" + batch.size() + " files)...", done, totalOps);
            }
            byte[] manifestBytes = progressive.toJsonString().getBytes(StandardCharsets.UTF_8);
            String manifestBlobSha = createBlob(manifestBytes, null);
            JSONObject manifestItem = new JSONObject();
            try {
                manifestItem.put("path", repoFilePath(SyncManifest.MANIFEST_FILENAME));
                manifestItem.put("mode", "100644");
                manifestItem.put("type", "blob");
                manifestItem.put("sha", manifestBlobSha);
            } catch (Exception ignored) {
            }
            treeItems.put(manifestItem);

            JSONObject treeReq = new JSONObject();
            try {
                treeReq.put("base_tree", baseTreeSha);
                treeReq.put("tree", treeItems);
            } catch (Exception ignored) {
            }
            SyncHttp.Response treeResp = ghRequest(
                    "POST", repoUrl("/git/trees"),
                    treeReq.toString().getBytes(StandardCharsets.UTF_8), "application/json", null, null);
            if (!treeResp.is2xx()) {
                throw new IOException("GitHub create tree failed (" + treeResp.code + "): " + extractApiMessage(treeResp.text()));
            }
            String newTreeSha = parseSha(treeResp.text(), "tree");

            JSONObject commitReq = new JSONObject();
            try {
                String baseMsg = summaryMessage != null && !summaryMessage.isEmpty()
                        ? summaryMessage : "sync(android): update chats and files";
                commitReq.put("message", batches.size() > 1 ? (baseMsg + " (" + (bIdx + 1) + "/" + batches.size() + ")") : baseMsg);
                commitReq.put("tree", newTreeSha);
                JSONArray parents = new JSONArray();
                parents.put(headSha);
                commitReq.put("parents", parents);
            } catch (Exception ignored) {
            }
            SyncHttp.Response commitResp = ghRequest(
                    "POST", repoUrl("/git/commits"),
                    commitReq.toString().getBytes(StandardCharsets.UTF_8), "application/json", null, null);
            if (!commitResp.is2xx()) {
                throw new IOException("GitHub create commit failed (" + commitResp.code + "): " + extractApiMessage(commitResp.text()));
            }
            String newCommitSha = parseSha(commitResp.text(), "commit");

            JSONObject refReq = new JSONObject();
            try {
                refReq.put("sha", newCommitSha);
                refReq.put("force", false);
            } catch (Exception ignored) {
            }
            SyncHttp.Response refResp = ghRequest(
                    "PATCH", repoUrl("/git/refs/heads/" + SyncHttp.encodePath(branch)),
                    refReq.toString().getBytes(StandardCharsets.UTF_8), "application/json", null, null);
            if (!refResp.is2xx()) {
                throw new IOException("GitHub ref update failed (" + refResp.code
                        + " — remote may have changed concurrently; re-run sync): " + extractApiMessage(refResp.text()));
            }
            headSha = newCommitSha;
            baseTreeSha = newTreeSha;
            lastHeadSha = headSha;
            if (rich != null && batches.size() > 1) {
                rich.onLog("✓ Saved batch " + (bIdx + 1) + "/" + batches.size() + " to GitHub (" + done + "/" + totalOps + " files)");
            }
        }
        lastHeadSha = headSha;
        lastRemoteManifest = newManifest;
    }

    private String getBranchHeadSha() throws IOException {
        SyncHttp.Response r = ghRequest("GET", repoUrl("/git/ref/heads/" + SyncHttp.encodePath(branch)), null, null, null, null);
        if (r.code == 404 || r.code == 409) {
            return null;
        }
        if (!r.is2xx()) {
            throw new IOException("GitHub ref lookup failed (" + r.code + "): " + extractApiMessage(r.text()));
        }
        try {
            JSONObject obj = new JSONObject(r.text());
            JSONObject refObj = obj.optJSONObject("object");
            return refObj != null ? refObj.optString("sha", null) : null;
        } catch (Exception e) {
            throw new IOException("Invalid GitHub ref payload", e);
        }
    }

    private String bootstrapBranch() throws IOException {
        // Check if repo has a default branch already; if so branch off it, else create initial commit via Contents API.
        SyncHttp.Response repoInfo = SyncHttp.request("GET", repoUrl(""), authHeaders(), null, null);
        if (repoInfo.is2xx()) {
            try {
                JSONObject obj = new JSONObject(repoInfo.text());
                String defaultBranch = obj.optString("default_branch", "main");
                if (!defaultBranch.equals(branch)) {
                    SyncHttp.Response defRef = SyncHttp.request(
                            "GET", repoUrl("/git/ref/heads/" + SyncHttp.encodePath(defaultBranch)),
                            authHeaders(), null, null);
                    if (defRef.is2xx()) {
                        String defSha = new JSONObject(defRef.text()).getJSONObject("object").getString("sha");
                        JSONObject createRef = new JSONObject();
                        createRef.put("ref", "refs/heads/" + branch);
                        createRef.put("sha", defSha);
                        SyncHttp.Response cr = SyncHttp.request(
                                "POST", repoUrl("/git/refs"), authHeaders(),
                                createRef.toString().getBytes(StandardCharsets.UTF_8), "application/json");
                        if (cr.is2xx()) return defSha;
                    }
                }
            } catch (Exception ignored) {
            }
        }

        // Empty repository: bootstrap via PUT /contents/.antigravity-sync-init
        String initPath = repoFilePath(".antigravity-sync");
        JSONObject putBody = new JSONObject();
        try {
            putBody.put("message", "Initialize Antigravity Sync repository");
            putBody.put("content", Base64.encodeToString(
                    "Antigravity Sync store\n".getBytes(StandardCharsets.UTF_8), Base64.NO_WRAP));
            putBody.put("branch", branch);
        } catch (Exception ignored) {
        }
        SyncHttp.Response initResp = SyncHttp.request(
                "PUT", repoUrl("/contents/" + SyncHttp.encodePath(initPath)), authHeaders(),
                putBody.toString().getBytes(StandardCharsets.UTF_8), "application/json");
        if (!initResp.is2xx()) {
            throw new IOException("Failed initializing empty GitHub repo (" + initResp.code + "): "
                    + extractApiMessage(initResp.text()));
        }
        String head = getBranchHeadSha();
        if (head == null) {
            throw new IOException("Repository initialized, but branch '" + branch + "' ref could not be resolved");
        }
        return head;
    }

    private String getCommitTreeSha(String commitSha) throws IOException {
        SyncHttp.Response r = SyncHttp.request(
                "GET", repoUrl("/git/commits/" + commitSha), authHeaders(), null, null);
        if (!r.is2xx()) {
            throw new IOException("GitHub commit fetch failed (" + r.code + "): " + extractApiMessage(r.text()));
        }
        try {
            JSONObject obj = new JSONObject(r.text());
            return obj.getJSONObject("tree").getString("sha");
        } catch (Exception e) {
            throw new IOException("Malformed GitHub commit response", e);
        }
    }

    private void loadRecursiveTree(String treeSha) throws IOException {
        SyncHttp.Response r = SyncHttp.request(
                "GET", repoUrl("/git/trees/" + treeSha + "?recursive=1"), authHeaders(), null, null);
        if (!r.is2xx()) {
            throw new IOException("GitHub tree fetch failed (" + r.code + "): " + extractApiMessage(r.text()));
        }
        try {
            JSONObject obj = new JSONObject(r.text());
            JSONArray tree = obj.optJSONArray("tree");
            if (tree == null) return;
            for (int i = 0; i < tree.length(); i++) {
                JSONObject item = tree.optJSONObject(i);
                if (item == null) continue;
                if ("blob".equals(item.optString("type"))) {
                    String p = item.optString("path", "");
                    String sha = item.optString("sha", "");
                    if (!p.isEmpty() && !sha.isEmpty()) {
                        remoteTreeShas.put(p, sha);
                    }
                }
            }
        } catch (Exception e) {
            throw new IOException("Malformed GitHub tree response", e);
        }
    }

    private byte[] downloadBlobBySha(String sha) throws IOException {
        return downloadBlobBySha(sha, null);
    }

    private byte[] downloadBlobBySha(String sha, SyncHttp.TransferListener listener) throws IOException {
        SyncHttp.Response r = ghRequest("GET", repoUrl("/git/blobs/" + sha), null, null, null, listener);
        if (!r.is2xx()) {
            throw new IOException("GitHub blob fetch failed (" + r.code + "): " + extractApiMessage(r.text()));
        }
        try {
            JSONObject obj = new JSONObject(r.text());
            String content = obj.optString("content", "");
            return Base64.decode(content.replace("\n", "").replace("\r", ""), Base64.DEFAULT);
        } catch (Exception e) {
            throw new IOException("Malformed GitHub blob payload", e);
        }
    }

    private String createBlob(byte[] bytes, SyncHttp.TransferListener uploadListener) throws IOException {
        JSONObject req = new JSONObject();
        try {
            req.put("content", Base64.encodeToString(bytes, Base64.NO_WRAP));
            req.put("encoding", "base64");
        } catch (Exception ignored) {
        }
        SyncHttp.Response r = ghRequest(
                "POST", repoUrl("/git/blobs"),
                req.toString().getBytes(StandardCharsets.UTF_8), "application/json", uploadListener, null);
        if (!r.is2xx()) {
            throw new IOException("GitHub blob upload failed (" + r.code + "): " + extractApiMessage(r.text()));
        }
        return parseSha(r.text(), "blob");
    }

    private static String parseSha(String json, String label) throws IOException {
        try {
            String sha = new JSONObject(json).optString("sha", "");
            if (sha.isEmpty()) throw new IOException("Missing sha in GitHub " + label + " response");
            return sha;
        } catch (IOException io) {
            throw io;
        } catch (Exception e) {
            throw new IOException("Invalid JSON in GitHub " + label + " response", e);
        }
    }

    private static void addTreeDelete(JSONArray treeItems, String repoPath) {
        JSONObject item = new JSONObject();
        try {
            item.put("path", repoPath);
            item.put("mode", "100644");
            item.put("type", "blob");
            item.put("sha", JSONObject.NULL);
        } catch (Exception ignored) {
        }
        treeItems.put(item);
    }

    private static final class PreparedUpload {
        final String key;
        final byte[] wireBytes;
        final String encoding;
        final int chunks;

        PreparedUpload(String key, byte[] wireBytes, String encoding, int chunks) {
            this.key = key;
            this.wireBytes = wireBytes;
            this.encoding = encoding;
            this.chunks = chunks;
        }
    }

    public List<String> listOrphanDeltaKeys(SyncManifest manifest) {
        Set<String> referenced = new HashSet<>();
        if (manifest != null && manifest.entries != null) {
            for (SyncManifest.Entry e : manifest.entries.values()) {
                if (e != null && !e.deleted && e.deltas != null) {
                    for (SyncManifest.ChatDeltaRef d : e.deltas) {
                        if (d != null && d.key != null && !d.key.isEmpty()) referenced.add(d.key);
                    }
                }
            }
        }
        String prefix = repoFilePath(SyncManifest.PAYLOAD_PREFIX + SyncPathRules.CHAT_DELTAS_PREFIX);
        String payloadPrefix = repoFilePath(SyncManifest.PAYLOAD_PREFIX);
        List<String> orphans = new ArrayList<>();
        for (String rPath : remoteTreeShas.keySet()) {
            if (!rPath.startsWith(prefix)) continue;
            String relKey = rPath.substring(payloadPrefix.length());
            String baseKey = relKey.replaceFirst("\\.agychunk\\.\\d{3}$", "");
            if (!referenced.contains(baseKey)) {
                orphans.add(relKey);
            }
        }
        return orphans;
    }

    private static boolean isPriorityKey(String key) {
        return SyncPathRules.SUMMARIES_KEY.equals(key)
                || SyncPathRules.PROJECT_REGISTRY_KEY.equals(key)
                || "chats/agyhub_summaries_proto.pb".equals(key)
                || (key != null && key.startsWith(SyncPathRules.CHAT_DELTAS_PREFIX));
    }

    private static byte[] tryGzipBytes(byte[] raw) {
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

    private static byte[] gunzipBytes(byte[] gzBytes) throws IOException {
        try (GZIPInputStream gis = new GZIPInputStream(new ByteArrayInputStream(gzBytes))) {
            ByteArrayOutputStream baos = new ByteArrayOutputStream(gzBytes.length * 2);
            byte[] buf = new byte[16 * 1024];
            int n;
            while ((n = gis.read(buf)) > 0) baos.write(buf, 0, n);
            return baos.toByteArray();
        }
    }

    private static String extractApiMessage(String body) {
        if (body == null || body.isEmpty()) return "";
        try {
            JSONObject obj = new JSONObject(body);
            String msg = obj.optString("message", "");
            return msg.isEmpty() ? body.substring(0, Math.min(body.length(), 180)) : msg;
        } catch (Exception e) {
            return body.substring(0, Math.min(body.length(), 180));
        }
    }
}
