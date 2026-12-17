package com.agy.gateway.handlers;

import android.content.Context;

import com.agy.sync.SyncManager;
import com.agy.sync.SyncPlanner;

import org.json.JSONObject;

import java.io.File;

/**
 * Handles local SystemGatewayServer sync commands (`sync_status`, `sync_config`,
 * `sync_run`, `sync_export`, `sync_import`) for the on-device CLI (`agy-sync`)
 * and background daemon (`agy-daemon`).
 */
public final class SyncHandler {

    private final Context appContext;

    public SyncHandler(Context context) {
        this.appContext = context.getApplicationContext();
    }

    public JSONObject handleStatus() {
        return SyncManager.getInstance(appContext).getStatusJson();
    }

    public JSONObject handleConfig(JSONObject payload) {
        SyncManager mgr = SyncManager.getInstance(appContext);
        if (payload != null && payload.has("update")) {
            JSONObject update = payload.optJSONObject("update");
            if (update != null) {
                return mgr.saveConfig(update.toString());
            }
        }
        JSONObject resp = new JSONObject();
        try {
            resp.put("ok", true);
            resp.put("config", mgr.getConfig().toPublicJson());
        } catch (Exception ignored) {
        }
        return resp;
    }

    public JSONObject handleRun(JSONObject payload) {
        String direction = payload != null ? payload.optString("direction", SyncPlanner.DIR_BIDIRECTIONAL)
                : SyncPlanner.DIR_BIDIRECTIONAL;
        boolean dryRun = payload != null && payload.optBoolean("dryRun", false);
        String project = payload != null ? payload.optString("project", "") : "";
        return SyncManager.getInstance(appContext).runSyncBlocking(direction, dryRun, project.isEmpty() ? null : project);
    }

    public JSONObject handleDiscover() {
        return SyncManager.getInstance(appContext).discoverProjectsBlocking();
    }

    public JSONObject handleExport(JSONObject payload) {
        String path = payload != null ? payload.optString("path", "").trim() : "";
        if (path.isEmpty()) {
            JSONObject err = new JSONObject();
            try {
                err.put("ok", false);
                err.put("error", "path is required for sync_export");
            } catch (Exception ignored) {
            }
            return err;
        }
        return SyncManager.getInstance(appContext).exportArchiveToFileBlocking(new File(path));
    }

    public JSONObject handleImport(JSONObject payload) {
        String path = payload != null ? payload.optString("path", "").trim() : "";
        if (path.isEmpty()) {
            JSONObject err = new JSONObject();
            try {
                err.put("ok", false);
                err.put("error", "path is required for sync_import");
            } catch (Exception ignored) {
            }
            return err;
        }
        return SyncManager.getInstance(appContext).importArchiveFromFileBlocking(new File(path));
    }
}
