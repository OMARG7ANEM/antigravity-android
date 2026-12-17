package com.agy.sync;

import android.content.Context;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * Google Drive API v3 sync provider (drive.file scope).
 * Stores sync-manifest.json at the root AntigravitySync folder and mirrors
 * payload/chats/... and payload/files/... into readable subfolders with
 * appProperties.agySyncKey indexing for fast O(1) lookup and in-place updates.
 */
public final class GoogleDriveSyncProvider implements SyncProvider {

    private static final String DRIVE_API = "https://www.googleapis.com/drive/v3";
    private static final String DRIVE_UPLOAD = "https://www.googleapis.com/upload/drive/v3";
    private static final String FOLDER_MIME = "application/vnd.google-apps.folder";

    private final Context context;
    private final SyncConfig cfg;

    /** Cached folder relative path -> Drive folder ID. */
    private final Map<String, String> folderIdCache = new HashMap<>();
    /** Cached sync key (or "__manifest__") -> Drive file ID. */
    private final Map<String, String> fileIdByKey = new HashMap<>();

    public GoogleDriveSyncProvider(Context context, SyncConfig cfg) {
        this.context = context != null ? context.getApplicationContext() : null;
        this.cfg = cfg;
    }

    @Override
    public String id() {
        return SyncConfig.PROVIDER_GDRIVE;
    }

    private Map<String, String> authHeaders() throws IOException {
        String token = GoogleDriveOAuth.ensureAccessToken(context, cfg);
        Map<String, String> h = new HashMap<>();
        h.put("Authorization", "Bearer " + token);
        return h;
    }

    @Override
    public TestResult testConnection() {
        try {
            String rootId = ensureRootFolder();
            SyncHttp.Response r = SyncHttp.request(
                    "GET", DRIVE_API + "/about?fields=user(displayName,emailAddress)",
                    authHeaders(), null, null);
            String who = "";
            if (r.is2xx()) {
                JSONObject u = new JSONObject(r.text()).optJSONObject("user");
                if (u != null) {
                    who = u.optString("emailAddress", u.optString("displayName", ""));
                }
            }
            return new TestResult(true, "Connected to Google Drive"
                    + (who.isEmpty() ? "" : " (" + who + ")")
                    + " — folder '" + cfg.gdriveFolderName + "' [" + rootId.substring(0, Math.min(8, rootId.length())) + "…]");
        } catch (Exception e) {
            return new TestResult(false, "Google Drive check failed: " + e.getMessage());
        }
    }

    @Override
    public SyncManifest fetchRemoteManifest() throws IOException {
        fileIdByKey.clear();
        String rootId = ensureRootFolder();
        indexDriveFiles(rootId);

        String manifestId = fileIdByKey.get("__manifest__");
        if (manifestId == null) {
            manifestId = findDirectChildFile(rootId, SyncManifest.MANIFEST_FILENAME);
            if (manifestId != null) {
                fileIdByKey.put("__manifest__", manifestId);
            }
        }
        if (manifestId == null) {
            return new SyncManifest();
        }
        byte[] bytes = downloadDriveFileById(manifestId);
        return SyncManifest.fromJsonString(new String(bytes, StandardCharsets.UTF_8));
    }

    @Override
    public byte[] downloadFile(String key, SyncManifest.Entry entry) throws IOException {
        String fileId = fileIdByKey.get(key);
        if (fileId == null) {
            // Fallback lookup by appProperties
            fileId = findFileBySyncKey(key);
            if (fileId != null) {
                fileIdByKey.put(key, fileId);
            }
        }
        if (fileId == null) {
            throw new IOException("Google Drive file not found for sync key: " + key);
        }
        return downloadDriveFileById(fileId);
    }

    @Override
    public void applyBatch(
            SyncManifest newManifest,
            Map<String, byte[]> uploads,
            List<String> deletes,
            String summaryMessage,
            ProgressCallback progress
    ) throws IOException {
        String rootId = ensureRootFolder();
        int totalOps = (uploads != null ? uploads.size() : 0)
                + (deletes != null ? deletes.size() : 0) + 1;
        int done = 0;

        if (uploads != null) {
            for (Map.Entry<String, byte[]> up : uploads.entrySet()) {
                done++;
                String key = up.getKey();
                if (progress != null) {
                    progress.onProgress("Uploading " + key, done, totalOps);
                }
                String existingId = fileIdByKey.get(key);
                if (existingId != null) {
                    updateDriveFileMedia(existingId, up.getValue());
                } else {
                    String fullRel = SyncManifest.PAYLOAD_PREFIX + key;
                    int lastSlash = fullRel.lastIndexOf('/');
                    String dirRel = lastSlash > 0 ? fullRel.substring(0, lastSlash) : "";
                    String fileName = lastSlash >= 0 ? fullRel.substring(lastSlash + 1) : fullRel;
                    String parentId = ensureSubfolderPath(rootId, dirRel);
                    String createdId = createDriveFile(parentId, fileName, key, up.getValue(), "application/octet-stream");
                    fileIdByKey.put(key, createdId);
                }
            }
        }

        if (deletes != null) {
            for (String delKey : deletes) {
                done++;
                if (progress != null) {
                    progress.onProgress("Removing " + delKey, done, totalOps);
                }
                String existingId = fileIdByKey.remove(delKey);
                if (existingId != null) {
                    deleteDriveFile(existingId);
                }
            }
        }

        done++;
        if (progress != null) {
            progress.onProgress("Updating sync-manifest.json", done, totalOps);
        }
        byte[] manifestBytes = newManifest.toJsonString().getBytes(StandardCharsets.UTF_8);
        String manifestId = fileIdByKey.get("__manifest__");
        if (manifestId == null) {
            manifestId = findDirectChildFile(rootId, SyncManifest.MANIFEST_FILENAME);
        }
        if (manifestId != null) {
            updateDriveFileMedia(manifestId, manifestBytes);
        } else {
            manifestId = createDriveFile(rootId, SyncManifest.MANIFEST_FILENAME, "__manifest__",
                    manifestBytes, "application/json");
            fileIdByKey.put("__manifest__", manifestId);
        }
    }

    private String ensureRootFolder() throws IOException {
        if (cfg.gdriveFolderId != null && !cfg.gdriveFolderId.isEmpty()) {
            // Verify cached folder still exists and is not trashed
            SyncHttp.Response check = SyncHttp.request(
                    "GET", DRIVE_API + "/files/" + SyncHttp.urlEncode(cfg.gdriveFolderId)
                            + "?fields=id,name,trashed,mimeType",
                    authHeaders(), null, null);
            if (check.is2xx()) {
                try {
                    JSONObject obj = new JSONObject(check.text());
                    if (!obj.optBoolean("trashed", false) && FOLDER_MIME.equals(obj.optString("mimeType"))) {
                        folderIdCache.put("", cfg.gdriveFolderId);
                        return cfg.gdriveFolderId;
                    }
                } catch (Exception ignored) {
                }
            }
        }

        String folderName = (cfg.gdriveFolderName == null || cfg.gdriveFolderName.trim().isEmpty())
                ? "AntigravitySync" : cfg.gdriveFolderName.trim();
        String query = "name='" + escapeQuery(folderName) + "' and mimeType='" + FOLDER_MIME
                + "' and trashed=false and 'root' in parents";
        String found = searchFirstFileId(query);
        if (found == null) {
            found = createFolder("root", folderName);
        }
        cfg.gdriveFolderId = found;
        if (context != null) {
            cfg.save(context);
        }
        folderIdCache.put("", found);
        return found;
    }

    private String ensureSubfolderPath(String rootId, String relDir) throws IOException {
        if (relDir == null || relDir.isEmpty()) return rootId;
        String cached = folderIdCache.get(relDir);
        if (cached != null) return cached;

        String[] parts = relDir.split("/");
        String currentParent = rootId;
        StringBuilder acc = new StringBuilder();
        for (String seg : parts) {
            if (seg.isEmpty()) continue;
            if (acc.length() > 0) acc.append('/');
            acc.append(seg);
            String accPath = acc.toString();
            String id = folderIdCache.get(accPath);
            if (id == null) {
                String q = "name='" + escapeQuery(seg) + "' and mimeType='" + FOLDER_MIME
                        + "' and '" + escapeQuery(currentParent) + "' in parents and trashed=false";
                id = searchFirstFileId(q);
                if (id == null) {
                    id = createFolder(currentParent, seg);
                }
                folderIdCache.put(accPath, id);
            }
            currentParent = id;
        }
        return currentParent;
    }

    private void indexDriveFiles(String rootId) throws IOException {
        String pageToken = null;
        do {
            String q = "appProperties has { key='agySyncRoot' and value='" + escapeQuery(rootId)
                    + "' } and trashed=false";
            String url = DRIVE_API + "/files?q=" + SyncHttp.urlEncode(q)
                    + "&fields=nextPageToken,files(id,name,appProperties)&pageSize=1000";
            if (pageToken != null && !pageToken.isEmpty()) {
                url += "&pageToken=" + SyncHttp.urlEncode(pageToken);
            }
            SyncHttp.Response r = SyncHttp.request("GET", url, authHeaders(), null, null);
            if (!r.is2xx()) {
                throw new IOException("Google Drive list failed (" + r.code + "): " + r.text());
            }
            try {
                JSONObject obj = new JSONObject(r.text());
                JSONArray files = obj.optJSONArray("files");
                if (files != null) {
                    for (int i = 0; i < files.length(); i++) {
                        JSONObject f = files.optJSONObject(i);
                        if (f == null) continue;
                        String id = f.optString("id", "");
                        JSONObject props = f.optJSONObject("appProperties");
                        if (!id.isEmpty() && props != null) {
                            String syncKey = props.optString("agySyncKey", "");
                            if (!syncKey.isEmpty()) {
                                fileIdByKey.put(syncKey, id);
                            }
                        }
                    }
                }
                pageToken = obj.optString("nextPageToken", "");
            } catch (Exception e) {
                throw new IOException("Invalid Drive file listing", e);
            }
        } while (pageToken != null && !pageToken.isEmpty());
    }

    private String findDirectChildFile(String parentId, String fileName) throws IOException {
        String q = "name='" + escapeQuery(fileName) + "' and '" + escapeQuery(parentId)
                + "' in parents and trashed=false";
        return searchFirstFileId(q);
    }

    private String findFileBySyncKey(String syncKey) throws IOException {
        String q = "appProperties has { key='agySyncKey' and value='" + escapeQuery(syncKey)
                + "' } and trashed=false";
        return searchFirstFileId(q);
    }

    private String searchFirstFileId(String query) throws IOException {
        String url = DRIVE_API + "/files?q=" + SyncHttp.urlEncode(query)
                + "&fields=files(id,name)&pageSize=1";
        SyncHttp.Response r = SyncHttp.request("GET", url, authHeaders(), null, null);
        if (!r.is2xx()) {
            throw new IOException("Google Drive search failed (" + r.code + "): " + r.text());
        }
        try {
            JSONArray files = new JSONObject(r.text()).optJSONArray("files");
            if (files != null && files.length() > 0) {
                return files.getJSONObject(0).optString("id", null);
            }
            return null;
        } catch (Exception e) {
            return null;
        }
    }

    private String createFolder(String parentId, String name) throws IOException {
        JSONObject meta = new JSONObject();
        try {
            meta.put("name", name);
            meta.put("mimeType", FOLDER_MIME);
            JSONArray parents = new JSONArray();
            parents.put(parentId);
            meta.put("parents", parents);
        } catch (Exception ignored) {
        }
        SyncHttp.Response r = SyncHttp.request(
                "POST", DRIVE_API + "/files?fields=id", authHeaders(),
                meta.toString().getBytes(StandardCharsets.UTF_8), "application/json; charset=UTF-8");
        if (!r.is2xx()) {
            throw new IOException("Failed creating Drive folder '" + name + "' (" + r.code + "): " + r.text());
        }
        try {
            return new JSONObject(r.text()).getString("id");
        } catch (Exception e) {
            throw new IOException("Missing folder ID in Drive response", e);
        }
    }

    private String createDriveFile(String parentId, String name, String syncKey,
                                   byte[] content, String mimeType) throws IOException {
        String rootId = folderIdCache.get("");
        JSONObject meta = new JSONObject();
        try {
            meta.put("name", name);
            JSONArray parents = new JSONArray();
            parents.put(parentId);
            meta.put("parents", parents);
            JSONObject appProps = new JSONObject();
            appProps.put("agySyncKey", syncKey);
            if (rootId != null && !rootId.isEmpty()) {
                appProps.put("agySyncRoot", rootId);
            }
            meta.put("appProperties", appProps);
        } catch (Exception ignored) {
        }

        String boundary = "agysync_" + System.currentTimeMillis();
        ByteArrayOutputStream body = new ByteArrayOutputStream();
        body.write(("--" + boundary + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n")
                .getBytes(StandardCharsets.UTF_8));
        body.write(meta.toString().getBytes(StandardCharsets.UTF_8));
        body.write(("\r\n--" + boundary + "\r\nContent-Type: " + mimeType + "\r\n\r\n")
                .getBytes(StandardCharsets.UTF_8));
        body.write(content);
        body.write(("\r\n--" + boundary + "--\r\n").getBytes(StandardCharsets.UTF_8));

        SyncHttp.Response r = SyncHttp.request(
                "POST", DRIVE_UPLOAD + "/files?uploadType=multipart&fields=id",
                authHeaders(), body.toByteArray(), "multipart/related; boundary=" + boundary);
        if (!r.is2xx()) {
            throw new IOException("Drive upload failed for " + syncKey + " (" + r.code + "): " + r.text());
        }
        try {
            return new JSONObject(r.text()).getString("id");
        } catch (Exception e) {
            throw new IOException("Missing file id in Drive upload response", e);
        }
    }

    private void updateDriveFileMedia(String fileId, byte[] content) throws IOException {
        SyncHttp.Response r = SyncHttp.request(
                "PATCH", DRIVE_UPLOAD + "/files/" + SyncHttp.urlEncode(fileId) + "?uploadType=media",
                authHeaders(), content, "application/octet-stream");
        if (!r.is2xx()) {
            throw new IOException("Drive update failed (" + r.code + "): " + r.text());
        }
    }

    private byte[] downloadDriveFileById(String fileId) throws IOException {
        SyncHttp.Response r = SyncHttp.request(
                "GET", DRIVE_API + "/files/" + SyncHttp.urlEncode(fileId) + "?alt=media",
                authHeaders(), null, null);
        if (!r.is2xx()) {
            throw new IOException("Drive download failed (" + r.code + "): " + r.text());
        }
        return r.body;
    }

    private void deleteDriveFile(String fileId) throws IOException {
        SyncHttp.Response r = SyncHttp.request(
                "DELETE", DRIVE_API + "/files/" + SyncHttp.urlEncode(fileId),
                authHeaders(), null, null);
        if (!r.is2xx() && r.code != 404) {
            throw new IOException("Drive delete failed (" + r.code + "): " + r.text());
        }
    }

    private static String escapeQuery(String s) {
        return s == null ? "" : s.replace("\\", "\\\\").replace("'", "\\'");
    }
}
