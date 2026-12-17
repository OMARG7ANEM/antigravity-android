package com.agy.sync;

import java.io.IOException;
import java.util.List;
import java.util.Map;

/**
 * Common transport contract implemented by GitHubSyncProvider,
 * GoogleDriveSyncProvider, and FileSyncProvider (shared directory mode).
 */
public interface SyncProvider {

    interface ProgressCallback {
        void onProgress(String message, int current, int total);
    }

    /** Optional extended callback for per-file upload/pull byte progress and live activity logs. */
    interface RichProgressCallback extends ProgressCallback {
        void onFileProgress(String message, int current, int total,
                            String direction, String fileName, long loaded, long fileTotal, int pct);
        void onLog(String line);
    }

    final class TestResult {
        public final boolean ok;
        public final String message;

        public TestResult(boolean ok, String message) {
            this.ok = ok;
            this.message = message;
        }
    }

    String id();

    TestResult testConnection();

    /** Returns the remote manifest, or an empty SyncManifest if remote has not been initialized yet. */
    SyncManifest fetchRemoteManifest() throws IOException;

    /** Downloads the raw bytes for a single canonical sync key. */
    byte[] downloadFile(String key, SyncManifest.Entry entry) throws IOException;

    /**
     * Applies all pushed files, remote deletions, and updated sync-manifest.json
     * to the remote backend.
     */
    void applyBatch(
            SyncManifest newManifest,
            Map<String, byte[]> uploads,
            List<String> deletes,
            String summaryMessage,
            ProgressCallback progress
    ) throws IOException;
}
