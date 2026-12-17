/**
 * sync_panel/bridge.js - Safe wrapper around token-gated window.Android sync APIs.
 */
function getNativeBridge() {
  return window.Android || window.AndroidBridge || null;
}

function getBridgeToken() {
  return typeof window.__AG_NATIVE_BRIDGE_TOKEN__ === 'string'
    ? window.__AG_NATIVE_BRIDGE_TOKEN__
    : '';
}

function hasSyncBridge() {
  var b = getNativeBridge();
  return !!(b && typeof b.syncGetConfig === 'function' && getBridgeToken());
}

function safeParseJson(str, fallback) {
  try {
    return JSON.parse(str);
  } catch (e) {
    return fallback;
  }
}

var SyncApi = {
  isAvailable: hasSyncBridge,
  getConfig: function () {
    if (!hasSyncBridge()) return { ok: false, error: 'Native sync bridge unavailable' };
    return safeParseJson(getNativeBridge().syncGetConfig(getBridgeToken()), { ok: false });
  },
  saveConfig: function (cfg) {
    if (!hasSyncBridge()) return { ok: false, error: 'Native sync bridge unavailable' };
    return safeParseJson(getNativeBridge().syncSaveConfig(getBridgeToken(), JSON.stringify(cfg)), { ok: false });
  },
  getStatus: function () {
    if (!hasSyncBridge()) return { ok: false, error: 'Native sync bridge unavailable' };
    return safeParseJson(getNativeBridge().syncGetStatus(getBridgeToken()), { ok: false });
  },
  testConnection: function () {
    return hasSyncBridge() && !!getNativeBridge().syncTestConnection(getBridgeToken());
  },
  preview: function (direction) {
    return hasSyncBridge() && !!getNativeBridge().syncPreview(getBridgeToken(), direction || 'bidirectional');
  },
  run: function (direction) {
    return hasSyncBridge() && !!getNativeBridge().syncRun(getBridgeToken(), direction || 'bidirectional');
  },
  runProject: function (projectName, direction) {
    return hasSyncBridge() && typeof getNativeBridge().syncRunProject === 'function'
      && !!getNativeBridge().syncRunProject(getBridgeToken(), projectName, direction || 'bidirectional');
  },
  testProject: function (projectName) {
    return hasSyncBridge() && typeof getNativeBridge().syncTestProject === 'function'
      && !!getNativeBridge().syncTestProject(getBridgeToken(), projectName);
  },
  discoverProjects: function () {
    return hasSyncBridge() && typeof getNativeBridge().syncDiscoverProjects === 'function'
      && !!getNativeBridge().syncDiscoverProjects(getBridgeToken());
  },
  startGoogleAuth: function () {
    return hasSyncBridge() && !!getNativeBridge().syncStartGoogleAuth(getBridgeToken());
  },
  disconnectGoogle: function () {
    if (!hasSyncBridge()) return { ok: false };
    return safeParseJson(getNativeBridge().syncDisconnectGoogle(getBridgeToken()), { ok: false });
  },
  exportFile: function () {
    return hasSyncBridge() && !!getNativeBridge().syncExportFile(getBridgeToken());
  },
  importFile: function () {
    return hasSyncBridge() && !!getNativeBridge().syncImportFile(getBridgeToken());
  },
  pickDirectory: function (purpose) {
    return hasSyncBridge() && !!getNativeBridge().syncPickDirectory(getBridgeToken(), purpose || 'project');
  },
  restartCore: function () {
    return hasSyncBridge() && !!getNativeBridge().syncRestartCore(getBridgeToken());
  },
  softRefresh: function () {
    if (!hasSyncBridge() || typeof getNativeBridge().syncSoftRefresh !== 'function') return false;
    return !!getNativeBridge().syncSoftRefresh(getBridgeToken());
  },
  listBackups: function () {
    if (!hasSyncBridge() || typeof getNativeBridge().syncListBackups !== 'function') {
      return { ok: false, items: [], totalCount: 0, totalBytes: 0 };
    }
    return safeParseJson(getNativeBridge().syncListBackups(getBridgeToken()), { ok: false, items: [] });
  },
  restoreBackup: function (id) {
    if (!hasSyncBridge() || typeof getNativeBridge().syncRestoreBackup !== 'function') {
      return { ok: false, error: 'Restore bridge unavailable' };
    }
    return safeParseJson(getNativeBridge().syncRestoreBackup(getBridgeToken(), String(id || '')), { ok: false });
  },
  deleteBackup: function (id) {
    if (!hasSyncBridge() || typeof getNativeBridge().syncDeleteBackup !== 'function') {
      return { ok: false, error: 'Delete backup bridge unavailable' };
    }
    return safeParseJson(getNativeBridge().syncDeleteBackup(getBridgeToken(), String(id || '')), { ok: false });
  },
  clearBackups: function (kind) {
    if (!hasSyncBridge() || typeof getNativeBridge().syncClearBackups !== 'function') {
      return { ok: false, error: 'Clear backups bridge unavailable' };
    }
    return safeParseJson(getNativeBridge().syncClearBackups(getBridgeToken(), String(kind || 'all')), { ok: false });
  },
  getHealth: function () {
    if (!hasSyncBridge() || typeof getNativeBridge().syncGetHealth !== 'function') {
      return { ok: false, chats: [], summary: {} };
    }
    return safeParseJson(getNativeBridge().syncGetHealth(getBridgeToken()), { ok: false, chats: [], summary: {} });
  },
  compactRemote: function (convId) {
    if (!hasSyncBridge() || typeof getNativeBridge().syncCompactRemote !== 'function') return false;
    return !!getNativeBridge().syncCompactRemote(getBridgeToken(), String(convId || ''));
  },
  testLan: function () {
    if (!hasSyncBridge() || typeof getNativeBridge().syncTestLan !== 'function') return false;
    return !!getNativeBridge().syncTestLan(getBridgeToken());
  },
  discoverLan: function () {
    if (!hasSyncBridge() || typeof getNativeBridge().syncDiscoverLan !== 'function') return false;
    return !!getNativeBridge().syncDiscoverLan(getBridgeToken());
  },
  applyLanPairCode: function (pairCode) {
    if (!hasSyncBridge() || typeof getNativeBridge().syncApplyLanPairCode !== 'function') {
      return { ok: false, error: 'LAN pair code bridge unavailable' };
    }
    return safeParseJson(getNativeBridge().syncApplyLanPairCode(getBridgeToken(), String(pairCode || '')), { ok: false });
  },
  cancel: function () {
    if (!hasSyncBridge() || typeof getNativeBridge().syncCancel !== 'function') {
      return { ok: false, error: 'Cancel bridge unavailable' };
    }
    return safeParseJson(getNativeBridge().syncCancel(getBridgeToken()), { ok: false });
  },
  resolveConflict: function (decision) {
    if (!hasSyncBridge() || typeof getNativeBridge().syncResolveConflict !== 'function') {
      return { ok: false, error: 'Conflict resolution bridge unavailable' };
    }
    return safeParseJson(getNativeBridge().syncResolveConflict(getBridgeToken(), JSON.stringify(decision || {})), { ok: false });
  }
};
