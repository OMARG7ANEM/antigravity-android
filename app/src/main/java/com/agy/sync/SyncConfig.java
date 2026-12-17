package com.agy.sync;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Build;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

/**
 * Persistent configuration for Antigravity Android Sync.
 * Supports global sync (Chats + default files via GitHub / Google Drive / File)
 * AND per-project dedicated GitHub repositories synced all at once.
 */
public final class SyncConfig {

    public static final String PREFS_NAME = "agy_sync_prefs";
    public static final String PROVIDER_GITHUB = "github";
    public static final String PROVIDER_GDRIVE = "gdrive";
    public static final String PROVIDER_FILE = "file";

    public static final String CONFLICT_NEWEST = "newest";
    public static final String CONFLICT_KEEP_BOTH = "keep_both";
    public static final String CONFLICT_LOCAL_WINS = "local_wins";
    public static final String CONFLICT_REMOTE_WINS = "remote_wins";

    public static final String CHAT_CONFLICT_ASK = "ask";
    public static final String CHAT_CONFLICT_PC_WINS = "pc_wins";
    public static final String CHAT_CONFLICT_AUTO_MERGE = "auto_merge";
    public static final String CHAT_CONFLICT_KEEP_LOCAL = "keep_local";
    public static final String CHAT_CONFLICT_KEEP_REMOTE = "keep_remote";

    public static final List<String> DEFAULT_IGNORES = Arrays.asList(
            ".git", "node_modules", "build", "dist", ".gradle",
            "__pycache__", ".venv", ".DS_Store", "Thumbs.db",
            "*.apk", "*.tmp", "*.lock", "*-wal", "*-shm", "*-journal"
    );

    public static final class ProjectMapping {
        public final String name;
        public final String localPath;
        public final boolean enabled;
        /** Optional dedicated GitHub repository (owner/repo) for this project. */
        public final String githubRepo;
        public final String githubBranch;
        /** Optional subdirectory inside the project repo (empty = repo root). */
        public final String githubBasePath;
        /** Optional per-project GitHub PAT override (empty = use global githubToken). */
        public final String githubToken;
        /** Per-device sync mode: "bidirectional" (default), "pull_only", or "push_only". */
        public final String syncDirection;
        /** Optional per-project max file size override in MB (0 = inherit global cfg.maxFileSizeMb). */
        public final int maxFileSizeMb;
        /** Optional per-project extra ignore patterns (supports !negation). */
        public final List<String> customIgnores;

        public ProjectMapping(String name, String localPath) {
            this(name, localPath, true, "", "main", "", "", "bidirectional", 0, null);
        }

        public ProjectMapping(String name, String localPath, boolean enabled,
                              String githubRepo, String githubBranch,
                              String githubBasePath, String githubToken) {
            this(name, localPath, enabled, githubRepo, githubBranch, githubBasePath, githubToken, "bidirectional", 0, null);
        }

        public ProjectMapping(String name, String localPath, boolean enabled,
                              String githubRepo, String githubBranch,
                              String githubBasePath, String githubToken, String syncDirection) {
            this(name, localPath, enabled, githubRepo, githubBranch, githubBasePath, githubToken, syncDirection, 0, null);
        }

        public ProjectMapping(String name, String localPath, boolean enabled,
                              String githubRepo, String githubBranch,
                              String githubBasePath, String githubToken, String syncDirection,
                              int maxFileSizeMb, List<String> customIgnores) {
            this.name = name;
            this.localPath = localPath != null ? localPath : "";
            this.enabled = enabled;
            this.githubRepo = githubRepo != null ? githubRepo.trim() : "";
            this.githubBranch = (githubBranch == null || githubBranch.trim().isEmpty())
                    ? "main" : githubBranch.trim();
            this.githubBasePath = cleanOptionalBasePath(githubBasePath);
            this.githubToken = githubToken != null ? githubToken.trim() : "";
            this.syncDirection = normalizeProjectSyncDirection(syncDirection);
            this.maxFileSizeMb = maxFileSizeMb > 0 ? clamp(maxFileSizeMb, 1, 200) : 0;
            this.customIgnores = new ArrayList<>();
            if (customIgnores != null) {
                for (String ig : customIgnores) {
                    if (ig != null && !ig.trim().isEmpty()) this.customIgnores.add(ig.trim());
                }
            }
        }

        public boolean hasDedicatedRepo() {
            return githubRepo != null && !githubRepo.trim().isEmpty();
        }

        /** Full JSON persisted in private SharedPreferences. */
        public JSONObject toStorageJson() {
            JSONObject obj = new JSONObject();
            try {
                obj.put("name", name);
                obj.put("localPath", localPath);
                obj.put("enabled", enabled);
                obj.put("githubRepo", githubRepo);
                obj.put("githubBranch", githubBranch);
                obj.put("githubBasePath", githubBasePath);
                obj.put("githubToken", githubToken);
                obj.put("syncDirection", syncDirection);
                obj.put("maxFileSizeMb", maxFileSizeMb);
                JSONArray ci = new JSONArray();
                for (String ig : customIgnores) ci.put(ig);
                obj.put("customIgnores", ci);
            } catch (Exception ignored) {
            }
            return obj;
        }

        /** Public JSON sent to WebView (masks per-project PAT). */
        public JSONObject toPublicJson() {
            JSONObject obj = new JSONObject();
            try {
                obj.put("name", name);
                obj.put("localPath", localPath);
                obj.put("enabled", enabled);
                obj.put("githubRepo", githubRepo);
                obj.put("githubBranch", githubBranch);
                obj.put("githubBasePath", githubBasePath);
                obj.put("syncDirection", syncDirection);
                obj.put("maxFileSizeMb", maxFileSizeMb);
                JSONArray ci = new JSONArray();
                for (String ig : customIgnores) ci.put(ig);
                obj.put("customIgnores", ci);
                obj.put("hasGithubToken", !githubToken.isEmpty());
                obj.put("githubTokenMasked", maskSecret(githubToken));
            } catch (Exception ignored) {
            }
            return obj;
        }

        /** Portable non-secret registry entry synced across Laptop <-> Android. */
        public JSONObject toRegistryJson() {
            JSONObject obj = new JSONObject();
            try {
                obj.put("name", name);
                obj.put("enabled", enabled);
                obj.put("githubRepo", githubRepo);
                obj.put("githubBranch", githubBranch);
                obj.put("githubBasePath", githubBasePath);
            } catch (Exception ignored) {
            }
            return obj;
        }
    }

    public String deviceId;
    public String deviceName;
    public String provider = PROVIDER_GITHUB;

    // Content selection
    public boolean syncChats = true;
    public boolean skipSystemLogs = true;
    public int chatMaxAgeDays = 0;
    public boolean skipLegacyPbChats = false;
    public List<String> excludedChatIds = new ArrayList<>();
    public boolean syncFiles = true;
    public boolean includeDefaultProjects = true;
    public boolean syncProjectRegistry = true;
    public boolean autoDiscoverGitRepos = true;
    /** Optional custom base folder on Android where synced project folders are saved (empty = app default). */
    public String projectsSaveDir = "";
    public List<String> projectParentDirs = new ArrayList<>();
    public List<ProjectMapping> projectMappings = new ArrayList<>();
    public List<String> ignorePatterns = new ArrayList<>(DEFAULT_IGNORES);
    public int maxFileSizeMb = 25;

    // Merge & automation behavior
    public String conflictPolicy = CONFLICT_NEWEST;
    public String chatConflictMode = CHAT_CONFLICT_ASK;
    public boolean propagateDeletes = true;
    public boolean propagateChatDeletes = false;
    public boolean autoSyncEnabled = false;
    public int autoSyncIntervalMinutes = 15;
    public boolean watchSyncEnabled = false;
    public boolean watchProjectsEnabled = false;
    public int watchDebounceSeconds = 15;
    public boolean wifiOnlyProjects = false;
    public boolean notifyOnPull = true;
    public boolean autoRefreshChats = true;

    // Direct Home Wi-Fi (LAN) Fast-Sync
    public boolean lanSyncEnabled = false;
    public String lanPeerUrl = "";
    public String lanSyncSecret = "";
    public boolean lanFallbackToCloud = true;
    public boolean lanSyncProjects = true;

    // Global GitHub provider (chats + fallback projects + default PAT for all project repos)
    public String githubRepo = "";
    public String githubBranch = "main";
    public String githubBasePath = "antigravity-sync";
    public String githubToken = "";

    // Google Drive provider
    public String gdriveFolderName = "AntigravitySync";
    public String gdriveFolderId = "";
    public String gdriveClientId = "";
    public String gdriveClientSecret = "";
    public String gdriveRefreshToken = "";
    public String gdriveAccessToken = "";
    public long gdriveTokenExpiresAt = 0L;

    // File / folder provider
    public String fileSyncDir = "";

    public static SyncConfig load(Context context) {
        SharedPreferences prefs = context.getApplicationContext()
                .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        SyncConfig cfg = new SyncConfig();

        String id = prefs.getString("deviceId", "");
        if (id == null || id.trim().isEmpty()) {
            id = "android-" + UUID.randomUUID().toString().substring(0, 12);
            prefs.edit().putString("deviceId", id).apply();
        }
        cfg.deviceId = id;
        String defaultModel = Build.MODEL != null && !Build.MODEL.trim().isEmpty()
                ? Build.MODEL.trim() : "Android Device";
        cfg.deviceName = prefs.getString("deviceName", defaultModel);
        cfg.provider = normalizeProvider(prefs.getString("provider", PROVIDER_GITHUB));

        cfg.syncChats = prefs.getBoolean("syncChats", true);
        cfg.skipSystemLogs = prefs.getBoolean("skipSystemLogs", true);
        cfg.chatMaxAgeDays = clamp(prefs.getInt("chatMaxAgeDays", 0), 0, 3650);
        cfg.skipLegacyPbChats = prefs.getBoolean("skipLegacyPbChats", false);
        cfg.excludedChatIds = parseStringList(prefs.getString("excludedChatIds", "[]"), new ArrayList<String>());
        cfg.syncFiles = prefs.getBoolean("syncFiles", true);
        cfg.includeDefaultProjects = prefs.getBoolean("includeDefaultProjects", true);
        cfg.syncProjectRegistry = prefs.getBoolean("syncProjectRegistry", true);
        cfg.autoDiscoverGitRepos = prefs.getBoolean("autoDiscoverGitRepos", true);
        cfg.maxFileSizeMb = clamp(prefs.getInt("maxFileSizeMb", 25), 1, 200);

        cfg.conflictPolicy = normalizeConflictPolicy(prefs.getString("conflictPolicy", CONFLICT_NEWEST));
        cfg.chatConflictMode = normalizeChatConflictMode(prefs.getString("chatConflictMode", CHAT_CONFLICT_ASK));
        cfg.propagateDeletes = prefs.getBoolean("propagateDeletes", true);
        cfg.propagateChatDeletes = prefs.getBoolean("propagateChatDeletes", false);
        cfg.autoSyncEnabled = prefs.getBoolean("autoSyncEnabled", false);
        cfg.autoSyncIntervalMinutes = clamp(prefs.getInt("autoSyncIntervalMinutes", 15), 1, 1440);
        cfg.watchSyncEnabled = prefs.getBoolean("watchSyncEnabled", false);
        cfg.watchProjectsEnabled = prefs.getBoolean("watchProjectsEnabled", false);
        cfg.watchDebounceSeconds = clamp(prefs.getInt("watchDebounceSeconds", 15), 5, 120);
        cfg.wifiOnlyProjects = prefs.getBoolean("wifiOnlyProjects", false);
        cfg.notifyOnPull = prefs.getBoolean("notifyOnPull", true);
        cfg.autoRefreshChats = prefs.getBoolean("autoRefreshChats", true);

        cfg.lanSyncEnabled = prefs.getBoolean("lanSyncEnabled", false);
        cfg.lanPeerUrl = safe(prefs.getString("lanPeerUrl", "")).trim();
        cfg.lanSyncSecret = safe(prefs.getString("lanSyncSecret", "")).trim();
        cfg.lanFallbackToCloud = prefs.getBoolean("lanFallbackToCloud", true);
        cfg.lanSyncProjects = prefs.getBoolean("lanSyncProjects", true);

        cfg.githubRepo = safe(prefs.getString("githubRepo", ""));
        cfg.githubBranch = nonEmptyOr(prefs.getString("githubBranch", "main"), "main");
        cfg.githubBasePath = cleanBasePath(prefs.getString("githubBasePath", "antigravity-sync"));
        cfg.githubToken = safe(prefs.getString("githubToken", ""));

        cfg.gdriveFolderName = nonEmptyOr(prefs.getString("gdriveFolderName", "AntigravitySync"), "AntigravitySync");
        cfg.gdriveFolderId = safe(prefs.getString("gdriveFolderId", ""));
        cfg.gdriveClientId = safe(prefs.getString("gdriveClientId", ""));
        cfg.gdriveClientSecret = safe(prefs.getString("gdriveClientSecret", ""));
        cfg.gdriveRefreshToken = safe(prefs.getString("gdriveRefreshToken", ""));
        cfg.gdriveAccessToken = safe(prefs.getString("gdriveAccessToken", ""));
        cfg.gdriveTokenExpiresAt = prefs.getLong("gdriveTokenExpiresAt", 0L);

        cfg.fileSyncDir = safe(prefs.getString("fileSyncDir", ""));
        cfg.projectsSaveDir = safe(prefs.getString("projectsSaveDir", ""));

        cfg.projectParentDirs = parseStringList(prefs.getString("projectParentDirs", "[]"), new ArrayList<String>());
        cfg.projectMappings = parseMappings(prefs.getString("projectMappings", "[]"), null, null);
        cfg.ignorePatterns = parseStringList(prefs.getString("ignorePatterns", ""), DEFAULT_IGNORES);
        return cfg;
    }

    public void save(Context context) {
        SharedPreferences prefs = context.getApplicationContext()
                .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        SharedPreferences.Editor ed = prefs.edit();
        ed.putString("deviceId", deviceId);
        ed.putString("deviceName", safe(deviceName));
        ed.putString("provider", normalizeProvider(provider));

        ed.putBoolean("syncChats", syncChats);
        ed.putBoolean("skipSystemLogs", skipSystemLogs);
        ed.putInt("chatMaxAgeDays", clamp(chatMaxAgeDays, 0, 3650));
        ed.putBoolean("skipLegacyPbChats", skipLegacyPbChats);
        JSONArray exclArr = new JSONArray();
        for (String cid : excludedChatIds) {
            if (cid != null && !cid.trim().isEmpty()) exclArr.put(cid.trim());
        }
        ed.putString("excludedChatIds", exclArr.toString());
        ed.putBoolean("syncFiles", syncFiles);
        ed.putBoolean("includeDefaultProjects", includeDefaultProjects);
        ed.putBoolean("syncProjectRegistry", syncProjectRegistry);
        ed.putBoolean("autoDiscoverGitRepos", autoDiscoverGitRepos);
        ed.putInt("maxFileSizeMb", clamp(maxFileSizeMb, 1, 200));

        ed.putString("conflictPolicy", normalizeConflictPolicy(conflictPolicy));
        ed.putString("chatConflictMode", normalizeChatConflictMode(chatConflictMode));
        ed.putBoolean("propagateDeletes", propagateDeletes);
        ed.putBoolean("propagateChatDeletes", propagateChatDeletes);
        ed.putBoolean("autoSyncEnabled", autoSyncEnabled);
        ed.putInt("autoSyncIntervalMinutes", clamp(autoSyncIntervalMinutes, 1, 1440));
        ed.putBoolean("watchSyncEnabled", watchSyncEnabled);
        ed.putBoolean("watchProjectsEnabled", watchProjectsEnabled);
        ed.putInt("watchDebounceSeconds", clamp(watchDebounceSeconds, 5, 120));
        ed.putBoolean("wifiOnlyProjects", wifiOnlyProjects);
        ed.putBoolean("notifyOnPull", notifyOnPull);
        ed.putBoolean("autoRefreshChats", autoRefreshChats);

        ed.putBoolean("lanSyncEnabled", lanSyncEnabled);
        ed.putString("lanPeerUrl", cleanLanUrl(lanPeerUrl));
        ed.putString("lanSyncSecret", safe(lanSyncSecret).trim());
        ed.putBoolean("lanFallbackToCloud", lanFallbackToCloud);
        ed.putBoolean("lanSyncProjects", lanSyncProjects);

        ed.putString("githubRepo", safe(githubRepo).trim());
        ed.putString("githubBranch", nonEmptyOr(githubBranch, "main"));
        ed.putString("githubBasePath", cleanBasePath(githubBasePath));
        ed.putString("githubToken", safe(githubToken).trim());

        ed.putString("gdriveFolderName", nonEmptyOr(gdriveFolderName, "AntigravitySync"));
        ed.putString("gdriveFolderId", safe(gdriveFolderId).trim());
        ed.putString("gdriveClientId", safe(gdriveClientId).trim());
        ed.putString("gdriveClientSecret", safe(gdriveClientSecret).trim());
        ed.putString("gdriveRefreshToken", safe(gdriveRefreshToken).trim());
        ed.putString("gdriveAccessToken", safe(gdriveAccessToken).trim());
        ed.putLong("gdriveTokenExpiresAt", gdriveTokenExpiresAt);

        ed.putString("fileSyncDir", safe(fileSyncDir).trim());
        ed.putString("projectsSaveDir", safe(projectsSaveDir).trim());

        JSONArray parentsArr = new JSONArray();
        for (String d : projectParentDirs) {
            if (d != null && !d.trim().isEmpty()) parentsArr.put(d.trim());
        }
        ed.putString("projectParentDirs", parentsArr.toString());

        JSONArray mappingsArr = new JSONArray();
        for (ProjectMapping m : projectMappings) {
            mappingsArr.put(m.toStorageJson());
        }
        ed.putString("projectMappings", mappingsArr.toString());

        JSONArray ignoresArr = new JSONArray();
        for (String p : ignorePatterns) {
            if (p != null && !p.trim().isEmpty()) {
                ignoresArr.put(p.trim());
            }
        }
        ed.putString("ignorePatterns", ignoresArr.toString());
        ed.apply();
    }

    /** Applies partial updates from the WebView UI; preserves existing secrets unless explicitly changed. */
    public void applyUpdateJson(JSONObject obj) {
        if (obj == null) return;
        if (obj.has("deviceName")) deviceName = safe(obj.optString("deviceName", deviceName)).trim();
        if (obj.has("provider")) provider = normalizeProvider(obj.optString("provider", provider));

        if (obj.has("syncChats")) syncChats = obj.optBoolean("syncChats", syncChats);
        if (obj.has("skipSystemLogs")) skipSystemLogs = obj.optBoolean("skipSystemLogs", skipSystemLogs);
        if (obj.has("chatMaxAgeDays")) chatMaxAgeDays = clamp(obj.optInt("chatMaxAgeDays", chatMaxAgeDays), 0, 3650);
        if (obj.has("skipLegacyPbChats")) skipLegacyPbChats = obj.optBoolean("skipLegacyPbChats", skipLegacyPbChats);
        if (obj.has("excludedChatIds")) {
            JSONArray arr = obj.optJSONArray("excludedChatIds");
            if (arr != null) {
                excludedChatIds = parseStringList(arr.toString(), new ArrayList<String>());
            }
        }
        if (obj.has("syncFiles")) syncFiles = obj.optBoolean("syncFiles", syncFiles);
        if (obj.has("includeDefaultProjects")) includeDefaultProjects = obj.optBoolean("includeDefaultProjects", includeDefaultProjects);
        if (obj.has("syncProjectRegistry")) syncProjectRegistry = obj.optBoolean("syncProjectRegistry", syncProjectRegistry);
        if (obj.has("autoDiscoverGitRepos")) autoDiscoverGitRepos = obj.optBoolean("autoDiscoverGitRepos", autoDiscoverGitRepos);
        if (obj.has("maxFileSizeMb")) maxFileSizeMb = clamp(obj.optInt("maxFileSizeMb", maxFileSizeMb), 1, 200);

        if (obj.has("conflictPolicy")) conflictPolicy = normalizeConflictPolicy(obj.optString("conflictPolicy", conflictPolicy));
        if (obj.has("chatConflictMode")) chatConflictMode = normalizeChatConflictMode(obj.optString("chatConflictMode", chatConflictMode));
        if (obj.has("propagateDeletes")) propagateDeletes = obj.optBoolean("propagateDeletes", propagateDeletes);
        if (obj.has("propagateChatDeletes")) propagateChatDeletes = obj.optBoolean("propagateChatDeletes", propagateChatDeletes);
        if (obj.has("autoSyncEnabled")) autoSyncEnabled = obj.optBoolean("autoSyncEnabled", autoSyncEnabled);
        if (obj.has("autoSyncIntervalMinutes")) autoSyncIntervalMinutes = clamp(obj.optInt("autoSyncIntervalMinutes", autoSyncIntervalMinutes), 1, 1440);
        if (obj.has("watchSyncEnabled")) watchSyncEnabled = obj.optBoolean("watchSyncEnabled", watchSyncEnabled);
        if (obj.has("watchProjectsEnabled")) watchProjectsEnabled = obj.optBoolean("watchProjectsEnabled", watchProjectsEnabled);
        if (obj.has("watchDebounceSeconds")) watchDebounceSeconds = clamp(obj.optInt("watchDebounceSeconds", watchDebounceSeconds), 5, 120);
        if (obj.has("wifiOnlyProjects")) wifiOnlyProjects = obj.optBoolean("wifiOnlyProjects", wifiOnlyProjects);
        if (obj.has("notifyOnPull")) notifyOnPull = obj.optBoolean("notifyOnPull", notifyOnPull);
        if (obj.has("autoRefreshChats")) autoRefreshChats = obj.optBoolean("autoRefreshChats", autoRefreshChats);

        if (obj.has("lanSyncEnabled")) lanSyncEnabled = obj.optBoolean("lanSyncEnabled", lanSyncEnabled);
        if (obj.has("lanPeerUrl")) lanPeerUrl = cleanLanUrl(obj.optString("lanPeerUrl", ""));
        if (obj.has("lanFallbackToCloud")) lanFallbackToCloud = obj.optBoolean("lanFallbackToCloud", lanFallbackToCloud);
        if (obj.has("lanSyncProjects")) lanSyncProjects = obj.optBoolean("lanSyncProjects", lanSyncProjects);
        if (obj.optBoolean("clearLanSyncSecret", false)) {
            lanSyncSecret = "";
        } else if (obj.has("lanSyncSecret")) {
            String ls = safe(obj.optString("lanSyncSecret", "")).trim();
            if (!ls.isEmpty() && !ls.contains("••••")) {
                lanSyncSecret = ls;
            }
        }

        if (obj.has("githubRepo")) githubRepo = safe(obj.optString("githubRepo", "")).trim();
        if (obj.has("githubBranch")) githubBranch = nonEmptyOr(obj.optString("githubBranch", "main"), "main");
        if (obj.has("githubBasePath")) githubBasePath = cleanBasePath(obj.optString("githubBasePath", "antigravity-sync"));
        if (obj.has("githubToken")) {
            String t = safe(obj.optString("githubToken", "")).trim();
            if (!t.isEmpty() && !t.contains("••••")) {
                githubToken = t;
            } else if (obj.optBoolean("clearGithubToken", false)) {
                githubToken = "";
            }
        } else if (obj.optBoolean("clearGithubToken", false)) {
            githubToken = "";
        }

        if (obj.has("gdriveFolderName")) {
            String nextName = nonEmptyOr(obj.optString("gdriveFolderName", "AntigravitySync"), "AntigravitySync");
            if (!nextName.equals(gdriveFolderName)) {
                gdriveFolderName = nextName;
                gdriveFolderId = "";
            }
        }
        if (obj.has("gdriveClientId")) gdriveClientId = safe(obj.optString("gdriveClientId", "")).trim();
        if (obj.has("gdriveClientSecret")) {
            String s = safe(obj.optString("gdriveClientSecret", "")).trim();
            if (!s.isEmpty() && !s.contains("••••")) {
                gdriveClientSecret = s;
            } else if (obj.optBoolean("clearGdriveClientSecret", false)) {
                gdriveClientSecret = "";
            }
        }
        if (obj.has("gdriveRefreshToken")) {
            String rt = safe(obj.optString("gdriveRefreshToken", "")).trim();
            if (!rt.isEmpty() && !rt.contains("••••")) {
                gdriveRefreshToken = rt;
                gdriveAccessToken = "";
                gdriveTokenExpiresAt = 0L;
            }
        }
        if (obj.has("gdriveAccessToken")) {
            String at = safe(obj.optString("gdriveAccessToken", "")).trim();
            if (!at.isEmpty() && !at.contains("••••")) {
                gdriveAccessToken = at;
                gdriveTokenExpiresAt = System.currentTimeMillis() + 50L * 60L * 1000L;
            }
        }
        if (obj.optBoolean("clearGdriveAuth", false)) {
            gdriveRefreshToken = "";
            gdriveAccessToken = "";
            gdriveTokenExpiresAt = 0L;
        }

        if (obj.has("fileSyncDir")) fileSyncDir = safe(obj.optString("fileSyncDir", "")).trim();
        if (obj.has("projectsSaveDir")) projectsSaveDir = safe(obj.optString("projectsSaveDir", "")).trim();

        if (obj.has("projectParentDirs")) {
            JSONArray arr = obj.optJSONArray("projectParentDirs");
            if (arr != null) {
                projectParentDirs = parseStringList(arr.toString(), new ArrayList<String>());
            }
        }
        if (obj.has("projectMappings")) {
            JSONArray arr = obj.optJSONArray("projectMappings");
            if (arr != null) {
                Map<String, String> existingTokens = new HashMap<>();
                Map<String, String> existingDirs = new HashMap<>();
                Map<String, ProjectMapping> existingByName = new HashMap<>();
                for (ProjectMapping prev : projectMappings) {
                    existingByName.put(prev.name, prev);
                    if (prev.githubToken != null && !prev.githubToken.isEmpty()) {
                        existingTokens.put(prev.name, prev.githubToken);
                    }
                    if (prev.syncDirection != null && !prev.syncDirection.isEmpty()) {
                        existingDirs.put(prev.name, prev.syncDirection);
                    }
                }
                projectMappings = parseMappings(arr.toString(), existingTokens, existingDirs, existingByName);
            }
        }
        if (obj.has("ignorePatterns")) {
            JSONArray arr = obj.optJSONArray("ignorePatterns");
            if (arr != null) {
                ignorePatterns = parseStringList(arr.toString(), DEFAULT_IGNORES);
            }
        }
    }

    /** Public JSON safe to send to WebView (tokens masked). */
    public JSONObject toPublicJson() {
        JSONObject o = new JSONObject();
        try {
            o.put("deviceId", deviceId);
            o.put("deviceName", deviceName);
            o.put("provider", provider);
            o.put("syncChats", syncChats);
            o.put("skipSystemLogs", skipSystemLogs);
            o.put("chatMaxAgeDays", chatMaxAgeDays);
            o.put("skipLegacyPbChats", skipLegacyPbChats);
            JSONArray exclArr = new JSONArray();
            for (String cid : excludedChatIds) exclArr.put(cid);
            o.put("excludedChatIds", exclArr);
            o.put("syncFiles", syncFiles);
            o.put("includeDefaultProjects", includeDefaultProjects);
            o.put("syncProjectRegistry", syncProjectRegistry);
            o.put("autoDiscoverGitRepos", autoDiscoverGitRepos);
            o.put("maxFileSizeMb", maxFileSizeMb);
            o.put("conflictPolicy", conflictPolicy);
            o.put("chatConflictMode", chatConflictMode);
            o.put("propagateDeletes", propagateDeletes);
            o.put("propagateChatDeletes", propagateChatDeletes);
            o.put("autoSyncEnabled", autoSyncEnabled);
            o.put("autoSyncIntervalMinutes", autoSyncIntervalMinutes);
            o.put("watchSyncEnabled", watchSyncEnabled);
            o.put("watchProjectsEnabled", watchProjectsEnabled);
            o.put("watchDebounceSeconds", watchDebounceSeconds);
            o.put("wifiOnlyProjects", wifiOnlyProjects);
            o.put("notifyOnPull", notifyOnPull);
            o.put("autoRefreshChats", autoRefreshChats);

            o.put("lanSyncEnabled", lanSyncEnabled);
            o.put("lanPeerUrl", lanPeerUrl);
            o.put("lanFallbackToCloud", lanFallbackToCloud);
            o.put("lanSyncProjects", lanSyncProjects);
            o.put("hasLanSyncSecret", !safe(lanSyncSecret).trim().isEmpty());
            o.put("lanSyncSecretMasked", maskSecret(lanSyncSecret));

            o.put("githubRepo", githubRepo);
            o.put("githubBranch", githubBranch);
            o.put("githubBasePath", githubBasePath);
            o.put("hasGithubToken", !githubToken.isEmpty());
            o.put("githubTokenMasked", maskSecret(githubToken));

            o.put("gdriveFolderName", gdriveFolderName);
            o.put("gdriveFolderId", gdriveFolderId);
            o.put("gdriveClientId", gdriveClientId);
            o.put("hasGdriveClientSecret", !gdriveClientSecret.isEmpty());
            o.put("gdriveConnected", !gdriveRefreshToken.isEmpty() || !gdriveAccessToken.isEmpty());
            o.put("gdriveHasRefreshToken", !gdriveRefreshToken.isEmpty());

            o.put("fileSyncDir", fileSyncDir);
            o.put("projectsSaveDir", projectsSaveDir);

            JSONArray parentsArr = new JSONArray();
            for (String d : projectParentDirs) {
                parentsArr.put(d);
            }
            o.put("projectParentDirs", parentsArr);

            JSONArray mappingsArr = new JSONArray();
            for (ProjectMapping m : projectMappings) {
                mappingsArr.put(m.toPublicJson());
            }
            o.put("projectMappings", mappingsArr);

            JSONArray ignoresArr = new JSONArray();
            for (String p : ignorePatterns) {
                ignoresArr.put(p);
            }
            o.put("ignorePatterns", ignoresArr);
        } catch (Exception ignored) {
        }
        return o;
    }

    public java.io.File effectiveProjectsSaveDir(java.io.File fallbackDir) {
        if (projectsSaveDir != null && !projectsSaveDir.trim().isEmpty()) {
            return new java.io.File(projectsSaveDir.trim());
        }
        return fallbackDir;
    }

    public ProjectMapping findProject(String name) {
        if (name == null) return null;
        for (ProjectMapping m : projectMappings) {
            if (name.equals(m.name)) return m;
        }
        return null;
    }

    public String effectiveTokenFor(ProjectMapping project) {
        if (project != null && project.githubToken != null && !project.githubToken.trim().isEmpty()) {
            return project.githubToken.trim();
        }
        return githubToken != null ? githubToken.trim() : "";
    }

    public int effectiveMaxFileSizeMb(ProjectMapping project) {
        if (project != null && project.maxFileSizeMb > 0) {
            return clamp(project.maxFileSizeMb, 1, 200);
        }
        return clamp(maxFileSizeMb, 1, 200);
    }

    public boolean hasLanPeerConfigured() {
        return lanSyncEnabled && !safe(lanPeerUrl).trim().isEmpty() && !safe(lanSyncSecret).trim().isEmpty();
    }

    public boolean hasGlobalStoreConfigured() {
        if (hasLanPeerConfigured()) return true;
        if (PROVIDER_GITHUB.equals(provider)) {
            return !safe(githubRepo).trim().isEmpty() && !safe(githubToken).trim().isEmpty();
        }
        if (PROVIDER_GDRIVE.equals(provider)) {
            return !safe(gdriveRefreshToken).trim().isEmpty() || !safe(gdriveAccessToken).trim().isEmpty();
        }
        if (PROVIDER_FILE.equals(provider)) {
            return !safe(fileSyncDir).trim().isEmpty();
        }
        return false;
    }

    public static String maskSecret(String secret) {
        if (secret == null || secret.isEmpty()) return "";
        if (secret.length() <= 8) return "••••••••";
        return secret.substring(0, 4) + "••••" + secret.substring(secret.length() - 4);
    }

    private static String normalizeProvider(String p) {
        if (PROVIDER_GDRIVE.equalsIgnoreCase(p)) return PROVIDER_GDRIVE;
        if (PROVIDER_FILE.equalsIgnoreCase(p)) return PROVIDER_FILE;
        return PROVIDER_GITHUB;
    }

    private static String normalizeConflictPolicy(String p) {
        if (CONFLICT_KEEP_BOTH.equalsIgnoreCase(p)) return CONFLICT_KEEP_BOTH;
        if (CONFLICT_LOCAL_WINS.equalsIgnoreCase(p)) return CONFLICT_LOCAL_WINS;
        if (CONFLICT_REMOTE_WINS.equalsIgnoreCase(p)) return CONFLICT_REMOTE_WINS;
        return CONFLICT_NEWEST;
    }

    private static String normalizeChatConflictMode(String m) {
        if (CHAT_CONFLICT_PC_WINS.equalsIgnoreCase(m)) return CHAT_CONFLICT_PC_WINS;
        if (CHAT_CONFLICT_AUTO_MERGE.equalsIgnoreCase(m)) return CHAT_CONFLICT_AUTO_MERGE;
        if (CHAT_CONFLICT_KEEP_LOCAL.equalsIgnoreCase(m)) return CHAT_CONFLICT_KEEP_LOCAL;
        if (CHAT_CONFLICT_KEEP_REMOTE.equalsIgnoreCase(m)) return CHAT_CONFLICT_KEEP_REMOTE;
        return CHAT_CONFLICT_ASK;
    }

    private static String cleanBasePath(String path) {
        if (path == null) return "antigravity-sync";
        return cleanOptionalBasePath(path);
    }

    private static String cleanOptionalBasePath(String path) {
        if (path == null) return "";
        String cleaned = path.trim().replace('\\', '/');
        while (cleaned.startsWith("/")) cleaned = cleaned.substring(1);
        while (cleaned.endsWith("/")) cleaned = cleaned.substring(0, cleaned.length() - 1);
        return cleaned;
    }

    private static String normalizeProjectSyncDirection(String d) {
        if ("pull_only".equalsIgnoreCase(d)) return "pull_only";
        if ("push_only".equalsIgnoreCase(d)) return "push_only";
        return "bidirectional";
    }

    private static List<ProjectMapping> parseMappings(String json, Map<String, String> existingTokens,
                                                      Map<String, String> existingDirections) {
        return parseMappings(json, existingTokens, existingDirections, null);
    }

    private static List<ProjectMapping> parseMappings(String json, Map<String, String> existingTokens,
                                                      Map<String, String> existingDirections,
                                                      Map<String, ProjectMapping> existingByName) {
        List<ProjectMapping> out = new ArrayList<>();
        if (json == null || json.trim().isEmpty()) return out;
        try {
            JSONArray arr = new JSONArray(json);
            for (int i = 0; i < arr.length(); i++) {
                JSONObject item = arr.optJSONObject(i);
                if (item == null) continue;
                String name = SyncPathRules.sanitizeProjectName(item.optString("name", ""));
                if (name.isEmpty()) continue;
                String path = safe(item.optString("localPath", "")).trim();
                boolean enabled = item.optBoolean("enabled", true);
                String ghRepo = safe(item.optString("githubRepo", "")).trim();
                String ghBranch = nonEmptyOr(item.optString("githubBranch", "main"), "main");
                String ghBase = cleanOptionalBasePath(item.optString("githubBasePath", ""));
                String rawTok = safe(item.optString("githubToken", "")).trim();
                String finalTok = "";
                if (item.optBoolean("clearGithubToken", false)) {
                    finalTok = "";
                } else if (!rawTok.isEmpty() && !rawTok.contains("••••")) {
                    finalTok = rawTok;
                } else if (existingTokens != null && existingTokens.containsKey(name)) {
                    finalTok = existingTokens.get(name);
                }
                String rawDir = safe(item.optString("syncDirection", "")).trim();
                if (rawDir.isEmpty() && existingDirections != null && existingDirections.containsKey(name)) {
                    rawDir = existingDirections.get(name);
                }
                String finalDir = normalizeProjectSyncDirection(rawDir);
                ProjectMapping prev = existingByName != null ? existingByName.get(name) : null;
                int projMaxMb = item.has("maxFileSizeMb")
                        ? item.optInt("maxFileSizeMb", 0)
                        : (prev != null ? prev.maxFileSizeMb : 0);
                List<String> projIgnores = new ArrayList<>();
                if (item.has("customIgnores")) {
                    JSONArray ciArr = item.optJSONArray("customIgnores");
                    if (ciArr != null) {
                        for (int k = 0; k < ciArr.length(); k++) {
                            String v = ciArr.optString(k, "").trim();
                            if (!v.isEmpty()) projIgnores.add(v);
                        }
                    } else {
                        String ciStr = safe(item.optString("customIgnores", "")).trim();
                        if (!ciStr.isEmpty()) {
                            for (String part : ciStr.split("[\\r\\n,]+")) {
                                String t = part.trim();
                                if (!t.isEmpty()) projIgnores.add(t);
                            }
                        }
                    }
                } else if (prev != null && prev.customIgnores != null) {
                    projIgnores.addAll(prev.customIgnores);
                }
                if (!path.isEmpty() || !ghRepo.isEmpty()) {
                    out.add(new ProjectMapping(name, path, enabled, ghRepo, ghBranch, ghBase,
                            finalTok, finalDir, projMaxMb, projIgnores));
                }
            }
        } catch (Exception ignored) {
        }
        return out;
    }

    private static List<String> parseStringList(String json, List<String> fallback) {
        if (json == null || json.trim().isEmpty()) {
            return new ArrayList<>(fallback);
        }
        try {
            JSONArray arr = new JSONArray(json);
            List<String> out = new ArrayList<>();
            for (int i = 0; i < arr.length(); i++) {
                String v = arr.optString(i, "").trim();
                if (!v.isEmpty()) out.add(v);
            }
            return out.isEmpty() ? new ArrayList<>(fallback) : out;
        } catch (Exception ignored) {
            return new ArrayList<>(fallback);
        }
    }

    private static String cleanLanUrl(String url) {
        String s = safe(url).trim();
        while (s.endsWith("/")) s = s.substring(0, s.length() - 1);
        return s;
    }

    private static String safe(String s) {
        return s == null ? "" : s;
    }

    private static String nonEmptyOr(String s, String fallback) {
        if (s == null || s.trim().isEmpty()) return fallback;
        return s.trim();
    }

    private static int clamp(int v, int min, int max) {
        return Math.max(min, Math.min(max, v));
    }
}
