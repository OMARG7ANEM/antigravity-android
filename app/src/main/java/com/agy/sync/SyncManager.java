package com.agy.sync;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkInfo;
import android.net.Uri;
import android.os.Build;
import android.os.FileObserver;
import android.util.Log;

import com.agy.runtime.RuntimePaths;
import com.agy.util.Sha256;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedList;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Singleton coordinator for Antigravity Android Sync across GitHub, Google Drive,
 * Local File (.agysync.zip / folder), AND multi-repository per-project sync
 * ("Sync All Projects at Once").
 */
public final class SyncManager {

    private static final String TAG = "SyncManager";
    private static final int MAX_LOG_LINES = 120;
    private static final int DELTA_MAX_CHAIN = 30;
    private static final long DELTA_MAX_CHAIN_BYTES = 16L * 1024L * 1024L;
    private static final int DELTA_MAX_PACKET_BYTES = 8 * 1024 * 1024;

    private static final class PendingConflict {
        final String id;
        final JSONObject payload;
        final CountDownLatch latch = new CountDownLatch(1);
        volatile JSONObject resolution;

        PendingConflict(String id, JSONObject payload) {
            this.id = id;
            this.payload = payload;
        }
    }

    private static final class ConflictApplyResult {
        final boolean chatsChanged;
        final int mergedDelta;
        final int pulledDelta;

        ConflictApplyResult(boolean chatsChanged, int mergedDelta, int pulledDelta) {
            this.chatsChanged = chatsChanged;
            this.mergedDelta = mergedDelta;
            this.pulledDelta = pulledDelta;
        }
    }

    private static final class ConvDownloadResult {
        final byte[] bytes;
        final SqliteSyncHelper.ConversationDigest digest;
        final SqliteSyncHelper.ConversationRowIndex rowIndex;
        final boolean viaDelta;
        final boolean pureFastForward;
        final int deltaCount;
        final long transferBytes;

        ConvDownloadResult(byte[] bytes, SqliteSyncHelper.ConversationDigest digest,
                           SqliteSyncHelper.ConversationRowIndex rowIndex,
                           boolean viaDelta, boolean pureFastForward, int deltaCount, long transferBytes) {
            this.bytes = bytes;
            this.digest = digest;
            this.rowIndex = rowIndex;
            this.viaDelta = viaDelta;
            this.pureFastForward = pureFastForward;
            this.deltaCount = deltaCount;
            this.transferBytes = transferBytes;
        }
    }

    public interface EventListener {
        void onSyncEvent(JSONObject event);
    }

    private static volatile SyncManager instance;

    private final Context appContext;
    private final RuntimePaths runtimePaths;
    private final File syncWorkDir;
    private final File stateFile;
    private final File tempDir;

    private final AtomicBoolean running = new AtomicBoolean(false);
    private final AtomicBoolean cancelRequested = new AtomicBoolean(false);
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final ScheduledExecutorService scheduler = Executors.newSingleThreadScheduledExecutor();
    private volatile ScheduledFuture<?> autoSyncTask;
    private volatile ScheduledFuture<?> watchSyncTask;
    private volatile ScheduledFuture<?> lanNotifyDebounceTask;
    private volatile FileObserver convObserver;
    private volatile DatagramSocket lanNotifySocket;
    private volatile Thread lanNotifyThread;
    private static final long APP_OPEN_PULL_COOLDOWN_MS = 25_000L;
    private volatile int watchBusyRetries = 0;
    private volatile long lastSyncFinishMs = 0L;
    private volatile long lastAppOpenPullMs = 0L;
    private volatile long watchIgnoreUntilMs = 0L;
    private volatile boolean activeSyncIsAuto = false;
    private volatile String activeSyncDirection = SyncPlanner.DIR_BIDIRECTIONAL;
    private volatile EventListener listener;

    private volatile String currentPhase = "idle";
    private volatile int progressCurrent = 0;
    private volatile int progressTotal = 0;
    private volatile PendingConflict activeConflict = null;
    private final LinkedList<String> recentLogs = new LinkedList<>();

    private SyncManager(Context context) {
        this.appContext = context.getApplicationContext();
        this.runtimePaths = new RuntimePaths(this.appContext);
        this.syncWorkDir = new File(runtimePaths.getGeminiDir(), "antigravity-sync");
        this.stateFile = new File(syncWorkDir, "state.json");
        this.tempDir = new File(appContext.getCacheDir(), "agy-sync-tmp");
        if (!syncWorkDir.exists()) syncWorkDir.mkdirs();
        if (!tempDir.exists()) tempDir.mkdirs();
    }

    public static SyncManager getInstance(Context context) {
        if (instance == null) {
            synchronized (SyncManager.class) {
                if (instance == null) {
                    instance = new SyncManager(context);
                }
            }
        }
        return instance;
    }

    public void setEventListener(EventListener listener) {
        this.listener = listener;
    }

    public SyncConfig getConfig() {
        return SyncConfig.load(appContext);
    }

    public JSONObject saveConfig(String jsonStr) {
        JSONObject resp = new JSONObject();
        try {
            JSONObject obj = new JSONObject(jsonStr);
            SyncConfig cfg = SyncConfig.load(appContext);
            String oldSaveDir = cfg.effectiveProjectsSaveDir(runtimePaths.getProjectsDir()).getAbsolutePath();
            cfg.applyUpdateJson(obj);
            String newSaveDir = cfg.effectiveProjectsSaveDir(runtimePaths.getProjectsDir()).getAbsolutePath();
            if (!oldSaveDir.equals(newSaveDir)) {
                File newDirFile = new File(newSaveDir);
                if (!newDirFile.exists()) newDirFile.mkdirs();
                // Rebase any project mappings that used the previous default folder onto the new save folder
                List<SyncConfig.ProjectMapping> rebased = new ArrayList<>();
                String appDefaultPath = runtimePaths.getProjectsDir().getAbsolutePath();
                for (SyncConfig.ProjectMapping m : cfg.projectMappings) {
                    String lp = m.localPath != null ? m.localPath : "";
                    boolean wasDefault = lp.isEmpty()
                            || lp.startsWith(oldSaveDir + File.separator)
                            || lp.startsWith(appDefaultPath + File.separator);
                    if (wasDefault) {
                        rebased.add(new SyncConfig.ProjectMapping(
                                m.name, new File(newDirFile, m.name).getAbsolutePath(),
                                m.enabled, m.githubRepo, m.githubBranch, m.githubBasePath,
                                m.githubToken, m.syncDirection));
                    } else {
                        rebased.add(m);
                    }
                }
                cfg.projectMappings = rebased;
            }
            cfg.save(appContext);
            if (!oldSaveDir.equals(newSaveDir) || obj.has("projectMappings")) {
                LocalSyncScanner sc = createScanner();
                SqliteSyncHelper.rebaseProjectDefUris(
                        runtimePaths.getProjectsDir(),
                        cfg.effectiveProjectsSaveDir(runtimePaths.getProjectsDir()),
                        sc.resolveProjectRoots(cfg));
                // Reset project baseline for any project whose local folder changed so Sync pulls cleanly instead of deleting!
                SyncManifest.LocalState st = SyncManifest.LocalState.load(stateFile);
                boolean stateChanged = false;
                for (SyncConfig.ProjectMapping m : cfg.projectMappings) {
                    SyncManifest.ProjectState ps = st.projectStates.get(m.name);
                    if (ps != null && m.localPath != null && !m.localPath.isEmpty()
                            && !m.localPath.equals(ps.lastLocalDir)) {
                        ps.baseEntries.clear();
                        ps.lastCommitSha = "";
                        ps.lastLocalDir = m.localPath;
                        stateChanged = true;
                    }
                }
                if (stateChanged) st.save(stateFile);
            }
            rescheduleAutoSync();
            resp.put("ok", true);
            resp.put("config", cfg.toPublicJson());
            emitEvent("config_updated", resp);
        } catch (Exception e) {
            putError(resp, "Invalid config: " + e.getMessage());
        }
        return resp;
    }

    public JSONObject getStatusJson() {
        SyncConfig cfg = SyncConfig.load(appContext);
        SyncManifest.LocalState st = SyncManifest.LocalState.load(stateFile);
        JSONObject o = new JSONObject();
        try {
            o.put("ok", true);
            o.put("running", running.get());
            o.put("isAuto", activeSyncIsAuto);
            o.put("direction", activeSyncDirection);
            o.put("phase", currentPhase);
            o.put("progressCurrent", progressCurrent);
            o.put("progressTotal", progressTotal);
            o.put("provider", cfg.provider);
            o.put("autoSyncEnabled", cfg.autoSyncEnabled);
            o.put("autoSyncIntervalMinutes", cfg.autoSyncIntervalMinutes);
            o.put("watchSyncActive", convObserver != null);
            o.put("lanSyncEnabled", cfg.lanSyncEnabled);
            o.put("lastSyncAt", st.lastSyncAt);
            o.put("lastProvider", st.lastProvider);
            o.put("lastSummary", st.lastSummary);
            o.put("lastError", st.lastError);
            o.put("trackedCount", st.baseEntries.size());
            o.put("appDataDir", runtimePaths.getAppDataDir().getAbsolutePath());
            o.put("defaultProjectsDir", cfg.effectiveProjectsSaveDir(runtimePaths.getProjectsDir()).getAbsolutePath());

            JSONObject pStates = new JSONObject();
            for (Map.Entry<String, SyncManifest.ProjectState> pe : st.projectStates.entrySet()) {
                pStates.put(pe.getKey(), pe.getValue().toSummaryJson());
            }
            o.put("projectStates", pStates);
            PendingConflict pc = activeConflict;
            if (pc != null && pc.payload != null) {
                o.put("pendingConflict", pc.payload);
            }

            synchronized (recentLogs) {
                o.put("logs", new JSONArray(recentLogs));
            }
        } catch (Exception ignored) {
        }
        return o;
    }

    // ---- Auto-Sync Scheduler ------------------------------------------------

    public synchronized void rescheduleAutoSync() {
        if (autoSyncTask != null) {
            autoSyncTask.cancel(false);
            autoSyncTask = null;
        }
        SyncConfig cfg = SyncConfig.load(appContext);
        SyncJobService.scheduleOrCancel(appContext, cfg);
        if (!cfg.autoSyncEnabled) {
            rescheduleWatchSync();
            return;
        }
        long minutes = Math.max(1, cfg.autoSyncIntervalMinutes);
        appendLog("Auto-sync scheduled every " + minutes + " min (" + cfg.provider + " + project repos + JobScheduler)");
        autoSyncTask = scheduler.scheduleWithFixedDelay(new Runnable() {
            @Override
            public void run() {
                runBackgroundAutoSyncBlocking();
            }
        }, minutes, minutes, TimeUnit.MINUTES);
        rescheduleWatchSync();
    }

    /** Returns true if a sync already completed within the last `windowMs` (prevents redundant JobScheduler startup bursts). */
    public boolean isRecentlySynced(long windowMs) {
        if (running.get()) return true;
        long now = System.currentTimeMillis();
        if (lastSyncFinishMs > 0L && (now - lastSyncFinishMs) < windowMs) return true;
        try {
            SyncManifest.LocalState st = SyncManifest.LocalState.load(stateFile);
            if (st.lastSyncAt > 0L && (now - st.lastSyncAt) < windowMs) return true;
        } catch (Throwable ignored) {
        }
        return false;
    }

    /**
     * Checks remote on app open and pulls ONLY if there are new remote chats/files.
     * Never pushes local edits and never overwrites unpushed local changes.
     */
    public void triggerAppOpenPullAsync() {
        try {
            if (running.get()) return;
            long now = System.currentTimeMillis();
            if (lastAppOpenPullMs > 0L && (now - lastAppOpenPullMs) < APP_OPEN_PULL_COOLDOWN_MS) return;
            if (lastSyncFinishMs > 0L && (now - lastSyncFinishMs) < APP_OPEN_PULL_COOLDOWN_MS) return;
            SyncConfig cfg = SyncConfig.load(appContext);
            if (!cfg.hasGlobalStoreConfigured() && !hasAnyDedicatedProjects(cfg)) return;
            if (!SyncConfig.PROVIDER_FILE.equals(cfg.provider) && !isNetworkConnected()) return;
            lastAppOpenPullMs = now;
            worker.execute(new Runnable() {
                @Override
                public void run() {
                    try {
                        if (running.get()) return;
                        runSyncInternal(SyncPlanner.DIR_PULL_NEW, false, true, false, null, false);
                    } catch (Throwable t) {
                        Log.w(TAG, "App-open pull error: " + t.getMessage());
                    }
                }
            });
        } catch (Throwable t) {
            Log.w(TAG, "triggerAppOpenPullAsync failed: " + t.getMessage());
        }
    }

    /** Shared background auto-sync entrypoint invoked by both in-process timer and Android JobScheduler. */
    public void runBackgroundAutoSyncBlocking() {
        try {
            SyncConfig latest = SyncConfig.load(appContext);
            if (!latest.autoSyncEnabled) return;
            if (!SyncConfig.PROVIDER_FILE.equals(latest.provider) && !isNetworkConnected()) {
                appendLog("Auto-sync skipped: offline");
                return;
            }
            if (!running.get()) {
                runSyncInternal(SyncPlanner.DIR_PULL_NEW, false, true, false, null, false);
            }
        } catch (Throwable t) {
            Log.w(TAG, "Auto-sync cycle error: " + t.getMessage());
        }
    }

    public synchronized void stopAutoSync() {
        if (autoSyncTask != null) {
            autoSyncTask.cancel(false);
            autoSyncTask = null;
        }
        stopWatchSync();
        stopLanNotifyListener();
    }

    /** Immediately cancels an active sync, aborting any in-flight HTTP/LAN sockets and pending conflict prompts. */
    public JSONObject cancelSync() {
        JSONObject resp = new JSONObject();
        try {
            if (!running.get()) {
                resp.put("ok", true);
                resp.put("message", "No sync is currently running");
                return resp;
            }
            cancelRequested.set(true);
            PendingConflict pc = activeConflict;
            if (pc != null) {
                try {
                    JSONObject cancelRes = new JSONObject();
                    cancelRes.put("choice", "skip");
                    cancelRes.put("cancelled", true);
                    pc.resolution = cancelRes;
                } catch (Exception ignored) {
                }
                activeConflict = null;
                pc.latch.countDown();
            }
            SyncHttp.abortActiveRequests();
            LanSyncProvider.abortActiveSockets();
            appendLog("[WARN] Cancellation requested — stopping active transfer...");
            resp.put("ok", true);
            resp.put("message", "Cancelling active sync...");
        } catch (Exception e) {
            putError(resp, e.getMessage());
        }
        return resp;
    }

    /** Applies a 1-tap pairing code from PC (agysync://pair?u=...&s=...&n=...) and tests LAN connection. */
    public JSONObject applyLanPairCode(String rawCode) {
        JSONObject resp = new JSONObject();
        try {
            LanSyncProvider.PairCodeInfo parsed = LanSyncProvider.parsePairCode(rawCode);
            if (parsed == null) {
                putError(resp, "Invalid pairing code (copy the agysync://pair?... code from PC Sync Settings)");
                return resp;
            }
            SyncConfig cfg = SyncConfig.load(appContext);
            cfg.lanSyncEnabled = true;
            cfg.lanPeerUrl = parsed.url;
            cfg.lanSyncSecret = parsed.secret;
            cfg.lanSyncProjects = true;
            cfg.save(appContext);
            rescheduleAutoSync();
            appendLog("[LAN] Paired with " + (parsed.deviceName.isEmpty() ? parsed.url : parsed.deviceName) + " — testing connection...");
            resp.put("ok", true);
            resp.put("config", cfg.toPublicJson());
            resp.put("message", "Paired with " + (parsed.deviceName.isEmpty() ? parsed.url : parsed.deviceName));
            emitEvent("config_updated", resp);
            testLanConnectionAsync();
        } catch (Exception e) {
            putError(resp, "Failed applying pair code: " + e.getMessage());
        }
        return resp;
    }

    /**
     * Watches $HOME/.gemini/antigravity-app/conversations/ for chat edits and schedules a
     * fast delta-only sync ~15s after activity settles (Watch-on-Idle).
     */
    @SuppressWarnings("deprecation")
    public synchronized void rescheduleWatchSync() {
        stopWatchSync();
        stopLanNotifyListener();
        SyncConfig cfg = SyncConfig.load(appContext);
        if (cfg.watchSyncEnabled && cfg.lanSyncEnabled && cfg.hasLanPeerConfigured()) {
            startLanNotifyListener();
        }
        if (!cfg.watchSyncEnabled || !cfg.syncChats) return;
        final File convDir = new File(runtimePaths.getAppDataDir(), "conversations");
        if (!convDir.isDirectory()) return;
        final long debounceMs = Math.max(5L, cfg.watchDebounceSeconds) * 1000L;
        // Ignore Antigravity Core's own boot/reload -wal touches for 20s so reopening/reloading never triggers a bogus sync
        watchIgnoreUntilMs = System.currentTimeMillis() + 20_000L;
        try {
            final int mask = FileObserver.MODIFY | FileObserver.CLOSE_WRITE | FileObserver.MOVED_TO | FileObserver.CREATE;
            FileObserver obs = new FileObserver(convDir.getAbsolutePath(), mask) {
                @Override
                public void onEvent(int event, String path) {
                    if (path == null || path.endsWith(".agysync-tmp") || path.endsWith("-shm")) return;
                    if (!path.endsWith(".db") && !path.endsWith(".db-wal") && !path.endsWith(".pb")) return;
                    long now = System.currentTimeMillis();
                    if (running.get() || now < watchIgnoreUntilMs || (now - lastSyncFinishMs) < 15_000L) return;
                    scheduleWatchTrigger(convDir, debounceMs);
                }
            };
            obs.startWatching();
            convObserver = obs;
            appendLog("[Watch] Smart Watch Sync active on conversations/ (" + (debounceMs / 1000L) + "s idle debounce)");
        } catch (Throwable t) {
            Log.w(TAG, "Smart Watch Sync unavailable: " + t.getMessage());
        }
    }

    private synchronized void scheduleWatchTrigger(final File convDir, final long delayMs) {
        // Push is strictly manual (triggered only when user presses Sync), so local
        // conversation writes never auto-push in the background.
        if (watchSyncTask != null) {
            watchSyncTask.cancel(false);
            watchSyncTask = null;
        }
    }

    public synchronized void stopWatchSync() {
        if (watchSyncTask != null) {
            watchSyncTask.cancel(false);
            watchSyncTask = null;
        }
        if (convObserver != null) {
            try { convObserver.stopWatching(); } catch (Throwable ignored) {}
            convObserver = null;
        }
        watchBusyRetries = 0;
    }

    /** Listens for tiny UDP change notifications from the PC on Home Wi-Fi and triggers an instant LAN pull. */
    private synchronized void startLanNotifyListener() {
        stopLanNotifyListener();
        Thread t = new Thread(new Runnable() {
            @Override
            public void run() {
                DatagramSocket sock = null;
                try {
                    sock = new DatagramSocket(null);
                    sock.setReuseAddress(true);
                    sock.bind(new InetSocketAddress(LanSyncProvider.LAN_DISCOVERY_PORT));
                    sock.setSoTimeout(3000);
                    lanNotifySocket = sock;
                    byte[] buf = new byte[2048];
                    while (!Thread.currentThread().isInterrupted() && lanNotifySocket == sock) {
                        try {
                            DatagramPacket pkt = new DatagramPacket(buf, buf.length);
                            sock.receive(pkt);
                            String text = new String(pkt.getData(), 0, pkt.getLength(), StandardCharsets.UTF_8).trim();
                            if (!text.startsWith("{")) continue;
                            JSONObject obj = new JSONObject(text);
                            if (!"antigravity-lan-notify".equals(obj.optString("service", ""))) continue;
                            final String scope = obj.optString("scope", "chats");
                            final String proj = obj.optString("project", "");
                            final String peer = obj.optString("deviceName", "PC");
                            if (running.get() || (System.currentTimeMillis() - lastSyncFinishMs) < 3000L) continue;
                            scheduleLanNotifySync(scope, proj, peer);
                        } catch (java.net.SocketTimeoutException ignored) {
                        }
                    }
                } catch (Throwable ignored) {
                } finally {
                    if (sock != null) {
                        try { sock.close(); } catch (Throwable ignored) {}
                    }
                }
            }
        }, "agy-lan-notify");
        t.setDaemon(true);
        lanNotifyThread = t;
        t.start();
    }

    private synchronized void scheduleLanNotifySync(final String scope, final String projectName, final String peerName) {
        if (lanNotifyDebounceTask != null) {
            lanNotifyDebounceTask.cancel(false);
            lanNotifyDebounceTask = null;
        }
        lanNotifyDebounceTask = scheduler.schedule(new Runnable() {
            @Override
            public void run() {
                try {
                    if (running.get()) return;
                    SyncConfig cfg = SyncConfig.load(appContext);
                    if (!cfg.lanSyncEnabled || !cfg.hasLanPeerConfigured() || !isOnWifi()) return;
                    if ("project".equals(scope) && projectName != null && !projectName.isEmpty() && cfg.lanSyncProjects) {
                        appendLog("[LAN Live] " + peerName + " updated " + projectName + " — pulling over Wi-Fi...");
                        runSyncInternal(SyncPlanner.DIR_PULL_NEW, false, true, false, projectName, false);
                    } else if (cfg.syncChats) {
                        appendLog("[LAN Live] " + peerName + " updated chats — pulling over Wi-Fi...");
                        runSyncInternal(SyncPlanner.DIR_PULL_NEW, false, true, false, null, true);
                    }
                } catch (Throwable ignored) {
                }
            }
        }, 2000L, TimeUnit.MILLISECONDS);
    }

    private synchronized void stopLanNotifyListener() {
        if (lanNotifyDebounceTask != null) {
            lanNotifyDebounceTask.cancel(false);
            lanNotifyDebounceTask = null;
        }
        DatagramSocket s = lanNotifySocket;
        lanNotifySocket = null;
        if (s != null) {
            try { s.close(); } catch (Throwable ignored) {}
        }
        Thread t = lanNotifyThread;
        lanNotifyThread = null;
        if (t != null) {
            try { t.interrupt(); } catch (Throwable ignored) {}
        }
    }

    private void postSyncNotification(String title, String body) {
        try {
            NotificationManager nm = (NotificationManager) appContext.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return;
            final String channelId = "agy_sync";
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                NotificationChannel ch = new NotificationChannel(
                        channelId, "Antigravity Sync", NotificationManager.IMPORTANCE_DEFAULT);
                ch.setDescription("Background chat & project sync updates");
                nm.createNotificationChannel(ch);
            }
            Intent launch = appContext.getPackageManager().getLaunchIntentForPackage(appContext.getPackageName());
            PendingIntent pi = null;
            if (launch != null) {
                launch.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
                int flags = PendingIntent.FLAG_UPDATE_CURRENT;
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    flags |= PendingIntent.FLAG_IMMUTABLE;
                }
                pi = PendingIntent.getActivity(appContext, 45170, launch, flags);
            }
            int icon = appContext.getResources().getIdentifier("ic_notification", "drawable", appContext.getPackageName());
            if (icon == 0) icon = android.R.drawable.stat_notify_sync;
            Notification.Builder b = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                    ? new Notification.Builder(appContext, channelId)
                    : new Notification.Builder(appContext);
            b.setContentTitle(title)
                    .setContentText(body)
                    .setSmallIcon(icon)
                    .setAutoCancel(true);
            if (pi != null) b.setContentIntent(pi);
            nm.notify("agy_sync_pull", 45170, b.build());
        } catch (Throwable ignored) {
        }
    }

    // ---- Backups, Storage Health, Remote Compaction & LAN Discovery ---------

    public JSONObject listBackupsJson() {
        return SyncMaintenance.listBackups(syncWorkDir, runtimePaths.getAppDataDir());
    }

    public JSONObject restoreBackup(String id) {
        if (running.get()) {
            JSONObject err = new JSONObject();
            putError(err, "Cannot restore while a sync is running");
            return err;
        }
        SyncConfig cfg = SyncConfig.load(appContext);
        JSONObject res = SyncMaintenance.restoreBackup(
                syncWorkDir, runtimePaths.getAppDataDir(), cfg, createScanner(), id, tempDir);
        if (res.optBoolean("ok", false)) {
            appendLog("[Restore] " + res.optString("message", "Restored backup"));
        }
        return res;
    }

    public JSONObject deleteBackup(String id) {
        return SyncMaintenance.deleteBackup(syncWorkDir, id);
    }

    public JSONObject clearBackups(String kind) {
        JSONObject res = SyncMaintenance.clearBackups(syncWorkDir, kind);
        if (res.optBoolean("ok", false)) {
            appendLog("[Backups] " + res.optString("message", "Cleared backups"));
        }
        return res;
    }

    public JSONObject getHealthJson() {
        SyncConfig cfg = SyncConfig.load(appContext);
        SyncManifest.LocalState st = SyncManifest.LocalState.load(stateFile);
        return SyncMaintenance.getHealthReport(syncWorkDir, runtimePaths.getAppDataDir(), cfg, st);
    }

    public void compactRemoteAsync(final String convId) {
        worker.execute(new Runnable() {
            @Override
            public void run() {
                JSONObject res = new JSONObject();
                if (!running.compareAndSet(false, true)) {
                    putError(res, "Another sync operation is already running");
                    emitEvent("compact_result", res);
                    return;
                }
                try {
                    SyncConfig cfg = SyncConfig.load(appContext);
                    SyncManifest.LocalState st = SyncManifest.LocalState.load(stateFile);
                    SyncProvider provider = createProvider(cfg);
                    res = SyncMaintenance.compactRemoteChats(
                            cfg, st, provider, createScanner(), syncWorkDir, tempDir,
                            convId, createRichProgressCallback());
                    if (res.optBoolean("ok", false)) {
                        st.save(stateFile);
                    }
                } catch (Exception e) {
                    putError(res, "Compact failed: " + e.getMessage());
                    appendLog("[ERR] Compact failed: " + e.getMessage());
                } finally {
                    currentPhase = "idle";
                    progressCurrent = 0;
                    progressTotal = 0;
                    lastSyncFinishMs = System.currentTimeMillis();
                    running.set(false);
                }
                emitEvent("compact_result", res);
            }
        });
    }

    public void testLanConnectionAsync() {
        worker.execute(new Runnable() {
            @Override
            public void run() {
                JSONObject res = new JSONObject();
                try {
                    SyncConfig cfg = SyncConfig.load(appContext);
                    LanSyncProvider lan = new LanSyncProvider(cfg);
                    LanSyncProvider.PingResult pr = lan.pingFast(3000);
                    res.put("ok", pr.ok);
                    res.put("provider", "lan");
                    res.put("deviceName", pr.deviceName);
                    res.put("latencyMs", pr.latencyMs);
                    res.put("message", pr.message);
                    appendLog((pr.ok ? "[OK] [LAN] " : "[ERR] [LAN] ") + pr.message);
                } catch (Exception e) {
                    putError(res, e.getMessage());
                    appendLog("[ERR] [LAN] " + e.getMessage());
                }
                emitEvent("test_result", res);
            }
        });
    }

    public void discoverLanPeersAsync() {
        worker.execute(new Runnable() {
            @Override
            public void run() {
                JSONObject res = LanSyncProvider.discoverLanPeers(1500);
                appendLog((res.optBoolean("ok", false) ? "[LAN] " : "[ERR] [LAN] ")
                        + res.optString("message", res.optString("error", "LAN scan finished")));
                emitEvent("lan_discover_result", res);
            }
        });
    }

    // ---- Project Auto-Discovery ---------------------------------------------

    public void discoverProjectsAsync() {
        worker.execute(new Runnable() {
            @Override
            public void run() {
                JSONObject res = discoverProjectsBlocking();
                emitEvent("discover_result", res);
            }
        });
    }

    /**
     * Scans defaultProjectsDir, projectParentDirs, and existing projectMappings for
     * project folders and reads .git/config to auto-detect each project's GitHub repo & branch.
     */
    public JSONObject discoverProjectsBlocking() {
        JSONObject res = new JSONObject();
        try {
            SyncConfig cfg = SyncConfig.load(appContext);
            LocalSyncScanner scanner = createScanner();
            Map<String, File> roots = scanner.resolveProjectRoots(cfg);

            Map<String, SyncConfig.ProjectMapping> byName = new LinkedHashMap<>();
            for (SyncConfig.ProjectMapping existing : cfg.projectMappings) {
                byName.put(existing.name, existing);
            }

            int discoveredNew = 0;
            int reposDetected = 0;

            for (Map.Entry<String, File> entry : roots.entrySet()) {
                String name = entry.getKey();
                File dir = entry.getValue();
                if (dir == null || !dir.isDirectory()) continue;

                GitRepoSyncHelper.DiscoveredRepo gitRepo = GitRepoSyncHelper.detectGitHubRemote(dir);
                SyncConfig.ProjectMapping existing = byName.get(name);
                if (existing == null) {
                    String repoStr = gitRepo != null ? gitRepo.githubRepo : "";
                    String branchStr = gitRepo != null ? gitRepo.githubBranch : "main";
                    byName.put(name, new SyncConfig.ProjectMapping(
                            name, dir.getAbsolutePath(), true, repoStr, branchStr, "", "", "bidirectional"));
                    discoveredNew++;
                    if (gitRepo != null) reposDetected++;
                } else if (!existing.hasDedicatedRepo() && gitRepo != null) {
                    byName.put(name, new SyncConfig.ProjectMapping(
                            existing.name,
                            existing.localPath.isEmpty() ? dir.getAbsolutePath() : existing.localPath,
                            existing.enabled, gitRepo.githubRepo, gitRepo.githubBranch,
                            existing.githubBasePath, existing.githubToken, existing.syncDirection));
                    reposDetected++;
                }
            }

            cfg.projectMappings = new ArrayList<>(byName.values());
            cfg.save(appContext);

            String msg = "Scanned " + roots.size() + " projects: "
                    + discoveredNew + " added, " + reposDetected + " GitHub repos auto-detected";
            appendLog("[OK] " + msg);
            res.put("ok", true);
            res.put("totalProjects", cfg.projectMappings.size());
            res.put("discoveredNew", discoveredNew);
            res.put("reposDetected", reposDetected);
            res.put("message", msg);
            res.put("config", cfg.toPublicJson());
        } catch (Exception e) {
            putError(res, "Project discovery failed: " + e.getMessage());
            appendLog("[ERR] Discovery failed: " + e.getMessage());
        }
        return res;
    }

    // ---- Asynchronous UI triggers -------------------------------------------

    public void testConnectionAsync() {
        worker.execute(new Runnable() {
            @Override
            public void run() {
                JSONObject res = new JSONObject();
                try {
                    SyncConfig cfg = SyncConfig.load(appContext);
                    SyncProvider provider = createProvider(cfg);
                    SyncProvider.TestResult tr = provider.testConnection();
                    res.put("ok", tr.ok);
                    res.put("message", tr.message);
                    res.put("provider", cfg.provider);
                    appendLog((tr.ok ? "[OK] " : "[ERR] ") + tr.message);
                } catch (Exception e) {
                    putError(res, e.getMessage());
                    appendLog("[ERR] " + e.getMessage());
                }
                emitEvent("test_result", res);
            }
        });
    }

    public void testProjectConnectionAsync(final String projectName) {
        worker.execute(new Runnable() {
            @Override
            public void run() {
                JSONObject res = new JSONObject();
                try {
                    SyncConfig cfg = SyncConfig.load(appContext);
                    SyncConfig.ProjectMapping proj = cfg.findProject(projectName);
                    if (proj == null || !proj.hasDedicatedRepo()) {
                        throw new IOException("Project '" + projectName + "' has no dedicated GitHub repository set");
                    }
                    SyncProvider.TestResult tr = GitRepoSyncHelper.testProjectRepo(cfg, proj);
                    res.put("ok", tr.ok);
                    res.put("project", projectName);
                    res.put("message", "[" + projectName + "] " + tr.message);
                    appendLog((tr.ok ? "[OK] [" : "[ERR] [") + projectName + "] " + tr.message);
                } catch (Exception e) {
                    putError(res, e.getMessage());
                    appendLog("[ERR] " + e.getMessage());
                }
                emitEvent("test_result", res);
            }
        });
    }

    public void previewSyncAsync(final String direction) {
        worker.execute(new Runnable() {
            @Override
            public void run() {
                JSONObject res = runSyncInternal(direction, true, false, false, null);
                emitEvent("preview_result", res);
            }
        });
    }

    public void startSyncAsync(final String direction) {
        startSyncAsync(direction, null);
    }

    public void startSyncAsync(final String direction, final String projectFilter) {
        worker.execute(new Runnable() {
            @Override
            public void run() {
                runSyncInternal(direction, false, false, true, projectFilter);
            }
        });
    }

    public JSONObject resolveConflict(String resolutionJsonStr) {
        JSONObject resp = new JSONObject();
        PendingConflict pc = activeConflict;
        if (pc == null) {
            putError(resp, "No conflict prompt is waiting for a decision");
            return resp;
        }
        try {
            JSONObject obj = (resolutionJsonStr != null && !resolutionJsonStr.trim().isEmpty())
                    ? new JSONObject(resolutionJsonStr) : new JSONObject();
            String cid = obj.optString("conflictId", "");
            if (!cid.isEmpty() && !cid.equals(pc.id)) {
                putError(resp, "Conflict ID does not match active conflict");
                return resp;
            }
            pc.resolution = obj;
            activeConflict = null;
            pc.latch.countDown();
            JSONObject ev = new JSONObject();
            ev.put("conflictId", pc.id);
            emitEvent("conflict_resolved", ev);
            resp.put("ok", true);
        } catch (Exception e) {
            putError(resp, "Invalid conflict resolution: " + e.getMessage());
        }
        return resp;
    }

    private JSONObject askUserConflict(JSONObject payload) throws IOException {
        String conflictId = "cf-" + UUID.randomUUID().toString().substring(0, 12);
        try {
            payload.put("conflictId", conflictId);
        } catch (Exception ignored) {
        }
        PendingConflict pc = new PendingConflict(conflictId, payload);
        activeConflict = pc;
        String title = payload.optString("title", payload.optString("key", "chat"));
        emitProgress("Conflict in \"" + title + "\" — choose Android or PC version", progressCurrent, progressTotal);
        emitEvent("conflict_prompt", payload);
        try {
            pc.latch.await();
        } catch (InterruptedException ie) {
            Thread.currentThread().interrupt();
            activeConflict = null;
            throw new IOException("Sync interrupted while waiting for conflict decision", ie);
        }
        return pc.resolution != null ? pc.resolution : new JSONObject();
    }

    /** Synchronous execution entrypoint used by SystemGatewayServer / agy-sync CLI. */
    public JSONObject runSyncBlocking(String direction, boolean dryRun) {
        return runSyncInternal(direction, dryRun, false, false, null);
    }

    public JSONObject runSyncBlocking(String direction, boolean dryRun, String projectFilter) {
        return runSyncInternal(direction, dryRun, false, false, projectFilter);
    }

    public void startGoogleAuthAsync() {
        final SyncConfig cfg = SyncConfig.load(appContext);
        appendLog("Starting Google Drive sign-in flow in browser...");
        emitProgress("Opening Google Sign-In...", 0, 0);
        GoogleDriveOAuth.startAuthFlow(appContext, cfg, new GoogleDriveOAuth.Callback() {
            @Override
            public void onComplete(boolean ok, String message) {
                JSONObject res = new JSONObject();
                try {
                    res.put("ok", ok);
                    res.put("message", message);
                    res.put("config", SyncConfig.load(appContext).toPublicJson());
                } catch (Exception ignored) {
                }
                appendLog((ok ? "[OK] " : "[ERR] ") + message);
                emitEvent("gdrive_auth_result", res);
            }
        });
    }

    public JSONObject disconnectGoogle() {
        SyncConfig cfg = SyncConfig.load(appContext);
        cfg.gdriveAccessToken = "";
        cfg.gdriveRefreshToken = "";
        cfg.gdriveTokenExpiresAt = 0L;
        cfg.save(appContext);
        appendLog("Disconnected Google Drive account");
        JSONObject res = new JSONObject();
        try {
            res.put("ok", true);
            res.put("config", cfg.toPublicJson());
        } catch (Exception ignored) {
        }
        emitEvent("config_updated", res);
        return res;
    }

    // ---- File Archive (.agysync.zip) Export & Import ------------------------

    public void exportArchiveToUriAsync(final Uri destUri) {
        worker.execute(new Runnable() {
            @Override
            public void run() {
                JSONObject res = new JSONObject();
                if (!running.compareAndSet(false, true)) {
                    putError(res, "Another sync operation is already running");
                    emitEvent("export_result", res);
                    return;
                }
                try {
                    emitProgress("Scanning chats & all projects for export...", 0, 0);
                    SyncConfig cfg = SyncConfig.load(appContext);
                    LocalSyncScanner scanner = createScanner();
                    Map<String, LocalSyncScanner.LocalItem> items = scanner.scan(cfg, true);
                    appendLog("Exporting " + items.size() + " items to archive...");
                    try (OutputStream out = appContext.getContentResolver().openOutputStream(destUri)) {
                        if (out == null) throw new IOException("Cannot open selected destination URI");
                        int count = FileSyncProvider.exportArchive(out, cfg, items, new SyncProvider.ProgressCallback() {
                            @Override
                            public void onProgress(String msg, int cur, int tot) {
                                emitProgress(msg, cur, tot);
                            }
                        });
                        res.put("ok", true);
                        res.put("exportedCount", count);
                        res.put("message", "Exported " + count + " chats & project files to .agysync.zip");
                        appendLog("[OK] Exported " + count + " items");
                    }
                } catch (Exception e) {
                    putError(res, "Export failed: " + e.getMessage());
                    appendLog("[ERR] Export failed: " + e.getMessage());
                } finally {
                    currentPhase = "idle";
                    running.set(false);
                }
                emitEvent("export_result", res);
            }
        });
    }

    public JSONObject exportArchiveToFileBlocking(File outFile) {
        JSONObject res = new JSONObject();
        if (!running.compareAndSet(false, true)) {
            putError(res, "Another sync operation is already running");
            return res;
        }
        try {
            File parent = outFile.getParentFile();
            if (parent != null) parent.mkdirs();
            SyncConfig cfg = SyncConfig.load(appContext);
            LocalSyncScanner scanner = createScanner();
            Map<String, LocalSyncScanner.LocalItem> items = scanner.scan(cfg, true);
            try (FileOutputStream out = new FileOutputStream(outFile)) {
                int count = FileSyncProvider.exportArchive(out, cfg, items, null);
                res.put("ok", true);
                res.put("exportedCount", count);
                res.put("path", outFile.getAbsolutePath());
                res.put("message", "Exported " + count + " items to " + outFile.getAbsolutePath());
            }
        } catch (Exception e) {
            putError(res, "Export failed: " + e.getMessage());
        } finally {
            currentPhase = "idle";
            running.set(false);
        }
        return res;
    }

    public void importArchiveFromUriAsync(final Uri srcUri) {
        worker.execute(new Runnable() {
            @Override
            public void run() {
                JSONObject res;
                try (InputStream in = appContext.getContentResolver().openInputStream(srcUri)) {
                    if (in == null) throw new IOException("Cannot open selected archive URI");
                    res = importArchiveStreamBlocking(in);
                } catch (Exception e) {
                    res = new JSONObject();
                    putError(res, "Import failed: " + e.getMessage());
                    appendLog("[ERR] Import failed: " + e.getMessage());
                }
                emitEvent("import_result", res);
            }
        });
    }

    public JSONObject importArchiveFromFileBlocking(File zipFile) {
        try (FileInputStream in = new FileInputStream(zipFile)) {
            return importArchiveStreamBlocking(in);
        } catch (Exception e) {
            JSONObject res = new JSONObject();
            putError(res, "Import failed: " + e.getMessage());
            return res;
        }
    }

    private JSONObject importArchiveStreamBlocking(InputStream in) {
        JSONObject res = new JSONObject();
        if (!running.compareAndSet(false, true)) {
            putError(res, "Another sync operation is already running");
            return res;
        }
        try {
            SyncConfig cfg = SyncConfig.load(appContext);
            LocalSyncScanner scanner = createScanner();
            long maxBytes = Math.max(1L, cfg.maxFileSizeMb) * 1024L * 1024L;

            emitProgress("Reading archive...", 0, 0);
            FileSyncProvider.ArchiveSnapshot snap = FileSyncProvider.readArchive(in, maxBytes);
            emitProgress("Scanning local chats & files...", 0, 0);
            Map<String, LocalSyncScanner.LocalItem> localItems = scanner.scan(cfg, true);
            Map<String, SyncManifest.Entry> localEntries = toEntryMap(localItems);

            SyncPlanner.Plan plan = SyncPlanner.plan(
                    new TreeMap<String, SyncManifest.Entry>(),
                    localEntries,
                    snap.manifest.entries,
                    cfg,
                    SyncPlanner.DIR_BIDIRECTIONAL,
                    null,
                    scanner.getProtectedLocalKeys()
            );

            Map<String, SyncPlanner.Conflict> conflictMap = indexConflicts(plan.conflicts);
            List<String> pullAndMerge = new ArrayList<>(plan.toPull);
            pullAndMerge.addAll(plan.toMerge);
            int applied = 0;
            int mergedChats = 0;
            int total = pullAndMerge.size();
            boolean chatsChanged = false;
            boolean registryChanged = false;

            for (int i = 0; i < pullAndMerge.size(); i++) {
                String key = pullAndMerge.get(i);
                emitProgress("Importing " + key, i + 1, total);
                byte[] remoteBytes = snap.payloads.get(key);
                if (remoteBytes == null) continue;

                LocalSyncScanner.LocalItem existing = localItems.get(key);
                SyncManifest.Entry remoteEntry = snap.manifest.entries.get(key);
                long mtime = remoteEntry != null ? remoteEntry.mtimeMs : System.currentTimeMillis();

                if (SyncPathRules.isConversationDbKey(key) && existing != null) {
                    SqliteSyncHelper.MergeResult mRes = SqliteSyncHelper.mergeConversationDb(
                            existing.readBytes(), remoteBytes, tempDir);
                    if (mRes != null) {
                        if ("unchanged".equals(mRes.status) || "local_ahead".equals(mRes.status)) continue;
                        scanner.saveConflictBackup(key, existing.readBytes(), false, cfg.deviceName, cfg);
                        scanner.writePulledItem(key, mRes.mergedBytes, mtime, cfg);
                        SqliteSyncHelper.updateConversationSummaryStepCount(
                                runtimePaths.getAppDataDir(), SyncPathRules.conversationIdFromKey(key), mRes.mergedSteps);
                        applied++;
                        mergedChats++;
                        chatsChanged = true;
                        continue;
                    }
                }

                SyncPlanner.Conflict conflict = conflictMap.get(key);
                if (conflict != null && existing != null
                        && !SyncPathRules.SUMMARIES_KEY.equals(key)
                        && !SyncPathRules.PROJECT_REGISTRY_KEY.equals(key)) {
                    boolean inlineSibling = "keep_both".equals(conflict.resolution);
                    scanner.saveConflictBackup(key, existing.readBytes(), inlineSibling, cfg.deviceName, cfg);
                }

                scanner.writePulledItem(key, remoteBytes, mtime, cfg);
                applied++;
                if (SyncPathRules.PROJECT_REGISTRY_KEY.equals(key)) registryChanged = true;
                if (key.startsWith(SyncPathRules.CHATS_PREFIX)) chatsChanged = true;
            }

            if (registryChanged) {
                cfg.save(appContext);
            }

            SyncManifest.LocalState st = SyncManifest.LocalState.load(stateFile);
            st.lastSyncAt = System.currentTimeMillis();
            st.lastProvider = SyncConfig.PROVIDER_FILE;
            st.lastSummary = "Imported " + applied + " items (" + mergedChats + " chats merged, " + plan.conflicts.size() + " conflicts backed up)";
            st.lastError = "";
            st.save(stateFile);

            res.put("ok", true);
            res.put("importedCount", applied);
            res.put("mergedCount", mergedChats);
            res.put("conflictCount", plan.conflicts.size());
            res.put("chatsChanged", chatsChanged);
            res.put("config", cfg.toPublicJson());
            res.put("message", st.lastSummary);
            appendLog("[OK] " + st.lastSummary);
        } catch (Exception e) {
            putError(res, "Import failed: " + e.getMessage());
            appendLog("[ERR] Import failed: " + e.getMessage());
        } finally {
            currentPhase = "idle";
            running.set(false);
        }
        return res;
    }

    // ---- Core Multi-Repo + Global Sync Execution ----------------------------

    private JSONObject runSyncInternal(String direction, boolean dryRun, boolean isAuto, boolean interactive, String projectFilter) {
        return runSyncInternal(direction, dryRun, isAuto, interactive, projectFilter, false);
    }

    private JSONObject runSyncInternal(String direction, boolean dryRun, boolean isAuto, boolean interactive, String projectFilter, boolean chatsOnly) {
        JSONObject res = new JSONObject();
        if (!running.compareAndSet(false, true)) {
            putError(res, "Sync is already in progress");
            return res;
        }
        cancelRequested.set(false);
        String normDir = SyncPlanner.normalizeDirection(direction);
        this.activeSyncIsAuto = isAuto;
        this.activeSyncDirection = normDir;
        SyncConfig cfg = SyncConfig.load(appContext);
        SyncManifest.LocalState state = SyncManifest.LocalState.load(stateFile);
        LocalSyncScanner scanner = createScanner();

        boolean singleProjectOnly = projectFilter != null && !projectFilter.trim().isEmpty();
        boolean chatsChanged = false;
        int aggPush = 0;
        int aggPull = 0;
        int aggMerge = 0;
        int aggDel = 0;
        int aggConflicts = 0;
        int aggUnchanged = 0;
        int repoSucceeded = 0;
        int repoFailed = 0;
        JSONArray projectResults = new JSONArray();
        List<String> summaryParts = new ArrayList<>();
        String globalError = null;

        try {
            // Auto-detect .git remotes for unmapped projects before syncing
            if (!singleProjectOnly && cfg.autoDiscoverGitRepos) {
                autoAttachLocalGitRemotes(cfg, scanner);
            }

            // Phase 1: Global Store (Chats, Project Registry, and projects without a dedicated repo)
            boolean hasDedicatedProjects = hasAnyDedicatedProjects(cfg);
            if (!singleProjectOnly && (cfg.hasGlobalStoreConfigured() || !hasDedicatedProjects)) {
                appendLog((dryRun ? "[Preview] " : (isAuto ? "[Auto] " : "[Sync] "))
                        + "Global " + normDir + " via " + cfg.provider + "...");
                try {
                    GlobalPhaseResult gRes = runGlobalStorePhase(cfg, state, scanner, normDir, dryRun, interactive, isAuto);
                    chatsChanged = gRes.chatsChanged;
                    aggPush += gRes.pushCount;
                    aggPull += gRes.pullCount;
                    aggMerge += gRes.mergeCount;
                    aggDel += gRes.plan.toDeleteLocal.size() + gRes.plan.toDeleteRemote.size();
                    aggConflicts += gRes.plan.conflicts.size();
                    aggUnchanged += gRes.plan.unchangedCount;
                    JSONObject gPlanJson = gRes.plan.toJson();
                    gPlanJson.put("pushCount", gRes.pushCount);
                    gPlanJson.put("pullCount", gRes.pullCount);
                    gPlanJson.put("mergeCount", gRes.mergeCount);
                    res.put("plan", gPlanJson);
                    summaryParts.add("Chats/Global: " + gRes.summary);
                    if (gRes.registryChanged && !dryRun) {
                        cfg.save(appContext);
                    }
                    // Save baseline immediately after Phase 1 finishes
                    if (!dryRun) {
                        state.save(stateFile);
                    }
                } catch (Exception ge) {
                    globalError = ge.getMessage() != null ? ge.getMessage() : ge.getClass().getSimpleName();
                    appendLog("[ERR] Global sync: " + globalError);
                    if (!hasDedicatedProjects) {
                        throw ge;
                    }
                    summaryParts.add("Global error: " + globalError);
                }
            }

            // Phase 2: Dedicated Per-Project Repositories (Wi-Fi Only guard + LAN Fast-Sync + parallel GitHub fallback)
            List<SyncConfig.ProjectMapping> dedicatedTargets = chatsOnly
                    ? new ArrayList<SyncConfig.ProjectMapping>()
                    : collectDedicatedProjects(cfg, projectFilter);
            if (singleProjectOnly && dedicatedTargets.isEmpty()) {
                throw new IOException("Project '" + projectFilter + "' not found or has no dedicated GitHub repo configured");
            }

            if (!dedicatedTargets.isEmpty() && cfg.wifiOnlyProjects && !isOnWifi()) {
                appendLog("[Skip] On mobile/metered data — skipped " + dedicatedTargets.size()
                        + " project repo(s) (Wi-Fi Only for Projects is enabled)");
                dedicatedTargets.clear();
            }

            // Check if PC LAN Fast-Sync is reachable for instant 30-80 MB/s project transfers!
            LanSyncProvider activeLanForProjects = null;
            if (!dedicatedTargets.isEmpty() && cfg.hasLanPeerConfigured() && cfg.lanSyncProjects && isOnWifi()) {
                LanSyncProvider probe = new LanSyncProvider(cfg);
                LanSyncProvider.PingResult pr = probe.pingFast(1200);
                if (pr.ok && pr.supportsProjectSync) {
                    activeLanForProjects = probe;
                    appendLog("[LAN] Syncing project files directly with " + pr.deviceName + " over Wi-Fi (" + pr.latencyMs + " ms)");
                }
            }

            // Prefetch GitHub branch HEADs in parallel when using cloud GitHub for >1 project
            Map<String, GitRepoSyncHelper.PrefetchedHead> prefetchedHeads =
                    (activeLanForProjects == null && dedicatedTargets.size() > 1)
                            ? GitRepoSyncHelper.prefetchProjectHeads(cfg, dedicatedTargets, cancelRequested)
                            : new HashMap<String, GitRepoSyncHelper.PrefetchedHead>();

            Map<String, File> projectRoots = scanner.resolveProjectRoots(cfg);
            File saveBaseDir = cfg.effectiveProjectsSaveDir(runtimePaths.getProjectsDir());
            for (int i = 0; i < dedicatedTargets.size(); i++) {
                if (cancelRequested.get()) {
                    throw new IOException("Sync cancelled by user");
                }
                SyncConfig.ProjectMapping proj = dedicatedTargets.get(i);
                File projDir = projectRoots.get(proj.name);
                if (projDir == null) {
                    projDir = new File(saveBaseDir, proj.name);
                }
                if (!dryRun && !projDir.exists()) {
                    projDir.mkdirs();
                }

                String projDirMode = effectiveProjectDirection(normDir, proj.syncDirection);
                if (projDirMode == null) {
                    continue;
                }
                SyncManifest.ProjectState pState = state.getOrCreateProjectState(proj.name);
                JSONObject pRes = null;

                if (activeLanForProjects != null) {
                    appendLog((dryRun ? "[Preview] " : "[LAN Repo] ")
                            + proj.name + " (direct Wi-Fi"
                            + (!SyncPlanner.DIR_BIDIRECTIONAL.equals(projDirMode) ? " • " + projDirMode : "") + ")");
                    emitProgress("LAN syncing " + proj.name + " (" + (i + 1) + "/" + dedicatedTargets.size() + ")...",
                            i + 1, dedicatedTargets.size());
                    pRes = activeLanForProjects.syncSingleProjectOverLan(
                            cfg, proj, projDir, scanner, pState, projDirMode, dryRun,
                            createRichProgressCallback(), cancelRequested);
                    if (!pRes.optBoolean("ok", false) && !pRes.optBoolean("cancelled", false)
                            && (pRes.optBoolean("lanFallback", false) || cfg.lanFallbackToCloud)) {
                        appendLog("[LAN] Falling back to GitHub for " + proj.name + " (" + pRes.optString("error", "") + ")");
                        pRes = null;
                    }
                }

                if (pRes == null) {
                    appendLog((dryRun ? "[Preview] " : "[Repo] ")
                            + proj.name + " (" + proj.githubRepo + "@" + proj.githubBranch
                            + (!SyncPlanner.DIR_BIDIRECTIONAL.equals(projDirMode) ? " • " + projDirMode : "") + ")");
                    emitProgress("Syncing " + proj.name + " (" + (i + 1) + "/" + dedicatedTargets.size() + ")...",
                            i + 1, dedicatedTargets.size());
                    pRes = GitRepoSyncHelper.syncSingleProject(
                            cfg, proj, projDir, scanner, pState, projDirMode, dryRun,
                            createRichProgressCallback(),
                            prefetchedHeads.get(proj.name),
                            cancelRequested,
                            dryRun ? null : new GitRepoSyncHelper.CheckpointCallback() {
                                @Override
                                public void onCheckpoint() {
                                    state.save(stateFile);
                                }
                            });
                }

                if (pRes.optBoolean("cancelled", false) || cancelRequested.get()) {
                    throw new IOException("Sync cancelled by user");
                }
                projectResults.put(pRes);

                if (pRes.optBoolean("ok", false)) {
                    repoSucceeded++;
                    JSONObject pPlan = pRes.optJSONObject("plan");
                    if (pPlan != null) {
                        aggPush += pPlan.optInt("pushCount", 0);
                        aggPull += pPlan.optInt("pullCount", 0);
                        aggMerge += pPlan.optInt("mergeCount", 0);
                        aggDel += pPlan.optInt("deleteLocalCount", 0) + pPlan.optInt("deleteRemoteCount", 0);
                        aggConflicts += pPlan.optInt("conflictCount", 0);
                        aggUnchanged += pPlan.optInt("unchangedCount", 0);
                    }
                    // Save baseline immediately after each project repo succeeds so it is never lost
                    if (!dryRun) {
                        state.save(stateFile);
                    }
                    appendLog("[OK] " + pRes.optString("message", proj.name + " synced"));
                } else {
                    repoFailed++;
                    appendLog("[ERR] " + pRes.optString("message", proj.name + " failed"));
                }
            }

            if (!dedicatedTargets.isEmpty()) {
                summaryParts.add(repoSucceeded + "/" + dedicatedTargets.size() + " project repos synced");
            }

            // Build unified aggregate plan JSON when global didn't populate one
            if (!res.has("plan")) {
                JSONObject aggPlan = new JSONObject();
                aggPlan.put("pushCount", aggPush);
                aggPlan.put("pullCount", aggPull);
                aggPlan.put("mergeCount", aggMerge);
                aggPlan.put("deleteLocalCount", 0);
                aggPlan.put("deleteRemoteCount", aggDel);
                aggPlan.put("conflictCount", aggConflicts);
                aggPlan.put("unchangedCount", aggUnchanged);
                res.put("plan", aggPlan);
            }

            boolean allOk = (globalError == null) && (repoFailed == 0);
            String mergePart = aggMerge > 0 ? (", " + aggMerge + " merged") : "";
            String finalMsg = (dryRun ? "Preview: " : "Synced: ")
                    + "+" + aggPush + " pushed, " + aggPull + " pulled" + mergePart + ", "
                    + aggDel + " deleted, " + aggConflicts + " conflicts"
                    + (dedicatedTargets.isEmpty() ? "" : (" (" + repoSucceeded + "/" + dedicatedTargets.size() + " project repos)"));

            if (!dryRun) {
                state.lastSyncAt = System.currentTimeMillis();
                state.lastProvider = dedicatedTargets.isEmpty() ? cfg.provider
                        : (cfg.provider + "+" + dedicatedTargets.size() + "repos");
                state.lastSummary = finalMsg;
                state.lastError = allOk ? "" : (globalError != null ? globalError : (repoFailed + " project repo(s) failed"));
                state.save(stateFile);
            }

            res.put("ok", allOk);
            res.put("dryRun", dryRun);
            res.put("isAuto", isAuto);
            res.put("direction", normDir);
            res.put("pushed", aggPush);
            res.put("pulled", aggPull);
            res.put("merged", aggMerge);
            res.put("provider", cfg.provider);
            res.put("chatsChanged", chatsChanged);
            res.put("projectResults", projectResults);
            res.put("config", cfg.toPublicJson());
            res.put("message", finalMsg);
            if (!allOk) {
                res.put("error", globalError != null ? globalError : (repoFailed + " project repo(s) had errors — check log"));
            }
            appendLog((allOk ? "[OK] " : "[WARN] ") + finalMsg);
            if (!dryRun && chatsChanged && isAuto && cfg.notifyOnPull) {
                postSyncNotification("Antigravity Sync — New Chat Updates", finalMsg);
            }
        } catch (Exception e) {
            Log.e(TAG, "Sync failed", e);
            boolean wasCancelled = cancelRequested.get()
                    || (e.getMessage() != null && e.getMessage().toLowerCase(Locale.US).contains("cancelled"));
            String errMsg = wasCancelled ? "Sync cancelled by user"
                    : (e.getMessage() != null ? e.getMessage() : e.getClass().getSimpleName());
            if (!dryRun) {
                state.lastError = wasCancelled ? "" : errMsg;
                state.save(stateFile);
            }
            putError(res, errMsg);
            try {
                res.put("isAuto", isAuto);
                res.put("direction", normDir);
                if (wasCancelled) res.put("cancelled", true);
            } catch (Exception ignored) {
            }
            appendLog((wasCancelled ? "[WARN] " : "[ERR] ") + errMsg);
        } finally {
            currentPhase = "idle";
            progressCurrent = 0;
            progressTotal = 0;
            activeConflict = null;
            cancelRequested.set(false);
            lastSyncFinishMs = System.currentTimeMillis();
            activeSyncIsAuto = false;
            activeSyncDirection = SyncPlanner.DIR_BIDIRECTIONAL;
            running.set(false);
            if (!dryRun) {
                emitEvent("sync_complete", res);
            }
        }
        return res;
    }

    private static final class GlobalPhaseResult {
        final SyncPlanner.Plan plan;
        final boolean chatsChanged;
        final boolean registryChanged;
        final String summary;
        final int pushCount;
        final int pullCount;
        final int mergeCount;

        GlobalPhaseResult(SyncPlanner.Plan plan, boolean chatsChanged, boolean registryChanged,
                          String summary, int pushCount, int pullCount, int mergeCount) {
            this.plan = plan;
            this.chatsChanged = chatsChanged;
            this.registryChanged = registryChanged;
            this.summary = summary;
            this.pushCount = pushCount;
            this.pullCount = pullCount;
            this.mergeCount = mergeCount;
        }
    }

    private static String effectiveProjectDirection(String globalDir, String projDir) {
        if (SyncPlanner.DIR_PULL_NEW.equals(globalDir)) {
            if ("push_only".equalsIgnoreCase(projDir)) return null;
            return SyncPlanner.DIR_PULL_NEW;
        }
        if (SyncPlanner.DIR_PUSH.equals(globalDir) || SyncPlanner.DIR_PULL.equals(globalDir)) return globalDir;
        if ("pull_only".equalsIgnoreCase(projDir)) return SyncPlanner.DIR_PULL;
        if ("push_only".equalsIgnoreCase(projDir)) return SyncPlanner.DIR_PUSH;
        return SyncPlanner.DIR_BIDIRECTIONAL;
    }

    private static String inferSideLabel(String deviceId, String platformHint, String fallback) {
        String id = deviceId != null ? deviceId.toLowerCase(Locale.US) : "";
        String p = platformHint != null ? platformHint.toLowerCase(Locale.US) : "";
        if (id.startsWith("android-") || "android".equals(p)) return "Android";
        if (id.startsWith("laptop-") || "windows".equals(p) || "macos".equals(p) || "linux".equals(p) || "pc".equals(p)) return "PC";
        return fallback;
    }

    private static boolean isConversationPbKey(String key) {
        return key != null && key.startsWith("chats/conversations/") && key.endsWith(".pb");
    }

    private ConflictApplyResult resolveChatDifference(
            SyncConfig cfg,
            LocalSyncScanner scanner,
            String key,
            LocalSyncScanner.LocalItem localBefore,
            SyncManifest.Entry remoteEntry,
            byte[] remoteBytes,
            SyncManifest.Entry baseEntry,
            SyncManifest remoteManifest,
            SqliteSyncHelper.MergeResult mRes,
            ConvDownloadResult dl,
            String diffType,
            boolean localUnmodifiedVsBase,
            boolean interactive,
            boolean isAuto,
            String normDir,
            Map<String, LocalSyncScanner.LocalItem> localItems,
            Map<String, SyncManifest.Entry> localBaseOverrides,
            List<String> effectivePushKeys,
            Set<String> verifiedAgainstRemoteKeys,
            Map<String, Integer> mergeCommonPrefixByKey,
            Map<String, SqliteSyncHelper.ConversationRowIndex> remoteRowIndexByKey,
            String[] batchChoice
    ) throws Exception {
        String convId = SyncPathRules.conversationIdFromKey(key);
        String title = SqliteSyncHelper.getConversationTitle(runtimePaths.getAppDataDir(), convId);
        if (title == null || title.isEmpty()) title = convId;
        String mode = cfg.chatConflictMode != null ? cfg.chatConflictMode : SyncConfig.CHAT_CONFLICT_ASK;
        String remoteSide = inferSideLabel(
                remoteEntry != null ? remoteEntry.deviceId : "",
                remoteManifest != null ? remoteManifest.updatedByPlatform : "",
                "PC");
        String remoteDeviceName = remoteSide;
        if (remoteEntry != null && remoteEntry.deviceId != null && !remoteEntry.deviceId.isEmpty()) {
            if (remoteManifest != null && remoteEntry.deviceId.equals(remoteManifest.updatedByDeviceId)
                    && remoteManifest.updatedByDeviceName != null && !remoteManifest.updatedByDeviceName.isEmpty()) {
                remoteDeviceName = remoteManifest.updatedByDeviceName;
            } else {
                remoteDeviceName = remoteEntry.deviceId;
            }
        }
        // PC is Main: on Android, PC is the remote side ('keep_remote') when remoteSide is PC
        String pcChoice = "PC".equals(remoteSide) ? "keep_remote" : "keep_local";

        int localSteps = mRes != null ? mRes.localSteps : (localBefore.entry != null ? localBefore.entry.stepCount : 0);
        int remoteSteps = mRes != null ? mRes.remoteSteps : (remoteEntry != null ? remoteEntry.stepCount : 0);
        int commonPrefix = mRes != null ? mRes.commonPrefix : 0;
        int addedFromLocal = mRes != null ? mRes.addedFromLocal : Math.max(0, localSteps - commonPrefix);
        int addedFromRemote = mRes != null ? mRes.addedFromRemote : Math.max(0, remoteSteps - commonPrefix);
        boolean canMergeBoth = (mRes != null && mRes.mergedBytes != null && "diverged".equals(diffType));
        boolean canPickMessages = (mRes != null && (addedFromLocal > 0 || addedFromRemote > 0));

        String choice = pcChoice;
        boolean autoSkipped = false;
        Set<Integer> selectedLocalSteps = new HashSet<>();
        Set<Integer> selectedRemoteSteps = new HashSet<>();

        if ("remote_ahead".equals(diffType) && !SyncConfig.CHAT_CONFLICT_KEEP_LOCAL.equals(mode)) {
            // Remote only appended new messages on top of this exact chat: nothing local is lost
            choice = "keep_remote";
        } else if ("diverged".equals(diffType) && addedFromLocal == 0 && addedFromRemote == 0
                && commonPrefix == localSteps && localSteps == remoteSteps
                && !SyncConfig.CHAT_CONFLICT_KEEP_LOCAL.equals(mode)) {
            // All chat steps are identical; only auxiliary metadata rows merged
            choice = canMergeBoth ? "merge_both" : "keep_remote";
        } else if ("remote_ahead".equals(diffType)) {
            choice = "skip";
        } else if (localUnmodifiedVsBase && "PC".equals(remoteSide)
                && !SyncConfig.CHAT_CONFLICT_KEEP_LOCAL.equals(mode)) {
            // PC (Main) changed/resolved this chat and Android made no changes since last sync: follow PC
            choice = "keep_remote";
        } else if (SyncConfig.CHAT_CONFLICT_PC_WINS.equals(mode)) {
            choice = pcChoice;
        } else if (SyncConfig.CHAT_CONFLICT_KEEP_LOCAL.equals(mode)) {
            choice = "keep_local";
        } else if (SyncConfig.CHAT_CONFLICT_KEEP_REMOTE.equals(mode)) {
            choice = "keep_remote";
        } else if (SyncConfig.CHAT_CONFLICT_AUTO_MERGE.equals(mode)) {
            if ("remote_ahead".equals(diffType) || localUnmodifiedVsBase) {
                choice = "keep_remote";
            } else if ("remote_behind".equals(diffType)) {
                choice = pcChoice;
            } else if (canMergeBoth) {
                choice = "merge_both";
            } else {
                choice = pcChoice;
            }
        } else if (SyncConfig.CHAT_CONFLICT_ASK.equals(mode)) {
            if (batchChoice != null && batchChoice[0] != null
                    && (!"merge_both".equals(batchChoice[0]) || canMergeBoth)) {
                choice = batchChoice[0];
            } else if (interactive) {
                JSONObject inspected = mRes != null
                        ? SqliteSyncHelper.inspectConversationConflict(localBefore.readBytes(), remoteBytes, commonPrefix, tempDir)
                        : null;
                JSONObject payload = new JSONObject();
                payload.put("kind", "chat_db");
                payload.put("diffType", diffType != null ? diffType : "diverged");
                payload.put("primarySide", "PC");
                payload.put("defaultChoice", pcChoice);
                payload.put("canMergeBoth", canMergeBoth);
                payload.put("canPickMessages", canPickMessages);
                payload.put("key", key);
                payload.put("conversationId", convId);
                payload.put("title", title);
                payload.put("commonPrefix", commonPrefix);
                payload.put("localSide", "Android");
                payload.put("localDeviceName", cfg.deviceName != null && !cfg.deviceName.isEmpty() ? cfg.deviceName : "Android");
                payload.put("localSteps", localSteps);
                payload.put("localMtimeMs", localBefore.entry != null ? localBefore.entry.mtimeMs : 0L);
                payload.put("localAddedSteps", addedFromLocal);
                payload.put("localMessages", inspected != null ? inspected.optJSONArray("localMessages") : new JSONArray());
                payload.put("remoteSide", remoteSide);
                payload.put("remoteDeviceName", remoteDeviceName);
                payload.put("remoteSteps", remoteSteps);
                payload.put("remoteMtimeMs", remoteEntry != null ? remoteEntry.mtimeMs : 0L);
                payload.put("remoteAddedSteps", addedFromRemote);
                payload.put("remoteMessages", inspected != null ? inspected.optJSONArray("remoteMessages") : new JSONArray());

                JSONObject decision = askUserConflict(payload);
                if (decision.optBoolean("cancelled", false)) {
                    throw new IOException("Sync cancelled by user");
                }
                choice = decision.optString("choice", "skip");
                if (decision.optBoolean("applyToAll", false)
                        && !"custom_messages".equals(choice)
                        && batchChoice != null) {
                    batchChoice[0] = choice;
                }
                JSONArray lArr = decision.optJSONArray("selectedLocalStepIdxs");
                if (lArr != null) {
                    for (int i = 0; i < lArr.length(); i++) selectedLocalSteps.add(lArr.optInt(i, -1));
                }
                JSONArray rArr = decision.optJSONArray("selectedRemoteStepIdxs");
                if (rArr != null) {
                    for (int i = 0; i < rArr.length(); i++) selectedRemoteSteps.add(rArr.optInt(i, -1));
                }
            } else {
                // Non-interactive (Auto-Sync or CLI) in 'ask' mode: NEVER silently overwrite existing chats!
                choice = "skip";
                autoSkipped = true;
            }
        }

        if ("skip".equals(choice)) {
            if (baseEntry != null) localBaseOverrides.put(key, baseEntry.copy());
            else localBaseOverrides.remove(key);
            appendLog("[Protect] \"" + title + "\" differs between Android & " + remoteSide
                    + " (" + localSteps + " vs " + remoteSteps + " steps) — skipped"
                    + (autoSkipped ? " (tap Sync All to choose)" : ""));
            return new ConflictApplyResult(false, 0, 0);
        }

        if ("keep_local".equals(choice)) {
            scanner.saveConflictBackup(key, remoteBytes, false, remoteDeviceName, cfg);
            if (SyncPlanner.isPullOnly(normDir)) {
                if (baseEntry != null) localBaseOverrides.put(key, baseEntry.copy());
                else localBaseOverrides.remove(key);
                appendLog("[Chat] \"" + title + "\": kept Android version (" + localSteps + " steps); ignored " + remoteSide + " pull");
                return new ConflictApplyResult(false, 0, 0);
            }
            SqliteSyncHelper.ConversationRowIndex rIdx = (dl != null && dl.rowIndex != null)
                    ? dl.rowIndex : SqliteSyncHelper.computeConversationRowIndex(remoteBytes, tempDir);
            if (rIdx != null) remoteRowIndexByKey.put(key, rIdx);
            verifiedAgainstRemoteKeys.add(key);
            if (mRes != null && commonPrefix >= 0 && localSteps >= remoteSteps) {
                mergeCommonPrefixByKey.put(key, commonPrefix);
            }
            if (localBefore.entry != null) {
                localBefore.entry.mtimeMs = Math.max(localBefore.entry.mtimeMs, System.currentTimeMillis());
            }
            if (!effectivePushKeys.contains(key)) {
                effectivePushKeys.add(key);
            }
            appendLog("[Chat] \"" + title + "\": kept Android version (" + localSteps + " steps); syncing to " + remoteSide);
            return new ConflictApplyResult(false, 1, 0);
        }

        if ("keep_remote".equals(choice)) {
            // ALWAYS back up existing local Android chat before replacing!
            scanner.saveConflictBackup(key, localBefore.readBytes(), false, cfg.deviceName, cfg);
            byte[] adopted;
            if (dl != null && dl.pureFastForward) {
                adopted = remoteBytes;
            } else if (mRes != null && "fast_forward_remote".equals(mRes.status) && mRes.mergedBytes != null) {
                adopted = mRes.mergedBytes;
            } else {
                byte[] preserved = SqliteSyncHelper.adoptRemoteDbPreservingLocalMeta(localBefore.readBytes(), remoteBytes, tempDir);
                adopted = preserved != null ? preserved : remoteBytes;
            }
            long mtime = remoteEntry != null ? remoteEntry.mtimeMs : System.currentTimeMillis();
            try {
                scanner.writePulledItem(key, adopted, mtime, cfg);
            } catch (IOException we) {
                if (baseEntry != null) localBaseOverrides.put(key, baseEntry.copy());
                else localBaseOverrides.remove(key);
                appendLog("[WARN] \"" + title + "\": " + we.getMessage() + " — skipped safely");
                return new ConflictApplyResult(false, 0, 0);
            }
            SqliteSyncHelper.ConversationDigest dig = (dl != null && dl.pureFastForward && dl.digest != null)
                    ? dl.digest : SqliteSyncHelper.computeConversationDigest(adopted, tempDir);
            int finalSteps = dig != null ? dig.stepCount : remoteSteps;
            SqliteSyncHelper.updateConversationSummaryStepCount(runtimePaths.getAppDataDir(), convId, finalSteps, true);
            SqliteSyncHelper.ConversationRowIndex rIdx = (dl != null && dl.rowIndex != null)
                    ? dl.rowIndex : SqliteSyncHelper.computeConversationRowIndex(adopted, tempDir);
            if (rIdx != null) SqliteSyncHelper.saveConversationRowIndex(syncWorkDir, convId, rIdx);
            SyncManifest.Entry ov = remoteEntry != null ? remoteEntry.copy() : localBefore.entry.copy();
            ov.sha256 = Sha256.of(new ByteArrayInputStream(adopted));
            if (dig != null) {
                ov.contentHash = dig.contentHash;
                ov.stepCount = dig.stepCount;
                ov.genCount = dig.genCount;
                ov.execCount = dig.execCount;
                ov.parentCount = dig.parentCount;
                ov.battleCount = dig.battleCount;
            }
            localBaseOverrides.put(key, ov);
            String viaTxt = (dl != null && dl.viaDelta) ? (" via " + SyncHttp.formatBytes(dl.transferBytes) + " delta") : "";
            appendLog("[Main " + remoteSide + "] \"" + title + "\": updated to " + remoteSide + " version (" + finalSteps + " steps" + viaTxt + "; Android copy backed up)");
            return new ConflictApplyResult(true, 0, 1);
        }

        if ("custom_messages".equals(choice) && mRes != null) {
            SqliteSyncHelper.CustomMergeResult cRes = SqliteSyncHelper.buildCustomMergedConversationDb(
                    localBefore.readBytes(), remoteBytes, commonPrefix,
                    selectedLocalSteps, selectedRemoteSteps, tempDir);
            if (cRes != null) {
                scanner.saveConflictBackup(key, localBefore.readBytes(), false, cfg.deviceName, cfg);
                try {
                    scanner.writePulledItem(key, cRes.mergedBytes, System.currentTimeMillis(), cfg);
                } catch (IOException we) {
                    if (baseEntry != null) localBaseOverrides.put(key, baseEntry.copy());
                    else localBaseOverrides.remove(key);
                    appendLog("[WARN] \"" + title + "\": " + we.getMessage() + " — skipped safely");
                    return new ConflictApplyResult(false, 0, 0);
                }
                SqliteSyncHelper.updateConversationSummaryStepCount(runtimePaths.getAppDataDir(), convId, cRes.mergedSteps, true);
                String mergedSha = Sha256.of(new ByteArrayInputStream(cRes.mergedBytes));
                SyncManifest.Entry customEntry = new SyncManifest.Entry(
                        key, mergedSha, cRes.mergedBytes.length, System.currentTimeMillis(),
                        false, cfg.deviceId, "chats", "", "", cRes.contentHash, cRes.mergedSteps);
                if (cRes.digest != null) {
                    customEntry.genCount = cRes.digest.genCount;
                    customEntry.execCount = cRes.digest.execCount;
                    customEntry.parentCount = cRes.digest.parentCount;
                    customEntry.battleCount = cRes.digest.battleCount;
                }
                localItems.put(key, new LocalSyncScanner.LocalItem(customEntry, null, cRes.mergedBytes));
                if (SyncPlanner.isPullOnly(normDir)) {
                    if (remoteEntry != null) localBaseOverrides.put(key, remoteEntry.copy());
                    else if (baseEntry != null) localBaseOverrides.put(key, baseEntry.copy());
                } else {
                    localBaseOverrides.put(key, customEntry);
                }
                verifiedAgainstRemoteKeys.add(key);
                if (cRes.mergedSteps >= remoteSteps) mergeCommonPrefixByKey.put(key, commonPrefix);
                SqliteSyncHelper.ConversationRowIndex rIdx = (dl != null && dl.rowIndex != null)
                        ? dl.rowIndex : SqliteSyncHelper.computeConversationRowIndex(remoteBytes, tempDir);
                if (rIdx != null) remoteRowIndexByKey.put(key, rIdx);
                if (!SyncPlanner.isPullOnly(normDir) && !effectivePushKeys.contains(key)) {
                    effectivePushKeys.add(key);
                }
                appendLog("[Conflict] \"" + title + "\": kept selected messages (+" + cRes.selectedLocalCount
                        + " Android & +" + cRes.selectedRemoteCount + " " + remoteSide + " steps -> " + cRes.mergedSteps + " total)");
                return new ConflictApplyResult(true, 1, 0);
            }
        }

        // merge_both
        if (mRes == null || mRes.mergedBytes == null) {
            if (baseEntry != null) localBaseOverrides.put(key, baseEntry.copy());
            else localBaseOverrides.remove(key);
            appendLog("[Protect] \"" + title + "\": cannot merge non-trajectory chat; kept local safe");
            return new ConflictApplyResult(false, 0, 0);
        }
        scanner.saveConflictBackup(key, localBefore.readBytes(), false, cfg.deviceName, cfg);
        try {
            scanner.writePulledItem(key, mRes.mergedBytes, System.currentTimeMillis(), cfg);
        } catch (IOException we) {
            if (baseEntry != null) localBaseOverrides.put(key, baseEntry.copy());
            else localBaseOverrides.remove(key);
            appendLog("[WARN] \"" + title + "\": " + we.getMessage() + " — skipped safely");
            return new ConflictApplyResult(false, 0, 0);
        }
        SqliteSyncHelper.updateConversationSummaryStepCount(runtimePaths.getAppDataDir(), convId, mRes.mergedSteps);
        String mergedSha = Sha256.of(new ByteArrayInputStream(mRes.mergedBytes));
        SqliteSyncHelper.ConversationDigest md = SqliteSyncHelper.computeConversationDigest(mRes.mergedBytes, tempDir);
        SyncManifest.Entry mergedEntry = new SyncManifest.Entry(
                key, mergedSha, mRes.mergedBytes.length, System.currentTimeMillis(),
                false, cfg.deviceId, "chats", "", "", mRes.contentHash, mRes.mergedSteps);
        if (md != null) {
            mergedEntry.genCount = md.genCount;
            mergedEntry.execCount = md.execCount;
            mergedEntry.parentCount = md.parentCount;
            mergedEntry.battleCount = md.battleCount;
        }
        localItems.put(key, new LocalSyncScanner.LocalItem(mergedEntry, null, mRes.mergedBytes));
        if (SyncPlanner.isPullOnly(normDir)) {
            if (remoteEntry != null) localBaseOverrides.put(key, remoteEntry.copy());
            else if (baseEntry != null) localBaseOverrides.put(key, baseEntry.copy());
        } else {
            localBaseOverrides.put(key, mergedEntry);
        }
        verifiedAgainstRemoteKeys.add(key);
        mergeCommonPrefixByKey.put(key, commonPrefix);
        SqliteSyncHelper.ConversationRowIndex rIdx = (dl != null && dl.rowIndex != null)
                ? dl.rowIndex : SqliteSyncHelper.computeConversationRowIndex(remoteBytes, tempDir);
        if (rIdx != null) remoteRowIndexByKey.put(key, rIdx);
        if (!SyncPlanner.isPullOnly(normDir) && !effectivePushKeys.contains(key)) {
            effectivePushKeys.add(key);
        }
        String viaTxt = (dl != null && dl.viaDelta) ? (" via " + SyncHttp.formatBytes(dl.transferBytes) + " delta") : "";
        appendLog("[Merge] \"" + title + "\": merged +" + addedFromLocal + " Android & +"
                + addedFromRemote + " " + remoteSide + viaTxt + " -> " + mRes.mergedSteps + " total");
        return new ConflictApplyResult(true, 1, 0);
    }

    private ConflictApplyResult handleConversationDbSync(
            SyncConfig cfg,
            LocalSyncScanner scanner,
            SyncProvider provider,
            String key,
            LocalSyncScanner.LocalItem localBefore,
            SyncManifest.Entry remoteEntry,
            SyncManifest.Entry baseEntry,
            SyncManifest remoteManifest,
            int curStep,
            int totSteps,
            String labelPrefix,
            boolean interactive,
            boolean isAuto,
            String normDir,
            Map<String, LocalSyncScanner.LocalItem> localItems,
            Map<String, SyncManifest.Entry> localBaseOverrides,
            List<String> effectivePushKeys,
            Set<String> verifiedAgainstRemoteKeys,
            Map<String, Integer> mergeCommonPrefixByKey,
            Map<String, SqliteSyncHelper.ConversationRowIndex> remoteRowIndexByKey,
            String[] batchChoice
    ) throws Exception {
        long mtime = remoteEntry != null ? remoteEntry.mtimeMs : System.currentTimeMillis();
        ConvDownloadResult dl = downloadRemoteConversation(
                provider, key, remoteEntry, localBefore, baseEntry, curStep, totSteps, labelPrefix);
        byte[] remoteBytes = dl.bytes;

        if (localBefore == null) {
            // Paranoid safety guard: NEVER blindly overwrite an existing local chat file on disk!
            try {
                File diskTarget = scanner.resolveLocalTarget(key, cfg);
                if (diskTarget != null && diskTarget.exists()) {
                    appendLog("[Protect] Refused to overwrite existing local chat " + key + " (missing from scan index)");
                    if (baseEntry != null) localBaseOverrides.put(key, baseEntry.copy());
                    return new ConflictApplyResult(false, 0, 0);
                }
            } catch (Exception ignored) {
            }
            scanner.writePulledItem(key, remoteBytes, mtime, cfg);
            String dNote = dl.deltaCount > 0 ? (" + " + dl.deltaCount + " delta(s)") : "";
            appendLog("↓ Pulled " + key + " (" + SyncHttp.formatBytes(dl.transferBytes) + dNote + ") [" + curStep + "/" + totSteps + "]");
            SqliteSyncHelper.ConversationDigest dig = dl.digest != null ? dl.digest
                    : SqliteSyncHelper.computeConversationDigest(remoteBytes, tempDir);
            SqliteSyncHelper.ConversationRowIndex rIdx = dl.rowIndex != null
                    ? dl.rowIndex : SqliteSyncHelper.computeConversationRowIndex(remoteBytes, tempDir);
            if (rIdx != null) SqliteSyncHelper.saveConversationRowIndex(syncWorkDir, SyncPathRules.conversationIdFromKey(key), rIdx);
            if (dig != null && remoteEntry != null) {
                SqliteSyncHelper.updateConversationSummaryStepCount(
                        runtimePaths.getAppDataDir(), SyncPathRules.conversationIdFromKey(key), dig.stepCount);
                SyncManifest.Entry ov = remoteEntry.copy();
                ov.contentHash = dig.contentHash;
                ov.stepCount = dig.stepCount;
                localBaseOverrides.put(key, ov);
            }
            return new ConflictApplyResult(true, 0, 1);
        }

        boolean localUnmodifiedVsBase = false;
        if (baseEntry != null && !baseEntry.deleted && localBefore.entry != null) {
            if (localBefore.entry.contentHash != null && !localBefore.entry.contentHash.isEmpty()
                    && baseEntry.contentHash != null && !baseEntry.contentHash.isEmpty()) {
                localUnmodifiedVsBase = localBefore.entry.contentHash.equals(baseEntry.contentHash);
            } else if (localBefore.entry.sha256 != null && baseEntry.sha256 != null) {
                localUnmodifiedVsBase = localBefore.entry.sha256.equals(baseEntry.sha256);
            }
        }

        SqliteSyncHelper.MergeResult mRes = SqliteSyncHelper.mergeConversationDb(
                localBefore.readBytes(), remoteBytes, tempDir);
        if (mRes == null) {
            return resolveChatDifference(
                    cfg, scanner, key, localBefore, remoteEntry, remoteBytes, baseEntry, remoteManifest,
                    null, dl, "remote_different", localUnmodifiedVsBase, interactive, isAuto, normDir,
                    localItems, localBaseOverrides, effectivePushKeys, verifiedAgainstRemoteKeys,
                    mergeCommonPrefixByKey, remoteRowIndexByKey, batchChoice);
        }

        if ("unchanged".equals(mRes.status)) {
            appendLog("[Skip] " + key + ": chat unchanged (" + mRes.localSteps + " steps)");
            SqliteSyncHelper.ConversationRowIndex rIdx = dl.rowIndex != null
                    ? dl.rowIndex : SqliteSyncHelper.computeConversationRowIndex(remoteBytes, tempDir);
            if (rIdx != null) SqliteSyncHelper.saveConversationRowIndex(syncWorkDir, SyncPathRules.conversationIdFromKey(key), rIdx);
            SyncManifest.Entry ov = remoteEntry != null ? remoteEntry.copy() : localBefore.entry.copy();
            ov.contentHash = mRes.contentHash;
            ov.stepCount = mRes.localSteps;
            localBaseOverrides.put(key, ov);
            return new ConflictApplyResult(false, 0, 0);
        }

        if ("local_ahead".equals(mRes.status)) {
            if (SyncPlanner.DIR_PULL_NEW.equals(normDir)) {
                if (baseEntry != null) localBaseOverrides.put(key, baseEntry.copy());
                else localBaseOverrides.remove(key);
                appendLog("[Keep] " + key + ": Android ahead by +" + mRes.addedFromLocal + " message(s) (waiting for manual Sync to push)");
                return new ConflictApplyResult(false, 0, 0);
            }
            if (localUnmodifiedVsBase || SyncPlanner.DIR_PULL.equals(normDir)) {
                return resolveChatDifference(
                        cfg, scanner, key, localBefore, remoteEntry, remoteBytes, baseEntry, remoteManifest,
                        mRes, dl, "remote_behind", localUnmodifiedVsBase, interactive, isAuto, normDir,
                        localItems, localBaseOverrides, effectivePushKeys, verifiedAgainstRemoteKeys,
                        mergeCommonPrefixByKey, remoteRowIndexByKey, batchChoice);
            }
            appendLog("[Push] " + key + ": Android ahead by +" + mRes.addedFromLocal + " messages (" + mRes.localSteps + " total)");
            verifiedAgainstRemoteKeys.add(key);
            SqliteSyncHelper.ConversationRowIndex rIdx = dl.rowIndex != null
                    ? dl.rowIndex : SqliteSyncHelper.computeConversationRowIndex(remoteBytes, tempDir);
            if (rIdx != null) remoteRowIndexByKey.put(key, rIdx);
            if (!effectivePushKeys.contains(key)) {
                effectivePushKeys.add(key);
            }
            return new ConflictApplyResult(false, 0, 0);
        }

        String diffType = "fast_forward_remote".equals(mRes.status) ? "remote_ahead" : "diverged";
        return resolveChatDifference(
                cfg, scanner, key, localBefore, remoteEntry, remoteBytes, baseEntry, remoteManifest,
                mRes, dl, diffType, localUnmodifiedVsBase, interactive, isAuto, normDir,
                localItems, localBaseOverrides, effectivePushKeys, verifiedAgainstRemoteKeys,
                mergeCommonPrefixByKey, remoteRowIndexByKey, batchChoice);
    }

    private ConflictApplyResult resolveLegacyPbDifference(
            SyncConfig cfg,
            LocalSyncScanner scanner,
            String key,
            LocalSyncScanner.LocalItem localBefore,
            SyncManifest.Entry remoteEntry,
            byte[] remoteBytes,
            SyncManifest.Entry baseEntry,
            SyncManifest remoteManifest,
            boolean interactive,
            String normDir,
            Map<String, SyncManifest.Entry> localBaseOverrides,
            List<String> effectivePushKeys,
            String[] batchChoice
    ) throws Exception {
        String convId = SyncPathRules.conversationIdFromKey(key);
        String title = SqliteSyncHelper.getConversationTitle(runtimePaths.getAppDataDir(), convId);
        if (title == null || title.isEmpty()) title = convId;
        String mode = cfg.chatConflictMode != null ? cfg.chatConflictMode : SyncConfig.CHAT_CONFLICT_ASK;
        String remoteSide = inferSideLabel(
                remoteEntry != null ? remoteEntry.deviceId : "",
                remoteManifest != null ? remoteManifest.updatedByPlatform : "",
                "PC");
        String remoteDeviceName = (remoteEntry != null && remoteEntry.deviceId != null && !remoteEntry.deviceId.isEmpty())
                ? remoteEntry.deviceId : remoteSide;
        String pcChoice = "PC".equals(remoteSide) ? "keep_remote" : "keep_local";

        boolean localUnmodifiedVsBase = false;
        if (baseEntry != null && !baseEntry.deleted && localBefore.entry != null) {
            if (localBefore.entry.contentHash != null && !localBefore.entry.contentHash.isEmpty()
                    && baseEntry.contentHash != null && !baseEntry.contentHash.isEmpty()) {
                localUnmodifiedVsBase = localBefore.entry.contentHash.equals(baseEntry.contentHash);
            } else if (localBefore.entry.sha256 != null && baseEntry.sha256 != null) {
                localUnmodifiedVsBase = localBefore.entry.sha256.equals(baseEntry.sha256);
            }
        }

        String choice = pcChoice;
        if (localUnmodifiedVsBase && "PC".equals(remoteSide)
                && !SyncConfig.CHAT_CONFLICT_KEEP_LOCAL.equals(mode)) {
            // PC (Main) updated this legacy chat and Android made no changes since last sync: follow PC
            choice = "keep_remote";
        } else if (SyncConfig.CHAT_CONFLICT_PC_WINS.equals(mode)) {
            choice = pcChoice;
        } else if (SyncConfig.CHAT_CONFLICT_KEEP_LOCAL.equals(mode)) {
            choice = "keep_local";
        } else if (SyncConfig.CHAT_CONFLICT_KEEP_REMOTE.equals(mode)) {
            choice = "keep_remote";
        } else if (SyncConfig.CHAT_CONFLICT_AUTO_MERGE.equals(mode)) {
            long lMt = localBefore.entry != null ? localBefore.entry.mtimeMs : 0L;
            long rMt = remoteEntry != null ? remoteEntry.mtimeMs : 0L;
            choice = (lMt >= rMt) ? "keep_local" : "keep_remote";
        } else if (SyncConfig.CHAT_CONFLICT_ASK.equals(mode)) {
            if (batchChoice != null && batchChoice[0] != null && !"merge_both".equals(batchChoice[0])) {
                choice = batchChoice[0];
            } else if (interactive) {
                JSONObject payload = new JSONObject();
                payload.put("kind", "chat_pb");
                payload.put("diffType", "legacy_pb");
                payload.put("primarySide", "PC");
                payload.put("defaultChoice", pcChoice);
                payload.put("canMergeBoth", false);
                payload.put("canPickMessages", false);
                payload.put("key", key);
                payload.put("conversationId", convId);
                payload.put("title", title);
                payload.put("commonPrefix", 0);
                payload.put("localSide", "Android");
                payload.put("localDeviceName", cfg.deviceName != null && !cfg.deviceName.isEmpty() ? cfg.deviceName : "Android");
                payload.put("localSteps", 0);
                payload.put("localSize", localBefore.entry != null ? localBefore.entry.size : 0L);
                payload.put("localMtimeMs", localBefore.entry != null ? localBefore.entry.mtimeMs : 0L);
                payload.put("localAddedSteps", 0);
                payload.put("localMessages", new JSONArray());
                payload.put("remoteSide", remoteSide);
                payload.put("remoteDeviceName", remoteDeviceName);
                payload.put("remoteSteps", 0);
                payload.put("remoteSize", remoteBytes.length);
                payload.put("remoteMtimeMs", remoteEntry != null ? remoteEntry.mtimeMs : 0L);
                payload.put("remoteAddedSteps", 0);
                payload.put("remoteMessages", new JSONArray());

                JSONObject decision = askUserConflict(payload);
                if (decision.optBoolean("cancelled", false)) {
                    throw new IOException("Sync cancelled by user");
                }
                choice = decision.optString("choice", "skip");
                if (decision.optBoolean("applyToAll", false)
                        && !"custom_messages".equals(choice)
                        && batchChoice != null) {
                    batchChoice[0] = choice;
                }
            } else {
                choice = "skip";
            }
        }

        if ("skip".equals(choice)) {
            if (baseEntry != null) localBaseOverrides.put(key, baseEntry.copy());
            else localBaseOverrides.remove(key);
            appendLog("[Protect] Legacy chat \"" + title + "\" differs between Android & " + remoteSide + " — skipped");
            return new ConflictApplyResult(false, 0, 0);
        }
        if ("keep_local".equals(choice)) {
            scanner.saveConflictBackup(key, remoteBytes, false, remoteDeviceName, cfg);
            if (SyncPlanner.isPullOnly(normDir)) {
                if (baseEntry != null) localBaseOverrides.put(key, baseEntry.copy());
                else localBaseOverrides.remove(key);
                return new ConflictApplyResult(false, 0, 0);
            }
            if (!effectivePushKeys.contains(key)) effectivePushKeys.add(key);
            appendLog("[Chat] Legacy chat \"" + title + "\": kept Android version; syncing to " + remoteSide);
            return new ConflictApplyResult(false, 0, 0);
        }
        scanner.saveConflictBackup(key, localBefore.readBytes(), false, cfg.deviceName, cfg);
        scanner.writePulledItem(key, remoteBytes, remoteEntry != null ? remoteEntry.mtimeMs : System.currentTimeMillis(), cfg);
        appendLog("[Main " + remoteSide + "] Legacy chat \"" + title + "\": updated to " + remoteSide + " version (Android copy backed up)");
        return new ConflictApplyResult(true, 0, 1);
    }

    private GlobalPhaseResult runGlobalStorePhase(
            SyncConfig cfg,
            SyncManifest.LocalState state,
            LocalSyncScanner scanner,
            String normDir,
            boolean dryRun,
            boolean interactive,
            boolean isAuto
    ) throws Exception {
        Map<String, SyncManifest.Entry> prevBaseEntries = new TreeMap<>();
        for (Map.Entry<String, SyncManifest.Entry> e : state.baseEntries.entrySet()) {
            prevBaseEntries.put(e.getKey(), e.getValue().copy());
        }
        emitProgress("Connecting to " + cfg.provider + "...", 0, 0);
        SyncProvider provider = createEffectiveGlobalProvider(cfg);
        if (provider instanceof GitHubSyncProvider) {
            ((GitHubSyncProvider) provider).setCancelFlag(cancelRequested);
        }

        emitProgress("Fetching remote manifest...", 0, 0);
        SyncManifest remoteManifest;
        String storeCacheKey = (provider instanceof GitHubSyncProvider)
                ? ((GitHubSyncProvider) provider).getStoreCacheKey() : "";
        if (provider instanceof GitHubSyncProvider
                && !storeCacheKey.isEmpty()
                && storeCacheKey.equals(state.lastRemoteStoreKey)
                && state.lastRemoteHeadSha != null && !state.lastRemoteHeadSha.isEmpty()
                && state.lastRemoteManifest != null) {
            remoteManifest = ((GitHubSyncProvider) provider).fetchRemoteManifest(
                    state.lastRemoteHeadSha, state.lastRemoteManifest);
        } else {
            remoteManifest = provider.fetchRemoteManifest();
        }

        // Ultra-fast app-open pull short-circuit: remote HEAD SHA has not moved since last sync,
        // so there is zero new remote content to pull — skip scanning all local SQLite DBs!
        if (!dryRun && SyncPlanner.DIR_PULL_NEW.equals(normDir)
                && provider instanceof GitHubSyncProvider
                && ((GitHubSyncProvider) provider).didUseFastPath()
                && !state.baseEntries.isEmpty()) {
            SyncPlanner.Plan emptyPlan = new SyncPlanner.Plan();
            emptyPlan.unchangedCount = state.baseEntries.size();
            return new GlobalPhaseResult(emptyPlan, false, false, "Up to date", 0, 0, 0);
        }

        boolean registryChanged = false;

        // Pre-merge project-registry.json BEFORE scanning local files so dedicated-repo
        // projects never accidentally leak into the global sync repository!
        if (!dryRun && cfg.syncProjectRegistry && !SyncPlanner.DIR_PUSH.equals(normDir)) {
            SyncManifest.Entry remoteReg = remoteManifest.entries.get(SyncPathRules.PROJECT_REGISTRY_KEY);
            if (remoteReg != null && !remoteReg.deleted) {
                byte[] localReg = LocalSyncScanner.exportProjectRegistryJson(cfg);
                String localRegHash = localReg != null ? SyncPathRules.computeProjectRegistryContentHash(localReg) : "";
                if (remoteReg.contentHash == null || remoteReg.contentHash.isEmpty()
                        || !remoteReg.contentHash.equals(localRegHash)) {
                    try {
                        byte[] regBytes = provider.downloadFile(SyncPathRules.PROJECT_REGISTRY_KEY, remoteReg);
                        int added = scanner.mergeProjectRegistryJson(regBytes, cfg);
                        if (added > 0) {
                            registryChanged = true;
                            cfg.save(appContext);
                            appendLog("[Registry] Synced " + added + " project repo mapping(s) from remote");
                        }
                    } catch (Exception ignored) {
                    }
                }
            }
        }

        emitProgress("Scanning local chats and files...", 0, 0);
        Map<String, LocalSyncScanner.LocalItem> localItems = scanner.scan(cfg, false);
        Map<String, SyncManifest.Entry> localEntries = toEntryMap(localItems);
        java.util.Set<String> excludedProjects = scanner.getExcludedGlobalProjects(cfg);
        java.util.Set<String> protectedKeys = scanner.getProtectedLocalKeys();
        for (Map.Entry<String, String> pe : scanner.getProtectedLocalReasons().entrySet()) {
            appendLog("[Protect] Skipped " + pe.getKey() + ": " + pe.getValue() + " (kept safe from overwrite)");
        }

        SyncPlanner.Plan plan = SyncPlanner.plan(
                state.baseEntries,
                localEntries,
                remoteManifest.entries,
                cfg,
                normDir,
                excludedProjects,
                protectedKeys
        );

        if (dryRun) {
            return new GlobalPhaseResult(plan, false, registryChanged, plan.summaryText(),
                    plan.toPush.size(), plan.toPull.size(), plan.toMerge.size());
        }

        if (!plan.hasChanges()) {
            state.baseEntries.clear();
            for (Map.Entry<String, SyncManifest.Entry> e : remoteManifest.entries.entrySet()) {
                if (protectedKeys.contains(e.getKey()) || plan.deferredKeys.contains(e.getKey())) continue;
                if (!e.getValue().deleted) state.baseEntries.put(e.getKey(), e.getValue().copy());
            }
            for (String pk : protectedKeys) {
                SyncManifest.Entry prev = prevBaseEntries.get(pk);
                if (prev != null && !prev.deleted) state.baseEntries.put(pk, prev.copy());
            }
            for (String dk : plan.deferredKeys) {
                SyncManifest.Entry prev = prevBaseEntries.get(dk);
                if (prev != null && !prev.deleted) state.baseEntries.put(dk, prev.copy());
            }
            if (provider instanceof GitHubSyncProvider) {
                GitHubSyncProvider gp = (GitHubSyncProvider) provider;
                if (gp.getLastHeadSha() != null && !gp.getLastHeadSha().isEmpty() && gp.getLastRemoteManifest() != null) {
                    state.lastRemoteStoreKey = gp.getStoreCacheKey();
                    state.lastRemoteHeadSha = gp.getLastHeadSha();
                    state.lastRemoteManifest = gp.getLastRemoteManifest();
                }
            }
            int repairedDefs = SqliteSyncHelper.ensureProjectDefsForSummaries(
                    runtimePaths.getAppDataDir(), runtimePaths.getProjectsDir(),
                    cfg.effectiveProjectsSaveDir(runtimePaths.getProjectsDir()),
                    scanner.resolveProjectRoots(cfg));
            if (repairedDefs > 0) {
                appendLog("[OK] Registered " + repairedDefs + " missing project definition(s) so all chats appear in sidebar");
            }
            return new GlobalPhaseResult(plan, repairedDefs > 0, registryChanged,
                    repairedDefs > 0 ? ("Registered " + repairedDefs + " projects") : "Up to date", 0, 0, 0);
        }

        Map<String, SyncPlanner.Conflict> conflictMap = indexConflicts(plan.conflicts);
        boolean chatsChanged = false;
        int totalSteps = plan.toPull.size() + plan.toMerge.size() + plan.toDeleteLocal.size()
                + plan.toPush.size() + plan.toDeleteRemote.size();
        int step = 0;

        SyncManifest nextManifest = new SyncManifest();
        for (Map.Entry<String, SyncManifest.Entry> e : remoteManifest.entries.entrySet()) {
            nextManifest.entries.put(e.getKey(), e.getValue().copy());
        }
        Map<String, SyncManifest.Entry> localBaseOverrides = new TreeMap<>();
        List<String> effectivePushKeys = new ArrayList<>(plan.toPush);
        Set<String> verifiedAgainstRemoteKeys = new HashSet<>();
        Map<String, Integer> mergeCommonPrefixByKey = new HashMap<>();
        Map<String, SqliteSyncHelper.ConversationRowIndex> remoteRowIndexByKey = new HashMap<>();
        Map<String, SqliteSyncHelper.ConversationRowIndex> pendingRowIndexSaves = new HashMap<>();
        List<String> extraRemoteDeletes = new ArrayList<>();
        String[] batchChoice = new String[] { null };
        int actualMergedCount = 0;
        int actualPulledCount = 0;

        // 1. Pulls (every existing local chat goes through handleConversationDbSync / resolveLegacyPbDifference!)
        for (final String key : plan.toPull) {
            step++;
            final int curStep = step;
            final int totSteps = totalSteps;
            SyncManifest.Entry remoteEntry = remoteManifest.entries.get(key);
            SyncManifest.Entry baseEntry = state.baseEntries.get(key);
            long mtime = remoteEntry != null ? remoteEntry.mtimeMs : System.currentTimeMillis();
            LocalSyncScanner.LocalItem localBefore = localItems.get(key);

            if (SyncPathRules.isConversationDbKey(key)) {
                ConflictApplyResult cfRes = handleConversationDbSync(
                        cfg, scanner, provider, key, localBefore, remoteEntry, baseEntry, remoteManifest,
                        curStep, totSteps, "Pulling", interactive, isAuto, normDir,
                        localItems, localBaseOverrides, effectivePushKeys, verifiedAgainstRemoteKeys,
                        mergeCommonPrefixByKey, remoteRowIndexByKey, batchChoice);
                if (cfRes.chatsChanged) {
                    chatsChanged = true;
                    // Checkpoint pulled chat baseline immediately so it is never re-downloaded if a later item cancels/fails
                    SyncManifest.Entry ov = localBaseOverrides.get(key);
                    if (ov != null && !ov.deleted) {
                        state.baseEntries.put(key, ov.copy());
                        state.save(stateFile);
                    }
                }
                actualMergedCount += cfRes.mergedDelta;
                actualPulledCount += cfRes.pulledDelta;
                continue;
            }

            final long estSize = effectiveWireSize(remoteEntry);
            emitFileProgress("Pulling " + key, curStep, totSteps, "pull", key, 0L, estSize, 0);
            byte[] remoteBytes = downloadWithProgress(provider, key, remoteEntry, curStep, totSteps, "Pulling " + key);
            emitFileProgress("Pulled " + key, curStep, totSteps, "pull", key, remoteBytes.length, remoteBytes.length, 100);

            if (isConversationPbKey(key)) {
                if (localBefore == null) {
                    try {
                        File diskTarget = scanner.resolveLocalTarget(key, cfg);
                        if (diskTarget != null && diskTarget.exists()) {
                            appendLog("[Protect] Refused to overwrite existing legacy chat " + key);
                            if (baseEntry != null) localBaseOverrides.put(key, baseEntry.copy());
                            continue;
                        }
                    } catch (Exception ignored) {
                    }
                } else {
                    ConflictApplyResult pbRes = resolveLegacyPbDifference(
                            cfg, scanner, key, localBefore, remoteEntry, remoteBytes, baseEntry, remoteManifest,
                            interactive, normDir, localBaseOverrides, effectivePushKeys, batchChoice);
                    if (pbRes.chatsChanged) chatsChanged = true;
                    actualPulledCount += pbRes.pulledDelta;
                    continue;
                }
            }

            SyncPlanner.Conflict conflict = conflictMap.get(key);
            if (conflict != null && localBefore != null
                    && !SyncPathRules.SUMMARIES_KEY.equals(key)
                    && !SyncPathRules.PROJECT_REGISTRY_KEY.equals(key)) {
                boolean inlineSibling = "keep_both".equals(conflict.resolution);
                scanner.saveConflictBackup(key, localBefore.readBytes(), inlineSibling, cfg.deviceName, cfg);
            }

            scanner.writePulledItem(key, remoteBytes, mtime, cfg);
            actualPulledCount++;
            appendLog("↓ Pulled " + key + " (" + SyncHttp.formatBytes(remoteBytes.length) + ") [" + curStep + "/" + totSteps + "]");
            if (SyncPathRules.PROJECT_REGISTRY_KEY.equals(key)) {
                registryChanged = true;
            } else if (key.startsWith(SyncPathRules.CHATS_PREFIX)) {
                chatsChanged = true;
            }
        }

        // 2. Smart message-level & JSON merges (toMerge)
        for (final String key : plan.toMerge) {
            step++;
            final int curStep = step;
            final int totSteps = totalSteps;
            SyncManifest.Entry remoteEntry = remoteManifest.entries.get(key);
            SyncManifest.Entry baseEntry = state.baseEntries.get(key);
            long mtime = remoteEntry != null ? remoteEntry.mtimeMs : System.currentTimeMillis();
            LocalSyncScanner.LocalItem localBefore = localItems.get(key);

            if (SyncPathRules.isConversationDbKey(key)) {
                ConflictApplyResult cfRes = handleConversationDbSync(
                        cfg, scanner, provider, key, localBefore, remoteEntry, baseEntry, remoteManifest,
                        curStep, totSteps, "Merging", interactive, isAuto, normDir,
                        localItems, localBaseOverrides, effectivePushKeys, verifiedAgainstRemoteKeys,
                        mergeCommonPrefixByKey, remoteRowIndexByKey, batchChoice);
                if (cfRes.chatsChanged) {
                    chatsChanged = true;
                    SyncManifest.Entry ov = localBaseOverrides.get(key);
                    if (ov != null && !ov.deleted) {
                        state.baseEntries.put(key, ov.copy());
                        state.save(stateFile);
                    }
                }
                actualMergedCount += cfRes.mergedDelta;
                actualPulledCount += cfRes.pulledDelta;
                continue;
            }

            final long estSize = effectiveWireSize(remoteEntry);
            emitFileProgress("Pulling to merge " + key, curStep, totSteps, "pull", key, 0L, estSize, 0);
            byte[] remoteBytes = downloadWithProgress(provider, key, remoteEntry, curStep, totSteps, "Pulling to merge " + key);
            emitFileProgress("Merging " + key, curStep, totSteps, "pull", key, remoteBytes.length, remoteBytes.length, 100);

            if (SyncPathRules.SUMMARIES_KEY.equals(key)) {
                String remoteHash = (remoteEntry != null && remoteEntry.contentHash != null && !remoteEntry.contentHash.isEmpty())
                        ? remoteEntry.contentHash : SqliteSyncHelper.computeSummariesContentHash(remoteBytes);
                scanner.writePulledItem(key, remoteBytes, mtime, cfg);
                byte[] mergedSum = SqliteSyncHelper.exportSummariesJson(runtimePaths.getAppDataDir(), tempDir);
                String mergedHash = mergedSum != null ? SqliteSyncHelper.computeSummariesContentHash(mergedSum) : "";
                if (mergedSum != null && !mergedHash.isEmpty() && !mergedHash.equals(remoteHash)
                        && !SyncPlanner.isPullOnly(normDir)) {
                    String hash = Sha256.of(new ByteArrayInputStream(mergedSum));
                    SyncManifest.Entry sumEntry = new SyncManifest.Entry(
                            key, hash, mergedSum.length, System.currentTimeMillis(),
                            false, cfg.deviceId, "chats", "", "", mergedHash, 0);
                    localItems.put(key, new LocalSyncScanner.LocalItem(sumEntry, null, mergedSum));
                    if (!effectivePushKeys.contains(key)) effectivePushKeys.add(key);
                    actualMergedCount++;
                } else if (remoteEntry != null) {
                    SyncManifest.Entry ov = remoteEntry.copy();
                    ov.contentHash = (!remoteHash.isEmpty()) ? remoteHash : mergedHash;
                    localBaseOverrides.put(key, ov);
                }
                chatsChanged = true;
                continue;
            }

            if (SyncPathRules.PROJECT_REGISTRY_KEY.equals(key)) {
                String remoteHash = (remoteEntry != null && remoteEntry.contentHash != null && !remoteEntry.contentHash.isEmpty())
                        ? remoteEntry.contentHash : SyncPathRules.computeProjectRegistryContentHash(remoteBytes);
                int added = scanner.mergeProjectRegistryJson(remoteBytes, cfg);
                if (added > 0) registryChanged = true;
                byte[] mergedReg = LocalSyncScanner.exportProjectRegistryJson(cfg);
                String mergedHash = mergedReg != null ? SyncPathRules.computeProjectRegistryContentHash(mergedReg) : "";
                if (mergedReg != null && !mergedHash.isEmpty() && !mergedHash.equals(remoteHash)
                        && !SyncPlanner.isPullOnly(normDir)) {
                    String hash = Sha256.of(new ByteArrayInputStream(mergedReg));
                    SyncManifest.Entry regEntry = new SyncManifest.Entry(
                            key, hash, mergedReg.length, System.currentTimeMillis(),
                            false, cfg.deviceId, "chats", "", "", mergedHash, 0);
                    localItems.put(key, new LocalSyncScanner.LocalItem(regEntry, null, mergedReg));
                    if (!effectivePushKeys.contains(key)) effectivePushKeys.add(key);
                    actualMergedCount++;
                } else if (remoteEntry != null) {
                    SyncManifest.Entry ov = remoteEntry.copy();
                    ov.contentHash = (!remoteHash.isEmpty()) ? remoteHash : mergedHash;
                    localBaseOverrides.put(key, ov);
                }
            }
        }

        for (String key : plan.toDeleteLocal) {
            step++;
            emitProgress("Deleting local " + key, step, totalSteps);
            scanner.trashLocalItem(key, cfg);
            if (SyncPathRules.isConversationDbKey(key)) {
                SqliteSyncHelper.deleteConversationRowIndex(syncWorkDir, SyncPathRules.conversationIdFromKey(key));
            }
            if (key.startsWith(SyncPathRules.CHATS_PREFIX)) chatsChanged = true;
        }

        Map<String, byte[]> uploads = new LinkedHashMap<>();
        for (String key : effectivePushKeys) {
            step++;
            emitProgress("Preparing upload " + key, step, totalSteps);
            LocalSyncScanner.LocalItem localItem = localItems.get(key);
            if (localItem == null) continue;
            SyncPlanner.Conflict conflict = conflictMap.get(key);
            if (conflict != null && "local_wins".equals(conflict.resolution)) {
                try {
                    SyncManifest.Entry re = remoteManifest.entries.get(key);
                    if (re != null && !re.deleted) {
                        byte[] remoteLosing = provider.downloadFile(key, re);
                        scanner.saveConflictBackup(key, remoteLosing, false,
                                re.deviceId != null ? re.deviceId : "remote", cfg);
                    }
                } catch (Exception ignored) {
                }
            }

            byte[] localBytes = localItem.readBytes();
            SyncManifest.Entry remoteEntry = remoteManifest.entries.get(key);
            SyncManifest.Entry baseEntry = state.baseEntries.get(key);

            if (SyncPathRules.isConversationDbKey(key) && remoteEntry != null && !remoteEntry.deleted) {
                int remoteSteps = remoteEntry.stepCount;
                int localSteps = localItem.entry != null ? localItem.entry.stepCount : 0;

                // Guard against stale local overwrite (e.g., Antigravity Core flushing an older in-RAM
                // DB over a freshly pulled chat): NEVER overwrite newer remote messages on bidirectional sync
                // (unless local intentionally deleted interior steps on an unchanged remote).
                boolean deliberateDeletion = baseEntry != null && baseEntry.contentHash != null
                        && !baseEntry.contentHash.isEmpty() && baseEntry.contentHash.equals(remoteEntry.contentHash)
                        && SqliteSyncHelper.hasStepIdxGap(localBytes, tempDir);
                if (!SyncPlanner.DIR_PUSH.equals(normDir) && remoteSteps > 0 && localSteps < remoteSteps
                        && !verifiedAgainstRemoteKeys.contains(key)
                        && !(conflict != null && "local_wins".equals(conflict.resolution))
                        && !deliberateDeletion) {
                    ConflictApplyResult guardRes = handleConversationDbSync(
                            cfg, scanner, provider, key, localItem, remoteEntry, baseEntry, remoteManifest,
                            step, totalSteps, "Checking", interactive, isAuto, normDir,
                            localItems, localBaseOverrides, effectivePushKeys, verifiedAgainstRemoteKeys,
                            mergeCommonPrefixByKey, remoteRowIndexByKey, batchChoice);
                    if (guardRes.chatsChanged) chatsChanged = true;
                    actualMergedCount += guardRes.mergedDelta;
                    actualPulledCount += guardRes.pulledDelta;
                    if (!verifiedAgainstRemoteKeys.contains(key)) {
                        continue;
                    }
                    localItem = localItems.get(key);
                    if (localItem == null) continue;
                    localBytes = localItem.readBytes();
                    localSteps = localItem.entry != null ? localItem.entry.stepCount : 0;
                }
                List<SyncManifest.ChatDeltaRef> existingDeltas = remoteEntry.deltas != null
                        ? remoteEntry.deltas : new ArrayList<SyncManifest.ChatDeltaRef>();
                long existingDeltaBytes = 0L;
                for (SyncManifest.ChatDeltaRef d : existingDeltas) {
                    if (d != null) existingDeltaBytes += d.size;
                }
                boolean isConcurrentMerge = mergeCommonPrefixByKey.containsKey(key);
                boolean safeBaseMatch = verifiedAgainstRemoteKeys.contains(key)
                        || (baseEntry != null && baseEntry.contentHash != null && !baseEntry.contentHash.isEmpty()
                        && baseEntry.contentHash.equals(remoteEntry.contentHash));
                boolean canTryDelta = remoteSteps > 0
                        && localSteps >= remoteSteps
                        && safeBaseMatch
                        && !(conflict != null && "local_wins".equals(conflict.resolution))
                        && existingDeltas.size() < DELTA_MAX_CHAIN
                        && existingDeltaBytes < DELTA_MAX_CHAIN_BYTES;

                if (canTryDelta) {
                    String convId = SyncPathRules.conversationIdFromKey(key);
                    SqliteSyncHelper.ConversationRowIndex prevRowIdx = remoteRowIndexByKey.get(key);
                    if (prevRowIdx == null) {
                        prevRowIdx = SqliteSyncHelper.loadConversationRowIndex(syncWorkDir, convId);
                    }
                    Integer commonPrefixObj = mergeCommonPrefixByKey.get(key);
                    int startOverride = (isConcurrentMerge && commonPrefixObj != null) ? commonPrefixObj : -1;
                    SqliteSyncHelper.DeltaPacket delta = SqliteSyncHelper.extractConversationDelta(
                            localBytes,
                            remoteSteps,
                            isConcurrentMerge ? 0 : remoteEntry.genCount,
                            isConcurrentMerge ? 0 : remoteEntry.execCount,
                            isConcurrentMerge ? 0 : remoteEntry.parentCount,
                            isConcurrentMerge ? 0 : remoteEntry.battleCount,
                            startOverride,
                            prevRowIdx,
                            remoteEntry.contentHash,
                            tempDir
                    );
                    if (delta != null && delta.gzippedBytes.length <= DELTA_MAX_PACKET_BYTES) {
                        long fullWireBytes = localBytes.length < 32 * 1024
                                ? localBytes.length
                                : Math.min((long) localBytes.length, SqliteSyncHelper.measureGzipSize(localBytes));
                        if (delta.gzippedBytes.length <= (fullWireBytes * 70L) / 100L) {
                            int seq = existingDeltas.size() + 1;
                            String deltaKey = SyncPathRules.makeChatDeltaKey(key, seq, remoteSteps, delta.toStep, delta.toHash);
                            uploads.put(deltaKey, delta.gzippedBytes);

                            // Preserve untouched base .db's sha256/encoding/chunks on remote; append delta!
                            SyncManifest.Entry updated = remoteEntry.copy();
                            if (updated.baseStepCount <= 0) updated.baseStepCount = remoteSteps;
                            updated.contentHash = delta.toHash;
                            updated.stepCount = delta.toStep;
                            updated.genCount = delta.genCount;
                            updated.execCount = delta.execCount;
                            updated.parentCount = delta.parentCount;
                            updated.battleCount = delta.battleCount;
                            updated.size = localBytes.length;
                            updated.mtimeMs = System.currentTimeMillis();
                            updated.deviceId = cfg.deviceId;
                            updated.deltas.add(new SyncManifest.ChatDeltaRef(
                                    deltaKey, remoteSteps, delta.toStep,
                                    remoteEntry.contentHash, delta.toHash, delta.gzippedBytes.length,
                                    delta.genCount, delta.execCount, delta.parentCount, delta.battleCount));
                            nextManifest.entries.put(key, updated);
                            localBaseOverrides.remove(key);
                            if (delta.rowIndex != null) pendingRowIndexSaves.put(convId, delta.rowIndex);
                            int addedSteps = Math.max(0, delta.toStep - remoteSteps);
                            int savedPct = fullWireBytes > 0
                                    ? (int) Math.max(0L, Math.round((1.0 - (delta.gzippedBytes.length / (double) fullWireBytes)) * 100.0))
                                    : 0;
                            String exactTag = delta.exactDiff ? ", exact" : "";
                            appendLog("↑ Delta " + key + ": +" + addedSteps + " new message step(s) ("
                                    + SyncHttp.formatBytes(delta.gzippedBytes.length) + " vs "
                                    + SyncHttp.formatBytes(fullWireBytes) + " full, saved " + savedPct + "%" + exactTag + ")");
                            continue;
                        }
                    }
                }

                // Full base push / compaction: clean up old remote delta blobs
                if (!existingDeltas.isEmpty()) {
                    for (SyncManifest.ChatDeltaRef d : existingDeltas) {
                        if (d != null && d.key != null && !d.key.isEmpty()) {
                            extraRemoteDeletes.add(d.key);
                        }
                    }
                    appendLog("[Compact] " + key + ": compacting " + existingDeltas.size() + " delta(s) into fresh base snapshot");
                }
            }

            uploads.put(key, localBytes);
            SyncManifest.Entry fullEntry = localItem.entry.copy();
            if (SyncPathRules.isConversationDbKey(key)) {
                fullEntry.baseStepCount = fullEntry.stepCount;
                fullEntry.deltas.clear();
                SqliteSyncHelper.ConversationRowIndex rIdx = SqliteSyncHelper.computeConversationRowIndex(localBytes, tempDir);
                if (rIdx != null) pendingRowIndexSaves.put(SyncPathRules.conversationIdFromKey(key), rIdx);
            }
            nextManifest.entries.put(key, fullEntry);
            localBaseOverrides.remove(key);
        }

        List<String> remoteDeletes = new ArrayList<>();
        long now = System.currentTimeMillis();
        for (String key : plan.toDeleteRemote) {
            remoteDeletes.add(key);
            SyncManifest.Entry prev = nextManifest.entries.get(key);
            if (prev != null && prev.deltas != null) {
                for (SyncManifest.ChatDeltaRef d : prev.deltas) {
                    if (d != null && d.key != null && !d.key.isEmpty()) {
                        extraRemoteDeletes.add(d.key);
                    }
                }
            }
            SyncManifest.Entry tomb = prev != null ? prev.copy() : new SyncManifest.Entry(
                    key, "", 0, now, true, cfg.deviceId,
                    SyncManifest.Entry.inferCategory(key),
                    SyncManifest.Entry.inferProject(key));
            tomb.deleted = true;
            tomb.sha256 = "";
            tomb.contentHash = "";
            tomb.size = 0;
            tomb.mtimeMs = now;
            tomb.deviceId = cfg.deviceId;
            tomb.deltas.clear();
            nextManifest.entries.put(key, tomb);
        }
        remoteDeletes.addAll(extraRemoteDeletes);

        String mText = actualMergedCount > 0 ? (", " + actualMergedCount + " merged") : "";
        String actualSummary = "+" + uploads.size() + " pushed, " + actualPulledCount + " pulled" + mText
                + ", " + (plan.toDeleteLocal.size() + plan.toDeleteRemote.size()) + " deleted, "
                + plan.conflicts.size() + " conflicts";

        if (!uploads.isEmpty() || !remoteDeletes.isEmpty()) {
            nextManifest.updatedAt = now;
            nextManifest.updatedByDeviceId = cfg.deviceId;
            nextManifest.updatedByDeviceName = cfg.deviceName;
            nextManifest.updatedByPlatform = "android";
            String commitMsg = "sync(" + cfg.deviceName + "): " + actualSummary;
            provider.applyBatch(nextManifest, uploads, remoteDeletes, commitMsg, createRichProgressCallback());
            for (Map.Entry<String, SqliteSyncHelper.ConversationRowIndex> re : pendingRowIndexSaves.entrySet()) {
                SqliteSyncHelper.saveConversationRowIndex(syncWorkDir, re.getKey(), re.getValue());
            }
            for (String delKey : plan.toDeleteRemote) {
                if (SyncPathRules.isConversationDbKey(delKey)) {
                    SqliteSyncHelper.deleteConversationRowIndex(syncWorkDir, SyncPathRules.conversationIdFromKey(delKey));
                }
            }
        }

        state.baseEntries.clear();
        for (Map.Entry<String, SyncManifest.Entry> e : nextManifest.entries.entrySet()) {
            if (protectedKeys.contains(e.getKey()) || plan.deferredKeys.contains(e.getKey())) continue;
            if (!e.getValue().deleted) {
                state.baseEntries.put(e.getKey(), e.getValue().copy());
            }
        }
        for (Map.Entry<String, SyncManifest.Entry> e : localBaseOverrides.entrySet()) {
            if (!e.getValue().deleted) {
                state.baseEntries.put(e.getKey(), e.getValue().copy());
            }
        }
        for (String pk : protectedKeys) {
            SyncManifest.Entry prev = prevBaseEntries.get(pk);
            if (prev != null && !prev.deleted) {
                state.baseEntries.put(pk, prev.copy());
            }
        }
        for (String dk : plan.deferredKeys) {
            SyncManifest.Entry prev = prevBaseEntries.get(dk);
            if (prev != null && !prev.deleted) {
                state.baseEntries.put(dk, prev.copy());
            }
        }
        if (provider instanceof GitHubSyncProvider) {
            GitHubSyncProvider gp = (GitHubSyncProvider) provider;
            if (gp.getLastHeadSha() != null && !gp.getLastHeadSha().isEmpty() && gp.getLastRemoteManifest() != null) {
                state.lastRemoteStoreKey = gp.getStoreCacheKey();
                state.lastRemoteHeadSha = gp.getLastHeadSha();
                state.lastRemoteManifest = gp.getLastRemoteManifest();
            }
        }
        int repairedDefs = SqliteSyncHelper.ensureProjectDefsForSummaries(
                runtimePaths.getAppDataDir(), runtimePaths.getProjectsDir(),
                cfg.effectiveProjectsSaveDir(runtimePaths.getProjectsDir()),
                scanner.resolveProjectRoots(cfg));
        if (repairedDefs > 0) {
            chatsChanged = true;
            appendLog("[OK] Registered " + repairedDefs + " missing project definition(s) so all chats appear in sidebar");
        }
        return new GlobalPhaseResult(plan, chatsChanged, registryChanged, actualSummary,
                uploads.size(), actualPulledCount, actualMergedCount);
    }

    /**
     * Downloads a remote conversation .db as cheaply as possible:
     *  1. If a local copy exists and remote has incremental deltas matching our local hash or
     *     shared base hash, downloads ONLY the tiny delta packets and verifies against remoteEntry.contentHash!
     *  2. Otherwise downloads the base .db + applies all remote deltas on top.
     */
    private ConvDownloadResult downloadRemoteConversation(
            SyncProvider provider,
            String key,
            SyncManifest.Entry remoteEntry,
            LocalSyncScanner.LocalItem localBefore,
            SyncManifest.Entry baseEntry,
            int curStep,
            int totSteps,
            String labelPrefix
    ) throws IOException {
        List<SyncManifest.ChatDeltaRef> deltas = (remoteEntry != null && remoteEntry.deltas != null)
                ? remoteEntry.deltas : new ArrayList<SyncManifest.ChatDeltaRef>();
        String expectedHash = (remoteEntry != null && remoteEntry.contentHash != null) ? remoteEntry.contentHash : "";

        // LAN on-the-fly delta fast path when syncing directly with PC over Wi-Fi!
        if (provider instanceof LanSyncProvider && localBefore != null && !expectedHash.isEmpty()) {
            try {
                int localSteps = localBefore.entry != null ? localBefore.entry.stepCount : 0;
                String localHash = (localBefore.entry != null && localBefore.entry.contentHash != null)
                        ? localBefore.entry.contentHash : "";
                byte[] lanDelta = ((LanSyncProvider) provider).tryDownloadDelta(key, localSteps, localHash);
                if (lanDelta != null && lanDelta.length > 0) {
                    List<byte[]> single = new ArrayList<>(1);
                    single.add(lanDelta);
                    SqliteSyncHelper.DeltaApplyResult applied = SqliteSyncHelper.applyConversationDeltas(
                            localBefore.readBytes(), single, tempDir, true, false, expectedHash);
                    if (applied != null) {
                        emitFileProgress(labelPrefix + " " + key, curStep, totSteps, "pull", key,
                                lanDelta.length, lanDelta.length, 100);
                        return new ConvDownloadResult(applied.dbBytes, applied.digest, applied.rowIndex, true,
                                true, 1, lanDelta.length);
                    }
                }
            } catch (Exception ignored) {
            }
        }

        if (localBefore != null && !deltas.isEmpty() && !expectedHash.isEmpty()) {
            String localHash = (localBefore.entry != null && localBefore.entry.contentHash != null)
                    ? localBefore.entry.contentHash : "";
            int localSteps = localBefore.entry != null ? localBefore.entry.stepCount : 0;
            String baseHash = (baseEntry != null && baseEntry.contentHash != null) ? baseEntry.contentHash : "";

            int matchIdx = -1;
            boolean pureFastForward = false;
            boolean truncateTails = false;

            if (!localHash.isEmpty()) {
                for (int i = 0; i < deltas.size(); i++) {
                    SyncManifest.ChatDeltaRef d = deltas.get(i);
                    if (d != null && localHash.equals(d.fromHash)) {
                        matchIdx = i;
                        pureFastForward = true;
                        break;
                    }
                }
            }
            if (matchIdx < 0 && !baseHash.isEmpty() && !baseHash.equals(localHash)) {
                for (int i = 0; i < deltas.size(); i++) {
                    SyncManifest.ChatDeltaRef d = deltas.get(i);
                    if (d != null && baseHash.equals(d.fromHash)) {
                        matchIdx = i;
                        truncateTails = true;
                        break;
                    }
                }
            }
            if (matchIdx < 0 && localSteps >= deltas.get(0).fromStep) {
                for (int i = 0; i < deltas.size(); i++) {
                    SyncManifest.ChatDeltaRef d = deltas.get(i);
                    if (d != null && d.fromStep <= localSteps && (d.toStep > localSteps || !localHash.equals(d.toHash))) {
                        matchIdx = i;
                        truncateTails = true;
                        break;
                    }
                }
            }

            if (matchIdx >= 0) {
                try {
                    int neededCount = deltas.size() - matchIdx;
                    List<byte[]> deltaBufs = new ArrayList<>(neededCount);
                    long transferBytes = 0L;
                    for (int i = matchIdx; i < deltas.size(); i++) {
                        SyncManifest.ChatDeltaRef dRef = deltas.get(i);
                        int ord = (i - matchIdx) + 1;
                        String label = labelPrefix + " delta " + ord + "/" + neededCount + " for " + key;
                        SyncManifest.Entry dEntry = new SyncManifest.Entry(
                                dRef.key, "", dRef.size, 0L, false, "", "chats", "", "", "", 0, dRef.chunks);
                        emitFileProgress(label, curStep, totSteps, "pull", dRef.key, 0L, dRef.size, 0);
                        byte[] buf = downloadWithProgress(provider, dRef.key, dEntry, curStep, totSteps, label);
                        deltaBufs.add(buf);
                        transferBytes += buf.length;
                    }
                    SqliteSyncHelper.DeltaApplyResult applied = SqliteSyncHelper.applyConversationDeltas(
                            localBefore.readBytes(), deltaBufs, tempDir, true, truncateTails, expectedHash);
                    if (applied != null) {
                        emitFileProgress(labelPrefix + " " + key, curStep, totSteps, "pull", key,
                                transferBytes, transferBytes, 100);
                        return new ConvDownloadResult(applied.dbBytes, applied.digest, applied.rowIndex, true,
                                pureFastForward, neededCount, transferBytes);
                    }
                } catch (Exception ignored) {
                }
            }
        }

        // Fallback / Fresh Device Path: download full base .db + apply all deltas
        long estSize = effectiveWireSize(remoteEntry);
        emitFileProgress(labelPrefix + " " + key, curStep, totSteps, "pull", key, 0L, estSize, 0);
        byte[] baseBytes = downloadWithProgress(provider, key, remoteEntry, curStep, totSteps, labelPrefix + " " + key);
        long transferBytes = baseBytes.length;

        if (!deltas.isEmpty()) {
            List<byte[]> deltaBufs = new ArrayList<>(deltas.size());
            for (int i = 0; i < deltas.size(); i++) {
                SyncManifest.ChatDeltaRef dRef = deltas.get(i);
                String label = labelPrefix + " delta " + (i + 1) + "/" + deltas.size() + " for " + key;
                SyncManifest.Entry dEntry = new SyncManifest.Entry(
                        dRef.key, "", dRef.size, 0L, false, "", "chats", "", "", "", 0, dRef.chunks);
                byte[] buf = downloadWithProgress(provider, dRef.key, dEntry, curStep, totSteps, label);
                deltaBufs.add(buf);
                transferBytes += buf.length;
            }
            SqliteSyncHelper.DeltaApplyResult applied = SqliteSyncHelper.applyConversationDeltas(
                    baseBytes, deltaBufs, tempDir, true, false, expectedHash);
            if (applied == null) {
                applied = SqliteSyncHelper.applyConversationDeltas(
                        baseBytes, deltaBufs, tempDir, false, false, "");
            }
            if (applied != null) {
                emitFileProgress(labelPrefix + " " + key, curStep, totSteps, "pull", key,
                        transferBytes, transferBytes, 100);
                return new ConvDownloadResult(applied.dbBytes, applied.digest, applied.rowIndex, false,
                        false, deltas.size(), transferBytes);
            }
        }

        emitFileProgress(labelPrefix + " " + key, curStep, totSteps, "pull", key,
                baseBytes.length, baseBytes.length, 100);
        return new ConvDownloadResult(baseBytes, null, null, false, false, 0, transferBytes);
    }

    private void autoAttachLocalGitRemotes(SyncConfig cfg, LocalSyncScanner scanner) {
        Map<String, File> roots = scanner.resolveProjectRoots(cfg);
        Map<String, SyncConfig.ProjectMapping> byName = new LinkedHashMap<>();
        for (SyncConfig.ProjectMapping m : cfg.projectMappings) byName.put(m.name, m);
        boolean changed = false;

        for (Map.Entry<String, File> e : roots.entrySet()) {
            String name = e.getKey();
            File dir = e.getValue();
            SyncConfig.ProjectMapping existing = byName.get(name);
            if (existing != null && existing.hasDedicatedRepo()) continue;
            GitRepoSyncHelper.DiscoveredRepo found = GitRepoSyncHelper.detectGitHubRemote(dir);
            if (found != null) {
                if (existing == null) {
                    byName.put(name, new SyncConfig.ProjectMapping(
                            name, dir.getAbsolutePath(), true, found.githubRepo, found.githubBranch, "", ""));
                } else {
                    byName.put(name, new SyncConfig.ProjectMapping(
                            existing.name, existing.localPath, existing.enabled,
                            found.githubRepo, found.githubBranch, existing.githubBasePath, existing.githubToken));
                }
                changed = true;
            }
        }
        if (changed) {
            cfg.projectMappings = new ArrayList<>(byName.values());
            cfg.save(appContext);
        }
    }

    private static boolean hasAnyDedicatedProjects(SyncConfig cfg) {
        if (cfg.projectMappings == null) return false;
        for (SyncConfig.ProjectMapping m : cfg.projectMappings) {
            if (m.enabled && m.hasDedicatedRepo()) return true;
        }
        return false;
    }

    private static List<SyncConfig.ProjectMapping> collectDedicatedProjects(SyncConfig cfg, String projectFilter) {
        List<SyncConfig.ProjectMapping> list = new ArrayList<>();
        if (cfg.projectMappings == null) return list;
        for (SyncConfig.ProjectMapping m : cfg.projectMappings) {
            if (!m.hasDedicatedRepo()) continue;
            if (projectFilter != null && !projectFilter.trim().isEmpty()) {
                if (projectFilter.trim().equals(m.name)) list.add(m);
            } else if (m.enabled && cfg.syncFiles) {
                list.add(m);
            }
        }
        return list;
    }

    private LocalSyncScanner createScanner() {
        return new LocalSyncScanner(
                runtimePaths.getAppDataDir(),
                runtimePaths.getProjectsDir(),
                syncWorkDir,
                tempDir
        );
    }

    private SyncProvider createEffectiveGlobalProvider(SyncConfig cfg) throws IOException {
        if (cfg.hasLanPeerConfigured()) {
            LanSyncProvider lan = new LanSyncProvider(cfg);
            LanSyncProvider.PingResult pr = lan.pingFast(2000);
            if (pr.ok) {
                appendLog("[LAN] " + pr.message + " — using direct Wi-Fi Fast-Sync");
                return lan;
            }
            if (!cfg.lanFallbackToCloud) {
                throw new IOException(pr.message + " (cloud fallback disabled)");
            }
            appendLog("[LAN] Laptop not reachable on Wi-Fi (" + pr.message + ") — falling back to " + cfg.provider);
        }
        return createProvider(cfg);
    }

    private SyncProvider createProvider(SyncConfig cfg) throws IOException {
        if (SyncConfig.PROVIDER_GDRIVE.equals(cfg.provider)) {
            return new GoogleDriveSyncProvider(appContext, cfg);
        }
        if (SyncConfig.PROVIDER_FILE.equals(cfg.provider)) {
            File dir = (cfg.fileSyncDir != null && !cfg.fileSyncDir.isEmpty())
                    ? new File(cfg.fileSyncDir) : null;
            return new FileSyncProvider(dir);
        }
        return new GitHubSyncProvider(cfg);
    }

    private static long effectiveWireSize(SyncManifest.Entry e) {
        if (e == null) return 0L;
        if (e.wireSize > 0L) return e.wireSize;
        if ("gzip".equalsIgnoreCase(e.encoding) && e.chunks > 1) {
            return Math.max(1L, (long) (e.chunks - 1) * 512L * 1024L + 256L * 1024L);
        }
        return Math.max(0L, e.size);
    }

    private static Map<String, SyncManifest.Entry> toEntryMap(Map<String, LocalSyncScanner.LocalItem> items) {
        Map<String, SyncManifest.Entry> out = new TreeMap<>();
        for (Map.Entry<String, LocalSyncScanner.LocalItem> e : items.entrySet()) {
            out.put(e.getKey(), e.getValue().entry);
        }
        return out;
    }

    private static Map<String, SyncPlanner.Conflict> indexConflicts(List<SyncPlanner.Conflict> list) {
        Map<String, SyncPlanner.Conflict> map = new LinkedHashMap<>();
        for (SyncPlanner.Conflict c : list) map.put(c.key, c);
        return map;
    }

    private boolean isNetworkConnected() {
        try {
            ConnectivityManager cm = (ConnectivityManager) appContext.getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm == null) return true;
            NetworkInfo ni = cm.getActiveNetworkInfo();
            return ni != null && ni.isConnected();
        } catch (Throwable ignored) {
            return true;
        }
    }

    private boolean isOnWifi() {
        try {
            ConnectivityManager cm = (ConnectivityManager) appContext.getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm == null) return true;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                Network active = cm.getActiveNetwork();
                if (active != null) {
                    NetworkCapabilities caps = cm.getNetworkCapabilities(active);
                    if (caps != null) {
                        return caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)
                                || caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET);
                    }
                }
            }
            return !cm.isActiveNetworkMetered();
        } catch (Throwable ignored) {
            return true;
        }
    }

    private SyncProvider.RichProgressCallback createRichProgressCallback() {
        return new SyncProvider.RichProgressCallback() {
            @Override
            public void onProgress(String msg, int cur, int tot) {
                emitProgress(msg, cur, tot);
            }

            @Override
            public void onFileProgress(String msg, int cur, int tot, String direction,
                                       String fileName, long loaded, long fileTotal, int pct) {
                emitFileProgress(msg, cur, tot, direction, fileName, loaded, fileTotal, pct);
            }

            @Override
            public void onLog(String line) {
                appendLog(line);
            }
        };
    }

    private byte[] downloadWithProgress(SyncProvider provider, final String key, SyncManifest.Entry entry,
                                        final int curStep, final int totSteps, final String label) throws IOException {
        if (provider instanceof GitHubSyncProvider) {
            final long est = entry != null ? entry.size : 0L;
            return ((GitHubSyncProvider) provider).downloadFile(key, entry, new SyncHttp.TransferListener() {
                @Override
                public void onBytes(long loaded, long total) {
                    long denom = total > 0 ? total : (est > 0 ? (long) (est * 1.35) : loaded);
                    int pct = denom > 0 ? (int) Math.min(100L, (loaded * 100L) / denom) : 0;
                    emitFileProgress(label, curStep, totSteps, "pull", key, loaded, denom, pct);
                }
            });
        }
        if (provider instanceof LanSyncProvider) {
            final long est = entry != null ? entry.size : 0L;
            return ((LanSyncProvider) provider).downloadFile(key, entry, new SyncHttp.TransferListener() {
                @Override
                public void onBytes(long loaded, long total) {
                    long denom = total > 0 ? total : (est > 0 ? est : loaded);
                    int pct = denom > 0 ? (int) Math.min(100L, (loaded * 100L) / denom) : 0;
                    emitFileProgress(label, curStep, totSteps, "pull", key, loaded, denom, pct);
                }
            });
        }
        return provider.downloadFile(key, entry);
    }

    private void emitProgress(String phase, int cur, int tot) {
        emitFileProgress(phase, cur, tot, null, null, 0L, 0L, 0);
    }

    private void emitFileProgress(String phase, int cur, int tot, String direction,
                                  String fileName, long loaded, long fileTotal, int pct) {
        this.currentPhase = phase;
        this.progressCurrent = cur;
        this.progressTotal = tot;
        JSONObject ev = new JSONObject();
        try {
            ev.put("phase", phase);
            ev.put("current", cur);
            ev.put("total", tot);
            ev.put("running", running.get());
            ev.put("isAuto", activeSyncIsAuto);
            ev.put("direction", activeSyncDirection);
            if (direction != null && fileName != null) {
                JSONObject f = new JSONObject();
                f.put("direction", direction);
                f.put("name", fileName);
                f.put("loaded", loaded);
                f.put("total", fileTotal);
                f.put("pct", pct);
                ev.put("file", f);
            }
        } catch (Exception ignored) {
        }
        emitEvent("progress", ev);
    }

    private void emitEvent(String type, JSONObject data) {
        EventListener l = this.listener;
        if (l == null) return;
        JSONObject envelope = new JSONObject();
        try {
            envelope.put("type", type);
            envelope.put("timestamp", System.currentTimeMillis());
            envelope.put("data", data);
            l.onSyncEvent(envelope);
        } catch (Exception ignored) {
        }
    }

    private void appendLog(String line) {
        String ts = new SimpleDateFormat("HH:mm:ss", Locale.US).format(new Date());
        String formatted = "[" + ts + "] " + line;
        Log.i(TAG, formatted);
        synchronized (recentLogs) {
            recentLogs.addLast(formatted);
            while (recentLogs.size() > MAX_LOG_LINES) {
                recentLogs.removeFirst();
            }
        }
        JSONObject logEv = new JSONObject();
        try {
            logEv.put("line", formatted);
        } catch (Exception ignored) {
        }
        emitEvent("log", logEv);
    }

    private static void putError(JSONObject obj, String msg) {
        try {
            obj.put("ok", false);
            obj.put("error", msg != null ? msg : "Unknown error");
        } catch (Exception ignored) {
        }
    }
}
