package com.agy.sync;

import com.agy.util.AtomicFileWriter;
import com.agy.util.IoUtil;
import com.agy.util.PathSafety;
import com.agy.util.Sha256;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;
import java.util.zip.ZipOutputStream;

/**
 * Local File Archive (.agysync.zip) export/import AND Shared Sync Directory provider.
 * Uses standard ZIP format (100% compatible with sync-desktop/lib/zip.js) with
 * strict Zip Slip and key validation.
 */
public final class FileSyncProvider implements SyncProvider {

    private final File syncDir;

    public FileSyncProvider(File syncDir) {
        this.syncDir = syncDir;
    }

    @Override
    public String id() {
        return SyncConfig.PROVIDER_FILE;
    }

    @Override
    public TestResult testConnection() {
        if (syncDir == null) {
            return new TestResult(false, "No local sync folder configured (you can still use Export/Import .agysync.zip)");
        }
        if (!syncDir.exists() && !syncDir.mkdirs()) {
            return new TestResult(false, "Cannot create sync folder: " + syncDir.getAbsolutePath());
        }
        if (!syncDir.isDirectory() || !syncDir.canWrite()) {
            return new TestResult(false, "Sync folder is not writable: " + syncDir.getAbsolutePath());
        }
        return new TestResult(true, "Local sync folder ready: " + syncDir.getAbsolutePath());
    }

    @Override
    public SyncManifest fetchRemoteManifest() throws IOException {
        if (syncDir == null) {
            throw new IOException("No local sync directory configured");
        }
        File manifestFile = new File(syncDir, SyncManifest.MANIFEST_FILENAME);
        if (!manifestFile.isFile()) {
            return new SyncManifest();
        }
        byte[] data = SqliteSyncHelper.readAllBytes(manifestFile);
        return SyncManifest.fromJsonString(new String(data, StandardCharsets.UTF_8));
    }

    @Override
    public byte[] downloadFile(String key, SyncManifest.Entry entry) throws IOException {
        File target = resolveStoreFile(key);
        if (!target.isFile()) {
            throw new IOException("Missing file in sync folder: " + key);
        }
        return SqliteSyncHelper.readAllBytes(target);
    }

    @Override
    public void applyBatch(
            SyncManifest newManifest,
            Map<String, byte[]> uploads,
            List<String> deletes,
            String summaryMessage,
            ProgressCallback progress
    ) throws IOException {
        if (syncDir == null) {
            throw new IOException("No local sync directory configured");
        }
        if (!syncDir.exists() && !syncDir.mkdirs() && !syncDir.isDirectory()) {
            throw new IOException("Cannot create sync directory: " + syncDir.getAbsolutePath());
        }

        int total = (uploads != null ? uploads.size() : 0) + (deletes != null ? deletes.size() : 0) + 1;
        int done = 0;

        if (uploads != null) {
            for (Map.Entry<String, byte[]> up : uploads.entrySet()) {
                done++;
                if (progress != null) {
                    progress.onProgress("Writing " + up.getKey(), done, total);
                }
                File target = resolveStoreFile(up.getKey());
                File parent = target.getParentFile();
                if (parent != null && !parent.exists() && !parent.mkdirs() && !parent.isDirectory()) {
                    throw new IOException("Cannot create dir: " + parent);
                }
                File tmp = new File(parent, target.getName() + ".agysync-tmp");
                try (FileOutputStream out = new FileOutputStream(tmp)) {
                    out.write(up.getValue());
                    out.flush();
                }
                if (!tmp.renameTo(target)) {
                    if (!target.delete() || !tmp.renameTo(target)) {
                        IoUtil.deleteQuietly(tmp);
                        throw new IOException("Failed writing " + target);
                    }
                }
            }
        }

        if (deletes != null) {
            for (String delKey : deletes) {
                done++;
                if (progress != null) {
                    progress.onProgress("Removing " + delKey, done, total);
                }
                File target = resolveStoreFile(delKey);
                IoUtil.deleteQuietly(target);
            }
        }

        done++;
        if (progress != null) {
            progress.onProgress("Writing sync-manifest.json", done, total);
        }
        AtomicFileWriter.writeText(new File(syncDir, SyncManifest.MANIFEST_FILENAME), newManifest.toJsonString());
    }

    private File resolveStoreFile(String key) throws IOException {
        if (!SyncPathRules.isValidSyncKey(key)) {
            throw new IOException("Invalid sync key: " + key);
        }
        File payloadRoot = new File(syncDir, "payload");
        File target = new File(payloadRoot, key);
        if (!PathSafety.isInside(payloadRoot, target)) {
            throw new IOException("Sync folder path escape blocked: " + key);
        }
        return target;
    }

    // ---- .agysync.zip Archive Export & Import --------------------------------

    public static final class ArchiveSnapshot {
        public final SyncManifest manifest;
        public final Map<String, byte[]> payloads;

        public ArchiveSnapshot(SyncManifest manifest, Map<String, byte[]> payloads) {
            this.manifest = manifest;
            this.payloads = payloads;
        }
    }

    /** Writes a complete portable .agysync.zip archive to the given OutputStream. */
    public static int exportArchive(
            OutputStream out,
            SyncConfig cfg,
            Map<String, LocalSyncScanner.LocalItem> localItems,
            ProgressCallback progress
    ) throws IOException {
        SyncManifest manifest = new SyncManifest();
        manifest.updatedAt = System.currentTimeMillis();
        manifest.updatedByDeviceId = cfg.deviceId;
        manifest.updatedByDeviceName = cfg.deviceName;
        manifest.updatedByPlatform = "android";

        for (Map.Entry<String, LocalSyncScanner.LocalItem> e : localItems.entrySet()) {
            manifest.entries.put(e.getKey(), e.getValue().entry.copy());
        }

        int total = localItems.size() + 1;
        int done = 0;

        try (ZipOutputStream zos = new ZipOutputStream(out)) {
            ZipEntry manifestEntry = new ZipEntry(SyncManifest.MANIFEST_FILENAME);
            manifestEntry.setTime(manifest.updatedAt);
            zos.putNextEntry(manifestEntry);
            zos.write(manifest.toJsonString().getBytes(StandardCharsets.UTF_8));
            zos.closeEntry();
            done++;

            for (Map.Entry<String, LocalSyncScanner.LocalItem> item : localItems.entrySet()) {
                String key = item.getKey();
                done++;
                if (progress != null) {
                    progress.onProgress("Packing " + key, done, total);
                }
                byte[] data = item.getValue().readBytes();
                ZipEntry ze = new ZipEntry(SyncManifest.PAYLOAD_PREFIX + key);
                if (item.getValue().entry.mtimeMs > 0) {
                    ze.setTime(item.getValue().entry.mtimeMs);
                }
                zos.putNextEntry(ze);
                zos.write(data);
                zos.closeEntry();
            }
            zos.finish();
        }
        return localItems.size();
    }

    /** Reads and validates a .agysync.zip archive stream with strict Zip Slip protection. */
    public static ArchiveSnapshot readArchive(InputStream in, long maxEntryBytes) throws IOException {
        SyncManifest manifest = null;
        Map<String, byte[]> payloads = new HashMap<>();

        try (ZipInputStream zis = new ZipInputStream(in)) {
            ZipEntry ze;
            while ((ze = zis.getNextEntry()) != null) {
                if (ze.isDirectory()) {
                    zis.closeEntry();
                    continue;
                }
                String name = ze.getName().replace('\\', '/');
                while (name.startsWith("./")) name = name.substring(2);

                if (SyncManifest.MANIFEST_FILENAME.equals(name)) {
                    byte[] data = readBounded(zis, 16 * 1024 * 1024);
                    manifest = SyncManifest.fromJsonString(new String(data, StandardCharsets.UTF_8));
                } else if (name.startsWith(SyncManifest.PAYLOAD_PREFIX)) {
                    String key = name.substring(SyncManifest.PAYLOAD_PREFIX.length());
                    if (!SyncPathRules.isValidSyncKey(key)) {
                        zis.closeEntry();
                        continue;
                    }
                    byte[] data = readBounded(zis, maxEntryBytes);
                    payloads.put(key, data);
                }
                zis.closeEntry();
            }
        }

        if (manifest == null) {
            manifest = new SyncManifest();
        }
        // Ensure every payload present in the ZIP has a valid manifest entry
        for (Map.Entry<String, byte[]> p : payloads.entrySet()) {
            if (!manifest.entries.containsKey(p.getKey())) {
                try {
                    String sha = Sha256.of(new ByteArrayInputStream(p.getValue()));
                    manifest.entries.put(p.getKey(), new SyncManifest.Entry(
                            p.getKey(), sha, p.getValue().length,
                            manifest.updatedAt > 0 ? manifest.updatedAt : System.currentTimeMillis(),
                            false, manifest.updatedByDeviceId,
                            SyncManifest.Entry.inferCategory(p.getKey()),
                            SyncManifest.Entry.inferProject(p.getKey())));
                } catch (Exception ignored) {
                }
            }
        }
        return new ArchiveSnapshot(manifest, payloads);
    }

    private static byte[] readBounded(InputStream in, long maxBytes) throws IOException {
        ByteArrayOutputStream baos = new ByteArrayOutputStream();
        byte[] buf = new byte[16 * 1024];
        long total = 0;
        int n;
        while ((n = in.read(buf)) > 0) {
            total += n;
            if (total > maxBytes) {
                throw new IOException("Archive entry exceeds max allowed size (" + maxBytes + " bytes)");
            }
            baos.write(buf, 0, n);
        }
        return baos.toByteArray();
    }
}
