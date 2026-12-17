package com.agy.sync;

import com.agy.util.AtomicFileWriter;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;

/**
 * Canonical sync manifest (v1) shared identically across Android and Laptop
 * across GitHub, Google Drive, and .agysync.zip File backends.
 */
public final class SyncManifest {

    public static final int SCHEMA_VERSION = 1;
    public static final String MANIFEST_FILENAME = "sync-manifest.json";
    public static final String PAYLOAD_PREFIX = "payload/";

    /** Descriptor for a single incremental Message-Only Delta file applied on top of a base conversation .db. */
    public static final class ChatDeltaRef {
        public String key = "";
        public int fromStep = 0;
        public int toStep = 0;
        public String fromHash = "";
        public String toHash = "";
        public long size = 0L;
        public int genCount = 0;
        public int execCount = 0;
        public int parentCount = 0;
        public int battleCount = 0;
        public int chunks = 0;

        public ChatDeltaRef() {
        }

        public ChatDeltaRef(String key, int fromStep, int toStep, String fromHash, String toHash,
                            long size, int genCount, int execCount, int parentCount, int battleCount) {
            this(key, fromStep, toStep, fromHash, toHash, size, genCount, execCount, parentCount, battleCount, 0);
        }

        public ChatDeltaRef(String key, int fromStep, int toStep, String fromHash, String toHash,
                            long size, int genCount, int execCount, int parentCount, int battleCount, int chunks) {
            this.key = key != null ? key : "";
            this.fromStep = Math.max(0, fromStep);
            this.toStep = Math.max(0, toStep);
            this.fromHash = fromHash != null ? fromHash : "";
            this.toHash = toHash != null ? toHash : "";
            this.size = Math.max(0L, size);
            this.genCount = Math.max(0, genCount);
            this.execCount = Math.max(0, execCount);
            this.parentCount = Math.max(0, parentCount);
            this.battleCount = Math.max(0, battleCount);
            this.chunks = Math.max(0, chunks);
        }

        public ChatDeltaRef copy() {
            return new ChatDeltaRef(key, fromStep, toStep, fromHash, toHash, size,
                    genCount, execCount, parentCount, battleCount, chunks);
        }

        public JSONObject toJson() {
            JSONObject o = new JSONObject();
            try {
                o.put("key", key);
                o.put("fromStep", fromStep);
                o.put("toStep", toStep);
                if (!fromHash.isEmpty()) o.put("fromHash", fromHash);
                if (!toHash.isEmpty()) o.put("toHash", toHash);
                o.put("size", size);
                if (genCount > 0) o.put("genCount", genCount);
                if (execCount > 0) o.put("execCount", execCount);
                if (parentCount > 0) o.put("parentCount", parentCount);
                if (battleCount > 0) o.put("battleCount", battleCount);
                if (chunks > 1) o.put("chunks", chunks);
            } catch (Exception ignored) {
            }
            return o;
        }

        public static ChatDeltaRef fromJson(JSONObject o) {
            if (o == null) return null;
            String k = o.optString("key", "");
            if (k.isEmpty()) return null;
            return new ChatDeltaRef(
                    k,
                    o.optInt("fromStep", 0),
                    o.optInt("toStep", 0),
                    o.optString("fromHash", ""),
                    o.optString("toHash", ""),
                    o.optLong("size", 0L),
                    o.optInt("genCount", 0),
                    o.optInt("execCount", 0),
                    o.optInt("parentCount", 0),
                    o.optInt("battleCount", 0),
                    o.optInt("chunks", 0)
            );
        }
    }

    public static final class Entry {
        public String key;
        public String sha256;
        public long size;
        public long mtimeMs;
        public boolean deleted;
        public String deviceId;
        public String category;    // "chats" or "files"
        public String project;     // non-empty for category=="files"
        public String encoding;    // "" or "gzip" for transparent wire compression
        public String contentHash; // optional canonical semantic hash (for SQLite chats, normalized text, JSON)
        public int stepCount;      // optional step/message count for conversation .db entries
        public int chunks;         // > 1 when split into 512 KB .agychunk.NNN blobs on GitHub
        public long wireSize;      // actual compressed transfer size on wire (for accurate progress %)
        public int baseStepCount;  // stepCount of the base .db payload when deltas are present
        public int genCount;       // optional gen_metadata row count for fast delta extraction
        public int execCount;      // optional executor_metadata row count
        public int parentCount;    // optional parent_references row count
        public int battleCount;    // optional battle_mode_infos row count
        public List<ChatDeltaRef> deltas = new ArrayList<>();

        public Entry() {
        }

        public Entry(String key, String sha256, long size, long mtimeMs,
                     boolean deleted, String deviceId, String category, String project) {
            this(key, sha256, size, mtimeMs, deleted, deviceId, category, project, "", "", 0, 0);
        }

        public Entry(String key, String sha256, long size, long mtimeMs,
                     boolean deleted, String deviceId, String category, String project, String encoding) {
            this(key, sha256, size, mtimeMs, deleted, deviceId, category, project, encoding, "", 0, 0);
        }

        public Entry(String key, String sha256, long size, long mtimeMs,
                     boolean deleted, String deviceId, String category, String project,
                     String encoding, String contentHash, int stepCount) {
            this(key, sha256, size, mtimeMs, deleted, deviceId, category, project, encoding, contentHash, stepCount, 0);
        }

        public Entry(String key, String sha256, long size, long mtimeMs,
                     boolean deleted, String deviceId, String category, String project,
                     String encoding, String contentHash, int stepCount, int chunks) {
            this.key = key;
            this.sha256 = sha256 != null ? sha256 : "";
            this.size = size;
            this.mtimeMs = mtimeMs;
            this.deleted = deleted;
            this.deviceId = deviceId != null ? deviceId : "";
            this.category = category != null ? category : inferCategory(key);
            this.project = project != null ? project : inferProject(key);
            this.encoding = encoding != null ? encoding : "";
            this.contentHash = contentHash != null ? contentHash : "";
            this.stepCount = Math.max(0, stepCount);
            this.chunks = Math.max(0, chunks);
        }

        public Entry copy() {
            Entry c = new Entry(key, sha256, size, mtimeMs, deleted, deviceId, category, project,
                    encoding, contentHash, stepCount, chunks);
            c.wireSize = this.wireSize;
            c.baseStepCount = this.baseStepCount;
            c.genCount = this.genCount;
            c.execCount = this.execCount;
            c.parentCount = this.parentCount;
            c.battleCount = this.battleCount;
            if (this.deltas != null && !this.deltas.isEmpty()) {
                for (ChatDeltaRef d : this.deltas) {
                    if (d != null) c.deltas.add(d.copy());
                }
            }
            return c;
        }

        public JSONObject toJson() {
            JSONObject o = new JSONObject();
            try {
                o.put("sha256", sha256 != null ? sha256 : "");
                o.put("size", size);
                o.put("mtimeMs", mtimeMs);
                o.put("deleted", deleted);
                if (deviceId != null && !deviceId.isEmpty()) o.put("deviceId", deviceId);
                if (category != null && !category.isEmpty()) o.put("category", category);
                if (project != null && !project.isEmpty()) o.put("project", project);
                if (encoding != null && !encoding.isEmpty()) o.put("encoding", encoding);
                if (contentHash != null && !contentHash.isEmpty()) o.put("contentHash", contentHash);
                if (stepCount > 0) o.put("stepCount", stepCount);
                if (chunks > 1) o.put("chunks", chunks);
                if (wireSize > 0) o.put("wireSize", wireSize);
                if (baseStepCount > 0) o.put("baseStepCount", baseStepCount);
                if (genCount > 0) o.put("genCount", genCount);
                if (execCount > 0) o.put("execCount", execCount);
                if (parentCount > 0) o.put("parentCount", parentCount);
                if (battleCount > 0) o.put("battleCount", battleCount);
                if (deltas != null && !deltas.isEmpty()) {
                    JSONArray arr = new JSONArray();
                    for (ChatDeltaRef d : deltas) {
                        if (d != null) arr.put(d.toJson());
                    }
                    if (arr.length() > 0) o.put("deltas", arr);
                }
            } catch (Exception ignored) {
            }
            return o;
        }

        public static Entry fromJson(String key, JSONObject o) {
            if (o == null) return null;
            Entry e = new Entry(
                    key,
                    o.optString("sha256", ""),
                    o.optLong("size", 0L),
                    o.optLong("mtimeMs", 0L),
                    o.optBoolean("deleted", false),
                    o.optString("deviceId", ""),
                    o.optString("category", inferCategory(key)),
                    o.optString("project", inferProject(key)),
                    o.optString("encoding", ""),
                    o.optString("contentHash", ""),
                    o.optInt("stepCount", 0),
                    o.optInt("chunks", 0)
            );
            e.wireSize = o.optLong("wireSize", 0L);
            e.baseStepCount = o.optInt("baseStepCount", 0);
            e.genCount = o.optInt("genCount", 0);
            e.execCount = o.optInt("execCount", 0);
            e.parentCount = o.optInt("parentCount", 0);
            e.battleCount = o.optInt("battleCount", 0);
            JSONArray arr = o.optJSONArray("deltas");
            if (arr != null) {
                for (int i = 0; i < arr.length(); i++) {
                    ChatDeltaRef ref = ChatDeltaRef.fromJson(arr.optJSONObject(i));
                    if (ref != null) e.deltas.add(ref);
                }
            }
            return e;
        }

        public static String inferCategory(String key) {
            if (key != null && key.startsWith("files/")) return "files";
            return "chats";
        }

        public static String inferProject(String key) {
            if (key != null && key.startsWith("files/")) {
                String rest = key.substring("files/".length());
                int slash = rest.indexOf('/');
                return slash > 0 ? rest.substring(0, slash) : "";
            }
            return "";
        }
    }

    public int schemaVersion = SCHEMA_VERSION;
    public long updatedAt = 0L;
    public String updatedByDeviceId = "";
    public String updatedByDeviceName = "";
    public String updatedByPlatform = "android";
    public final Map<String, Entry> entries = new TreeMap<>();

    public JSONObject toJson() {
        JSONObject root = new JSONObject();
        try {
            root.put("schemaVersion", schemaVersion);
            root.put("updatedAt", updatedAt);
            root.put("updatedByDeviceId", updatedByDeviceId);
            root.put("updatedByDeviceName", updatedByDeviceName);
            root.put("updatedByPlatform", updatedByPlatform);
            JSONObject map = new JSONObject();
            for (Map.Entry<String, Entry> e : entries.entrySet()) {
                map.put(e.getKey(), e.getValue().toJson());
            }
            root.put("entries", map);
        } catch (Exception ignored) {
        }
        return root;
    }

    public String toJsonString() {
        try {
            return toJson().toString(2);
        } catch (Exception e) {
            return toJson().toString();
        }
    }

    public static SyncManifest fromJsonString(String text) {
        SyncManifest m = new SyncManifest();
        if (text == null || text.trim().isEmpty()) return m;
        try {
            JSONObject root = new JSONObject(text);
            m.schemaVersion = root.optInt("schemaVersion", SCHEMA_VERSION);
            m.updatedAt = root.optLong("updatedAt", 0L);
            m.updatedByDeviceId = root.optString("updatedByDeviceId", "");
            m.updatedByDeviceName = root.optString("updatedByDeviceName", "");
            m.updatedByPlatform = root.optString("updatedByPlatform", "");
            JSONObject entriesObj = root.optJSONObject("entries");
            if (entriesObj != null) {
                Iterator<String> keys = entriesObj.keys();
                while (keys.hasNext()) {
                    String k = keys.next();
                    if (!SyncPathRules.isValidSyncKey(k)) continue;
                    Entry entry = Entry.fromJson(k, entriesObj.optJSONObject(k));
                    if (entry != null) {
                        m.entries.put(k, entry);
                    }
                }
            }
        } catch (Exception ignored) {
        }
        return m;
    }

    /** Cached file stat -> git blob SHA-1 entry for 10x-50x faster unchanged project scans. */
    public static final class StatCacheEntry {
        public long size = 0L;
        public long mtimeMs = 0L;
        public String rawSha = "";
        public String lfSha = "";

        public StatCacheEntry() {
        }

        public StatCacheEntry(long size, long mtimeMs, String rawSha, String lfSha) {
            this.size = size;
            this.mtimeMs = mtimeMs;
            this.rawSha = rawSha != null ? rawSha : "";
            this.lfSha = (lfSha != null && !lfSha.isEmpty()) ? lfSha : this.rawSha;
        }

        public JSONObject toJson() {
            JSONObject o = new JSONObject();
            try {
                o.put("size", size);
                o.put("mtimeMs", mtimeMs);
                o.put("rawSha", rawSha);
                if (lfSha != null && !lfSha.isEmpty() && !lfSha.equals(rawSha)) {
                    o.put("lfSha", lfSha);
                }
            } catch (Exception ignored) {
            }
            return o;
        }

        public static StatCacheEntry fromJson(JSONObject o) {
            if (o == null) return null;
            String raw = o.optString("rawSha", "");
            if (raw.isEmpty()) return null;
            String lf = o.optString("lfSha", raw);
            return new StatCacheEntry(o.optLong("size", -1L), o.optLong("mtimeMs", -1L), raw, lf);
        }
    }

    /** Per-project sync state for dedicated GitHub repository sync. */
    public static final class ProjectState {
        public long lastSyncAt = 0L;
        public String githubRepo = "";
        public String githubBranch = "";
        public String lastCommitSha = "";
        public String lastLocalDir = "";
        public String lastSummary = "";
        public String lastError = "";
        public final Map<String, Entry> baseEntries = new TreeMap<>();
        public final Map<String, StatCacheEntry> statCache = new TreeMap<>();

        public JSONObject toJson() {
            JSONObject o = new JSONObject();
            try {
                o.put("lastSyncAt", lastSyncAt);
                o.put("githubRepo", githubRepo);
                o.put("githubBranch", githubBranch);
                if (lastCommitSha != null && !lastCommitSha.isEmpty()) o.put("lastCommitSha", lastCommitSha);
                if (lastLocalDir != null && !lastLocalDir.isEmpty()) o.put("lastLocalDir", lastLocalDir);
                o.put("lastSummary", lastSummary);
                o.put("lastError", lastError);
                JSONObject entriesObj = new JSONObject();
                for (Map.Entry<String, Entry> e : baseEntries.entrySet()) {
                    entriesObj.put(e.getKey(), e.getValue().toJson());
                }
                o.put("baseEntries", entriesObj);
                if (!statCache.isEmpty()) {
                    JSONObject scObj = new JSONObject();
                    for (Map.Entry<String, StatCacheEntry> se : statCache.entrySet()) {
                        if (se.getValue() != null) scObj.put(se.getKey(), se.getValue().toJson());
                    }
                    o.put("statCache", scObj);
                }
            } catch (Exception ignored) {
            }
            return o;
        }

        public JSONObject toSummaryJson() {
            JSONObject o = new JSONObject();
            try {
                o.put("lastSyncAt", lastSyncAt);
                o.put("githubRepo", githubRepo);
                o.put("githubBranch", githubBranch);
                o.put("lastCommitSha", lastCommitSha);
                o.put("lastSummary", lastSummary);
                o.put("lastError", lastError);
                o.put("trackedCount", baseEntries.size());
            } catch (Exception ignored) {
            }
            return o;
        }

        public static ProjectState fromJson(JSONObject o) {
            ProjectState ps = new ProjectState();
            if (o == null) return ps;
            ps.lastSyncAt = o.optLong("lastSyncAt", 0L);
            ps.githubRepo = o.optString("githubRepo", "");
            ps.githubBranch = o.optString("githubBranch", "");
            ps.lastCommitSha = o.optString("lastCommitSha", "");
            ps.lastLocalDir = o.optString("lastLocalDir", "");
            ps.lastSummary = o.optString("lastSummary", "");
            ps.lastError = o.optString("lastError", "");
            JSONObject entriesObj = o.optJSONObject("baseEntries");
            if (entriesObj != null) {
                Iterator<String> keys = entriesObj.keys();
                while (keys.hasNext()) {
                    String k = keys.next();
                    if (!SyncPathRules.isValidSyncKey(k)) continue;
                    Entry e = Entry.fromJson(k, entriesObj.optJSONObject(k));
                    if (e != null) ps.baseEntries.put(k, e);
                }
            }
            JSONObject scObj = o.optJSONObject("statCache");
            if (scObj != null) {
                Iterator<String> keys = scObj.keys();
                while (keys.hasNext()) {
                    String k = keys.next();
                    StatCacheEntry se = StatCacheEntry.fromJson(scObj.optJSONObject(k));
                    if (se != null) ps.statCache.put(k, se);
                }
            }
            return ps;
        }
    }

    /** Per-device local sync state (tracks 3-way merge base snapshot + per-project repo states). */
    public static final class LocalState {
        public long lastSyncAt = 0L;
        public String lastProvider = "";
        public String lastSummary = "";
        public String lastError = "";
        public String lastRemoteHeadSha = "";
        public String lastRemoteStoreKey = "";
        public SyncManifest lastRemoteManifest = null;
        public final Map<String, Entry> baseEntries = new TreeMap<>();
        public final Map<String, ProjectState> projectStates = new TreeMap<>();

        public ProjectState getOrCreateProjectState(String projectName) {
            ProjectState ps = projectStates.get(projectName);
            if (ps == null) {
                ps = new ProjectState();
                projectStates.put(projectName, ps);
            }
            return ps;
        }

        public static LocalState load(File stateFile) {
            LocalState st = new LocalState();
            if (stateFile == null || !stateFile.isFile()) return st;
            try (FileInputStream in = new FileInputStream(stateFile)) {
                ByteArrayOutputStream baos = new ByteArrayOutputStream();
                byte[] buf = new byte[8192];
                int n;
                while ((n = in.read(buf)) > 0) baos.write(buf, 0, n);
                JSONObject root = new JSONObject(new String(baos.toByteArray(), StandardCharsets.UTF_8));
                st.lastSyncAt = root.optLong("lastSyncAt", 0L);
                st.lastProvider = root.optString("lastProvider", "");
                st.lastSummary = root.optString("lastSummary", "");
                st.lastError = root.optString("lastError", "");
                st.lastRemoteHeadSha = root.optString("lastRemoteHeadSha", "");
                st.lastRemoteStoreKey = root.optString("lastRemoteStoreKey", "");
                JSONObject cachedManifestObj = root.optJSONObject("lastRemoteManifest");
                if (cachedManifestObj != null) {
                    st.lastRemoteManifest = SyncManifest.fromJsonString(cachedManifestObj.toString());
                }
                JSONObject entriesObj = root.optJSONObject("baseEntries");
                if (entriesObj != null) {
                    Iterator<String> keys = entriesObj.keys();
                    while (keys.hasNext()) {
                        String k = keys.next();
                        if (!SyncPathRules.isValidSyncKey(k)) continue;
                        Entry e = Entry.fromJson(k, entriesObj.optJSONObject(k));
                        if (e != null) st.baseEntries.put(k, e);
                    }
                }
                JSONObject projObj = root.optJSONObject("projectStates");
                if (projObj != null) {
                    Iterator<String> pKeys = projObj.keys();
                    while (pKeys.hasNext()) {
                        String pName = pKeys.next();
                        st.projectStates.put(pName, ProjectState.fromJson(projObj.optJSONObject(pName)));
                    }
                }
            } catch (Exception ignored) {
            }
            return st;
        }

        public void save(File stateFile) {
            JSONObject root = new JSONObject();
            try {
                root.put("lastSyncAt", lastSyncAt);
                root.put("lastProvider", lastProvider);
                root.put("lastSummary", lastSummary);
                root.put("lastError", lastError);
                if (lastRemoteHeadSha != null && !lastRemoteHeadSha.isEmpty()) {
                    root.put("lastRemoteHeadSha", lastRemoteHeadSha);
                }
                if (lastRemoteStoreKey != null && !lastRemoteStoreKey.isEmpty()) {
                    root.put("lastRemoteStoreKey", lastRemoteStoreKey);
                }
                if (lastRemoteManifest != null) {
                    root.put("lastRemoteManifest", lastRemoteManifest.toJson());
                }
                JSONObject entriesObj = new JSONObject();
                for (Map.Entry<String, Entry> e : baseEntries.entrySet()) {
                    entriesObj.put(e.getKey(), e.getValue().toJson());
                }
                root.put("baseEntries", entriesObj);
                JSONObject projObj = new JSONObject();
                for (Map.Entry<String, ProjectState> pe : projectStates.entrySet()) {
                    projObj.put(pe.getKey(), pe.getValue().toJson());
                }
                root.put("projectStates", projObj);
                AtomicFileWriter.writeText(stateFile, root.toString(2));
            } catch (Exception ignored) {
            }
        }
    }
}
