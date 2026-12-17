package com.agy.sync;

import com.agy.util.IoUtil;
import com.agy.util.PathSafety;
import com.agy.util.Sha256;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.IOException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * In-App Backups & Trash Restore Manager + Storage & Repo Health Dashboard +
 * 1-Click Remote Delta Compaction (Android mirror of sync-desktop/lib/maintenance.js).
 */
public final class SyncMaintenance {

    private static final int MAX_LISTED_BACKUPS = 200;

    private SyncMaintenance() {
    }

    private static final class FileEntry {
        final File file;
        final String rel;
        final long size;
        final long mtimeMs;

        FileEntry(File file, String rel, long size, long mtimeMs) {
            this.file = file;
            this.rel = rel;
            this.size = size;
            this.mtimeMs = mtimeMs;
        }
    }

    private static void walkFiles(File dir, String relPrefix, List<FileEntry> out) {
        if (dir == null || !dir.isDirectory()) return;
        File[] children = dir.listFiles();
        if (children == null) return;
        for (File c : children) {
            String rel = relPrefix.isEmpty() ? c.getName() : (relPrefix + "/" + c.getName());
            if (c.isDirectory()) {
                walkFiles(c, rel, out);
            } else if (c.isFile()) {
                out.add(new FileEntry(c, rel, c.length(), c.lastModified()));
            }
        }
    }

    private static void pruneEmptyParents(File startDir, File stopRoot) {
        File cur = startDir;
        try {
            while (cur != null && !cur.equals(stopRoot) && PathSafety.isInside(stopRoot, cur)) {
                String[] kids = cur.list();
                if (kids != null && kids.length > 0) break;
                if (!cur.delete()) break;
                cur = cur.getParentFile();
            }
        } catch (IOException ignored) {
        }
    }

    private static void deleteRecursive(File f) {
        if (f == null || !f.exists()) return;
        if (f.isDirectory()) {
            File[] kids = f.listFiles();
            if (kids != null) {
                for (File k : kids) deleteRecursive(k);
            }
        }
        IoUtil.deleteQuietly(f);
    }

    public static JSONObject listBackups(File syncWorkDir, File appDataDir) {
        JSONObject out = new JSONObject();
        try {
            List<JSONObject> items = new ArrayList<>();
            long totalBytes = 0L;

            String[][] roots = new String[][] {
                    { "conflict", "conflicts" },
                    { "trash", ".sync-trash" }
            };
            for (String[] pair : roots) {
                String kind = pair[0];
                File baseDir = new File(syncWorkDir, pair[1]);
                if (!baseDir.isDirectory()) continue;
                List<FileEntry> found = new ArrayList<>();
                walkFiles(baseDir, "", found);
                for (FileEntry fe : found) {
                    totalBytes += fe.size;
                    int slash = fe.rel.indexOf('/');
                    if (slash <= 0 || slash >= fe.rel.length() - 1) continue;
                    String ts = fe.rel.substring(0, slash);
                    String key = fe.rel.substring(slash + 1);
                    if (!SyncPathRules.isValidSyncKey(key)) continue;
                    boolean isChat = key.startsWith(SyncPathRules.CHATS_PREFIX);
                    String title = key;
                    if (SyncPathRules.isConversationDbKey(key) || SyncPathRules.isConversationPbKey(key)) {
                        String cid = SyncPathRules.conversationIdFromKey(key);
                        String t = appDataDir != null ? SqliteSyncHelper.getConversationTitle(appDataDir, cid) : "";
                        title = (t != null && !t.isEmpty()) ? t : cid;
                    } else {
                        int ls = key.lastIndexOf('/');
                        title = ls >= 0 ? key.substring(ls + 1) : key;
                    }
                    JSONObject item = new JSONObject();
                    item.put("id", kind + "/" + fe.rel);
                    item.put("kind", kind);
                    item.put("timestamp", ts);
                    item.put("key", key);
                    item.put("title", title);
                    item.put("size", fe.size);
                    item.put("mtimeMs", fe.mtimeMs);
                    item.put("isChat", isChat);
                    items.add(item);
                }
            }

            Collections.sort(items, new Comparator<JSONObject>() {
                @Override
                public int compare(JSONObject a, JSONObject b) {
                    int cmp = Long.compare(b.optLong("mtimeMs", 0L), a.optLong("mtimeMs", 0L));
                    if (cmp != 0) return cmp;
                    return b.optString("id", "").compareTo(a.optString("id", ""));
                }
            });

            JSONArray arr = new JSONArray();
            int limit = Math.min(items.size(), MAX_LISTED_BACKUPS);
            for (int i = 0; i < limit; i++) arr.put(items.get(i));

            out.put("ok", true);
            out.put("totalCount", items.size());
            out.put("totalBytes", totalBytes);
            out.put("items", arr);
        } catch (Exception e) {
            try {
                out.put("ok", false);
                out.put("error", e.getMessage());
            } catch (Exception ignored) {
            }
        }
        return out;
    }

    private static final class ResolvedBackup {
        final String kind;
        final File rootDir;
        final File fullFile;
        final String key;

        ResolvedBackup(String kind, File rootDir, File fullFile, String key) {
            this.kind = kind;
            this.rootDir = rootDir;
            this.fullFile = fullFile;
            this.key = key;
        }
    }

    private static ResolvedBackup resolveBackupId(File syncWorkDir, String id) throws IOException {
        if (id == null || id.trim().isEmpty()) {
            throw new IOException("Backup ID is required");
        }
        String clean = id.replace('\\', '/').trim();
        String kind;
        String folder;
        String rest;
        if (clean.startsWith("conflict/")) {
            kind = "conflict";
            folder = "conflicts";
            rest = clean.substring("conflict/".length());
        } else if (clean.startsWith("trash/")) {
            kind = "trash";
            folder = ".sync-trash";
            rest = clean.substring("trash/".length());
        } else {
            throw new IOException("Invalid backup ID namespace");
        }
        int slash = rest.indexOf('/');
        if (slash <= 0 || slash >= rest.length() - 1) {
            throw new IOException("Malformed backup ID");
        }
        String ts = rest.substring(0, slash);
        String key = rest.substring(slash + 1);
        if (!SyncPathRules.isValidSyncKey(key)) {
            throw new IOException("Invalid sync key in backup ID");
        }
        File rootDir = new File(syncWorkDir, folder);
        File fullFile = new File(new File(rootDir, ts), key);
        if (!PathSafety.isInside(rootDir, fullFile)) {
            throw new IOException("Backup path escaped backup directory");
        }
        return new ResolvedBackup(kind, rootDir, fullFile, key);
    }

    public static JSONObject restoreBackup(File syncWorkDir, File appDataDir, SyncConfig cfg,
                                           LocalSyncScanner scanner, String id, File tempDir) {
        JSONObject out = new JSONObject();
        try {
            ResolvedBackup info = resolveBackupId(syncWorkDir, id);
            if (!info.fullFile.isFile()) {
                throw new IOException("Backup file no longer exists");
            }
            byte[] bytes = SqliteSyncHelper.readAllBytes(info.fullFile);

            // Preserve currently existing file on disk before overwriting
            try {
                File existingTarget = scanner.resolveLocalTarget(info.key, cfg);
                if (existingTarget != null && existingTarget.isFile()) {
                    byte[] prev = SyncPathRules.isConversationDbKey(info.key)
                            ? SqliteSyncHelper.readStandaloneDbBytes(existingTarget, tempDir)
                            : SqliteSyncHelper.readAllBytes(existingTarget);
                    scanner.saveConflictBackup(info.key, prev, false, "before-restore", cfg);
                }
            } catch (Exception ignored) {
            }

            scanner.writePulledItem(info.key, bytes, System.currentTimeMillis(), cfg);
            boolean isChat = info.key.startsWith(SyncPathRules.CHATS_PREFIX);
            if (SyncPathRules.isConversationDbKey(info.key)) {
                String cid = SyncPathRules.conversationIdFromKey(info.key);
                SqliteSyncHelper.ConversationDigest dig = SqliteSyncHelper.computeConversationDigest(bytes, tempDir);
                if (dig != null && appDataDir != null) {
                    SqliteSyncHelper.updateConversationSummaryStepCount(appDataDir, cid, dig.stepCount, true);
                }
                SqliteSyncHelper.deleteConversationRowIndex(syncWorkDir, cid);
            }
            out.put("ok", true);
            out.put("key", info.key);
            out.put("chatsChanged", isChat);
            out.put("message", "Restored " + info.key + " (" + SyncHttp.formatBytes(bytes.length) + ") — previous copy saved in conflicts/");
        } catch (Exception e) {
            try {
                out.put("ok", false);
                out.put("error", e.getMessage());
            } catch (Exception ignored) {
            }
        }
        return out;
    }

    public static JSONObject deleteBackup(File syncWorkDir, String id) {
        JSONObject out = new JSONObject();
        try {
            ResolvedBackup info = resolveBackupId(syncWorkDir, id);
            if (info.fullFile.exists()) {
                IoUtil.deleteQuietly(info.fullFile);
                pruneEmptyParents(info.fullFile.getParentFile(), info.rootDir);
            }
            out.put("ok", true);
            out.put("message", "Deleted backup " + info.key);
        } catch (Exception e) {
            try {
                out.put("ok", false);
                out.put("error", e.getMessage());
            } catch (Exception ignored) {
            }
        }
        return out;
    }

    public static JSONObject clearBackups(File syncWorkDir, String kind) {
        JSONObject out = new JSONObject();
        try {
            String k = (kind == null || kind.trim().isEmpty()) ? "all" : kind.trim().toLowerCase();
            List<File> dirs = new ArrayList<>();
            if ("conflict".equals(k) || "conflicts".equals(k) || "all".equals(k)) {
                dirs.add(new File(syncWorkDir, "conflicts"));
            }
            if ("trash".equals(k) || "all".equals(k)) {
                dirs.add(new File(syncWorkDir, ".sync-trash"));
            }
            int removedFiles = 0;
            long freedBytes = 0L;
            for (File d : dirs) {
                if (!d.exists()) continue;
                List<FileEntry> found = new ArrayList<>();
                walkFiles(d, "", found);
                for (FileEntry fe : found) {
                    removedFiles++;
                    freedBytes += fe.size;
                }
                deleteRecursive(d);
            }
            out.put("ok", true);
            out.put("removedFiles", removedFiles);
            out.put("freedBytes", freedBytes);
            out.put("message", removedFiles > 0
                    ? ("Cleared " + removedFiles + " backup file(s), freeing " + SyncHttp.formatBytes(freedBytes))
                    : "No backups to clear");
        } catch (Exception e) {
            try {
                out.put("ok", false);
                out.put("error", e.getMessage());
            } catch (Exception ignored) {
            }
        }
        return out;
    }

    public static JSONObject getHealthReport(File syncWorkDir, File appDataDir, SyncConfig cfg,
                                             SyncManifest.LocalState state) {
        JSONObject out = new JSONObject();
        try {
            Set<String> excludedSet = new HashSet<>();
            if (cfg != null && cfg.excludedChatIds != null) excludedSet.addAll(cfg.excludedChatIds);
            long maxBytes = Math.max(1L, cfg != null ? cfg.maxFileSizeMb : 25L) * 1024L * 1024L;

            Map<String, JSONObject> chatMap = new LinkedHashMap<>();
            int totalDeltaCount = 0;
            long totalDeltaBytes = 0L;

            if (state != null && state.baseEntries != null) {
                for (Map.Entry<String, SyncManifest.Entry> e : state.baseEntries.entrySet()) {
                    String key = e.getKey();
                    SyncManifest.Entry entry = e.getValue();
                    if (entry == null || entry.deleted) continue;
                    if (!SyncPathRules.isConversationDbKey(key) && !SyncPathRules.isConversationPbKey(key)) continue;
                    String convId = SyncPathRules.conversationIdFromKey(key);
                    int dCount = entry.deltas != null ? entry.deltas.size() : 0;
                    long dBytes = 0L;
                    if (entry.deltas != null) {
                        for (SyncManifest.ChatDeltaRef dr : entry.deltas) {
                            if (dr != null) dBytes += dr.size;
                        }
                    }
                    totalDeltaCount += dCount;
                    totalDeltaBytes += dBytes;
                    String title = appDataDir != null ? SqliteSyncHelper.getConversationTitle(appDataDir, convId) : "";
                    if (title == null || title.isEmpty()) title = convId;
                    boolean isPb = key.endsWith(".pb");

                    JSONObject c = new JSONObject();
                    c.put("convId", convId);
                    c.put("key", key);
                    c.put("title", title);
                    c.put("format", isPb ? "pb" : "db");
                    c.put("size", entry.size);
                    c.put("stepCount", entry.stepCount);
                    c.put("deltaCount", dCount);
                    c.put("deltaBytes", dBytes);
                    c.put("lastModifiedMs", entry.mtimeMs);
                    c.put("excluded", excludedSet.contains(convId) || (cfg != null && cfg.skipLegacyPbChats && isPb));
                    c.put("oversized", false);
                    c.put("tracked", true);
                    chatMap.put(convId, c);
                }
            }

            File convDir = appDataDir != null ? new File(appDataDir, "conversations") : null;
            if (convDir != null && convDir.isDirectory()) {
                File[] files = convDir.listFiles();
                if (files != null) {
                    for (File f : files) {
                        if (!f.isFile()) continue;
                        String name = f.getName();
                        if (!name.endsWith(".db") && !name.endsWith(".pb")) continue;
                        String key = "chats/conversations/" + name;
                        String convId = SyncPathRules.conversationIdFromKey(key);
                        long mtime = f.lastModified();
                        if (name.endsWith(".db")) {
                            File wal = new File(convDir, name + "-wal");
                            if (wal.isFile() && wal.lastModified() > mtime) mtime = wal.lastModified();
                        }
                        long effectiveMax = name.endsWith(".db") ? Math.max(maxBytes, 150L * 1024L * 1024L) : maxBytes;
                        JSONObject existing = chatMap.get(convId);
                        if (existing != null) {
                            existing.put("size", f.length());
                            existing.put("lastModifiedMs", Math.max(existing.optLong("lastModifiedMs", 0L), mtime));
                            existing.put("oversized", f.length() > effectiveMax);
                        } else {
                            String title = SqliteSyncHelper.getConversationTitle(appDataDir, convId);
                            if (title == null || title.isEmpty()) title = convId;
                            boolean isPb = name.endsWith(".pb");
                            JSONObject c = new JSONObject();
                            c.put("convId", convId);
                            c.put("key", key);
                            c.put("title", title);
                            c.put("format", isPb ? "pb" : "db");
                            c.put("size", f.length());
                            c.put("stepCount", 0);
                            c.put("deltaCount", 0);
                            c.put("deltaBytes", 0L);
                            c.put("lastModifiedMs", mtime);
                            c.put("excluded", excludedSet.contains(convId) || (cfg != null && cfg.skipLegacyPbChats && isPb));
                            c.put("oversized", f.length() > effectiveMax);
                            c.put("tracked", false);
                            chatMap.put(convId, c);
                        }
                    }
                }
            }

            List<JSONObject> chats = new ArrayList<>(chatMap.values());
            Collections.sort(chats, new Comparator<JSONObject>() {
                @Override
                public int compare(JSONObject a, JSONObject b) {
                    int d = Integer.compare(b.optInt("deltaCount", 0), a.optInt("deltaCount", 0));
                    if (d != 0) return d;
                    int m = Long.compare(b.optLong("lastModifiedMs", 0L), a.optLong("lastModifiedMs", 0L));
                    if (m != 0) return m;
                    return Long.compare(b.optLong("size", 0L), a.optLong("size", 0L));
                }
            });

            int dbCount = 0;
            int pbCount = 0;
            int excludedCount = 0;
            long totalChatBytes = 0L;
            JSONArray chatsArr = new JSONArray();
            for (JSONObject c : chats) {
                if ("db".equals(c.optString("format"))) dbCount++;
                else pbCount++;
                totalChatBytes += c.optLong("size", 0L);
                if (c.optBoolean("excluded", false)) excludedCount++;
                chatsArr.put(c);
            }

            JSONObject backups = listBackups(syncWorkDir, appDataDir);
            JSONArray reposArr = new JSONArray();
            if (state != null && state.projectStates != null) {
                for (Map.Entry<String, SyncManifest.ProjectState> pe : state.projectStates.entrySet()) {
                    JSONObject s = pe.getValue().toSummaryJson();
                    s.put("name", pe.getKey());
                    reposArr.put(s);
                }
            }

            JSONObject summary = new JSONObject();
            summary.put("chatCount", chats.size());
            summary.put("dbChatCount", dbCount);
            summary.put("pbChatCount", pbCount);
            summary.put("totalChatBytes", totalChatBytes);
            summary.put("totalTrackedEntries", state != null ? state.baseEntries.size() : 0);
            summary.put("totalDeltaCount", totalDeltaCount);
            summary.put("totalDeltaBytes", totalDeltaBytes);
            summary.put("backupCount", backups.optInt("totalCount", 0));
            summary.put("backupBytes", backups.optLong("totalBytes", 0L));
            summary.put("projectRepoCount", reposArr.length());
            summary.put("excludedChatCount", excludedCount);

            out.put("ok", true);
            out.put("summary", summary);
            out.put("chats", chatsArr);
            out.put("projectRepos", reposArr);
        } catch (Exception e) {
            try {
                out.put("ok", false);
                out.put("error", e.getMessage());
            } catch (Exception ignored) {
            }
        }
        return out;
    }

    public static JSONObject compactRemoteChats(
            SyncConfig cfg,
            SyncManifest.LocalState state,
            SyncProvider provider,
            LocalSyncScanner scanner,
            File syncWorkDir,
            File tempDir,
            String convIdFilter,
            SyncProvider.RichProgressCallback progress
    ) {
        JSONObject out = new JSONObject();
        try {
            if (progress != null) progress.onProgress("Fetching remote manifest for compaction...", 0, 0);
            SyncManifest remoteManifest = provider.fetchRemoteManifest();

            List<String> targetKeys = new ArrayList<>();
            for (Map.Entry<String, SyncManifest.Entry> e : remoteManifest.entries.entrySet()) {
                String key = e.getKey();
                SyncManifest.Entry entry = e.getValue();
                if (entry == null || entry.deleted || !SyncPathRules.isConversationDbKey(key)) continue;
                if (convIdFilter != null && !convIdFilter.trim().isEmpty()
                        && !convIdFilter.trim().equals(SyncPathRules.conversationIdFromKey(key))) {
                    continue;
                }
                if (entry.deltas != null && !entry.deltas.isEmpty()) {
                    targetKeys.add(key);
                }
            }

            List<String> orphanDeltas = new ArrayList<>();
            if (provider instanceof GitHubSyncProvider) {
                orphanDeltas.addAll(((GitHubSyncProvider) provider).listOrphanDeltaKeys(remoteManifest));
            }

            if (targetKeys.isEmpty() && orphanDeltas.isEmpty()) {
                out.put("ok", true);
                out.put("compactedChats", 0);
                out.put("prunedDeltas", 0);
                out.put("freedBytes", 0L);
                out.put("message", "All chats are already compacted (0 delta chains, 0 orphan blobs).");
                return out;
            }

            SyncManifest nextManifest = new SyncManifest();
            for (Map.Entry<String, SyncManifest.Entry> e : remoteManifest.entries.entrySet()) {
                nextManifest.entries.put(e.getKey(), e.getValue().copy());
            }

            Map<String, byte[]> uploads = new LinkedHashMap<>();
            List<String> deletes = new ArrayList<>(orphanDeltas);
            int prunedDeltas = orphanDeltas.size();
            long freedBytes = 0L;
            Map<String, SqliteSyncHelper.ConversationRowIndex> pendingIndexes = new HashMap<>();

            for (int i = 0; i < targetKeys.size(); i++) {
                String key = targetKeys.get(i);
                SyncManifest.Entry entry = remoteManifest.entries.get(key);
                String cid = SyncPathRules.conversationIdFromKey(key);
                if (progress != null) {
                    progress.onProgress("Compacting " + cid + " (" + (i + 1) + "/" + targetKeys.size() + ")...",
                            i + 1, targetKeys.size());
                }

                byte[] fullBytes = null;
                try {
                    File localPath = scanner.resolveLocalTarget(key, cfg);
                    if (localPath != null && localPath.isFile()) {
                        byte[] raw = SqliteSyncHelper.readStandaloneDbBytes(localPath, tempDir);
                        SqliteSyncHelper.ConversationDigest d = SqliteSyncHelper.computeConversationDigest(raw, tempDir);
                        if (d != null && entry.contentHash != null && entry.contentHash.equals(d.contentHash)) {
                            fullBytes = raw;
                        }
                    }
                } catch (Exception ignored) {
                }

                if (fullBytes == null) {
                    byte[] baseBytes = provider.downloadFile(key, entry);
                    List<byte[]> deltaBufs = new ArrayList<>();
                    for (SyncManifest.ChatDeltaRef dRef : entry.deltas) {
                        SyncManifest.Entry dEntry = new SyncManifest.Entry(
                                dRef.key, "", dRef.size, 0L, false, "", "chats", "", "", "", 0, dRef.chunks);
                        deltaBufs.add(provider.downloadFile(dRef.key, dEntry));
                    }
                    SqliteSyncHelper.DeltaApplyResult applied = SqliteSyncHelper.applyConversationDeltas(
                            baseBytes, deltaBufs, tempDir, true, false, entry.contentHash);
                    if (applied == null) {
                        applied = SqliteSyncHelper.applyConversationDeltas(
                                baseBytes, deltaBufs, tempDir, false, false, "");
                    }
                    if (applied == null || applied.dbBytes == null) {
                        if (progress != null) progress.onLog("[WARN] Skipped compacting " + key);
                        continue;
                    }
                    fullBytes = applied.dbBytes;
                }

                SqliteSyncHelper.ConversationDigest dig = SqliteSyncHelper.computeConversationDigest(fullBytes, tempDir);
                SqliteSyncHelper.ConversationRowIndex rIdx = SqliteSyncHelper.computeConversationRowIndex(fullBytes, tempDir);
                if (rIdx != null) pendingIndexes.put(cid, rIdx);

                uploads.put(key, fullBytes);
                for (SyncManifest.ChatDeltaRef d : entry.deltas) {
                    if (d != null && d.key != null && !d.key.isEmpty()) {
                        deletes.add(d.key);
                        prunedDeltas++;
                        freedBytes += d.size;
                    }
                }

                SyncManifest.Entry compacted = entry.copy();
                compacted.sha256 = Sha256.of(new ByteArrayInputStream(fullBytes));
                if (dig != null) {
                    compacted.contentHash = dig.contentHash;
                    compacted.stepCount = dig.stepCount;
                    compacted.baseStepCount = dig.stepCount;
                    compacted.genCount = dig.genCount;
                    compacted.execCount = dig.execCount;
                    compacted.parentCount = dig.parentCount;
                    compacted.battleCount = dig.battleCount;
                } else {
                    compacted.baseStepCount = compacted.stepCount;
                }
                compacted.size = fullBytes.length;
                compacted.mtimeMs = System.currentTimeMillis();
                compacted.deviceId = cfg.deviceId;
                compacted.encoding = "";
                compacted.chunks = 0;
                compacted.deltas.clear();
                nextManifest.entries.put(key, compacted);
            }

            nextManifest.updatedAt = System.currentTimeMillis();
            nextManifest.updatedByDeviceId = cfg.deviceId;
            nextManifest.updatedByDeviceName = cfg.deviceName;
            nextManifest.updatedByPlatform = "android";
            String commitMsg = "compact(" + cfg.deviceName + "): compacted " + uploads.size()
                    + " chat(s), pruned " + prunedDeltas + " delta(s)";
            provider.applyBatch(nextManifest, uploads, deletes, commitMsg, progress);

            for (Map.Entry<String, SqliteSyncHelper.ConversationRowIndex> pe : pendingIndexes.entrySet()) {
                SqliteSyncHelper.saveConversationRowIndex(syncWorkDir, pe.getKey(), pe.getValue());
            }
            if (state != null) {
                for (String key : uploads.keySet()) {
                    SyncManifest.Entry ce = nextManifest.entries.get(key);
                    if (ce != null) state.baseEntries.put(key, ce.copy());
                }
            }

            String msg = "Compacted " + uploads.size() + " chat(s) and pruned " + prunedDeltas
                    + " delta blob(s) (" + SyncHttp.formatBytes(freedBytes) + " cleaned)";
            if (progress != null) progress.onLog("[OK] " + msg);
            out.put("ok", true);
            out.put("compactedChats", uploads.size());
            out.put("prunedDeltas", prunedDeltas);
            out.put("freedBytes", freedBytes);
            out.put("message", msg);
        } catch (Exception e) {
            try {
                out.put("ok", false);
                out.put("error", e.getMessage());
            } catch (Exception ignored) {
            }
        }
        return out;
    }
}
