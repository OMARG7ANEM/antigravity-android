package com.agy.sync;

import android.util.Log;

import com.agy.runtime.RuntimePaths;
import com.agy.util.IoUtil;
import com.agy.util.PathSafety;
import com.agy.util.Sha256;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.Date;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;

/**
 * Scans local Antigravity chats (appDataDir) and mapped/parent project folders,
 * computes canonical sync entries with SHA-256 + semantic contentHash digests,
 * exports/merges project-registry.json, and safely writes pulled files & conflict backups.
 */
public final class LocalSyncScanner {

    private static final String TAG = "LocalSyncScanner";

    public static final class LocalItem {
        public final SyncManifest.Entry entry;
        public final File sourceFile;
        public final byte[] cachedBytes;

        public LocalItem(SyncManifest.Entry entry, File sourceFile, byte[] cachedBytes) {
            this.entry = entry;
            this.sourceFile = sourceFile;
            this.cachedBytes = cachedBytes;
        }

        public byte[] readBytes() throws IOException {
            if (cachedBytes != null) return cachedBytes;
            if (sourceFile == null) return new byte[0];
            return SqliteSyncHelper.readAllBytes(sourceFile);
        }
    }

    private final File appDataDir;
    private final File defaultProjectsDir;
    private final File syncWorkDir;
    private final File tempDir;
    private final Set<String> lastProtectedKeys = new HashSet<>();
    private final Map<String, String> lastProtectedReasons = new LinkedHashMap<>();

    public LocalSyncScanner(File appDataDir, File defaultProjectsDir, File syncWorkDir, File tempDir) {
        this.appDataDir = appDataDir;
        this.defaultProjectsDir = defaultProjectsDir;
        this.syncWorkDir = syncWorkDir;
        this.tempDir = tempDir;
    }

    public Set<String> getProtectedLocalKeys() {
        return new HashSet<>(lastProtectedKeys);
    }

    public Map<String, String> getProtectedLocalReasons() {
        return new LinkedHashMap<>(lastProtectedReasons);
    }

    private void protectKey(String key, String reason) {
        if (key == null || key.isEmpty()) return;
        lastProtectedKeys.add(key);
        if (reason != null && !reason.isEmpty()) {
            lastProtectedReasons.put(key, reason);
        }
    }

    public Set<String> getExcludedGlobalProjects(SyncConfig cfg) {
        Set<String> excluded = new HashSet<>();
        if (cfg != null && cfg.projectMappings != null) {
            for (SyncConfig.ProjectMapping m : cfg.projectMappings) {
                if (m != null && (!m.enabled || m.hasDedicatedRepo())) {
                    excluded.add(m.name);
                }
            }
        }
        return excluded;
    }

    /** Scans chats + ALL projects (used for portable .agysync.zip archive export). */
    public Map<String, LocalItem> scan(SyncConfig cfg) {
        return scan(cfg, true);
    }

    public Map<String, LocalItem> scan(SyncConfig cfg, boolean includeDedicatedRepoProjects) {
        Map<String, LocalItem> items = new TreeMap<>();
        lastProtectedKeys.clear();
        lastProtectedReasons.clear();
        long maxBytes = Math.max(1L, cfg.maxFileSizeMb) * 1024L * 1024L;

        if (cfg.syncChats && appDataDir != null && appDataDir.isDirectory()) {
            scanChats(cfg, maxBytes, items);
        }
        if (cfg.syncProjectRegistry) {
            byte[] regBytes = exportProjectRegistryJson(cfg);
            if (regBytes != null && regBytes.length > 0) {
                try {
                    String hash = Sha256.of(new ByteArrayInputStream(regBytes));
                    String contentHash = SyncPathRules.computeProjectRegistryContentHash(regBytes);
                    SyncManifest.Entry e = new SyncManifest.Entry(
                            SyncPathRules.PROJECT_REGISTRY_KEY, hash, regBytes.length,
                            System.currentTimeMillis(), false, cfg.deviceId, "chats", "", "", contentHash, 0);
                    items.put(SyncPathRules.PROJECT_REGISTRY_KEY, new LocalItem(e, null, regBytes));
                } catch (Exception ignored) {
                }
            }
        }
        if (cfg.syncFiles) {
            scanProjects(cfg, maxBytes, includeDedicatedRepoProjects, items);
        }
        return items;
    }

    public static byte[] exportProjectRegistryJson(SyncConfig cfg) {
        try {
            List<SyncConfig.ProjectMapping> sorted = new ArrayList<>();
            if (cfg.projectMappings != null) {
                for (SyncConfig.ProjectMapping m : cfg.projectMappings) {
                    if (m != null && m.hasDedicatedRepo()) {
                        sorted.add(m);
                    }
                }
            }
            if (sorted.isEmpty()) return null;
            Collections.sort(sorted, new Comparator<SyncConfig.ProjectMapping>() {
                @Override
                public int compare(SyncConfig.ProjectMapping a, SyncConfig.ProjectMapping b) {
                    return a.name.compareTo(b.name);
                }
            });
            JSONObject root = new JSONObject();
            root.put("schemaVersion", 1);
            JSONArray arr = new JSONArray();
            for (SyncConfig.ProjectMapping m : sorted) {
                arr.put(m.toRegistryJson());
            }
            root.put("projects", arr);
            return root.toString(2).replace("\\/", "/").getBytes(StandardCharsets.UTF_8);
        } catch (Exception e) {
            return null;
        }
    }

    /**
     * Merges incoming non-secret project-registry.json entries into SyncConfig.
     * Preserves local paths, per-project tokens, and local syncDirection preference.
     */
    public int mergeProjectRegistryJson(byte[] jsonBytes, SyncConfig cfg) {
        if (jsonBytes == null || jsonBytes.length == 0 || cfg == null) return 0;
        int addedOrUpdated = 0;
        try {
            JSONObject root = new JSONObject(new String(jsonBytes, StandardCharsets.UTF_8));
            JSONArray arr = root.optJSONArray("projects");
            if (arr == null || arr.length() == 0) return 0;

            Map<String, SyncConfig.ProjectMapping> byName = new LinkedHashMap<>();
            if (cfg.projectMappings != null) {
                for (SyncConfig.ProjectMapping existing : cfg.projectMappings) {
                    byName.put(existing.name, existing);
                }
            }

            for (int i = 0; i < arr.length(); i++) {
                JSONObject item = arr.optJSONObject(i);
                if (item == null) continue;
                String name = SyncPathRules.sanitizeProjectName(item.optString("name", ""));
                String repo = item.optString("githubRepo", "").trim();
                String branch = item.optString("githubBranch", "main").trim();
                String basePath = item.optString("githubBasePath", "").trim();
                boolean enabled = item.optBoolean("enabled", true);
                if (name.isEmpty() || repo.isEmpty()) continue;

                SyncConfig.ProjectMapping existing = byName.get(name);
                if (existing == null) {
                    File baseProjects = cfg.effectiveProjectsSaveDir(defaultProjectsDir);
                    String localPath = baseProjects != null
                            ? new File(baseProjects, name).getAbsolutePath() : "";
                    byName.put(name, new SyncConfig.ProjectMapping(
                            name, localPath, enabled, repo, branch, basePath, "", "bidirectional"));
                    addedOrUpdated++;
                } else if (!existing.hasDedicatedRepo()) {
                    byName.put(name, new SyncConfig.ProjectMapping(
                            existing.name, existing.localPath, existing.enabled,
                            repo, branch, basePath, existing.githubToken, existing.syncDirection));
                    addedOrUpdated++;
                }
            }

            if (addedOrUpdated > 0) {
                cfg.projectMappings = new ArrayList<>(byName.values());
            }
        } catch (Exception e) {
            Log.w(TAG, "mergeProjectRegistryJson warning: " + e.getMessage());
        }
        return addedOrUpdated;
    }

    private void scanChats(SyncConfig cfg, long maxBytes, Map<String, LocalItem> out) {
        for (String rootName : SyncPathRules.ALLOWED_CHAT_ROOT_FILES) {
            File f = new File(appDataDir, rootName);
            if (f.isFile()) {
                String key = "chats/" + rootName;
                if (f.length() <= maxBytes) {
                    addFileEntry(key, f, cfg.deviceId, "chats", "", out);
                } else {
                    protectKey(key, "exceeds max size (" + (f.length() / (1024L * 1024L)) + " MB)");
                }
            }
        }

        for (String sub : SyncPathRules.ALLOWED_CHAT_DIRS) {
            File dir = new File(appDataDir, sub);
            if (!dir.isDirectory()) continue;
            walkChatDir(dir, sub, cfg, maxBytes, out);
        }

        scanProjectDefs(cfg, maxBytes, out);

        byte[] summariesBytes = SqliteSyncHelper.exportSummariesJson(appDataDir, tempDir);
        if (summariesBytes != null && summariesBytes.length > 0 && summariesBytes.length <= maxBytes) {
            try {
                String hash = Sha256.of(new ByteArrayInputStream(summariesBytes));
                String contentHash = SqliteSyncHelper.computeSummariesContentHash(summariesBytes);
                File sumDb = new File(appDataDir, SqliteSyncHelper.SUMMARIES_DB_NAME);
                long mtime = sumDb.isFile() ? sumDb.lastModified() : System.currentTimeMillis();
                SyncManifest.Entry e = new SyncManifest.Entry(
                        SyncPathRules.SUMMARIES_KEY, hash, summariesBytes.length, mtime,
                        false, cfg.deviceId, "chats", "", "", contentHash, 0);
                out.put(SyncPathRules.SUMMARIES_KEY, new LocalItem(e, null, summariesBytes));
            } catch (Exception ex) {
                Log.w(TAG, "Failed hashing summaries export: " + ex.getMessage());
            }
        }
    }

    private void scanProjectDefs(SyncConfig cfg, long maxBytes, Map<String, LocalItem> out) {
        if (defaultProjectsDir == null || !defaultProjectsDir.isDirectory()) return;
        File[] children = defaultProjectsDir.listFiles();
        if (children == null) return;
        long limit = Math.min(maxBytes, 512L * 1024L);
        for (File child : children) {
            if (!child.isFile()) continue;
            String name = child.getName();
            if (!name.endsWith(".json") || "outside-of-project.json".equals(name)) continue;
            if (child.length() == 0 || child.length() > limit) continue;
            try {
                byte[] bytes = SqliteSyncHelper.readAllBytes(child);
                JSONObject obj = new JSONObject(new String(bytes, StandardCharsets.UTF_8));
                if (obj.optString("id", "").trim().isEmpty()
                        || obj.optString("name", "").trim().isEmpty()
                        || obj.has("sidecar")) {
                    continue;
                }
                String key = SyncPathRules.PROJECT_DEFS_PREFIX + name;
                if (!SyncPathRules.isValidSyncKey(key)) continue;
                String hash = Sha256.of(new ByteArrayInputStream(bytes));
                String contentHash = SyncPathRules.computeProjectDefContentHash(bytes);
                SyncManifest.Entry entry = new SyncManifest.Entry(
                        key, hash, bytes.length, child.lastModified(), false,
                        cfg.deviceId, "chats", "", "", contentHash, 0);
                out.put(key, new LocalItem(entry, child, bytes));
            } catch (Exception ignored) {
            }
        }
    }

    private byte[] remapProjectDefBytes(byte[] incomingBytes, File targetFile, SyncConfig cfg) {
        try {
            JSONObject obj = new JSONObject(new String(incomingBytes, StandardCharsets.UTF_8));
            if (obj.optString("id", "").trim().isEmpty()) return incomingBytes;

            // Preserve existing valid local projectResources if already pointing to an existing local dir
            if (targetFile != null && targetFile.isFile()) {
                try {
                    JSONObject existing = new JSONObject(new String(SqliteSyncHelper.readAllBytes(targetFile), StandardCharsets.UTF_8));
                    JSONObject exPr = existing.optJSONObject("projectResources");
                    JSONArray exRes = exPr != null ? exPr.optJSONArray("resources") : null;
                    if (exRes != null && exRes.length() > 0) {
                        JSONObject r0 = exRes.optJSONObject(0);
                        String u = "";
                        if (r0 != null) {
                            JSONObject gf = r0.optJSONObject("gitFolder");
                            u = gf != null ? gf.optString("folderUri", "") : r0.optString("folderUri", "");
                        }
                        if (u.startsWith("file://")) {
                            String decoded = java.net.URLDecoder.decode(u.substring(7), "UTF-8");
                            if (new File(decoded).exists()) {
                                obj.put("projectResources", exPr);
                                return obj.toString(2).replace("\\/", "/").getBytes(StandardCharsets.UTF_8);
                            }
                        }
                    }
                } catch (Exception ignored) {
                }
            }

            Map<String, File> roots = resolveProjectRoots(cfg);
            Map<String, File> lowerRoots = new java.util.HashMap<>();
            for (Map.Entry<String, File> e : roots.entrySet()) {
                if (e.getKey() != null && e.getValue() != null) {
                    lowerRoots.put(e.getKey().toLowerCase(Locale.US), e.getValue());
                }
            }

            String projName = obj.optString("name", "").trim();
            File matchedDir = lowerRoots.get(projName.toLowerCase(Locale.US));
            JSONObject pr = obj.optJSONObject("projectResources");
            JSONArray resources = pr != null ? pr.optJSONArray("resources") : null;

            if (matchedDir == null && resources != null) {
                for (int i = 0; i < resources.length(); i++) {
                    JSONObject r = resources.optJSONObject(i);
                    if (r == null) continue;
                    JSONObject gf = r.optJSONObject("gitFolder");
                    String u = gf != null ? gf.optString("folderUri", "") : r.optString("folderUri", "");
                    if (u.isEmpty()) continue;
                    String s = u.toLowerCase(Locale.US).startsWith("file://") ? u.substring(7) : u;
                    try { s = java.net.URLDecoder.decode(s, "UTF-8"); } catch (Exception ignored) {}
                    s = s.replace('\\', '/');
                    while (s.endsWith("/")) s = s.substring(0, s.length() - 1);
                    int slash = s.lastIndexOf('/');
                    String base = (slash >= 0 ? s.substring(slash + 1) : s).trim().toLowerCase(Locale.US);
                    if (!base.isEmpty() && lowerRoots.containsKey(base)) {
                        matchedDir = lowerRoots.get(base);
                        break;
                    }
                }
            }

            if (matchedDir == null && !projName.isEmpty()) {
                File baseProjects = cfg.effectiveProjectsSaveDir(defaultProjectsDir);
                String safe = SyncPathRules.sanitizeProjectName(projName);
                if (baseProjects != null && !safe.isEmpty()) {
                    matchedDir = new File(baseProjects, safe);
                    if (!matchedDir.exists()) matchedDir.mkdirs();
                }
            }

            if (matchedDir != null) {
                String localUri = android.net.Uri.fromFile(matchedDir).toString();
                if (pr == null || resources == null || resources.length() == 0) {
                    JSONObject newPr = new JSONObject();
                    JSONArray newArr = new JSONArray();
                    JSONObject resItem = new JSONObject();
                    resItem.put("folderUri", localUri);
                    newArr.put(resItem);
                    newPr.put("resources", newArr);
                    obj.put("projectResources", newPr);
                } else {
                    for (int i = 0; i < resources.length(); i++) {
                        JSONObject r = resources.optJSONObject(i);
                        if (r == null) continue;
                        JSONObject gf = r.optJSONObject("gitFolder");
                        if (gf != null && gf.has("folderUri")) {
                            gf.put("folderUri", localUri);
                        } else if (r.has("folderUri")) {
                            r.put("folderUri", localUri);
                        }
                    }
                }
            }
            return obj.toString(2).replace("\\/", "/").getBytes(StandardCharsets.UTF_8);
        } catch (Exception ignored) {
            return incomingBytes;
        }
    }

    private void walkChatDir(File dir, String relPrefix, SyncConfig cfg, long maxBytes, Map<String, LocalItem> out) {
        File[] children = dir.listFiles();
        if (children == null) return;
        for (File child : children) {
            String rel = relPrefix + "/" + child.getName();
            if (!SyncPathRules.isAllowedChatRelPath(rel, cfg.skipSystemLogs)) continue;
            if (child.isDirectory()) {
                walkChatDir(child, rel, cfg, maxBytes, out);
            } else if (child.isFile()) {
                String key = SyncPathRules.CHATS_PREFIX + rel;
                if (!SyncPathRules.isValidSyncKey(key)) continue;
                if (SyncPathRules.isChatKeyExcludedByConfig(key, cfg)) continue;
                boolean isConvDb = child.getName().endsWith(".db") && rel.startsWith("conversations/");
                long effectiveMax = isConvDb ? Math.max(maxBytes, 150L * 1024L * 1024L) : maxBytes;
                if (child.length() > effectiveMax) {
                    protectKey(key, "exceeds max size (" + (child.length() / (1024L * 1024L)) + " MB)");
                    continue;
                }
                if (child.getName().endsWith(".db")) {
                    addSqliteEntry(key, child, cfg.deviceId, out);
                } else {
                    addFileEntry(key, child, cfg.deviceId, "chats", "", out);
                }
            }
        }
    }

    private void addSqliteEntry(String key, File dbFile, String deviceId, Map<String, LocalItem> out) {
        try {
            byte[] data = SqliteSyncHelper.readStandaloneDbBytes(dbFile, tempDir);
            String hash = Sha256.of(new ByteArrayInputStream(data));
            SqliteSyncHelper.ConversationDigest digest = SqliteSyncHelper.computeConversationDigest(data, tempDir);
            String contentHash = digest != null ? digest.contentHash : "";
            int stepCount = digest != null ? digest.stepCount : 0;
            long mtime = dbFile.lastModified();
            File wal = new File(dbFile.getParentFile(), dbFile.getName() + "-wal");
            if (wal.isFile() && wal.lastModified() > mtime) {
                mtime = wal.lastModified();
            }
            SyncManifest.Entry entry = new SyncManifest.Entry(
                    key, hash, data.length, mtime, false, deviceId, "chats", "", "", contentHash, stepCount);
            if (digest != null) {
                entry.genCount = digest.genCount;
                entry.execCount = digest.execCount;
                entry.parentCount = digest.parentCount;
                entry.battleCount = digest.battleCount;
            }
            out.put(key, new LocalItem(entry, dbFile, data));
        } catch (Exception e) {
            Log.w(TAG, "Skip unreadable sqlite db " + key + ": " + e.getMessage());
            protectKey(key, "locked or unreadable chat DB (" + e.getMessage() + ")");
        }
    }

    private void scanProjects(SyncConfig cfg, long maxBytes, boolean includeDedicated, Map<String, LocalItem> out) {
        Set<String> disabledOrDedicated = new HashSet<>();
        if (cfg.projectMappings != null) {
            for (SyncConfig.ProjectMapping m : cfg.projectMappings) {
                if (!m.enabled || (!includeDedicated && m.hasDedicatedRepo())) {
                    disabledOrDedicated.add(m.name);
                }
            }
        }
        Map<String, File> projectRoots = resolveProjectRoots(cfg);
        for (Map.Entry<String, File> pe : projectRoots.entrySet()) {
            String projectName = pe.getKey();
            if (disabledOrDedicated.contains(projectName)) continue;
            File rootDir = pe.getValue();
            if (rootDir == null || !rootDir.isDirectory()) continue;
            List<String> ignores = SyncPathRules.mergeGitIgnorePatterns(rootDir, cfg.ignorePatterns);
            walkProjectDir(rootDir, projectName, "", ignores, maxBytes, cfg.deviceId, out);
        }
    }

    private void walkProjectDir(File dir, String projectName, String relDir,
                                List<String> ignores, long maxBytes, String deviceId,
                                Map<String, LocalItem> out) {
        File[] children = dir.listFiles();
        if (children == null) return;
        for (File child : children) {
            String rel = relDir.isEmpty() ? child.getName() : (relDir + "/" + child.getName());
            if (SyncPathRules.isIgnoredFile(rel, ignores)) continue;
            if (child.isDirectory()) {
                walkProjectDir(child, projectName, rel, ignores, maxBytes, deviceId, out);
            } else if (child.isFile()) {
                String key = SyncPathRules.FILES_PREFIX + projectName + "/" + rel;
                if (!SyncPathRules.isValidSyncKey(key)) continue;
                if (child.length() > maxBytes) {
                    protectKey(key, "exceeds max size (" + (child.length() / (1024L * 1024L)) + " MB)");
                    continue;
                }
                addFileEntry(key, child, deviceId, "files", projectName, out);
            }
        }
    }

    private void addFileEntry(String key, File file, String deviceId, String category,
                              String project, Map<String, LocalItem> out) {
        try {
            String hash;
            String contentHash = "";
            if (SyncPathRules.isAnnotationKey(key)) {
                byte[] bytes = SqliteSyncHelper.readAllBytes(file);
                hash = Sha256.of(new ByteArrayInputStream(bytes));
                contentHash = SyncPathRules.computeAnnotationContentHash(bytes);
            } else if (("files".equals(category) || key.startsWith("chats/brain/"))
                    && file.length() > 0 && file.length() <= 5 * 1024 * 1024) {
                byte[] bytes = SqliteSyncHelper.readAllBytes(file);
                hash = Sha256.of(new ByteArrayInputStream(bytes));
                if (SyncPathRules.isLikelyTextBytes(bytes)) {
                    contentHash = SyncPathRules.computeNormalizedTextHash(bytes);
                }
            } else {
                hash = Sha256.of(file);
            }
            SyncManifest.Entry entry = new SyncManifest.Entry(
                    key, hash, file.length(), file.lastModified(), false, deviceId, category, project,
                    "", contentHash, 0);
            out.put(key, new LocalItem(entry, file, null));
        } catch (Exception e) {
            Log.w(TAG, "Skip unreadable file " + key + ": " + e.getMessage());
            protectKey(key, "unreadable local file (" + e.getMessage() + ")");
        }
    }

    /** Resolves all project roots: effectiveProjectsSaveDir + defaultProjectsDir + projectParentDirs + explicit projectMappings. */
    public Map<String, File> resolveProjectRoots(SyncConfig cfg) {
        Map<String, File> roots = new LinkedHashMap<>();
        File customBase = cfg.effectiveProjectsSaveDir(defaultProjectsDir);
        if (cfg.includeDefaultProjects && defaultProjectsDir != null && defaultProjectsDir.isDirectory()) {
            addChildDirs(defaultProjectsDir, roots);
        }
        if (customBase != null && !customBase.equals(defaultProjectsDir) && customBase.isDirectory()) {
            addChildDirs(customBase, roots);
        }
        if (cfg.projectParentDirs != null) {
            for (String parentPath : cfg.projectParentDirs) {
                if (parentPath == null || parentPath.trim().isEmpty()) continue;
                File parentDir = new File(parentPath.trim());
                if (parentDir.isDirectory()) {
                    addChildDirs(parentDir, roots);
                }
            }
        }
        if (cfg.projectMappings != null) {
            for (SyncConfig.ProjectMapping m : cfg.projectMappings) {
                String safe = SyncPathRules.sanitizeProjectName(m.name);
                if (safe.isEmpty()) continue;
                if (m.localPath != null && !m.localPath.isEmpty()) {
                    roots.put(safe, new File(m.localPath));
                } else if (customBase != null) {
                    roots.put(safe, new File(customBase, safe));
                }
            }
        }
        return roots;
    }

    private static void addChildDirs(File parentDir, Map<String, File> out) {
        File[] kids = parentDir.listFiles();
        if (kids == null) return;
        for (File k : kids) {
            if (k.isDirectory() && !k.getName().startsWith(".")) {
                String safe = SyncPathRules.sanitizeProjectName(k.getName());
                if (!safe.isEmpty()) out.put(safe, k);
            }
        }
    }

    public File resolveLocalTarget(String key, SyncConfig cfg) throws IOException {
        if (!SyncPathRules.isValidSyncKey(key)) {
            throw new IOException("Invalid sync key: " + key);
        }
        if (SyncPathRules.isProjectDefKey(key)) {
            if (defaultProjectsDir == null) {
                throw new IOException("No projects directory available for " + key);
            }
            String fileName = key.substring(SyncPathRules.PROJECT_DEFS_PREFIX.length());
            File target = new File(defaultProjectsDir, fileName);
            if (!PathSafety.isInside(defaultProjectsDir, target)) {
                throw new IOException("Project def path escaped defaultProjectsDir: " + key);
            }
            return target;
        }
        if (key.startsWith(SyncPathRules.CHATS_PREFIX)) {
            String rel = key.substring(SyncPathRules.CHATS_PREFIX.length());
            File target = new File(appDataDir, rel);
            if (!PathSafety.isInside(appDataDir, target)) {
                throw new IOException("Chat path escaped appDataDir: " + key);
            }
            return target;
        }
        if (key.startsWith(SyncPathRules.FILES_PREFIX)) {
            String rest = key.substring(SyncPathRules.FILES_PREFIX.length());
            int slash = rest.indexOf('/');
            if (slash <= 0 || slash == rest.length() - 1) {
                throw new IOException("Malformed file sync key: " + key);
            }
            String projectName = SyncPathRules.sanitizeProjectName(rest.substring(0, slash));
            String relPath = rest.substring(slash + 1);
            if (projectName.isEmpty()) {
                throw new IOException("Invalid project name in key: " + key);
            }
            Map<String, File> roots = resolveProjectRoots(cfg);
            File projectRoot = roots.get(projectName);
            if (projectRoot == null) {
                File baseProjects = cfg.effectiveProjectsSaveDir(defaultProjectsDir);
                if (baseProjects == null) {
                    throw new IOException("No projects directory available for " + projectName);
                }
                projectRoot = new File(baseProjects, projectName);
                if (!PathSafety.isInside(baseProjects, projectRoot)) {
                    throw new IOException("Project root escaped projects save directory: " + projectName);
                }
            }
            File target = new File(projectRoot, relPath);
            if (!PathSafety.isInside(projectRoot, target)) {
                throw new IOException("File path escaped project root: " + key);
            }
            return target;
        }
        throw new IOException("Unsupported sync key namespace: " + key);
    }

    public void writePulledItem(String key, byte[] bytes, long mtimeMs, SyncConfig cfg) throws IOException {
        if (SyncPathRules.SUMMARIES_KEY.equals(key)) {
            SqliteSyncHelper.mergeSummariesJson(appDataDir, bytes, RuntimePaths.APP_DATA_DIR_NAME, resolveProjectRoots(cfg));
            return;
        }
        if (SyncPathRules.PROJECT_REGISTRY_KEY.equals(key)) {
            mergeProjectRegistryJson(bytes, cfg);
            return;
        }
        File target = resolveLocalTarget(key, cfg);
        File parent = target.getParentFile();
        if (parent != null && !parent.exists() && !parent.mkdirs() && !parent.isDirectory()) {
            throw new IOException("Failed to create parent directory: " + parent);
        }
        if (SyncPathRules.isProjectDefKey(key)) {
            byte[] remapped = remapProjectDefBytes(bytes, target, cfg);
            File tmp = new File(parent, target.getName() + ".agysync-tmp");
            try (FileOutputStream out = new FileOutputStream(tmp)) {
                out.write(remapped);
                out.flush();
                out.getFD().sync();
            }
            if (!tmp.renameTo(target)) {
                if (!target.delete() || !tmp.renameTo(target)) {
                    IoUtil.deleteQuietly(tmp);
                    throw new IOException("Failed atomic replace for " + target);
                }
            }
        } else if (key.startsWith("chats/conversations/") && target.getName().endsWith(".db")) {
            SqliteSyncHelper.writeDbAtomically(target, bytes);
        } else {
            File tmp = new File(parent, target.getName() + ".agysync-tmp");
            try (FileOutputStream out = new FileOutputStream(tmp)) {
                out.write(bytes);
                out.flush();
                out.getFD().sync();
            }
            if (!tmp.renameTo(target)) {
                if (!target.delete() || !tmp.renameTo(target)) {
                    IoUtil.deleteQuietly(tmp);
                    throw new IOException("Failed atomic replace for " + target);
                }
            }
        }
        if (mtimeMs > 0) {
            try {
                target.setLastModified(mtimeMs);
            } catch (Throwable ignored) {
            }
        }
    }

    public File saveConflictBackup(String key, byte[] losingBytes, boolean inlineSibling,
                                   String deviceTag, SyncConfig cfg) {
        try {
            String ts = new SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US).format(new Date());
            File dest;
            if (inlineSibling && key.startsWith(SyncPathRules.FILES_PREFIX)) {
                File orig = resolveLocalTarget(key, cfg);
                String name = orig.getName();
                int dot = name.lastIndexOf('.');
                String cleanTag = deviceTag != null ? deviceTag.replaceAll("[^A-Za-z0-9_-]", "") : "remote";
                String conflictName = dot > 0
                        ? name.substring(0, dot) + ".conflict-" + cleanTag + "-" + ts + name.substring(dot)
                        : name + ".conflict-" + cleanTag + "-" + ts;
                dest = new File(orig.getParentFile(), conflictName);
            } else {
                dest = new File(new File(new File(syncWorkDir, "conflicts"), ts), key);
            }
            File parent = dest.getParentFile();
            if (parent != null) parent.mkdirs();
            try (FileOutputStream out = new FileOutputStream(dest)) {
                out.write(losingBytes);
            }
            return dest;
        } catch (Exception e) {
            Log.w(TAG, "Could not write conflict backup for " + key + ": " + e.getMessage());
            return null;
        }
    }

    public void trashLocalItem(String key, SyncConfig cfg) {
        try {
            if (SyncPathRules.SUMMARIES_KEY.equals(key) || SyncPathRules.PROJECT_REGISTRY_KEY.equals(key)) return;
            File target = resolveLocalTarget(key, cfg);
            if (!target.isFile()) return;
            String ts = new SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US).format(new Date());
            File trashDest = new File(new File(new File(syncWorkDir, ".sync-trash"), ts), key);
            File parent = trashDest.getParentFile();
            if (parent != null) parent.mkdirs();
            if (!target.renameTo(trashDest)) {
                byte[] data = SqliteSyncHelper.readAllBytes(target);
                try (FileOutputStream out = new FileOutputStream(trashDest)) {
                    out.write(data);
                }
                IoUtil.deleteQuietly(target);
            }
        } catch (Exception e) {
            Log.w(TAG, "Failed trashing local item " + key + ": " + e.getMessage());
        }
    }
}
