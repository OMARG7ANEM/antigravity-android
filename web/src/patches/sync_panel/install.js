/**
 * sync_panel/install.js - Installs Sync Center UI and registers global hooks.
 */
window.__agOnSyncEvent = function (ev) {
  try {
    handleNativeEvent(ev);
  } catch (e) {
    if (window.console && console.warn) console.warn('[sync_panel]', e);
  }
};

window.__agOpenSyncPanel = function () {
  openSyncModal();
};

function bootSyncPanel() {
  if (!SyncApi.isAvailable()) return;
  ensureSyncDom();
  refreshFromNative();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bootSyncPanel);
} else {
  bootSyncPanel();
}
