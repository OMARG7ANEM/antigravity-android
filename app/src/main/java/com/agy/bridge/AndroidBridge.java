package com.agy.bridge;

import android.content.Context;
import android.webkit.JavascriptInterface;

import com.agy.runtime.RuntimeManager;
import com.agy.shell.ShizukuBridge;
import com.agy.sync.SyncManager;
import com.agy.theme.ThemeManager;
import com.agy.ui.MainActivity;

import java.lang.ref.WeakReference;
import java.nio.charset.Charset;
import java.security.MessageDigest;
import java.security.SecureRandom;

/**
 * Minimal, low-privilege JavaScript bridge for the app UI. It is visible to
 * embedded frames, so shell, notification, and arbitrary URL capabilities must
 * not be exposed here. Native-only getters below are intentionally unannotated.
 */
public final class AndroidBridge {

    private final Context appContext;
    private final UiBridge ui = new UiBridge();
    private final ThemeBridge themeBridge;
    private final EngineBridge engine;
    private final EngineConfigJson config;
    private final String blobBridgeToken = createBlobBridgeToken();
    private volatile WeakReference<MainActivity> activityRef;

    public AndroidBridge(Context context, RuntimeManager runtime,
                         ShizukuBridge shizuku, ThemeManager theme) {
        this.appContext = context.getApplicationContext();
        this.themeBridge = new ThemeBridge(theme);
        this.engine = new EngineBridge(runtime);
        this.config = new EngineConfigJson(this.appContext, runtime, engine, shizuku, themeBridge);
    }

    /** Host activity, used to dismiss the native splash once the UI has painted. */
    public void setActivity(MainActivity activity) {
        this.activityRef = activity != null ? new WeakReference<MainActivity>(activity) : null;
        ui.setActivity(activity);
    }

    @JavascriptInterface
    public void onUiReady(String token) {
        if (matchesNativeBridgeToken(token)) {
            ui.onUiReady();
        }
    }

    @JavascriptInterface
    public void openDirectoryPicker() {
        final MainActivity act = activityRef != null ? activityRef.get() : MainActivity.activeActivity;
        if (act != null) {
            act.runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    act.launchDirectoryPicker();
                }
            });
        }
    }

    @JavascriptInterface
    public void onUiError(String token, final String errorMessage) {
        if (matchesNativeBridgeToken(token)) {
            ui.onUiError(errorMessage);
        }
    }

    @JavascriptInterface
    public boolean setTheme(String mode) {
        return themeBridge.setTheme(mode);
    }

    @JavascriptInterface
    public boolean setThemeByUser(final String mode) {
        return themeBridge.setThemeByUser(mode);
    }

    @JavascriptInterface
    public void onVisualThemeChanged(String visual) {
        themeBridge.onVisualThemeChanged(visual);
    }

    @JavascriptInterface
    public String getTheme() {
        return themeBridge.getTheme();
    }

    @JavascriptInterface
    public boolean isDesktopMode() {
        return ui.isDesktopMode();
    }

    @JavascriptInterface
    public void setDesktopMode(boolean enabled) {
        ui.setDesktopMode(enabled);
    }

    // Native-only helpers used while preparing the trusted app document.
    public boolean isEngineReady() {
        return engine.isReady();
    }

    public int getEnginePort() {
        return engine.getPort();
    }

    public String getEngineBaseUrl() {
        return engine.getBaseUrl();
    }

    public String getCsrfToken() {
        return engine.getCsrfToken();
    }

    public String getConfig() {
        return config.get();
    }

    /** Native-only token inserted into the trusted top-level document. */
    public String getBlobBridgeToken() {
        return blobBridgeToken;
    }

    /** Saves a downloaded blob only for scripts holding the top-level document token. */
    @JavascriptInterface
    public void saveBlob(String token, String base64Data, String filename, String mimeType) {
        if (!matchesNativeBridgeToken(token)) {
            return;
        }
        final MainActivity act = activityRef != null ? activityRef.get() : MainActivity.activeActivity;
        if (act != null) {
            com.agy.ui.download.FileDownloader.handleBlobData(
                    act, base64Data, filename, mimeType);
        }
    }

    // ---- Token-gated Sync Bridge API ----------------------------------------

    @JavascriptInterface
    public String syncGetConfig(String token) {
        if (!matchesNativeBridgeToken(token)) return "{\"ok\":false,\"error\":\"unauthorized\"}";
        try {
            org.json.JSONObject out = new org.json.JSONObject();
            out.put("ok", true);
            out.put("config", SyncManager.getInstance(appContext).getConfig().toPublicJson());
            return out.toString();
        } catch (Exception e) {
            return "{\"ok\":false,\"error\":\"config read error\"}";
        }
    }

    @JavascriptInterface
    public String syncSaveConfig(String token, String configJson) {
        if (!matchesNativeBridgeToken(token)) return "{\"ok\":false,\"error\":\"unauthorized\"}";
        return SyncManager.getInstance(appContext).saveConfig(configJson).toString();
    }

    @JavascriptInterface
    public String syncGetStatus(String token) {
        if (!matchesNativeBridgeToken(token)) return "{\"ok\":false,\"error\":\"unauthorized\"}";
        return SyncManager.getInstance(appContext).getStatusJson().toString();
    }

    @JavascriptInterface
    public boolean syncTestConnection(String token) {
        if (!matchesNativeBridgeToken(token)) return false;
        SyncManager.getInstance(appContext).testConnectionAsync();
        return true;
    }

    @JavascriptInterface
    public boolean syncPreview(String token, String direction) {
        if (!matchesNativeBridgeToken(token)) return false;
        SyncManager.getInstance(appContext).previewSyncAsync(direction);
        return true;
    }

    @JavascriptInterface
    public boolean syncRun(String token, String direction) {
        if (!matchesNativeBridgeToken(token)) return false;
        SyncManager.getInstance(appContext).startSyncAsync(direction);
        return true;
    }

    @JavascriptInterface
    public String syncResolveConflict(String token, String resolutionJson) {
        if (!matchesNativeBridgeToken(token)) return "{\"ok\":false,\"error\":\"unauthorized\"}";
        return SyncManager.getInstance(appContext).resolveConflict(resolutionJson).toString();
    }

    @JavascriptInterface
    public boolean syncRunProject(String token, String projectName, String direction) {
        if (!matchesNativeBridgeToken(token)) return false;
        SyncManager.getInstance(appContext).startSyncAsync(direction, projectName);
        return true;
    }

    @JavascriptInterface
    public boolean syncTestProject(String token, String projectName) {
        if (!matchesNativeBridgeToken(token)) return false;
        SyncManager.getInstance(appContext).testProjectConnectionAsync(projectName);
        return true;
    }

    @JavascriptInterface
    public boolean syncDiscoverProjects(String token) {
        if (!matchesNativeBridgeToken(token)) return false;
        SyncManager.getInstance(appContext).discoverProjectsAsync();
        return true;
    }

    @JavascriptInterface
    public boolean syncStartGoogleAuth(String token) {
        if (!matchesNativeBridgeToken(token)) return false;
        SyncManager.getInstance(appContext).startGoogleAuthAsync();
        return true;
    }

    @JavascriptInterface
    public String syncDisconnectGoogle(String token) {
        if (!matchesNativeBridgeToken(token)) return "{\"ok\":false,\"error\":\"unauthorized\"}";
        return SyncManager.getInstance(appContext).disconnectGoogle().toString();
    }

    @JavascriptInterface
    public boolean syncExportFile(String token) {
        if (!matchesNativeBridgeToken(token)) return false;
        final MainActivity act = activityRef != null ? activityRef.get() : MainActivity.activeActivity;
        if (act == null) return false;
        act.runOnUiThread(new Runnable() {
            @Override
            public void run() {
                act.launchSyncExportPicker();
            }
        });
        return true;
    }

    @JavascriptInterface
    public boolean syncImportFile(String token) {
        if (!matchesNativeBridgeToken(token)) return false;
        final MainActivity act = activityRef != null ? activityRef.get() : MainActivity.activeActivity;
        if (act == null) return false;
        act.runOnUiThread(new Runnable() {
            @Override
            public void run() {
                act.launchSyncImportPicker();
            }
        });
        return true;
    }

    @JavascriptInterface
    public boolean syncPickDirectory(String token, final String purpose) {
        if (!matchesNativeBridgeToken(token)) return false;
        final MainActivity act = activityRef != null ? activityRef.get() : MainActivity.activeActivity;
        if (act == null) return false;
        act.runOnUiThread(new Runnable() {
            @Override
            public void run() {
                act.launchSyncDirectoryPicker(purpose);
            }
        });
        return true;
    }

    @JavascriptInterface
    public boolean syncRestartCore(String token) {
        if (!matchesNativeBridgeToken(token)) return false;
        final MainActivity act = activityRef != null ? activityRef.get() : MainActivity.activeActivity;
        if (act == null) return false;
        act.runOnUiThread(new Runnable() {
            @Override
            public void run() {
                act.restartCoreOnly();
            }
        });
        return true;
    }

    @JavascriptInterface
    public boolean syncSoftRefresh(String token) {
        if (!matchesNativeBridgeToken(token)) return false;
        final MainActivity act = activityRef != null ? activityRef.get() : MainActivity.activeActivity;
        if (act == null) return false;
        act.runOnUiThread(new Runnable() {
            @Override
            public void run() {
                act.softRefreshWebView();
            }
        });
        return true;
    }

    @JavascriptInterface
    public String syncListBackups(String token) {
        if (!matchesNativeBridgeToken(token)) return "{\"ok\":false,\"error\":\"unauthorized\"}";
        return SyncManager.getInstance(appContext).listBackupsJson().toString();
    }

    @JavascriptInterface
    public String syncRestoreBackup(String token, String backupId) {
        if (!matchesNativeBridgeToken(token)) return "{\"ok\":false,\"error\":\"unauthorized\"}";
        return SyncManager.getInstance(appContext).restoreBackup(backupId).toString();
    }

    @JavascriptInterface
    public String syncDeleteBackup(String token, String backupId) {
        if (!matchesNativeBridgeToken(token)) return "{\"ok\":false,\"error\":\"unauthorized\"}";
        return SyncManager.getInstance(appContext).deleteBackup(backupId).toString();
    }

    @JavascriptInterface
    public String syncClearBackups(String token, String kind) {
        if (!matchesNativeBridgeToken(token)) return "{\"ok\":false,\"error\":\"unauthorized\"}";
        return SyncManager.getInstance(appContext).clearBackups(kind).toString();
    }

    @JavascriptInterface
    public String syncGetHealth(String token) {
        if (!matchesNativeBridgeToken(token)) return "{\"ok\":false,\"error\":\"unauthorized\"}";
        return SyncManager.getInstance(appContext).getHealthJson().toString();
    }

    @JavascriptInterface
    public boolean syncCompactRemote(String token, String convId) {
        if (!matchesNativeBridgeToken(token)) return false;
        SyncManager.getInstance(appContext).compactRemoteAsync(convId);
        return true;
    }

    @JavascriptInterface
    public boolean syncTestLan(String token) {
        if (!matchesNativeBridgeToken(token)) return false;
        SyncManager.getInstance(appContext).testLanConnectionAsync();
        return true;
    }

    @JavascriptInterface
    public boolean syncDiscoverLan(String token) {
        if (!matchesNativeBridgeToken(token)) return false;
        SyncManager.getInstance(appContext).discoverLanPeersAsync();
        return true;
    }

    @JavascriptInterface
    public String syncApplyLanPairCode(String token, String pairCode) {
        if (!matchesNativeBridgeToken(token)) return "{\"ok\":false,\"error\":\"unauthorized\"}";
        return SyncManager.getInstance(appContext).applyLanPairCode(pairCode).toString();
    }

    @JavascriptInterface
    public String syncCancel(String token) {
        if (!matchesNativeBridgeToken(token)) return "{\"ok\":false,\"error\":\"unauthorized\"}";
        return SyncManager.getInstance(appContext).cancelSync().toString();
    }

    private boolean matchesNativeBridgeToken(String candidate) {
        if (candidate == null) {
            return false;
        }
        try {
            byte[] expected = blobBridgeToken.getBytes(Charset.forName("UTF-8"));
            byte[] actual = candidate.getBytes(Charset.forName("UTF-8"));
            return MessageDigest.isEqual(expected, actual);
        } catch (Exception ignored) {
            return false;
        }
    }

    private static String createBlobBridgeToken() {
        byte[] random = new byte[32];
        new SecureRandom().nextBytes(random);
        char[] hex = "0123456789abcdef".toCharArray();
        char[] encoded = new char[random.length * 2];
        for (int i = 0; i < random.length; i++) {
            int value = random[i] & 0xff;
            encoded[i * 2] = hex[value >>> 4];
            encoded[i * 2 + 1] = hex[value & 0x0f];
        }
        return new String(encoded);
    }
}
