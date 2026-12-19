(function(){
/**
 * sync_panel/styles.js - Premium Midnight Cobalt Glass & Light Porcelain UI
 * with native-feeling spring animations for Antigravity Android Sync Center.
 * Supports System (mirrors html.light), Light, and Dark themes.
 */
var SYNC_STYLE_ID = 'ag-sync-panel-styles';

function ensureSyncStyles() {
  if (document.getElementById(SYNC_STYLE_ID)) return;
  var style = document.createElement('style');
  style.id = SYNC_STYLE_ID;
  style.textContent = [
    '#ag-sync-fab, #ag-sync-backdrop, #ags-settings-backdrop, #ags-conflict-backdrop, #ags-banner {',
    '  --ags-bg: #070b14;',
    '  --ags-glow-1: rgba(59, 130, 246, 0.18);',
    '  --ags-glow-2: rgba(16, 185, 129, 0.09);',
    '  --ags-surface: rgba(15, 23, 42, 0.86);',
    '  --ags-surface-solid: #0f172a;',
    '  --ags-tonal: rgba(30, 41, 59, 0.72);',
    '  --ags-high: rgba(51, 65, 85, 0.65);',
    '  --ags-outline: rgba(148, 163, 184, 0.16);',
    '  --ags-outline-strong: rgba(148, 163, 184, 0.30);',
    '  --ags-specular: inset 0 1px 0 rgba(255, 255, 255, 0.07);',
    '  --ags-text: #f8fafc;',
    '  --ags-dim: #94a3b8;',
    '  --ags-primary: #93c5fd;',
    '  --ags-primary-solid: #3b82f6;',
    '  --ags-primary-grad: linear-gradient(135deg, #3b82f6 0%, #6366f1 100%);',
    '  --ags-on-primary: #ffffff;',
    '  --ags-primary-container: rgba(59, 130, 246, 0.22);',
    '  --ags-on-primary-container: #dbeafe;',
    '  --ags-ok: #34d399;',
    '  --ags-ok-container: rgba(16, 185, 129, 0.20);',
    '  --ags-on-ok-container: #a7f3d0;',
    '  --ags-warn: #fbbf24;',
    '  --ags-warn-container: rgba(245, 158, 11, 0.20);',
    '  --ags-err: #f87171;',
    '  --ags-err-container: rgba(239, 68, 68, 0.20);',
    '  --ags-on-err-container: #fecaca;',
    '  --ags-shadow: 0 22px 54px rgba(0, 0, 0, 0.62);',
    '  --ags-shadow-card: 0 6px 20px rgba(0, 0, 0, 0.28);',
    '  --ags-shadow-primary: 0 8px 22px rgba(59, 130, 246, 0.38);',
    '  --ags-spring: cubic-bezier(0.22, 1, 0.36, 1);',
    '  --ags-bounce: cubic-bezier(0.34, 1.56, 0.64, 1);',
    '}',
    '#ag-sync-fab[data-ags-theme="light"], #ag-sync-backdrop[data-ags-theme="light"], #ags-settings-backdrop[data-ags-theme="light"], #ags-conflict-backdrop[data-ags-theme="light"], #ags-banner[data-ags-theme="light"] {',
    '  --ags-bg: #f1f5fb;',
    '  --ags-glow-1: rgba(59, 130, 246, 0.14);',
    '  --ags-glow-2: rgba(16, 185, 129, 0.08);',
    '  --ags-surface: rgba(255, 255, 255, 0.90);',
    '  --ags-surface-solid: #ffffff;',
    '  --ags-tonal: rgba(241, 245, 249, 0.92);',
    '  --ags-high: rgba(226, 232, 240, 0.88);',
    '  --ags-outline: rgba(15, 23, 42, 0.10);',
    '  --ags-outline-strong: rgba(15, 23, 42, 0.20);',
    '  --ags-specular: inset 0 1px 0 rgba(255, 255, 255, 0.92);',
    '  --ags-text: #0f172a;',
    '  --ags-dim: #475569;',
    '  --ags-primary: #1d4ed8;',
    '  --ags-primary-solid: #2563eb;',
    '  --ags-primary-grad: linear-gradient(135deg, #2563eb 0%, #4f46e5 100%);',
    '  --ags-on-primary: #ffffff;',
    '  --ags-primary-container: rgba(37, 99, 235, 0.12);',
    '  --ags-on-primary-container: #1e3a8a;',
    '  --ags-ok: #059669;',
    '  --ags-ok-container: rgba(5, 150, 105, 0.12);',
    '  --ags-on-ok-container: #065f46;',
    '  --ags-warn: #d97706;',
    '  --ags-warn-container: rgba(217, 119, 6, 0.14);',
    '  --ags-err: #dc2626;',
    '  --ags-err-container: rgba(220, 38, 38, 0.12);',
    '  --ags-on-err-container: #991b1b;',
    '  --ags-shadow: 0 22px 46px rgba(15, 23, 42, 0.18);',
    '  --ags-shadow-card: 0 4px 16px rgba(15, 23, 42, 0.07);',
    '  --ags-shadow-primary: 0 8px 20px rgba(37, 99, 235, 0.28);',
    '}',

    /* Keyframes */
    '@keyframes agsPulse { 0% { box-shadow: 0 0 0 0 rgba(59,130,246,0.58); } 70% { box-shadow: 0 0 0 8px rgba(59,130,246,0); } 100% { box-shadow: 0 0 0 0 rgba(59,130,246,0); } }',
    '@keyframes agsSpin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }',
    '@keyframes agsModalPop { from { opacity: 0; transform: translateY(20px) scale(0.94); } to { opacity: 1; transform: translateY(0) scale(1); } }',
    '@keyframes agsFadeIn { from { opacity: 0; } to { opacity: 1; } }',
    '@keyframes agsPaneEnter { from { opacity: 0; transform: translateY(10px) scale(0.992); } to { opacity: 1; transform: translateY(0) scale(1); } }',
    '@keyframes agsDrawer { from { opacity: 0; transform: translateY(-6px); } to { opacity: 1; transform: translateY(0); } }',
    '@keyframes agsCardIn { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: translateY(0); } }',
    '@keyframes agsToastIn { from { opacity: 0; transform: translateY(24px) scale(0.96); } to { opacity: 1; transform: translateY(0) scale(1); } }',
    '@keyframes agsShimmer { 0% { background-position: 200% 0; } 100% { background-position: -200% 0; } }',

    /* Floating Glass Sync FAB (positioned cleanly above chat input bar) */
    '#ag-sync-fab {',
    '  position: fixed; right: 14px; bottom: 118px; z-index: 2147483000;',
    '  display: inline-flex; align-items: center; gap: 7px;',
    '  height: 40px; padding: 0 15px; border-radius: 999px; overflow: hidden;',
    '  background: var(--ags-surface); color: var(--ags-text);',
    '  border: 1px solid var(--ags-outline-strong);',
    '  backdrop-filter: blur(18px) saturate(160%); -webkit-backdrop-filter: blur(18px) saturate(160%);',
    '  box-shadow: var(--ags-specular), 0 10px 26px rgba(0,0,0,0.38);',
    '  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;',
    '  font-size: 12.5px; font-weight: 700; font-variant-numeric: tabular-nums; cursor: pointer; user-select: none;',
    '  -webkit-tap-highlight-color: transparent;',
    '  transition: transform 0.2s var(--ags-bounce), box-shadow 0.2s ease, border-color 0.2s ease;',
    '}',
    '#ag-sync-fab:active { transform: scale(0.92); }',
    '#ag-sync-fab .ags-fab-fill {',
    '  position: absolute; left: 0; top: 0; bottom: 0; width: 0%; pointer-events: none; z-index: 0;',
    '  background: linear-gradient(90deg, rgba(59,130,246,0.32), rgba(99,102,241,0.44));',
    '  opacity: 0; transition: width 0.24s var(--ags-spring), opacity 0.22s ease, background 0.25s ease;',
    '}',
    '#ag-sync-fab[data-ags-theme="light"] .ags-fab-fill {',
    '  background: linear-gradient(90deg, rgba(37,99,235,0.18), rgba(79,70,229,0.26));',
    '}',
    '#ag-sync-fab.is-running .ags-fab-fill { opacity: 1; }',
    '#ag-sync-fab.is-push { border-color: rgba(52,211,153,0.65); }',
    '#ag-sync-fab.is-push .ags-fab-fill { background: linear-gradient(90deg, rgba(16,185,129,0.32), rgba(52,211,153,0.44)); }',
    '#ag-sync-fab[data-ags-theme="light"].is-push .ags-fab-fill { background: linear-gradient(90deg, rgba(5,150,105,0.18), rgba(16,185,129,0.26)); }',
    '#ag-sync-fab.is-push .ags-dot { background: var(--ags-ok); }',
    '#ag-sync-fab.is-flash { border-color: rgba(52,211,153,0.65); }',
    '#ag-sync-fab .ags-dot, #ag-sync-fab-label { position: relative; z-index: 1; }',
    '#ag-sync-fab .ags-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--ags-dim); flex-shrink: 0; transition: background 0.25s ease, box-shadow 0.25s ease; }',
    '#ag-sync-fab.is-ok .ags-dot { background: var(--ags-ok); box-shadow: 0 0 10px rgba(52,211,153,0.7); }',
    '#ag-sync-fab.is-err { border-color: rgba(248,113,113,0.55); }',
    '#ag-sync-fab.is-err .ags-dot { background: var(--ags-err); box-shadow: 0 0 10px rgba(248,113,113,0.7); }',
    '#ag-sync-fab.is-running { border-color: rgba(96,165,250,0.65); }',
    '#ag-sync-fab.is-running .ags-dot { background: var(--ags-primary-solid); animation: agsPulse 1.3s ease-out infinite; }',
    '#ag-sync-fab.is-running svg { animation: agsSpin 1.15s linear infinite; }',

    /* Backdrops & Modals */
    '#ag-sync-backdrop, #ags-settings-backdrop, #ags-conflict-backdrop {',
    '  position: fixed; inset: 0; z-index: 2147483500;',
    '  background: rgba(2, 6, 23, 0.72); backdrop-filter: blur(8px); -webkit-backdrop-filter: blur(8px);',
    '  display: none; align-items: center; justify-content: center; padding: 12px;',
    '  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;',
    '}',
    '#ags-settings-backdrop { z-index: 2147483560; }',
    '#ags-conflict-backdrop { z-index: 2147483700; }',
    '#ag-sync-backdrop.open, #ags-settings-backdrop.open, #ags-conflict-backdrop.open { display: flex; animation: agsFadeIn 0.2s ease both; }',

    '#ag-sync-modal, .ags-dialog {',
    '  width: 100%; max-width: 690px; height: min(92vh, 860px);',
    '  background: radial-gradient(ellipse 85% 40% at 15% -5%, var(--ags-glow-1), transparent 65%), radial-gradient(ellipse 65% 35% at 90% 0%, var(--ags-glow-2), transparent 60%), var(--ags-bg);',
    '  color: var(--ags-text);',
    '  border: 1px solid var(--ags-outline-strong); border-radius: 26px;',
    '  box-shadow: var(--ags-specular), var(--ags-shadow); display: flex; flex-direction: column; overflow: hidden;',
    '  font-size: 13px; line-height: 1.46; box-sizing: border-box;',
    '  animation: agsModalPop 0.28s var(--ags-spring) both;',
    '}',
    '#ag-sync-modal *, .ags-dialog *, #ags-banner * { box-sizing: border-box; }',
    '.ags-dialog { max-width: 590px; height: auto; max-height: 89vh; background: var(--ags-surface-solid); }',
    '@media (max-width: 600px) {',
    '  #ag-sync-backdrop { padding: 0; }',
    '  #ag-sync-modal { max-width: 100%; height: 100vh; max-height: 100vh; border-radius: 0; border: none; }',
    '}',

    /* TopAppBar */
    '.ags-topbar {',
    '  display: flex; align-items: center; justify-content: space-between; gap: 10px;',
    '  padding: 13px 15px; background: var(--ags-surface); border-bottom: 1px solid var(--ags-outline); flex-shrink: 0;',
    '  backdrop-filter: blur(18px) saturate(160%); -webkit-backdrop-filter: blur(18px) saturate(160%);',
    '  box-shadow: var(--ags-specular);',
    '}',
    '.ags-brand { display: flex; align-items: center; gap: 11px; min-width: 0; flex: 1; }',
    '.ags-brand-icon {',
    '  width: 38px; height: 38px; border-radius: 13px; flex-shrink: 0;',
    '  background: linear-gradient(135deg, rgba(59,130,246,0.28), rgba(99,102,241,0.24));',
    '  border: 1px solid rgba(147,197,253,0.24); color: var(--ags-primary);',
    '  box-shadow: var(--ags-specular), 0 4px 14px rgba(59,130,246,0.22);',
    '  display: flex; align-items: center; justify-content: center;',
    '  transition: background 0.25s ease, box-shadow 0.25s ease;',
    '}',
    '#ag-sync-modal.is-syncing .ags-brand-icon { background: var(--ags-primary-grad); color: #fff; border-color: transparent; box-shadow: var(--ags-shadow-primary); }',
    '#ag-sync-modal.is-syncing .ags-brand-icon svg { animation: agsSpin 1.15s linear infinite; }',
    '.ags-title-wrap { display: flex; flex-direction: column; min-width: 0; }',
    '.ags-title { font-size: 16.5px; font-weight: 800; letter-spacing: -0.02em; }',
    '.ags-sub { font-size: 11px; color: var(--ags-dim); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }',
    '.ags-top-acts { display: flex; align-items: center; gap: 7px; flex-shrink: 0; }',

    /* Body & View Panes */
    '.ags-body { padding: 14px 14px 22px; overflow-y: auto; flex: 1; display: flex; flex-direction: column; gap: 12px; -webkit-overflow-scrolling: touch; }',
    '.ags-pane { display: none; flex-direction: column; gap: 12px; }',
    '.ags-pane.active { display: flex; animation: agsPaneEnter 0.26s var(--ags-spring) both; }',

    /* Icons */
    '.ags-ico { width: 18px; height: 18px; display: inline-block; flex-shrink: 0; }',
    '.ags-ico-sm { width: 15px; height: 15px; display: inline-block; flex-shrink: 0; }',

    /* Buttons */
    '.ags-btn {',
    '  display: inline-flex; align-items: center; justify-content: center; gap: 6px;',
    '  padding: 8px 15px; border-radius: 999px; border: 1px solid var(--ags-outline);',
    '  background: var(--ags-tonal); color: var(--ags-text); font-size: 12px; font-weight: 600;',
    '  cursor: pointer; white-space: nowrap; -webkit-tap-highlight-color: transparent;',
    '  box-shadow: var(--ags-specular);',
    '  transition: transform 0.14s var(--ags-spring), background 0.16s ease, box-shadow 0.2s ease, opacity 0.16s ease;',
    '}',
    '.ags-btn:active:not(:disabled) { transform: scale(0.95); }',
    '.ags-btn:disabled { opacity: 0.45; cursor: not-allowed; }',
    '.ags-btn-primary { background: var(--ags-primary-grad); color: var(--ags-on-primary); border-color: transparent; box-shadow: var(--ags-shadow-primary); }',
    '.ags-btn-tonal { background: var(--ags-primary-container); color: var(--ags-on-primary-container); border-color: rgba(96,165,250,0.24); }',
    '.ags-btn-ok { background: linear-gradient(135deg, #10b981, #34d399); color: #052e16; border-color: transparent; box-shadow: 0 4px 14px rgba(16,185,129,0.34); }',
    '.ags-btn-danger { background: var(--ags-err-container); color: var(--ags-on-err-container); border-color: rgba(248,113,113,0.28); }',
    '.ags-btn-ghost { background: transparent; border-color: transparent; color: var(--ags-dim); box-shadow: none; }',
    '.ags-btn-sm { padding: 5.5px 11.5px; font-size: 11.5px; }',
    '.ags-icon-btn {',
    '  width: 36px; height: 36px; padding: 0; border-radius: 999px;',
    '  border: 1px solid var(--ags-outline); background: var(--ags-tonal); color: var(--ags-text);',
    '  box-shadow: var(--ags-specular);',
    '  display: inline-flex; align-items: center; justify-content: center; cursor: pointer; flex-shrink: 0;',
    '  transition: transform 0.16s var(--ags-bounce), background 0.16s ease;',
    '}',
    '.ags-icon-btn:active { transform: scale(0.92); }',

    /* Rounded Search Bar */
    '.ags-search {',
    '  display: flex; align-items: center; gap: 7px; padding: 0 13px;',
    '  background: var(--ags-surface); border: 1px solid var(--ags-outline); border-radius: 999px;',
    '  box-shadow: var(--ags-specular), var(--ags-shadow-card);',
    '  transition: border-color 0.18s ease, box-shadow 0.18s ease;',
    '}',
    '.ags-search:focus-within { border-color: var(--ags-primary-solid); box-shadow: 0 0 0 3px rgba(59,130,246,0.18); }',
    '.ags-search input {',
    '  flex: 1; border: none; background: transparent; color: var(--ags-text);',
    '  padding: 10px 4px; font-size: 13px; outline: none;',
    '}',
    '.ags-search-clear { border: none; background: transparent; color: var(--ags-dim); font-size: 16px; cursor: pointer; display: none; padding: 2px 6px; }',
    '.ags-search.has-val .ags-search-clear { display: inline-flex; }',

    /* FlowRow Chips */
    '.ags-chips { display: flex; flex-wrap: wrap; gap: 7px; align-items: center; }',
    '.ags-chip {',
    '  display: inline-flex; align-items: center; gap: 5px;',
    '  padding: 6.5px 12px; border-radius: 999px; font-size: 11.5px; font-weight: 600;',
    '  border: 1px solid var(--ags-outline); background: var(--ags-surface); color: var(--ags-dim); cursor: pointer;',
    '  box-shadow: var(--ags-specular);',
    '  transition: transform 0.14s var(--ags-spring), background 0.18s ease, color 0.18s ease;',
    '}',
    '.ags-chip:active { transform: scale(0.94); }',
    '.ags-chip.selected { background: var(--ags-primary-grad); color: var(--ags-on-primary); border-color: transparent; box-shadow: 0 4px 14px rgba(59,130,246,0.34); }',
    '.ags-chip-assist { background: var(--ags-tonal); color: var(--ags-text); }',

    /* Elevated Glass Cards & Status Card */
    '.ags-card { background: var(--ags-surface); border: 1px solid var(--ags-outline); border-radius: 20px; padding: 14px 15px; display: flex; flex-direction: column; gap: 10px; box-shadow: var(--ags-specular), var(--ags-shadow-card); }',
    '.ags-card-tonal { background: var(--ags-tonal); border-color: var(--ags-outline); }',
    '.ags-status-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; cursor: pointer; }',
    '.ags-status-main { display: flex; align-items: center; gap: 10px; min-width: 0; flex: 1; }',
    '.ags-status-dot { width: 9px; height: 9px; border-radius: 50%; background: var(--ags-dim); flex-shrink: 0; transition: background 0.25s ease, box-shadow 0.25s ease; }',
    '.ags-status-dot.ok { background: var(--ags-ok); box-shadow: 0 0 11px rgba(52,211,153,0.7); }',
    '.ags-status-dot.err { background: var(--ags-err); box-shadow: 0 0 11px rgba(248,113,113,0.7); }',
    '.ags-status-dot.run { background: var(--ags-primary-solid); animation: agsPulse 1.3s ease-out infinite; }',
    '.ags-status-title { font-size: 13px; font-weight: 700; letter-spacing: -0.01em; }',
    '.ags-status-sub { font-size: 11px; color: var(--ags-dim); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
    '.ags-status-body { display: none; flex-direction: column; gap: 10px; padding-top: 9px; border-top: 1px solid var(--ags-outline); }',
    '.ags-status-card.open .ags-status-body { display: flex; animation: agsDrawer 0.22s var(--ags-spring) both; }',
    '.ags-chev { transition: transform 0.24s var(--ags-spring); color: var(--ags-dim); flex-shrink: 0; }',
    '.open > .ags-status-head .ags-chev, .open > .ags-proj-head .ags-chev { transform: rotate(180deg); color: var(--ags-primary); }',

    /* Pills */
    '.ags-pill { display: inline-flex; align-items: center; gap: 4px; padding: 2.5px 9px; border-radius: 999px; font-size: 10.5px; font-weight: 700; background: var(--ags-high); color: var(--ags-dim); border: 1px solid transparent; }',
    '.ags-pill.ok { background: var(--ags-ok-container); color: var(--ags-on-ok-container); border-color: rgba(52,211,153,0.22); }',
    '.ags-pill.err { background: var(--ags-err-container); color: var(--ags-on-err-container); border-color: rgba(248,113,113,0.28); }',
    '.ags-pill.info { background: var(--ags-primary-container); color: var(--ags-on-primary-container); border-color: rgba(96,165,250,0.24); }',
    '.ags-pill.warn { background: var(--ags-warn-container); color: var(--ags-warn); border-color: rgba(251,191,36,0.24); }',

    /* Expandable Project Cards */
    '.ags-proj-list { display: flex; flex-direction: column; gap: 10px; }',
    '.ags-proj-card { background: var(--ags-surface); border: 1px solid var(--ags-outline); border-radius: 20px; overflow: hidden; box-shadow: var(--ags-specular), var(--ags-shadow-card); transition: border-color 0.2s ease, transform 0.16s var(--ags-spring); animation: agsCardIn 0.26s var(--ags-spring) both; animation-delay: calc(var(--i, 0) * 26ms); }',
    '.ags-proj-card.open { border-color: rgba(96,165,250,0.38); }',
    '.ags-proj-card.has-err { border-color: rgba(248, 113, 113, 0.52); }',
    '.ags-proj-head { padding: 13px 14px; display: flex; align-items: center; gap: 10px; cursor: pointer; }',
    '.ags-proj-check { width: 17px; height: 17px; accent-color: var(--ags-primary-solid); flex-shrink: 0; }',
    '.ags-proj-meta { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }',
    '.ags-proj-top { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }',
    '.ags-proj-name { font-size: 14px; font-weight: 700; letter-spacing: -0.01em; }',
    '.ags-proj-sub { font-size: 11px; color: var(--ags-dim); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
    '.ags-proj-quick { display: flex; align-items: center; gap: 7px; flex-shrink: 0; }',
    '.ags-proj-err { margin: 0 13px 11px; padding: 8px 11px; border-radius: 11px; background: var(--ags-err-container); border: 1px solid rgba(248,113,113,0.26); color: var(--ags-on-err-container); font-size: 11.5px; word-break: break-word; }',
    '.ags-proj-details { display: none; flex-direction: column; gap: 10px; padding: 12px 14px 14px; border-top: 1px solid var(--ags-outline); background: var(--ags-tonal); }',
    '.ags-proj-card.open .ags-proj-details { display: flex; animation: agsDrawer 0.22s var(--ags-spring) both; }',

    /* Fields & Inputs */
    '.ags-section { font-size: 11px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.08em; color: var(--ags-primary); }',
    '.ags-field { display: flex; flex-direction: column; gap: 4px; }',
    '.ags-field label { font-size: 11px; font-weight: 700; color: var(--ags-dim); }',
    '.ags-input, .ags-select {',
    '  width: 100%; padding: 8.5px 11px; border-radius: 11px; font-size: 13px;',
    '  background: var(--ags-bg); color: var(--ags-text); border: 1px solid var(--ags-outline); outline: none;',
    '  transition: border-color 0.18s ease, box-shadow 0.18s ease;',
    '}',
    '.ags-input:focus, .ags-select:focus { border-color: var(--ags-primary-solid); box-shadow: 0 0 0 3px rgba(59,130,246,0.16); }',
    '.ags-row { display: grid; grid-template-columns: 1fr 1fr; gap: 9px; }',
    '.ags-input-row { display: flex; gap: 6px; align-items: center; }',
    '.ags-input-row .ags-input { flex: 1; min-width: 0; }',
    '.ags-parent-chip { display: flex; align-items: center; justify-content: space-between; gap: 6px; background: var(--ags-bg); border: 1px solid var(--ags-outline); border-radius: 11px; padding: 6.5px 10px; font-size: 11.5px; }',
    '.ags-pair-card { background: var(--ags-tonal); border: 1px solid var(--ags-outline); border-radius: 14px; padding: 11px; display: flex; flex-direction: column; gap: 8px; }',

    /* Springy Switches & Segmented Controls */
    '.ags-switch-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 5px 0; cursor: pointer; }',
    '.ags-switch-copy { display: flex; flex-direction: column; gap: 1px; }',
    '.ags-switch-label { font-size: 13px; font-weight: 600; }',
    '.ags-switch-desc { font-size: 11px; color: var(--ags-dim); }',
    '.ags-switch {',
    '  appearance: none; -webkit-appearance: none; width: 44px; height: 25px; border-radius: 999px;',
    '  background: var(--ags-high); border: 1.5px solid var(--ags-outline-strong); position: relative; flex-shrink: 0; cursor: pointer;',
    '  transition: background 0.22s ease, border-color 0.22s ease, box-shadow 0.22s ease;',
    '}',
    '.ags-switch::after {',
    '  content: ""; position: absolute; top: 2.5px; left: 3px; width: 17px; height: 17px; border-radius: 50%;',
    '  background: var(--ags-dim); transition: transform 0.25s var(--ags-bounce), background 0.18s ease;',
    '}',
    '.ags-switch:checked { background: var(--ags-primary-grad); border-color: transparent; box-shadow: 0 0 0 3px rgba(59,130,246,0.18); }',
    '.ags-switch:checked::after { transform: translateX(19px); background: #ffffff; }',
    '.ags-segmented { display: grid; grid-template-columns: repeat(3, 1fr); gap: 4px; padding: 4px; border-radius: 999px; background: var(--ags-tonal); border: 1px solid var(--ags-outline); }',
    '.ags-seg-btn { border: none; background: transparent; color: var(--ags-dim); padding: 7.5px 6px; border-radius: 999px; font-size: 11.5px; font-weight: 700; cursor: pointer; transition: background 0.18s ease, color 0.18s ease, box-shadow 0.18s ease; }',
    '.ags-seg-btn.active { background: var(--ags-primary-grad); color: var(--ags-on-primary); box-shadow: 0 3px 12px rgba(59,130,246,0.34); }',

    /* Liquid Shimmer Progress & Transfer Items */
    '.ags-progress { height: 5.5px; border-radius: 999px; background: var(--ags-high); overflow: hidden; }',
    '.ags-progress > div { height: 100%; width: 0%; border-radius: 999px; background: linear-gradient(90deg, #3b82f6, #60a5fa, #818cf8, #3b82f6); background-size: 200% 100%; animation: agsShimmer 1.8s linear infinite; transition: width 0.2s var(--ags-spring); }',
    '.ags-progress.ok > div { background: linear-gradient(90deg, #10b981, #34d399, #6ee7b7, #10b981); background-size: 200% 100%; }',
    '.ags-file-prog { display: none; flex-direction: column; gap: 5px; background: var(--ags-bg); border: 1px solid var(--ags-outline); border-radius: 11px; padding: 8px 10px; }',
    '.ags-file-prog.show { display: flex; animation: agsDrawer 0.18s var(--ags-spring) both; }',
    '.ags-file-row { display: flex; align-items: center; justify-content: space-between; gap: 6px; font-size: 11px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }',
    '.ags-file-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--ags-text); flex: 1; min-width: 0; }',
    '.ags-file-stat { color: var(--ags-dim); flex-shrink: 0; }',
    '.ags-tx-list { display: flex; flex-direction: column; gap: 7px; }',
    '.ags-tx-item { display: flex; align-items: flex-start; gap: 9px; padding: 10px 12px; border-radius: 15px; background: var(--ags-surface); border: 1px solid var(--ags-outline); box-shadow: var(--ags-specular); }',
    '.ags-tx-body { flex: 1; min-width: 0; }',
    '.ags-tx-msg { font-size: 12px; word-break: break-word; }',
    '.ags-tx-time { font-size: 10.5px; color: var(--ags-dim); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }',
    '.ags-log { display: none; background: var(--ags-bg); border: 1px solid var(--ags-outline); border-radius: 12px; padding: 8px 10px; max-height: 220px; overflow-y: auto; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; color: var(--ags-dim); white-space: pre-wrap; word-break: break-word; }',
    '.ags-log.open { display: block; animation: agsDrawer 0.18s var(--ags-spring) both; }',
    '.ags-empty { text-align: center; padding: 24px 14px; color: var(--ags-dim); background: var(--ags-surface); border: 1px dashed var(--ags-outline-strong); border-radius: 18px; font-size: 12px; }',

    /* Frosted Bottom NavigationBar inside Modal */
    '.ags-nav {',
    '  display: grid; grid-template-columns: 1fr 1fr 1fr; height: 66px; flex-shrink: 0;',
    '  background: var(--ags-surface); border-top: 1px solid var(--ags-outline);',
    '  backdrop-filter: blur(18px) saturate(160%); -webkit-backdrop-filter: blur(18px) saturate(160%);',
    '}',
    '.ags-nav-btn {',
    '  border: none; background: transparent; color: var(--ags-dim);',
    '  display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 3px;',
    '  font-size: 11.5px; font-weight: 600; cursor: pointer; -webkit-tap-highlight-color: transparent;',
    '  transition: color 0.18s ease, transform 0.14s var(--ags-spring);',
    '}',
    '.ags-nav-btn:active { transform: scale(0.92); }',
    '.ags-nav-pill {',
    '  position: relative; width: 60px; height: 30px; border-radius: 999px;',
    '  display: flex; align-items: center; justify-content: center;',
    '  transition: background 0.24s var(--ags-spring), color 0.18s ease, transform 0.24s var(--ags-bounce);',
    '}',
    '.ags-nav-btn.active { color: var(--ags-text); }',
    '.ags-nav-btn.active .ags-nav-pill { background: var(--ags-primary-container); color: var(--ags-primary); transform: scale(1.04); box-shadow: inset 0 1px 0 rgba(147,197,253,0.22); }',
    '.ags-nav-badge {',
    '  position: absolute; top: -3px; right: 4px; min-width: 17px; height: 17px; padding: 0 4px;',
    '  border-radius: 999px; background: var(--ags-primary-grad); color: #ffffff;',
    '  font-size: 10px; font-weight: 800; display: inline-flex; align-items: center; justify-content: center;',
    '  box-shadow: 0 2px 8px rgba(59,130,246,0.45);',
    '}',
    '.ags-nav-badge.err { background: var(--ags-err); color: #ffffff; box-shadow: 0 2px 8px rgba(248,113,113,0.45); }',
    '.ags-nav-badge.hidden { display: none; }',

    /* Settings Dialog Header / Body / Footer */
    '.ags-dialog-head { padding: 15px 17px; border-bottom: 1px solid var(--ags-outline); display: flex; align-items: center; justify-content: space-between; }',
    '.ags-dialog-head h3 { margin: 0; font-size: 16.5px; font-weight: 800; letter-spacing: -0.015em; }',
    '.ags-dialog-body { padding: 15px 17px; overflow-y: auto; flex: 1; display: flex; flex-direction: column; gap: 16px; }',
    '.ags-dialog-foot { padding: 11px 17px; border-top: 1px solid var(--ags-outline); background: var(--ags-tonal); display: flex; justify-content: flex-end; gap: 8px; }',

    /* Floating Glass Bottom Progress Toast (ONLY visible while Sync panel is open) */
    '#ags-banner {',
    '  position: fixed; left: 12px; right: 12px; bottom: 94px; z-index: 2147483650;',
    '  max-width: 650px; margin: 0 auto;',
    '  padding: 11px 13px; border-radius: 18px; font-size: 12px;',
    '  background: var(--ags-surface); color: var(--ags-text); border: 1px solid var(--ags-outline-strong);',
    '  backdrop-filter: blur(22px) saturate(160%); -webkit-backdrop-filter: blur(22px) saturate(160%);',
    '  box-shadow: var(--ags-specular), var(--ags-shadow); display: none; flex-direction: column; gap: 8px;',
    '  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;',
    '}',
    '#ags-banner.modal-open { bottom: 94px; }',
    '#ags-banner.show.modal-open { display: flex; animation: agsToastIn 0.28s var(--ags-spring) both; }',
    '#ags-banner.ok { border-color: rgba(52,211,153,0.58); }',
    '#ags-banner.err { border-color: rgba(248,113,113,0.62); }',
    '#ags-banner.info { border-color: rgba(96,165,250,0.58); }',
    '.ags-toast-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }',
    '.ags-toast-msg { flex: 1; min-width: 0; word-break: break-word; font-weight: 500; }',
    '#ags-banner.ok .ags-toast-msg { color: var(--ags-ok); }',
    '#ags-banner.err .ags-toast-msg { color: var(--ags-err); }',
    '.ags-toast-log { display: none; background: var(--ags-bg); border: 1px solid var(--ags-outline); border-radius: 10px; padding: 7px 9px; max-height: 130px; overflow-y: auto; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; color: var(--ags-dim); white-space: pre-wrap; word-break: break-word; }',
    '.ags-toast-log.open { display: block; animation: agsDrawer 0.18s var(--ags-spring) both; }',

    /* Interactive Chat Conflict Resolver */
    '.ags-dialog-lg { max-width: 670px; max-height: 92vh; }',
    '.ags-cf-presets { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }',
    '.ags-cf-preset { border: 1.5px solid var(--ags-outline); background: var(--ags-tonal); color: var(--ags-text); border-radius: 14px; padding: 10px 11px; text-align: left; cursor: pointer; display: flex; flex-direction: column; gap: 2px; transition: border-color 0.16s ease, background 0.16s ease, transform 0.14s var(--ags-spring); }',
    '.ags-cf-preset:active { transform: scale(0.97); }',
    '.ags-cf-preset.active { border-color: var(--ags-primary-solid); background: var(--ags-primary-container); color: var(--ags-on-primary-container); }',
    '.ags-cf-preset strong { font-size: 12px; }',
    '.ags-cf-preset small { font-size: 10.5px; color: var(--ags-dim); }',
    '.ags-cf-preset.active small { color: var(--ags-on-primary-container); opacity: 0.85; }',
    '.ags-cf-cols { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }',
    '@media (max-width: 560px) { .ags-cf-cols { grid-template-columns: 1fr; } .ags-cf-presets { grid-template-columns: 1fr; } }',
    '.ags-cf-col { background: var(--ags-tonal); border: 1px solid var(--ags-outline); border-radius: 15px; padding: 10px; display: flex; flex-direction: column; gap: 7px; }',
    '.ags-cf-col-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; }',
    '.ags-cf-col-title { font-size: 12px; font-weight: 700; }',
    '.ags-cf-list { display: flex; flex-direction: column; gap: 6px; max-height: 220px; overflow-y: auto; }',
    '.ags-cf-msg { display: flex; align-items: flex-start; gap: 7px; padding: 7.5px 9.5px; border-radius: 11px; background: var(--ags-surface); border: 1px solid var(--ags-outline); cursor: pointer; transition: opacity 0.15s ease; }',
    '.ags-cf-msg.unchecked { opacity: 0.48; }',
    '.ags-cf-msg input[type="checkbox"] { margin-top: 2px; width: 16px; height: 16px; accent-color: var(--ags-primary-solid); flex-shrink: 0; }',
    '.ags-cf-msg-body { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }',
    '.ags-cf-msg-meta { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; font-size: 10.5px; color: var(--ags-dim); }',
    '.ags-cf-msg-text { font-size: 12px; color: var(--ags-text); word-break: break-word; line-height: 1.38; }',
    '.ags-cf-summary { display: none; grid-template-columns: 1fr 1fr; gap: 8px; background: var(--ags-tonal); border: 1px solid var(--ags-outline); border-radius: 14px; padding: 10px; }',
    '@media (max-width: 560px) { .ags-cf-summary { grid-template-columns: 1fr; } }',
    '.ags-cf-summary-card { background: var(--ags-surface); border: 1px solid var(--ags-outline); border-radius: 11px; padding: 8px 10px; display: flex; flex-direction: column; gap: 3px; font-size: 11.5px; }',
    '.ags-cf-summary-card strong { font-size: 12px; }',
    '.ags-cf-apply-all { display: inline-flex; align-items: center; gap: 6px; font-size: 11.5px; color: var(--ags-dim); cursor: pointer; user-select: none; margin-right: auto; }',
    '.ags-cf-apply-all input { width: 15px; height: 15px; accent-color: var(--ags-primary-solid); }',
    '.ags-cf-apply-all.disabled { opacity: 0.45; pointer-events: none; }',

    /* Storage Health & Backups */
    '.ags-stat-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }',
    '.ags-stat-tile { background: var(--ags-surface); border: 1px solid var(--ags-outline); border-radius: 14px; padding: 9px 11px; display: flex; flex-direction: column; gap: 2px; box-shadow: var(--ags-specular); }',
    '.ags-stat-tile small { font-size: 10.5px; color: var(--ags-dim); font-weight: 600; }',
    '.ags-stat-tile strong { font-size: 14px; font-weight: 800; }',
    '.ags-item-list { display: flex; flex-direction: column; gap: 7px; max-height: 280px; overflow-y: auto; }',
    '.ags-item-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; padding: 9px 11px; border-radius: 13px; background: var(--ags-surface); border: 1px solid var(--ags-outline); box-shadow: var(--ags-specular); }',
    '.ags-item-row.muted { opacity: 0.58; }',
    '.ags-item-main { min-width: 0; flex: 1; display: flex; flex-direction: column; gap: 2px; }',
    '.ags-item-title { font-size: 12.5px; font-weight: 700; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
    '.ags-item-sub { font-size: 11px; color: var(--ags-dim); display: flex; gap: 5px; flex-wrap: wrap; align-items: center; }',
    '.ags-item-acts { display: flex; gap: 5px; align-items: center; flex-shrink: 0; }',

    '@media (prefers-reduced-motion: reduce) {',
    '  #ag-sync-fab, #ag-sync-modal, .ags-dialog, #ags-banner, .ags-proj-card, .ags-pane, .ags-switch::after { animation: none !important; transition: none !important; }',
    '}'
  ].join('\n');
  (document.head || document.documentElement).appendChild(style);
}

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

/**
 * sync_panel/ui.js - FullStage Material 3 Cobalt Android Sync Center.
 * Mirrors the PC Sync app with 2-line TopAppBar, Projects & Transfers bottom
 * NavigationBar with badges, expandable tonal Project cards, Settings dialog,
 * System/Light/Dark theming, and non-overlapping bottom progress toast.
 */
var state = {
  open: false,
  settingsOpen: false,
  busy: false,
  config: null,
  status: null,
  activeNav: 'projects',
  activeTab: 'github',
  projFilter: 'all',
  projSearch: '',
  txFilter: 'all',
  backupFilter: 'all',
  chatHealthSearch: '',
  health: null,
  backups: null,
  excludedChatIds: [],
  expanded: {},
  mappings: [],
  parentDirs: [],
  logLines: [],
  themeChoice: 'system',
  conflictData: null,
  conflictMode: 'merge_both',
  fabPct: null,
  fabDir: '',
  fabFlashText: '',
  lastProgress: null,
  bannerAllowed: false,
  toastDismissed: false
};

var els = {};
var busyWatchdog = null;
var fabFlashTimer = null;

function allowBannerForUserAction() {
  state.bannerAllowed = true;
  state.toastDismissed = false;
}

function flashFab(text, ms) {
  if (fabFlashTimer) {
    window.clearTimeout(fabFlashTimer);
    fabFlashTimer = null;
  }
  state.fabFlashText = text || '';
  updateFabState();
  if (state.fabFlashText) {
    fabFlashTimer = window.setTimeout(function () {
      fabFlashTimer = null;
      state.fabFlashText = '';
      updateFabState();
    }, ms || 3500);
  }
}

function stopBusyWatchdog() {
  if (busyWatchdog) {
    window.clearInterval(busyWatchdog);
    busyWatchdog = null;
  }
}

function reconcileIdleBanner(stRes) {
  if (!stRes || !stRes.ok || stRes.running) return;
  state.fabPct = null;
  state.fabDir = '';
  state.lastProgress = null;
  updateFabState();
  if (els.banner && els.banner.classList.contains('show') && els.banner.classList.contains('info')) {
    if (state.open && !state.toastDismissed) {
      if (stRes.lastError) {
        setBanner('err', esc(stRes.lastSummary || stRes.lastError));
      } else if (stRes.lastSummary) {
        setBanner('ok', '✓ ' + esc(stRes.lastSummary));
      } else {
        setBanner('', '');
      }
    } else {
      setBanner('', '');
    }
    state.bannerAllowed = false;
    state.toastDismissed = false;
  }
}

function startBusyWatchdog() {
  if (busyWatchdog) return;
  busyWatchdog = window.setInterval(function () {
    if (!state.busy) {
      stopBusyWatchdog();
      return;
    }
    try {
      var st = SyncApi.getStatus();
      if (st && st.ok && !st.running) {
        stopBusyWatchdog();
        state.status = st;
        if (Array.isArray(st.logs)) state.logLines = st.logs.slice();
        setBusy(false);
        if (state.config) populateForm(state.config, st);
        renderLogs();
        reconcileIdleBanner(st);
        refreshHealthAndBackups();
      }
    } catch (e) {}
  }, 2500);
}

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtTime(ms) {
  if (!ms) return 'Never';
  try {
    return new Date(ms).toLocaleString();
  } catch (e) {
    return String(ms);
  }
}

function fmtBytes(n) {
  var b = Number(n || 0);
  if (b >= 1024 * 1024) return (b / (1024 * 1024)).toFixed(2) + ' MB';
  if (b >= 1024) return (b / 1024).toFixed(1) + ' KB';
  return b + ' B';
}

function loadThemeChoice() {
  try {
    var saved = window.localStorage.getItem('ags_sync_theme');
    if (saved === 'light' || saved === 'dark' || saved === 'system') return saved;
  } catch (e) {}
  return 'system';
}

function resolveEffectiveTheme(choice) {
  if (choice === 'light' || choice === 'dark') return choice;
  if (document.documentElement.classList.contains('light')) return 'light';
  if (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches && !document.documentElement.classList.contains('dark')) {
    return 'light';
  }
  return 'dark';
}

function applyTheme(choice) {
  state.themeChoice = (choice === 'light' || choice === 'dark') ? choice : 'system';
  try { window.localStorage.setItem('ags_sync_theme', state.themeChoice); } catch (e) {}
  var eff = resolveEffectiveTheme(state.themeChoice);
  var targets = [els.fab, els.backdrop, els.settingsBackdrop, els.conflictBackdrop, els.banner];
  for (var i = 0; i < targets.length; i++) {
    if (targets[i]) targets[i].setAttribute('data-ags-theme', eff);
  }
  if (els.settingsBackdrop) {
    var btns = els.settingsBackdrop.querySelectorAll('[data-ags-theme-choice]');
    for (var j = 0; j < btns.length; j++) {
      btns[j].classList.toggle('active', btns[j].getAttribute('data-ags-theme-choice') === state.themeChoice);
    }
  }
}

function setFileProgressBox(item, file) {
  if (!item || !item.box) return;
  if (!file || !file.name) {
    item.box.className = 'ags-file-prog';
    return;
  }
  var isPull = file.direction === 'pull';
  item.box.className = 'ags-file-prog show';
  var partSuffix = file.partLabel ? (' [' + file.partLabel + ']') : '';
  if (item.name) item.name.textContent = (isPull ? '↓ ' : '↑ ') + file.name + partSuffix;
  var pct = Math.max(0, Math.min(100, Number(file.pct || 0)));
  if (item.stat) {
    item.stat.textContent = file.total > 0
      ? (fmtBytes(file.loaded) + ' / ' + fmtBytes(file.total) + ' (' + pct + '%)')
      : (pct + '%');
  }
  if (item.fill) {
    item.fill.style.width = pct + '%';
    item.fill.parentElement.className = 'ags-progress ' + (isPull ? '' : 'ok');
  }
}

function setFileProgress(file) {
  setFileProgressBox({ box: els.toastFileBox, name: els.toastFileName, stat: els.toastFileStat, fill: els.toastFileFill }, file);
  setFileProgressBox({ box: els.txFileBox, name: els.txFileName, stat: els.txFileStat, fill: els.txFileFill }, file);
}

function updateTransfersProgress(phaseText, progressPct, fileInfo) {
  if (state.busy && els.txPhase && phaseText) {
    els.txPhase.textContent = phaseText;
  }
  if (typeof progressPct === 'number') {
    var clamped = Math.max(0, Math.min(100, progressPct)) + '%';
    if (els.txProgWrap) els.txProgWrap.style.display = 'block';
    if (els.txProgFill) els.txProgFill.style.width = clamped;
  } else if (els.txProgWrap) {
    els.txProgWrap.style.display = 'none';
  }
  setFileProgressBox({ box: els.txFileBox, name: els.txFileName, stat: els.txFileStat, fill: els.txFileFill }, fileInfo || null);
}

function setBanner(kind, html, progressPct, fileInfo) {
  if (!els.banner) return;
  if (!html) {
    els.banner.className = state.open ? 'modal-open' : '';
    if (els.toastMsg) els.toastMsg.innerHTML = '';
    if (els.toastProgWrap) els.toastProgWrap.style.display = 'none';
    setFileProgressBox({ box: els.toastFileBox, name: els.toastFileName, stat: els.toastFileStat, fill: els.toastFileFill }, null);
    if (!state.busy) {
      if (els.txProgWrap) els.txProgWrap.style.display = 'none';
      setFileProgressBox({ box: els.txFileBox, name: els.txFileName, stat: els.txFileStat, fill: els.txFileFill }, null);
    }
    return;
  }
  els.banner.className = 'show ' + (kind || 'info') + (state.open ? ' modal-open' : '');
  if (els.toastMsg) els.toastMsg.innerHTML = html;
  if (typeof progressPct === 'number') {
    var clamped = Math.max(0, Math.min(100, progressPct)) + '%';
    if (els.toastProgWrap) els.toastProgWrap.style.display = 'block';
    if (els.toastProgFill) els.toastProgFill.style.width = clamped;
  } else {
    if (els.toastProgWrap) els.toastProgWrap.style.display = 'none';
  }
  setFileProgressBox({ box: els.toastFileBox, name: els.toastFileName, stat: els.toastFileStat, fill: els.toastFileFill }, fileInfo || null);
  updateTransfersProgress(els.toastMsg ? els.toastMsg.textContent : '', progressPct, fileInfo);
}

function updateFabState() {
  if (!els.fab) return;
  els.fab.classList.remove('is-ok', 'is-err', 'is-running', 'is-push', 'is-flash');
  if (state.busy || (state.status && state.status.running)) {
    els.fab.classList.add('is-running');
    if (state.fabDir === 'upload') els.fab.classList.add('is-push');
    var arrow = state.fabDir === 'upload' ? '↑ ' : (state.fabDir === 'pull' ? '↓ ' : '');
    if (typeof state.fabPct === 'number') {
      var clamped = Math.max(0, Math.min(100, Math.round(state.fabPct)));
      els.fabLabel.textContent = arrow + clamped + '%';
      if (els.fabFill) els.fabFill.style.width = Math.max(6, clamped) + '%';
    } else {
      els.fabLabel.textContent = arrow ? (arrow.trim() + ' …') : 'Sync…';
      if (els.fabFill) els.fabFill.style.width = '18%';
    }
  } else {
    if (els.fabFill) els.fabFill.style.width = '0%';
    if (state.fabFlashText) {
      els.fab.classList.add('is-ok', 'is-flash');
      els.fabLabel.textContent = state.fabFlashText;
    } else if (state.status && state.status.lastError) {
      els.fab.classList.add('is-err');
      els.fabLabel.textContent = 'Sync !';
    } else if (state.status && state.status.lastSyncAt) {
      els.fab.classList.add('is-ok');
      els.fabLabel.textContent = 'Sync';
    } else {
      els.fabLabel.textContent = 'Sync';
    }
  }
}

function updateBadges() {
  var pStates = (state.status && state.status.projectStates) || {};
  var okCount = 0;
  var errCount = 0;
  for (var i = 0; i < state.mappings.length; i++) {
    var ps = pStates[state.mappings[i].name];
    if (ps && ps.lastError) errCount++;
    else if (ps && ps.lastSummary) okCount++;
  }
  if (els.fcAll) els.fcAll.textContent = String(state.mappings.length);
  if (els.fcOk) els.fcOk.textContent = String(okCount);
  if (els.fcErr) els.fcErr.textContent = String(errCount);
  if (els.badgeProjects) {
    els.badgeProjects.textContent = String(state.mappings.length);
    els.badgeProjects.classList.toggle('hidden', state.mappings.length === 0);
  }
  if (els.badgeTransfers) {
    var logErrs = 0;
    for (var j = 0; j < state.logLines.length; j++) {
      if (state.logLines[j].indexOf('[ERR]') !== -1) logErrs++;
    }
    if (state.busy) {
      els.badgeTransfers.textContent = '•';
      els.badgeTransfers.className = 'ags-nav-badge';
    } else if (errCount > 0 || logErrs > 0) {
      els.badgeTransfers.textContent = String(errCount || logErrs);
      els.badgeTransfers.className = 'ags-nav-badge err';
    } else {
      els.badgeTransfers.className = 'ags-nav-badge hidden';
    }
  }
}

function setBusy(busy) {
  state.busy = !!busy;
  if (state.busy) startBusyWatchdog();
  else stopBusyWatchdog();
  updateFabState();
  if (els.modal) els.modal.classList.toggle('is-syncing', state.busy);
  if (els.toastStopBtn) {
    els.toastStopBtn.style.display = state.busy ? 'inline-flex' : 'none';
    els.toastStopBtn.disabled = false;
  }
  var roots = [els.modal, els.settingsBackdrop];
  for (var r = 0; r < roots.length; r++) {
    if (!roots[r]) continue;
    var btns = roots[r].querySelectorAll('[data-ags-action], [data-proj-sync], [data-proj-test]');
    for (var i = 0; i < btns.length; i++) {
      btns[i].disabled = state.busy;
    }
  }
  if (!state.busy) {
    if (els.toastProgWrap) els.toastProgWrap.style.display = 'none';
    if (els.txProgWrap) els.txProgWrap.style.display = 'none';
    setFileProgress(null);
    if (els.txPhase) {
      els.txPhase.textContent = (state.status && state.status.lastError)
        ? 'Completed with issues'
        : ((state.status && state.status.lastSyncAt) ? 'Sync complete — Ready' : 'Idle — Ready to sync');
    }
  }
  updateBadges();
}

function switchNav(nav) {
  state.activeNav = nav;
  if (!els.modal) return;
  var navBtns = els.modal.querySelectorAll('[data-ags-nav]');
  for (var i = 0; i < navBtns.length; i++) {
    navBtns[i].classList.toggle('active', navBtns[i].getAttribute('data-ags-nav') === nav);
  }
  if (els.paneProjects) els.paneProjects.classList.toggle('active', nav === 'projects');
  if (els.paneHealth) els.paneHealth.classList.toggle('active', nav === 'health');
  if (els.paneTransfers) els.paneTransfers.classList.toggle('active', nav === 'transfers');
  if (nav === 'health') refreshHealthAndBackups();
}

function switchTab(tab) {
  state.activeTab = tab;
  if (!els.settingsBackdrop) return;
  var tabs = els.settingsBackdrop.querySelectorAll('[data-tab]');
  for (var i = 0; i < tabs.length; i++) {
    tabs[i].classList.toggle('active', tabs[i].getAttribute('data-tab') === tab);
  }
  var panes = els.settingsBackdrop.querySelectorAll('[data-pane]');
  for (var j = 0; j < panes.length; j++) {
    panes[j].style.display = panes[j].getAttribute('data-pane') === tab ? 'flex' : 'none';
  }
}

function renderParentDirs() {
  if (!els.parentList) return;
  if (!state.parentDirs.length) {
    els.parentList.innerHTML = '<div style="font-size:11.5px;color:var(--ags-dim)">No parent folders added yet. Tap <b>+ Parent</b> to auto-scan subfolders.</div>';
    return;
  }
  els.parentList.innerHTML = state.parentDirs.map(function (d, idx) {
    return '<div class="ags-parent-chip">'
      + '<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(d) + '</span>'
      + '<button type="button" class="ags-btn ags-btn-sm ags-btn-danger" data-rm-parent="' + idx + '">Remove</button>'
      + '</div>';
  }).join('');
}

function readInlineMappingEdits() {
  if (!els.mapList) return;
  for (var i = 0; i < state.mappings.length; i++) {
    var enEl = els.mapList.querySelector('[data-map-enabled="' + i + '"]');
    var repoEl = els.mapList.querySelector('[data-map-repo="' + i + '"]');
    var brEl = els.mapList.querySelector('[data-map-branch="' + i + '"]');
    var dirEl = els.mapList.querySelector('[data-map-dir="' + i + '"]');
    var maxEl = els.mapList.querySelector('[data-map-max="' + i + '"]');
    var ignEl = els.mapList.querySelector('[data-map-ign="' + i + '"]');
    if (enEl) state.mappings[i].enabled = !!enEl.checked;
    if (repoEl) state.mappings[i].githubRepo = repoEl.value.trim();
    if (brEl) state.mappings[i].githubBranch = brEl.value.trim() || 'main';
    if (dirEl) state.mappings[i].syncDirection = dirEl.value || 'bidirectional';
    if (maxEl) {
      var parsedMax = parseInt(maxEl.value, 10);
      state.mappings[i].maxFileSizeMb = (parsedMax > 0) ? parsedMax : 0;
    }
    if (ignEl) {
      var parts = ignEl.value.split(/[\r\n,]+/);
      var cleaned = [];
      for (var k = 0; k < parts.length; k++) {
        var t = parts[k].trim();
        if (t) cleaned.push(t);
      }
      state.mappings[i].customIgnores = cleaned;
    }
  }
}

function renderMappings() {
  updateBadges();
  if (!els.mapList) return;
  if (!state.mappings.length) {
    els.mapList.innerHTML = '<div class="ags-empty"><strong>No projects yet</strong><br>Tap <b>Discover</b> to detect projects &amp; GitHub repos, or tap <b>+ Project</b>.</div>';
    return;
  }
  var pStates = (state.status && state.status.projectStates) || {};
  var filtered = [];
  for (var i = 0; i < state.mappings.length; i++) {
    var m = state.mappings[i];
    var ps = pStates[m.name] || null;
    if (state.projFilter === 'ok' && !(ps && ps.lastSummary && !ps.lastError)) continue;
    if (state.projFilter === 'err' && !(ps && ps.lastError)) continue;
    if (state.projSearch) {
      var hay = (m.name + ' ' + (m.localPath || '') + ' ' + (m.githubRepo || '')).toLowerCase();
      if (hay.indexOf(state.projSearch) === -1) continue;
    }
    filtered.push({ m: m, idx: i, ps: ps });
  }

  if (!filtered.length) {
    els.mapList.innerHTML = '<div class="ags-empty">No projects match this filter.</div>';
    return;
  }

  els.mapList.innerHTML = filtered.map(function (entry, visIdx) {
    var m = entry.m;
    var idx = entry.idx;
    var ps = entry.ps;
    var isOpen = !!state.expanded[m.name];
    var hasErr = !!(ps && ps.lastError);

    var pillCls = 'ags-pill';
    var pillTxt = m.githubRepo ? 'Ready' : ('Global (' + state.activeTab + ')');
    if (hasErr) { pillCls = 'ags-pill err'; pillTxt = 'Error'; }
    else if (ps && ps.lastSummary) { pillCls = 'ags-pill ok'; pillTxt = ps.lastSummary; }

    var subTxt = m.githubRepo
      ? (m.githubRepo + ' • ' + (m.githubBranch || 'main'))
      : (m.localPath || '(uses Projects Save Folder)');

    var dirVal = m.syncDirection || 'bidirectional';
    var syncBtn = m.githubRepo
      ? '<button type="button" class="ags-btn ags-btn-sm ags-btn-tonal" data-proj-sync="' + esc(m.name) + '"' + (state.busy ? ' disabled' : '') + '>Sync</button>'
      : '';
    var testBtn = m.githubRepo
      ? '<button type="button" class="ags-btn ags-btn-sm" data-proj-test="' + esc(m.name) + '"' + (state.busy ? ' disabled' : '') + '>Test</button>'
      : '';
    var dirSelect = m.githubRepo
      ? '<div class="ags-field"><label>Sync Direction</label><select class="ags-select" data-map-dir="' + idx + '">'
        + '<option value="bidirectional"' + (dirVal === 'bidirectional' ? ' selected' : '') + '>⇄ Smart 2-Way (only edited)</option>'
        + '<option value="pull_only"' + (dirVal === 'pull_only' ? ' selected' : '') + '>↓ Receive Only (PC → Android)</option>'
        + '<option value="push_only"' + (dirVal === 'push_only' ? ' selected' : '') + '>↑ Send Only (Android → Repo)</option>'
        + '</select></div>'
      : '';

    return '<div class="ags-proj-card' + (isOpen ? ' open' : '') + (hasErr ? ' has-err' : '') + '" style="--i:' + Math.min(visIdx, 10) + '" data-map-idx="' + idx + '">'
      + '  <div class="ags-proj-head" data-toggle-proj="' + esc(m.name) + '">'
      + '    <input type="checkbox" class="ags-proj-check" data-map-enabled="' + idx + '"' + (m.enabled !== false ? ' checked' : '') + '>'
      + '    <div class="ags-proj-meta">'
      + '      <div class="ags-proj-top"><span class="ags-proj-name">' + esc(m.name) + '</span><span class="' + pillCls + '">' + esc(pillTxt) + '</span></div>'
      + '      <div class="ags-proj-sub">' + esc(subTxt) + '</div>'
      + '    </div>'
      + '    <div class="ags-proj-quick">'
      + syncBtn
      + '      <svg class="ags-ico ags-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><polyline points="6 9 12 15 18 9"></polyline></svg>'
      + '    </div>'
      + '  </div>'
      + (hasErr ? ('<div class="ags-proj-err">⚠ ' + esc(ps.lastError) + '</div>') : '')
      + '  <div class="ags-proj-details">'
      + '    <div class="ags-field">'
      + '      <label>Local Save Folder</label>'
      + '      <div class="ags-input-row">'
      + '        <input class="ags-input" value="' + esc(m.localPath || '(uses Projects Save Folder)') + '" readonly>'
      + '        <button type="button" class="ags-btn ags-btn-sm ags-btn-tonal" data-proj-folder="' + idx + '">Folder…</button>'
      + '      </div>'
      + '    </div>'
      + '    <div class="ags-row">'
      + '      <div class="ags-field"><label>GitHub Repo</label><input class="ags-input" data-map-repo="' + idx + '" value="' + esc(m.githubRepo || '') + '" placeholder="owner/repo" autocomplete="off"></div>'
      + '      <div class="ags-field"><label>Branch</label><input class="ags-input" data-map-branch="' + idx + '" value="' + esc(m.githubBranch || 'main') + '" placeholder="main" autocomplete="off"></div>'
      + '    </div>'
      + dirSelect
      + '    <div class="ags-row">'
      + '      <div class="ags-field"><label>Max Size (MB, 0=global)</label><input class="ags-input" type="number" min="0" max="200" data-map-max="' + idx + '" value="' + Number(m.maxFileSizeMb || 0) + '"></div>'
      + '      <div class="ags-field"><label>Custom Ignores (csv)</label><input class="ags-input" data-map-ign="' + idx + '" value="' + esc(Array.isArray(m.customIgnores) ? m.customIgnores.join(', ') : '') + '" placeholder="e.g. *.jar, env/bootstrap/*"></div>'
      + '    </div>'
      + '    <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">'
      + '      <div style="display:flex;gap:6px">'
      + testBtn
      + '        <button type="button" class="ags-btn ags-btn-sm ags-btn-tonal" data-proj-save="1">Save</button>'
      + '      </div>'
      + '      <button type="button" class="ags-btn ags-btn-sm ags-btn-danger" data-rm-map="' + idx + '">Remove</button>'
      + '    </div>'
      + '  </div>'
      + '</div>';
  }).join('');
}

function classifyLog(line) {
  var m = /^\[(\d\d:\d\d:\d\d)\]\s*(.*)$/.exec(line || '');
  var time = m ? m[1] : '';
  var body = m ? m[2] : String(line || '');
  if (body.indexOf('[ERR]') !== -1 || /failed|error/i.test(body)) return { time: time, body: body, kind: 'err', pill: 'ERROR', cls: 'ags-pill err' };
  if (body.indexOf('[WARN]') !== -1) return { time: time, body: body, kind: 'warn', pill: 'WARN', cls: 'ags-pill warn' };
  if (body.indexOf('[OK]') !== -1) {
    var isSummary = /Synced:|Preview:/i.test(body);
    return { time: time, body: body, kind: 'ok', pill: isSummary ? 'DONE' : 'OK', cls: 'ags-pill ok' };
  }
  if (body.indexOf('↑') !== -1 || /\b(uploaded|delta)\b/i.test(body)) return { time: time, body: body, kind: 'upload', pill: 'UPLOAD', cls: 'ags-pill ok' };
  if (body.indexOf('↓') !== -1 || /\b(pulled|downloaded)\b/i.test(body)) return { time: time, body: body, kind: 'pull', pill: 'PULL', cls: 'ags-pill info' };
  if (/merged|\[Merge\]/i.test(body)) return { time: time, body: body, kind: 'merge', pill: 'MERGED', cls: 'ags-pill info' };
  if (body.indexOf('[Skip]') !== -1) return { time: time, body: body, kind: 'info', pill: 'SKIP', cls: 'ags-pill' };
  return { time: time, body: body, kind: 'info', pill: 'INFO', cls: 'ags-pill' };
}

function renderLogs() {
  var raw = state.logLines.length
    ? state.logLines.slice().reverse().join('\n')
    : 'No sync activity yet. Configure GitHub in Settings and tap Sync All.';
  if (els.logBox) els.logBox.textContent = raw;
  if (els.toastLog) els.toastLog.textContent = raw;

  if (els.txList) {
    var items = [];
    for (var i = state.logLines.length - 1; i >= 0; i--) {
      var c = classifyLog(state.logLines[i]);
      if (state.txFilter !== 'all' && c.kind !== state.txFilter) continue;
      items.push(c);
      if (items.length >= 100) break;
    }
    if (!items.length) {
      els.txList.innerHTML = '<div class="ags-empty">No ' + (state.txFilter === 'all' ? 'activity' : (state.txFilter + ' events')) + ' yet.</div>';
    } else {
      els.txList.innerHTML = items.map(function (it) {
        return '<div class="ags-tx-item">'
          + '<span class="' + it.cls + '">' + it.pill + '</span>'
          + '<div class="ags-tx-body">'
          + '  <div class="ags-tx-msg">' + esc(it.body) + '</div>'
          + (it.time ? ('<div class="ags-tx-time">' + esc(it.time) + '</div>') : '')
          + '</div>'
          + '</div>';
      }).join('');
    }
  }
  updateBadges();
}

function populateForm(cfg, status) {
  if (!cfg) return;
  state.config = cfg;
  state.status = status || state.status;
  state.mappings = Array.isArray(cfg.projectMappings) ? cfg.projectMappings.map(function (m) {
    return {
      name: m.name,
      localPath: m.localPath || '',
      enabled: m.enabled !== false,
      githubRepo: m.githubRepo || '',
      githubBranch: m.githubBranch || 'main',
      githubBasePath: m.githubBasePath || '',
      syncDirection: m.syncDirection || 'bidirectional',
      maxFileSizeMb: Number(m.maxFileSizeMb || 0),
      customIgnores: Array.isArray(m.customIgnores) ? m.customIgnores.slice() : [],
      hasGithubToken: !!m.hasGithubToken
    };
  }) : [];
  state.parentDirs = Array.isArray(cfg.projectParentDirs) ? cfg.projectParentDirs.slice() : [];

  var repoCount = state.mappings.filter(function (m) { return m.enabled && m.githubRepo; }).length;
  var lastTxt = status && status.lastSyncAt ? fmtTime(status.lastSyncAt) : 'Never';
  els.sub.textContent = (cfg.deviceName || 'Android')
    + ' • ' + state.mappings.length + ' projects (' + repoCount + ' repos) • ' + lastTxt;

  // Collapsible status card
  if (els.statusDot) {
    els.statusDot.className = 'ags-status-dot ' + (state.busy ? 'run' : (status && status.lastError ? 'err' : (status && status.lastSyncAt ? 'ok' : '')));
  }
  if (els.statusTitle) {
    els.statusTitle.textContent = (status && status.lastSummary) ? status.lastSummary : 'Chats & Storage Ready';
  }
  var saveFolderLabel = cfg.projectsSaveDir || (status && status.defaultProjectsDir) || 'App internal storage';
  if (els.statusSub) {
    els.statusSub.textContent = (status && status.lastError)
      ? ('⚠ ' + status.lastError)
      : ('Save folder: ' + saveFolderLabel);
  }
  if (els.txSummary) {
    els.txSummary.textContent = (status && status.lastSummary) ? (status.lastSummary + ' • ' + lastTxt) : ('Last sync: ' + lastTxt);
  }

  switchTab(cfg.provider || 'github');

  // GitHub
  els.ghRepo.value = cfg.githubRepo || '';
  els.ghBranch.value = cfg.githubBranch || 'main';
  els.ghBasePath.value = cfg.githubBasePath || 'antigravity-sync';
  els.ghToken.value = '';
  els.ghToken.placeholder = cfg.hasGithubToken
    ? ('Saved: ' + (cfg.githubTokenMasked || '••••••••') + ' (leave blank to keep)')
    : 'ghp_... or github_pat_...';

  // Google Drive
  els.gdFolder.value = cfg.gdriveFolderName || 'AntigravitySync';
  els.gdClientId.value = cfg.gdriveClientId || '';
  els.gdClientSecret.value = '';
  els.gdClientSecret.placeholder = cfg.hasGdriveClientSecret ? 'Saved (leave blank to keep)' : 'Optional';
  els.gdRefreshToken.value = '';
  els.gdBadge.className = 'ags-pill ' + (cfg.gdriveConnected ? 'ok' : 'warn');
  els.gdBadge.textContent = cfg.gdriveConnected
    ? (cfg.gdriveHasRefreshToken ? 'Connected (auto-refresh)' : 'Connected')
    : 'Not connected';
  els.gdDisconnectBtn.style.display = cfg.gdriveConnected ? 'inline-flex' : 'none';

  // File / Folder & Save Folder (kept synced between Status Card & Settings Dialog)
  els.fileSyncDir.value = cfg.fileSyncDir || '';
  var savePlaceholder = (status && status.defaultProjectsDir) ? ('Default: ' + status.defaultProjectsDir) : 'Default: app internal storage';
  if (els.projectsSaveDir) {
    els.projectsSaveDir.value = cfg.projectsSaveDir || '';
    els.projectsSaveDir.placeholder = savePlaceholder;
  }
  if (els.projectsSaveDirQuick) {
    els.projectsSaveDirQuick.value = cfg.projectsSaveDir || '';
    els.projectsSaveDirQuick.placeholder = savePlaceholder;
  }

  // Options
  els.deviceName.value = cfg.deviceName || '';
  els.syncChats.checked = !!cfg.syncChats;
  els.skipLogs.checked = !!cfg.skipSystemLogs;
  els.syncFiles.checked = !!cfg.syncFiles;
  els.includeDefProj.checked = !!cfg.includeDefaultProjects;
  els.syncRegistry.checked = cfg.syncProjectRegistry !== false;
  els.propagateDeletes.checked = !!cfg.propagateDeletes;
  if (els.chatConflictMode) els.chatConflictMode.value = cfg.chatConflictMode || 'ask';
  els.conflictPolicy.value = cfg.conflictPolicy || 'newest';
  els.maxFileSize.value = String(cfg.maxFileSizeMb || 25);
  if (els.chatMaxAge) els.chatMaxAge.value = String(cfg.chatMaxAgeDays || 0);
  if (els.skipLegacyPb) els.skipLegacyPb.checked = !!cfg.skipLegacyPbChats;
  state.excludedChatIds = Array.isArray(cfg.excludedChatIds) ? cfg.excludedChatIds.slice() : [];
  els.autoSync.checked = !!cfg.autoSyncEnabled;
  els.autoInterval.value = String(cfg.autoSyncIntervalMinutes || 15);
  if (els.watchSync) els.watchSync.checked = !!cfg.watchSyncEnabled;
  if (els.watchDebounce) els.watchDebounce.value = String(cfg.watchDebounceSeconds || 15);
  if (els.wifiOnlyProjects) els.wifiOnlyProjects.checked = !!cfg.wifiOnlyProjects;
  if (els.notifyPull) els.notifyPull.checked = cfg.notifyOnPull !== false;
  if (els.autoRefresh) els.autoRefresh.checked = cfg.autoRefreshChats !== false;
  if (els.lanEnabled) els.lanEnabled.checked = !!cfg.lanSyncEnabled;
  if (els.lanSyncProjects) els.lanSyncProjects.checked = cfg.lanSyncProjects !== false;
  if (els.lanUrl) els.lanUrl.value = cfg.lanPeerUrl || '';
  if (els.lanSecret) {
    els.lanSecret.value = '';
    els.lanSecret.placeholder = cfg.hasLanSyncSecret ? ('Saved: ' + (cfg.lanSyncSecretMasked || '••••') + ' (blank to keep)') : 'Paste secret from PC Sync Settings';
  }
  if (els.lanFallback) els.lanFallback.checked = cfg.lanFallbackToCloud !== false;

  if (status && Array.isArray(status.logs)) {
    state.logLines = status.logs.slice();
  }
  renderParentDirs();
  renderMappings();
  renderLogs();
  updateFabState();
}

function collectConfigFromForm() {
  readInlineMappingEdits();
  var saveDirVal = els.projectsSaveDir ? els.projectsSaveDir.value.trim() : '';
  var payload = {
    provider: state.activeTab,
    deviceName: els.deviceName.value.trim(),
    syncChats: els.syncChats.checked,
    skipSystemLogs: els.skipLogs.checked,
    syncFiles: els.syncFiles.checked,
    includeDefaultProjects: els.includeDefProj.checked,
    syncProjectRegistry: els.syncRegistry.checked,
    propagateDeletes: els.propagateDeletes.checked,
    chatConflictMode: els.chatConflictMode ? els.chatConflictMode.value : 'ask',
    conflictPolicy: els.conflictPolicy.value,
    maxFileSizeMb: parseInt(els.maxFileSize.value, 10) || 25,
    chatMaxAgeDays: els.chatMaxAge ? (parseInt(els.chatMaxAge.value, 10) || 0) : 0,
    skipLegacyPbChats: els.skipLegacyPb ? els.skipLegacyPb.checked : false,
    excludedChatIds: state.excludedChatIds.slice(),
    autoSyncEnabled: els.autoSync.checked,
    autoSyncIntervalMinutes: parseInt(els.autoInterval.value, 10) || 15,
    watchSyncEnabled: els.watchSync ? els.watchSync.checked : false,
    watchDebounceSeconds: els.watchDebounce ? (parseInt(els.watchDebounce.value, 10) || 15) : 15,
    wifiOnlyProjects: els.wifiOnlyProjects ? els.wifiOnlyProjects.checked : false,
    notifyOnPull: els.notifyPull ? els.notifyPull.checked : true,
    autoRefreshChats: els.autoRefresh ? els.autoRefresh.checked : true,
    lanSyncEnabled: els.lanEnabled ? els.lanEnabled.checked : false,
    lanSyncProjects: els.lanSyncProjects ? els.lanSyncProjects.checked : true,
    lanPeerUrl: els.lanUrl ? els.lanUrl.value.trim() : '',
    lanFallbackToCloud: els.lanFallback ? els.lanFallback.checked : true,
    githubRepo: els.ghRepo.value.trim(),
    githubBranch: els.ghBranch.value.trim() || 'main',
    githubBasePath: els.ghBasePath.value.trim(),
    gdriveFolderName: els.gdFolder.value.trim() || 'AntigravitySync',
    gdriveClientId: els.gdClientId.value.trim(),
    fileSyncDir: els.fileSyncDir.value.trim(),
    projectsSaveDir: saveDirVal,
    projectParentDirs: state.parentDirs,
    projectMappings: state.mappings
  };
  if (els.ghToken.value.trim()) payload.githubToken = els.ghToken.value.trim();
  if (els.gdClientSecret.value.trim()) payload.gdriveClientSecret = els.gdClientSecret.value.trim();
  if (els.gdRefreshToken.value.trim()) payload.gdriveRefreshToken = els.gdRefreshToken.value.trim();
  if (els.lanSecret && els.lanSecret.value.trim()) payload.lanSyncSecret = els.lanSecret.value.trim();
  return payload;
}

function saveFormConfig(silent) {
  var res = SyncApi.saveConfig(collectConfigFromForm());
  if (res && res.ok) {
    if (res.config) populateForm(res.config, SyncApi.getStatus());
    if (!silent) setBanner('ok', 'Sync settings saved.');
    return true;
  }
  setBanner('err', esc((res && res.error) || 'Failed saving sync settings'));
  return false;
}

function refreshFromNative() {
  var cfgRes = SyncApi.getConfig();
  var stRes = SyncApi.getStatus();
  if (cfgRes && cfgRes.ok && cfgRes.config) {
    populateForm(cfgRes.config, stRes && stRes.ok ? stRes : null);
    setBusy(stRes && stRes.running);
    if (stRes && stRes.ok && !stRes.running) {
      reconcileIdleBanner(stRes);
    }
    if (stRes && stRes.pendingConflict) {
      openConflictModal(stRes.pendingConflict);
    }
  }
  refreshHealthAndBackups();
}

function refreshHealthAndBackups() {
  var h = SyncApi.getHealth();
  var b = SyncApi.listBackups();
  if (h && h.ok) state.health = h;
  if (b && b.ok) state.backups = b;
  renderHealth();
  renderBackups();
}

function renderHealth() {
  if (!state.health || !state.health.summary) return;
  var s = state.health.summary;
  if (els.hlStatChats) els.hlStatChats.textContent = (s.chatCount || 0) + ' (' + (s.dbChatCount || 0) + ' db)';
  if (els.hlStatSize) els.hlStatSize.textContent = fmtBytes(s.totalChatBytes || 0);
  if (els.hlStatDeltas) els.hlStatDeltas.textContent = s.totalDeltaCount ? (s.totalDeltaCount + ' (' + fmtBytes(s.totalDeltaBytes) + ')') : '0 (Clean)';
  if (els.hlStatBackups) els.hlStatBackups.textContent = (s.backupCount || 0) + ' (' + fmtBytes(s.backupBytes || 0) + ')';
  if (els.hlHeadline) {
    var needsCompact = (s.totalDeltaCount >= 5 || s.totalDeltaBytes >= 4 * 1024 * 1024);
    if (needsCompact) {
      els.hlHeadline.textContent = s.totalDeltaCount + ' delta packet(s) (' + fmtBytes(s.totalDeltaBytes) + ') — compaction recommended';
    } else if (s.totalDeltaCount > 0) {
      els.hlHeadline.textContent = 'Healthy — ' + (s.chatCount || 0) + ' chats (' + s.totalDeltaCount + ' small delta, no compaction needed)';
    } else {
      els.hlHeadline.textContent = 'Healthy — ' + (s.chatCount || 0) + ' chats tracked';
    }
  }
  if (els.badgeHealth) {
    var cnt = (s.totalDeltaCount || 0) + (s.backupCount || 0);
    els.badgeHealth.textContent = String(cnt);
    els.badgeHealth.classList.toggle('hidden', cnt === 0);
  }
  if (!els.hlChatList) return;
  var q = (state.chatHealthSearch || '').trim().toLowerCase();
  var chats = (state.health.chats || []).filter(function (c) {
    return !q || String(c.title || '').toLowerCase().indexOf(q) !== -1 || String(c.convId || '').toLowerCase().indexOf(q) !== -1;
  });
  if (!chats.length) {
    els.hlChatList.innerHTML = '<div style="font-size:12px;color:var(--ags-dim);padding:8px">No chats match this filter.</div>';
    return;
  }
  els.hlChatList.innerHTML = chats.map(function (c) {
    var isExcl = state.excludedChatIds.indexOf(c.convId) !== -1;
    var pills = '<span class="ags-pill ' + (c.format === 'db' ? 'info' : '') + '">' + esc((c.format || 'db').toUpperCase()) + '</span>'
      + '<span>' + esc(fmtBytes(c.size)) + '</span>'
      + (c.stepCount ? ('<span>' + c.stepCount + ' steps</span>') : '')
      + (c.deltaCount ? ('<span class="ags-pill warn">' + c.deltaCount + ' delta</span>') : '')
      + (c.oversized ? '<span class="ags-pill err">Oversized</span>' : '')
      + (isExcl ? '<span class="ags-pill warn">Excluded</span>' : '');
    return '<div class="ags-item-row' + (isExcl ? ' muted' : '') + '">'
      + '<div class="ags-item-main">'
      + '  <div class="ags-item-title">' + esc(c.title || c.convId) + '</div>'
      + '  <div class="ags-item-sub">' + pills + '</div>'
      + '</div>'
      + '<div class="ags-item-acts">'
      + (c.deltaCount > 0 ? ('<button type="button" class="ags-btn ags-btn-sm ags-btn-tonal" data-ags-compact="' + esc(c.convId) + '">Compact</button>') : '')
      + '  <button type="button" class="ags-btn ags-btn-sm ' + (isExcl ? 'ags-btn-primary' : '') + '" data-ags-excl="' + esc(c.convId) + '">' + (isExcl ? 'Include' : 'Exclude') + '</button>'
      + '</div>'
      + '</div>';
  }).join('');
}

function renderBackups() {
  if (!els.bkList) return;
  if (!state.backups || !Array.isArray(state.backups.items)) {
    els.bkList.innerHTML = '<div style="font-size:12px;color:var(--ags-dim);padding:8px">No conflict backups or trashed files yet.</div>';
    return;
  }
  var items = state.backups.items.filter(function (it) {
    return state.backupFilter === 'all' || it.kind === state.backupFilter;
  });
  if (els.bkSub) {
    els.bkSub.textContent = state.backups.totalCount
      ? (state.backups.totalCount + ' backup(s) (' + fmtBytes(state.backups.totalBytes) + ') saved locally.')
      : 'No local backups right now.';
  }
  if (!items.length) {
    els.bkList.innerHTML = '<div style="font-size:12px;color:var(--ags-dim);padding:8px">No backups match this filter.</div>';
    return;
  }
  els.bkList.innerHTML = items.map(function (it) {
    var badge = it.kind === 'conflict' ? '<span class="ags-pill warn">Conflict</span>' : '<span class="ags-pill">Trash</span>';
    return '<div class="ags-item-row">'
      + '<div class="ags-item-main">'
      + '  <div class="ags-item-title">' + esc(it.title || it.key) + '</div>'
      + '  <div class="ags-item-sub">' + badge + '<span>' + esc(fmtBytes(it.size)) + '</span><span>' + esc(fmtTime(it.mtimeMs)) + '</span></div>'
      + '</div>'
      + '<div class="ags-item-acts">'
      + '  <button type="button" class="ags-btn ags-btn-sm ags-btn-primary" data-ags-restore="' + esc(it.id) + '">Restore</button>'
      + '  <button type="button" class="ags-btn ags-btn-sm ags-btn-ghost" data-ags-del-bk="' + esc(it.id) + '">×</button>'
      + '</div>'
      + '</div>';
  }).join('');
}

function fmtShortTime(ms) {
  if (!ms) return '';
  try {
    return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch (e) {
    return '';
  }
}

function renderConflictMessages(listEl, messages, side) {
  if (!listEl) return;
  if (!messages || !messages.length) {
    listEl.innerHTML = '<div style="font-size:11.5px;color:var(--ags-dim);padding:6px">No new diverging messages on this side.</div>';
    return;
  }
  listEl.innerHTML = messages.map(function (m, idx) {
    var roleLabel = m.role === 'user' ? 'You' : (m.role === 'tool' ? 'Tool' : 'Assistant');
    var roleCls = m.role === 'user' ? 'ags-pill info' : (m.role === 'tool' ? 'ags-pill' : 'ags-pill ok');
    var t = fmtShortTime(m.timestampMs);
    var stepBadge = m.stepCount > 1 ? ('<span>' + m.stepCount + ' steps</span>') : '';
    return '<label class="ags-cf-msg" data-ags-cf-card="' + side + '-' + idx + '">'
      + '<input type="checkbox" checked data-ags-cf-side="' + side + '" data-ags-cf-idx="' + idx + '">'
      + '<div class="ags-cf-msg-body">'
      + '  <div class="ags-cf-msg-meta">'
      + '    <span class="' + roleCls + '">' + roleLabel + '</span>'
      + (t ? ('<span>' + esc(t) + '</span>') : '')
      + stepBadge
      + '  </div>'
      + '  <div class="ags-cf-msg-text">' + esc(m.text || '(Message)') + '</div>'
      + '</div>'
      + '</label>';
  }).join('');
}

function setConflictSideChecked(side, checked) {
  var listEl = side === 'local' ? els.cfLocalList : els.cfRemoteList;
  if (!listEl) return;
  var cbs = listEl.querySelectorAll('input[type="checkbox"]');
  for (var i = 0; i < cbs.length; i++) {
    cbs[i].checked = !!checked;
    var card = cbs[i].closest ? cbs[i].closest('.ags-cf-msg') : cbs[i].parentElement;
    if (card) card.classList.toggle('unchecked', !checked);
  }
}

function updateConflictApplyButton() {
  if (!state.conflictData || !els.cfApply) return;
  var lSide = state.conflictData.localSide || 'Android';
  var rSide = state.conflictData.remoteSide || 'PC';
  var primarySide = state.conflictData.primarySide || 'PC';
  var lTag = lSide === primarySide ? (lSide + ' (Main)') : lSide;
  var rTag = rSide === primarySide ? (rSide + ' (Main)') : rSide;
  if (state.conflictMode === 'merge_both') {
    els.cfApply.textContent = 'Apply: Merge Both (' + lSide + ' + ' + rSide + ')';
  } else if (state.conflictMode === 'keep_local') {
    els.cfApply.textContent = 'Apply: Keep ' + lTag;
  } else if (state.conflictMode === 'keep_remote') {
    els.cfApply.textContent = 'Apply: Keep ' + rTag;
  } else {
    var lCount = els.cfLocalList ? els.cfLocalList.querySelectorAll('input[type="checkbox"]:checked').length : 0;
    var rCount = els.cfRemoteList ? els.cfRemoteList.querySelectorAll('input[type="checkbox"]:checked').length : 0;
    els.cfApply.textContent = 'Apply Selected (' + lCount + ' ' + lSide + ' + ' + rCount + ' ' + rSide + ')';
  }
  if (els.conflictBackdrop) {
    var presets = els.conflictBackdrop.querySelectorAll('[data-ags-cf-mode]');
    for (var i = 0; i < presets.length; i++) {
      presets[i].classList.toggle('active', presets[i].getAttribute('data-ags-cf-mode') === state.conflictMode);
    }
  }
  if (els.cfApplyAllWrap && els.cfApplyAll) {
    var isCustom = state.conflictMode === 'custom_messages';
    els.cfApplyAllWrap.classList.toggle('disabled', isCustom);
    if (isCustom) els.cfApplyAll.checked = false;
  }
}

function selectConflictMode(mode) {
  if (!state.conflictData) return;
  if (mode === 'merge_both' && state.conflictData.canMergeBoth === false) return;
  if (mode === 'custom_messages' && state.conflictData.canPickMessages === false) return;
  state.conflictMode = mode;
  if (mode === 'merge_both') {
    setConflictSideChecked('local', true);
    setConflictSideChecked('remote', true);
  } else if (mode === 'keep_local') {
    setConflictSideChecked('local', true);
    setConflictSideChecked('remote', false);
  } else if (mode === 'keep_remote') {
    setConflictSideChecked('local', false);
    setConflictSideChecked('remote', true);
  }
  updateConflictApplyButton();
}

function openConflictModal(data) {
  if (!data) return;
  ensureSyncDom();
  if (state.conflictData && state.conflictData.conflictId && state.conflictData.conflictId === data.conflictId
      && els.conflictBackdrop && els.conflictBackdrop.classList.contains('open')) {
    return;
  }
  applyTheme(state.themeChoice);
  state.conflictData = data;
  var lSide = data.localSide || 'Android';
  var rSide = data.remoteSide || 'PC';
  var primarySide = data.primarySide || 'PC';
  var lIcon = lSide === 'Android' ? '📱' : '💻';
  var rIcon = rSide === 'Android' ? '📱' : '💻';
  var lMainBadge = lSide === primarySide ? ' (Main)' : '';
  var rMainBadge = rSide === primarySide ? ' (Main)' : '';
  var canMergeBoth = data.canMergeBoth !== false;
  var canPickMessages = data.canPickMessages !== false;
  var diffType = data.diffType || 'diverged';

  if (els.cfTitle) els.cfTitle.textContent = 'Chat Conflict: ' + (data.title || data.conversationId || data.key || 'Chat');
  if (els.cfSubtitle) {
    if (diffType === 'legacy_pb') {
      els.cfSubtitle.textContent = 'Legacy chat differs between ' + lSide + ' and ' + rSide + '. ' + primarySide + ' is Main; the other copy is backed up.';
    } else if (diffType === 'remote_behind') {
      els.cfSubtitle.textContent = rSide + ' has fewer steps (' + (data.remoteSteps || 0) + ' vs ' + (data.localSteps || 0) + ') than ' + lSide + '. Confirm which version to keep.';
    } else if (diffType === 'remote_different') {
      els.cfSubtitle.textContent = 'Chat database differs between ' + lSide + ' and ' + rSide + '. Choose which side to keep (other copy backed up).';
    } else {
      els.cfSubtitle.textContent = 'Both ' + lSide + ' (' + (data.localDeviceName || lSide) + ') and '
        + rSide + ' (' + (data.remoteDeviceName || rSide) + ') added different messages after step '
        + (data.commonPrefix || 0) + '. Choose which version or messages to keep.';
    }
  }
  if (els.cfLblLocal) els.cfLblLocal.textContent = lIcon + ' Keep ' + lSide + ' Version' + lMainBadge;
  if (els.cfLblRemote) els.cfLblRemote.textContent = rIcon + ' Keep ' + rSide + ' Version' + rMainBadge;
  if (diffType === 'legacy_pb') {
    if (els.cfSubLocal) els.cfSubLocal.textContent = fmtBytes(data.localSize || 0) + ' • ' + fmtTime(data.localMtimeMs);
    if (els.cfSubRemote) els.cfSubRemote.textContent = fmtBytes(data.remoteSize || 0) + ' • ' + fmtTime(data.remoteMtimeMs);
  } else {
    if (els.cfSubLocal) els.cfSubLocal.textContent = (data.localSteps || 0) + ' total steps (+' + (data.localAddedSteps || 0) + ' new)';
    if (els.cfSubRemote) els.cfSubRemote.textContent = (data.remoteSteps || 0) + ' total steps (+' + (data.remoteAddedSteps || 0) + ' new)';
  }

  if (els.cfPresetMerge) els.cfPresetMerge.style.display = canMergeBoth ? '' : 'none';
  if (els.cfPresetCustom) els.cfPresetCustom.style.display = canPickMessages ? '' : 'none';
  if (els.cfCols) els.cfCols.style.display = canPickMessages ? '' : 'none';

  if (els.cfSummary) {
    if (!canPickMessages) {
      els.cfSummary.style.display = 'grid';
      els.cfSummary.innerHTML = ''
        + '<div class="ags-cf-summary-card">'
        + '  <strong>' + lIcon + ' ' + esc(lSide + lMainBadge) + ' — ' + esc(data.localDeviceName || lSide) + '</strong>'
        + '  <div>' + (diffType === 'legacy_pb' ? ('Size: ' + esc(fmtBytes(data.localSize || 0))) : ('Steps: ' + esc(data.localSteps || 0))) + '</div>'
        + '  <div style="color:var(--ags-dim)">Modified: ' + esc(fmtTime(data.localMtimeMs)) + '</div>'
        + '</div>'
        + '<div class="ags-cf-summary-card">'
        + '  <strong>' + rIcon + ' ' + esc(rSide + rMainBadge) + ' — ' + esc(data.remoteDeviceName || rSide) + '</strong>'
        + '  <div>' + (diffType === 'legacy_pb' ? ('Size: ' + esc(fmtBytes(data.remoteSize || 0))) : ('Steps: ' + esc(data.remoteSteps || 0))) + '</div>'
        + '  <div style="color:var(--ags-dim)">Modified: ' + esc(fmtTime(data.remoteMtimeMs)) + '</div>'
        + '</div>';
    } else {
      els.cfSummary.style.display = 'none';
      els.cfSummary.innerHTML = '';
    }
  }

  if (canPickMessages) {
    var lMsgs = Array.isArray(data.localMessages) ? data.localMessages : [];
    var rMsgs = Array.isArray(data.remoteMessages) ? data.remoteMessages : [];
    if (els.cfColLocalTitle) els.cfColLocalTitle.textContent = lIcon + ' ' + lSide + lMainBadge + ' • ' + lMsgs.length + ' msg(s)';
    if (els.cfColRemoteTitle) els.cfColRemoteTitle.textContent = rIcon + ' ' + rSide + rMainBadge + ' • ' + rMsgs.length + ' msg(s)';
    renderConflictMessages(els.cfLocalList, lMsgs, 'local');
    renderConflictMessages(els.cfRemoteList, rMsgs, 'remote');
  }

  if (els.cfApplyAll) els.cfApplyAll.checked = false;
  var initialMode = data.defaultChoice || (canMergeBoth ? 'merge_both' : 'keep_remote');
  selectConflictMode(initialMode);
  if (els.cfApply) els.cfApply.disabled = false;
  if (els.cfSkip) els.cfSkip.disabled = false;
  if (els.conflictBackdrop) els.conflictBackdrop.classList.add('open');
}

function closeConflictModal() {
  if (els.conflictBackdrop) els.conflictBackdrop.classList.remove('open');
  state.conflictData = null;
}

function submitConflictDecision(forcedChoice) {
  if (!state.conflictData) return;
  var choice = forcedChoice || state.conflictMode;
  var applyToAll = !!(els.cfApplyAll && els.cfApplyAll.checked && choice !== 'custom_messages');
  var selectedLocalStepIdxs = [];
  var selectedRemoteStepIdxs = [];
  if (choice === 'custom_messages') {
    var lMsgs = Array.isArray(state.conflictData.localMessages) ? state.conflictData.localMessages : [];
    var rMsgs = Array.isArray(state.conflictData.remoteMessages) ? state.conflictData.remoteMessages : [];
    if (els.cfLocalList) {
      var lCbs = els.cfLocalList.querySelectorAll('input[type="checkbox"]:checked');
      for (var i = 0; i < lCbs.length; i++) {
        var lm = lMsgs[parseInt(lCbs[i].getAttribute('data-ags-cf-idx'), 10)];
        if (lm && Array.isArray(lm.stepIdxs)) {
          for (var li = 0; li < lm.stepIdxs.length; li++) selectedLocalStepIdxs.push(lm.stepIdxs[li]);
        }
      }
    }
    if (els.cfRemoteList) {
      var rCbs = els.cfRemoteList.querySelectorAll('input[type="checkbox"]:checked');
      for (var j = 0; j < rCbs.length; j++) {
        var rm = rMsgs[parseInt(rCbs[j].getAttribute('data-ags-cf-idx'), 10)];
        if (rm && Array.isArray(rm.stepIdxs)) {
          for (var ri = 0; ri < rm.stepIdxs.length; ri++) selectedRemoteStepIdxs.push(rm.stepIdxs[ri]);
        }
      }
    }
  }
  if (els.cfApply) els.cfApply.disabled = true;
  if (els.cfSkip) els.cfSkip.disabled = true;
  var cid = state.conflictData.conflictId;
  closeConflictModal();
  SyncApi.resolveConflict({
    conflictId: cid,
    choice: choice,
    applyToAll: applyToAll,
    selectedLocalStepIdxs: selectedLocalStepIdxs,
    selectedRemoteStepIdxs: selectedRemoteStepIdxs
  });
}

function openSyncModal() {
  ensureSyncDom();
  applyTheme(state.themeChoice);
  state.open = true;
  els.backdrop.classList.add('open');
  if (els.banner) els.banner.classList.add('modal-open');
  refreshFromNative();
  if (state.busy && !state.toastDismissed && state.lastProgress) {
    setBanner('info', esc(state.lastProgress.phaseText), state.lastProgress.barPct, state.lastProgress.file);
  }
}

function closeSyncModal() {
  if (!els.backdrop) return;
  closeSettingsModal();
  state.open = false;
  els.backdrop.classList.remove('open');
  if (els.banner) {
    els.banner.classList.remove('modal-open', 'show');
  }
}

function openSettingsModal() {
  if (!els.settingsBackdrop) return;
  applyTheme(state.themeChoice);
  state.settingsOpen = true;
  els.settingsBackdrop.classList.add('open');
}

function closeSettingsModal() {
  if (!els.settingsBackdrop) return;
  state.settingsOpen = false;
  els.settingsBackdrop.classList.remove('open');
}

function handleNativeEvent(ev) {
  if (!ev || !ev.type) return;
  var d = ev.data || {};
  if (ev.type === 'progress') {
    if (d.running === false) {
      state.fabPct = null;
      state.fabDir = '';
      state.lastProgress = null;
      setBusy(false);
      return;
    }
    var wasBusy = state.busy;
    if (!wasBusy) {
      state.toastDismissed = false;
    }
    var filePct = (d.file && typeof d.file.pct === 'number' && (d.file.total > 0 || d.file.pct > 0))
      ? Math.max(0, Math.min(100, Math.round(Number(d.file.pct))))
      : null;
    var stepPct = d.total > 0 ? Math.max(0, Math.min(100, Math.round((d.current / d.total) * 100))) : null;
    state.fabPct = (filePct !== null) ? filePct : stepPct;
    if (d.file && d.file.direction) {
      state.fabDir = d.file.direction === 'pull' ? 'pull' : 'upload';
    } else if (d.direction === 'pull_new' || d.direction === 'pull' || /pull/i.test(d.phase || '')) {
      state.fabDir = 'pull';
    } else if (d.direction === 'push' || /upload|push/i.test(d.phase || '')) {
      state.fabDir = 'upload';
    }
    setBusy(true);
    var phaseText = (d.phase || 'Syncing...') + (d.total > 0 ? (' (' + d.current + '/' + d.total + ')') : '');
    var barPct = (stepPct !== null) ? stepPct : ((filePct !== null) ? filePct : 15);
    state.lastProgress = { phaseText: phaseText, barPct: barPct, file: d.file || null };
    updateTransfersProgress(phaseText, barPct, d.file || null);
    if (state.open && !state.toastDismissed) {
      setBanner('info', esc(phaseText), barPct, d.file || null);
    }
    return;
  }
  if (ev.type === 'log' && d.line) {
    state.logLines.push(d.line);
    if (state.logLines.length > 250) state.logLines.shift();
    renderLogs();
    return;
  }
  if (ev.type === 'conflict_prompt') {
    openConflictModal(d);
    return;
  }
  if (ev.type === 'conflict_resolved') {
    closeConflictModal();
    return;
  }
  if (ev.type === 'dir_picked') {
    if (!d.path) return;
    if (d.purpose === 'syncDir') {
      els.fileSyncDir.value = d.path;
      saveFormConfig(true);
      setBanner('ok', 'Selected sync folder: ' + esc(d.path));
    } else if (d.purpose === 'projectsSaveDir') {
      if (els.projectsSaveDir) els.projectsSaveDir.value = d.path;
      if (els.projectsSaveDirQuick) els.projectsSaveDirQuick.value = d.path;
      saveFormConfig(true);
      setBanner('ok', 'Projects save folder set to: ' + esc(d.path) + '. Tap Sync All to pull projects there.');
    } else if (d.purpose && d.purpose.indexOf('projectEdit:') === 0) {
      var editIdx = parseInt(d.purpose.slice('projectEdit:'.length), 10);
      if (!isNaN(editIdx) && state.mappings[editIdx]) {
        state.mappings[editIdx].localPath = d.path;
        renderMappings();
        saveFormConfig(true);
        setBanner('ok', 'Updated folder for "' + esc(state.mappings[editIdx].name) + '" → ' + esc(d.path));
      }
    } else if (d.purpose === 'parentDir') {
      if (state.parentDirs.indexOf(d.path) === -1) {
        state.parentDirs.push(d.path);
        renderParentDirs();
        saveFormConfig(true);
      }
      setBanner('ok', 'Added parent folder: ' + esc(d.path) + '. Tap Discover to scan projects.');
    } else {
      var parts = d.path.replace(/\\/g, '/').split('/').filter(Boolean);
      var guessed = parts.length ? parts[parts.length - 1] : 'project';
      var name = window.prompt('Project name (match laptop name):', guessed);
      if (name && name.trim()) {
        var repo = window.prompt('Dedicated GitHub repo for "' + name.trim() + '" (owner/repo, or blank):', '');
        state.mappings = state.mappings.filter(function (m) { return m.name !== name.trim(); });
        state.mappings.push({
          name: name.trim(),
          localPath: d.path,
          enabled: true,
          githubRepo: (repo || '').trim(),
          githubBranch: 'main',
          githubBasePath: '',
          syncDirection: 'bidirectional'
        });
        renderMappings();
        saveFormConfig(true);
        setBanner('ok', 'Added project "' + esc(name.trim()) + '" → ' + esc(d.path));
      }
    }
    return;
  }

  state.fabPct = null;
  state.fabDir = '';
  state.lastProgress = null;
  setBusy(false);
  var latestStatus = SyncApi.getStatus();
  if (latestStatus && latestStatus.ok) {
    state.status = latestStatus;
    if (Array.isArray(latestStatus.logs)) state.logLines = latestStatus.logs.slice();
    renderLogs();
    updateFabState();
  }
  if (d.config) {
    populateForm(d.config, latestStatus);
  } else if (state.config) {
    populateForm(state.config, latestStatus);
  }

  if (ev.type === 'test_result' || ev.type === 'gdrive_auth_result' || ev.type === 'discover_result' || ev.type === 'compact_result') {
    if (!state.toastDismissed) setBanner(d.ok ? 'ok' : 'err', esc(d.message || d.error || 'Done'));
    state.bannerAllowed = false;
    state.toastDismissed = false;
    if (ev.type === 'compact_result') refreshHealthAndBackups();
  } else if (ev.type === 'lan_discover_result') {
    if (!state.toastDismissed) {
      if (d.ok && Array.isArray(d.peers) && d.peers.length > 0) {
        var first = d.peers[0];
        if (els.lanUrl && first.url) els.lanUrl.value = first.url;
        if (els.lanEnabled) els.lanEnabled.checked = true;
        saveFormConfig(true);
        setBanner('ok', 'Found laptop <strong>' + esc(first.deviceName || 'PC') + '</strong> at ' + esc(first.url) + ' — paste the Pairing Secret and tap Test LAN.');
      } else {
        setBanner('err', esc(d.message || d.error || 'No laptop found on Wi-Fi LAN'));
      }
    }
    state.bannerAllowed = false;
    state.toastDismissed = false;
  } else if (ev.type === 'preview_result') {
    if (!state.toastDismissed) {
      if (!d.ok) {
        setBanner('err', esc(d.error || 'Preview failed'));
      } else {
        var lines = ['<strong>' + esc(d.message || 'Preview ready') + '</strong>'];
        if (Array.isArray(d.projectResults) && d.projectResults.length) {
          d.projectResults.forEach(function (pr) { lines.push('• ' + esc(pr.message || pr.name)); });
        }
        setBanner('info', lines.join('<br>'));
      }
    }
    state.bannerAllowed = false;
    state.toastDismissed = false;
  } else if (ev.type === 'sync_complete' || ev.type === 'import_result' || ev.type === 'export_result') {
    refreshHealthAndBackups();
    var canShowBanner = state.open && !state.toastDismissed;
    state.bannerAllowed = false;
    state.toastDismissed = false;
    var autoRef = !!(d.ok && !d.cancelled && d.chatsChanged && state.config && state.config.autoRefreshChats && !state.settingsOpen && !state.conflictData);

    if (canShowBanner) {
      if (d.cancelled) {
        setBanner('info', esc(d.error || 'Cancelled'));
      } else if (!d.ok) {
        setBanner('err', esc(d.message || d.error || 'Sync finished with errors'));
      } else {
        var extra = d.chatsChanged
          ? (autoRef ? ' — <strong>New chats pulled!</strong> Refreshing UI...' : ' — <strong>New chats pulled!</strong> Tap <em>Refresh</em>.')
          : '';
        setBanner('ok', '✓ ' + esc(d.message || 'Sync complete') + extra);
      }
    } else {
      // Sync panel is closed (or toast dismissed): keep notification bar hidden,
      // and briefly flash the compact Sync pill with the result!
      if (d.ok && !d.cancelled) {
        if (Number(d.pulled || 0) > 0 || Number(d.merged || 0) > 0 || d.chatsChanged) {
          flashFab('✓ Pulled', 3500);
        } else if (!d.isAuto && Number(d.pushed || 0) > 0) {
          flashFab('✓ Synced', 3500);
        }
      }
    }
    if (d.ok && !d.cancelled && d.chatsChanged) {
      if (els.softRefreshBtn) els.softRefreshBtn.style.display = 'inline-flex';
      if (els.reloadBtn) els.reloadBtn.style.display = 'inline-flex';
      if (els.toastSoftRefreshBtn) els.toastSoftRefreshBtn.style.display = 'inline-flex';
      if (els.toastReloadBtn) els.toastReloadBtn.style.display = 'inline-flex';
      if (autoRef) {
        window.setTimeout(function () {
          if (!state.settingsOpen && !state.conflictData && !state.busy) {
            closeSyncModal();
            SyncApi.softRefresh();
          }
        }, 1400);
      }
    }
  }
}

function triggerGlobalAction(act) {
  if (!saveFormConfig(true)) return;
  allowBannerForUserAction();
  state.fabPct = null;
  state.fabDir = (act === 'pull') ? 'pull' : ((act === 'push') ? 'upload' : '');
  if (act === 'discover') {
    setBusy(true);
    setBanner('info', 'Scanning project folders & .git remotes...');
    SyncApi.discoverProjects();
  } else if (act === 'test') {
    setBusy(true);
    setBanner('info', 'Testing connection...');
    SyncApi.testConnection();
  } else if (act === 'preview') {
    setBusy(true);
    setBanner('info', 'Computing preview for Chats + all project repos...');
    SyncApi.preview('bidirectional');
  } else if (act === 'sync' || act === 'push' || act === 'pull') {
    setBusy(true);
    setBanner('info', 'Starting ' + act + ' across Chats + all project repos...');
    SyncApi.run(act === 'sync' ? 'bidirectional' : act);
  } else if (act === 'gd-auth') {
    setBanner('info', 'Opening Google Sign-In in browser...');
    SyncApi.startGoogleAuth();
  } else if (act === 'export') {
    setBanner('info', 'Choose where to save .agysync.zip...');
    SyncApi.exportFile();
  } else if (act === 'import') {
    setBanner('info', 'Choose a .agysync.zip file to import...');
    SyncApi.importFile();
  }
}

function ensureSyncDom() {
  if (els.backdrop) return;
  ensureSyncStyles();
  state.themeChoice = loadThemeChoice();

  // Floating Sync Pill FAB (with live transfer progress fill & percentage)
  var fab = document.createElement('button');
  fab.id = 'ag-sync-fab';
  fab.type = 'button';
  fab.title = 'Antigravity Sync (Laptop ↔ Android)';
  fab.innerHTML = '<span class="ags-fab-fill" id="ag-sync-fab-fill"></span><span class="ags-dot"></span><span id="ag-sync-fab-label">Sync</span>';
  fab.addEventListener('click', openSyncModal);
  document.body.appendChild(fab);
  els.fab = fab;
  els.fabFill = fab.querySelector('#ag-sync-fab-fill');
  els.fabLabel = fab.querySelector('#ag-sync-fab-label');

  // Main Material 3 Sync Sheet
  var backdrop = document.createElement('div');
  backdrop.id = 'ag-sync-backdrop';
  backdrop.innerHTML = [
    '<div id="ag-sync-modal" role="dialog" aria-modal="true">',
    '  <div class="ags-topbar">',
    '    <div class="ags-brand">',
    '      <div class="ags-brand-icon" aria-hidden="true">',
    '        <svg class="ags-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><polyline points="17 1 21 5 17 9"></polyline><path d="M3 11V9a4 4 0 0 1 4-4h14"></path><polyline points="7 23 3 19 7 15"></polyline><path d="M21 13v2a4 4 0 0 1-4 4H3"></path></svg>',
    '      </div>',
    '      <div class="ags-title-wrap">',
    '        <div class="ags-title">Antigravity Sync</div>',
    '        <div class="ags-sub" id="ags-sub">Loading...</div>',
    '      </div>',
    '    </div>',
    '    <div class="ags-top-acts">',
    '      <button type="button" class="ags-btn ags-btn-primary ags-btn-sm" data-ags-action="sync">Sync All</button>',
    '      <button type="button" class="ags-icon-btn" id="ags-open-settings" title="Settings" aria-label="Settings">',
    '        <svg class="ags-ico-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"></circle><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"></path></svg>',
    '      </button>',
    '      <button type="button" class="ags-icon-btn" id="ags-close" aria-label="Close">×</button>',
    '    </div>',
    '  </div>',

    '  <div class="ags-body">',
    '    <!-- PROJECTS TAB -->',
    '    <div class="ags-pane active" id="ags-pane-projects">',
    '      <div class="ags-search" id="ags-search-box">',
    '        <svg class="ags-ico-sm" style="color:var(--ags-dim)" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"></circle><line x1="21" y1="21" x2="16.6" y2="16.6"></line></svg>',
    '        <input id="ags-search" type="text" placeholder="Search projects or repos..." autocomplete="off">',
    '        <button type="button" class="ags-search-clear" id="ags-search-clear" aria-label="Clear">×</button>',
    '      </div>',

    '      <div class="ags-chips">',
    '        <button type="button" class="ags-chip selected" data-pfilter="all">All <span id="ags-fc-all">0</span></button>',
    '        <button type="button" class="ags-chip" data-pfilter="ok">Synced <span id="ags-fc-ok">0</span></button>',
    '        <button type="button" class="ags-chip" data-pfilter="err">Errors <span id="ags-fc-err">0</span></button>',
    '        <button type="button" class="ags-chip ags-chip-assist" data-ags-action="discover">Discover</button>',
    '        <button type="button" class="ags-chip ags-chip-assist" id="ags-add-parent">+ Parent</button>',
    '        <button type="button" class="ags-chip ags-chip-assist" id="ags-add-map">+ Project</button>',
    '        <button type="button" class="ags-btn ags-btn-sm ags-btn-ok" id="ags-soft-refresh" style="display:none">↻ Refresh UI</button>',
    '        <button type="button" class="ags-btn ags-btn-sm" id="ags-reload-core" style="display:none">↻ Reload Core</button>',
    '      </div>',

    '      <!-- Collapsible Status & Android Save Folder Card -->',
    '      <div class="ags-card ags-card-tonal ags-status-card" id="ags-status-card">',
    '        <div class="ags-status-head" id="ags-status-toggle">',
    '          <div class="ags-status-main">',
    '            <span class="ags-status-dot" id="ags-status-dot"></span>',
    '            <div style="min-width:0">',
    '              <div class="ags-status-title" id="ags-status-title">Chats &amp; Storage Ready</div>',
    '              <div class="ags-status-sub" id="ags-status-sub">Tap to change Android Save Folder &amp; Parent Folders</div>',
    '            </div>',
    '          </div>',
    '          <svg class="ags-ico ags-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><polyline points="6 9 12 15 18 9"></polyline></svg>',
    '        </div>',
    '        <div class="ags-status-body">',
    '          <div class="ags-field">',
    '            <label>Projects Save Folder on Android</label>',
    '            <div class="ags-input-row">',
    '              <input class="ags-input" id="ags-projects-save-quick" placeholder="Default: app internal storage" autocomplete="off">',
    '              <button type="button" class="ags-btn ags-btn-sm ags-btn-tonal" id="ags-pick-save-quick">Browse…</button>',
    '              <button type="button" class="ags-btn ags-btn-sm" id="ags-reset-save-quick">Reset</button>',
    '            </div>',
    '          </div>',
    '          <div class="ags-section">Parent Folders</div>',
    '          <div id="ags-parent-list" style="display:flex;flex-direction:column;gap:6px"></div>',
    '        </div>',
    '      </div>',

    '      <div class="ags-proj-list" id="ags-map-list"></div>',
    '    </div>',

    '    <!-- TRANSFERS & LOGS TAB -->',
    '    <div class="ags-pane" id="ags-pane-transfers">',
    '      <div class="ags-card ags-card-tonal">',
    '        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">',
    '          <div style="min-width:0">',
    '            <div class="ags-section">Sync Engine</div>',
    '            <div style="font-size:14px;font-weight:700" id="ags-tx-phase">Idle — Ready to sync</div>',
    '            <div style="font-size:11.5px;color:var(--ags-dim)" id="ags-tx-summary">Tap Sync All or choose an action below.</div>',
    '          </div>',
    '          <button type="button" class="ags-btn ags-btn-sm ags-btn-tonal" id="ags-reload-always">↻ Reload Core</button>',
    '        </div>',
    '        <div class="ags-progress" id="ags-tx-prog" style="display:none"><div id="ags-tx-fill"></div></div>',
    '        <div class="ags-file-prog" id="ags-tx-file">',
    '          <div class="ags-file-row"><span class="ags-file-name" id="ags-tx-file-name"></span><span class="ags-file-stat" id="ags-tx-file-stat"></span></div>',
    '          <div class="ags-progress ok"><div id="ags-tx-file-fill"></div></div>',
    '        </div>',
    '        <div class="ags-chips">',
    '          <button type="button" class="ags-chip ags-chip-assist" data-ags-action="preview">Preview All</button>',
    '          <button type="button" class="ags-chip ags-chip-assist" data-ags-action="push">↑ Push All</button>',
    '          <button type="button" class="ags-chip ags-chip-assist" data-ags-action="pull">↓ Pull All</button>',
    '          <button type="button" class="ags-chip ags-chip-assist" data-ags-action="export">⬇ Export .zip</button>',
    '          <button type="button" class="ags-chip ags-chip-assist" data-ags-action="import">⬆ Import .zip</button>',
    '        </div>',
    '      </div>',

    '      <div class="ags-chips">',
    '        <button type="button" class="ags-chip selected" data-tfilter="all">All</button>',
    '        <button type="button" class="ags-chip" data-tfilter="upload">Uploads</button>',
    '        <button type="button" class="ags-chip" data-tfilter="pull">Pulls</button>',
    '        <button type="button" class="ags-chip" data-tfilter="merge">Merged</button>',
    '        <button type="button" class="ags-chip" data-tfilter="err">Errors</button>',
    '        <button type="button" class="ags-chip" id="ags-toggle-raw">Raw Log</button>',
    '      </div>',

    '      <div class="ags-log" id="ags-log"></div>',
    '      <div class="ags-tx-list" id="ags-tx-list"></div>',
    '    </div>',

    '    <!-- HEALTH, SELECTIVE CHATS & BACKUPS TAB -->',
    '    <div class="ags-pane" id="ags-pane-health">',
    '      <div class="ags-card ags-card-tonal">',
    '        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">',
    '          <div style="min-width:0">',
    '            <div class="ags-section">Storage &amp; Repo Health</div>',
    '            <div style="font-size:13.5px;font-weight:700" id="ags-hl-headline">Checking chats &amp; deltas...</div>',
    '          </div>',
    '          <div style="display:flex;gap:6px;flex-wrap:wrap">',
    '            <button type="button" class="ags-btn ags-btn-sm" id="ags-hl-refresh">↻</button>',
    '            <button type="button" class="ags-btn ags-btn-sm ags-btn-primary" id="ags-hl-compact">⚡ Compact All</button>',
    '          </div>',
    '        </div>',
    '        <div class="ags-stat-grid">',
    '          <div class="ags-stat-tile"><small>Total Chats</small><strong id="ags-hl-chats">0</strong></div>',
    '          <div class="ags-stat-tile"><small>Chat Size</small><strong id="ags-hl-size">0 B</strong></div>',
    '          <div class="ags-stat-tile"><small>Pending Deltas</small><strong id="ags-hl-deltas">0</strong></div>',
    '          <div class="ags-stat-tile"><small>Local Backups</small><strong id="ags-hl-backups">0</strong></div>',
    '        </div>',
    '      </div>',
    '      <div class="ags-card ags-card-tonal">',
    '        <div class="ags-section">Chats &amp; Selective Sync</div>',
    '        <input class="ags-input" id="ags-hl-search" placeholder="Filter chats by title..." autocomplete="off">',
    '        <div class="ags-item-list" id="ags-hl-chat-list"></div>',
    '      </div>',
    '      <div class="ags-card ags-card-tonal">',
    '        <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap">',
    '          <div><div class="ags-section">Backups &amp; Trash</div><div style="font-size:11px;color:var(--ags-dim)" id="ags-bk-sub">Saved safely before overwrite/delete.</div></div>',
    '          <button type="button" class="ags-btn ags-btn-sm ags-btn-danger" id="ags-bk-clear">Clear All</button>',
    '        </div>',
    '        <div class="ags-chips">',
    '          <button type="button" class="ags-chip selected" data-ags-bfilter="all">All</button>',
    '          <button type="button" class="ags-chip" data-ags-bfilter="conflict">Conflicts</button>',
    '          <button type="button" class="ags-chip" data-ags-bfilter="trash">Trash</button>',
    '        </div>',
    '        <div class="ags-item-list" id="ags-bk-list"></div>',
    '      </div>',
    '    </div>',
    '  </div>',

    '  <!-- Bottom NavigationBar -->',
    '  <div class="ags-nav">',
    '    <button type="button" class="ags-nav-btn active" data-ags-nav="projects">',
    '      <span class="ags-nav-pill">',
    '        <svg class="ags-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg>',
    '        <span class="ags-nav-badge" id="ags-badge-projects">0</span>',
    '      </span>',
    '      <span>Projects</span>',
    '    </button>',
    '    <button type="button" class="ags-nav-btn" data-ags-nav="health">',
    '      <span class="ags-nav-pill">',
    '        <svg class="ags-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"></path><polyline points="3.27 6.96 12 12.01 20.73 6.96"></polyline><line x1="12" y1="22.08" x2="12" y2="12"></line></svg>',
    '        <span class="ags-nav-badge hidden" id="ags-badge-health">0</span>',
    '      </span>',
    '      <span>Health</span>',
    '    </button>',
    '    <button type="button" class="ags-nav-btn" data-ags-nav="transfers">',
    '      <span class="ags-nav-pill">',
    '        <svg class="ags-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="17 1 21 5 17 9"></polyline><line x1="3" y1="5" x2="21" y2="5"></line><polyline points="7 23 3 19 7 15"></polyline><line x1="21" y1="19" x2="3" y2="19"></line></svg>',
    '        <span class="ags-nav-badge hidden" id="ags-badge-transfers">0</span>',
    '      </span>',
    '      <span>Transfers</span>',
    '    </button>',
    '  </div>',
    '</div>'
  ].join('\n');
  document.body.appendChild(backdrop);

  // Scrollable Material 3 Settings Dialog
  var settingsBackdrop = document.createElement('div');
  settingsBackdrop.id = 'ags-settings-backdrop';
  settingsBackdrop.innerHTML = [
    '<div class="ags-dialog" role="dialog" aria-modal="true">',
    '  <div class="ags-dialog-head">',
    '    <h3>Sync Settings</h3>',
    '    <button type="button" class="ags-icon-btn" id="ags-close-settings" aria-label="Close">×</button>',
    '  </div>',
    '  <div class="ags-dialog-body">',
    '    <div style="display:flex;flex-direction:column;gap:7px">',
    '      <div class="ags-section">Appearance</div>',
    '      <div class="ags-segmented">',
    '        <button type="button" class="ags-seg-btn" data-ags-theme-choice="system">System</button>',
    '        <button type="button" class="ags-seg-btn" data-ags-theme-choice="light">Light</button>',
    '        <button type="button" class="ags-seg-btn" data-ags-theme-choice="dark">Dark</button>',
    '      </div>',
    '    </div>',

    '    <div style="display:flex;flex-direction:column;gap:10px">',
    '      <div class="ags-section">Chats &amp; Global Backend</div>',
    '      <div class="ags-segmented">',
    '        <button type="button" class="ags-seg-btn active" data-tab="github">GitHub</button>',
    '        <button type="button" class="ags-seg-btn" data-tab="gdrive">Google Drive</button>',
    '        <button type="button" class="ags-seg-btn" data-tab="file">File / Folder</button>',
    '      </div>',

    '      <div data-pane="github" style="display:flex;flex-direction:column;gap:9px">',
    '        <div class="ags-field"><label>Personal Access Token (shared by Chats &amp; Project Repos)</label><input class="ags-input" id="ags-gh-token" type="password" placeholder="ghp_... or github_pat_..." autocomplete="off"></div>',
    '        <div class="ags-field"><label>Chats Repository (owner/repo)</label><input class="ags-input" id="ags-gh-repo" placeholder="username/my-antigravity-chats" autocomplete="off"></div>',
    '        <div class="ags-row">',
    '          <div class="ags-field"><label>Branch</label><input class="ags-input" id="ags-gh-branch" placeholder="main"></div>',
    '          <div class="ags-field"><label>Folder Prefix</label><input class="ags-input" id="ags-gh-base" placeholder="antigravity-sync"></div>',
    '        </div>',
    '        <div><button type="button" class="ags-btn ags-btn-sm ags-btn-tonal" data-ags-action="test">Test Global GitHub Repo</button></div>',
    '      </div>',

    '      <div data-pane="gdrive" style="display:none;flex-direction:column;gap:9px">',
    '        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">',
    '          <span class="ags-pill warn" id="ags-gd-badge">Not connected</span>',
    '          <div style="display:flex;gap:6px">',
    '            <button type="button" class="ags-btn ags-btn-primary ags-btn-sm" data-ags-action="gd-auth">Sign in with Google</button>',
    '            <button type="button" class="ags-btn ags-btn-sm ags-btn-danger" id="ags-gd-disconnect" style="display:none">Disconnect</button>',
    '          </div>',
    '        </div>',
    '        <div class="ags-field"><label>Drive Folder Name</label><input class="ags-input" id="ags-gd-folder" placeholder="AntigravitySync"></div>',
    '        <div class="ags-field"><label>Google OAuth Client ID</label><input class="ags-input" id="ags-gd-client-id" placeholder="xxxx.apps.googleusercontent.com" autocomplete="off"></div>',
    '        <div class="ags-field"><label>OAuth Client Secret (optional)</label><input class="ags-input" id="ags-gd-client-secret" type="password" placeholder="Optional" autocomplete="off"></div>',
    '        <div class="ags-field"><label>Refresh Token (optional)</label><input class="ags-input" id="ags-gd-refresh" type="password" placeholder="1//0g..." autocomplete="off"></div>',
    '        <div><button type="button" class="ags-btn ags-btn-sm ags-btn-tonal" data-ags-action="test">Test Google Drive</button></div>',
    '      </div>',

    '      <div data-pane="file" style="display:none;flex-direction:column;gap:9px">',
    '        <div style="display:flex;gap:8px;flex-wrap:wrap">',
    '          <button type="button" class="ags-btn ags-btn-sm ags-btn-primary" data-ags-action="export">⬇ Export .agysync.zip</button>',
    '          <button type="button" class="ags-btn ags-btn-sm ags-btn-tonal" data-ags-action="import">⬆ Import .agysync.zip</button>',
    '        </div>',
    '        <div class="ags-field"><label>Shared Sync Folder (Syncthing / FolderSync)</label>',
    '          <div class="ags-input-row"><input class="ags-input" id="ags-file-dir" placeholder="/storage/emulated/0/AntigravitySync"><button type="button" class="ags-btn ags-btn-sm ags-btn-tonal" id="ags-pick-sync-dir">Browse…</button></div>',
    '        </div>',
    '        <div><button type="button" class="ags-btn ags-btn-sm ags-btn-tonal" data-ags-action="test">Test Sync Folder</button></div>',
    '      </div>',
    '    </div>',

    '    <div style="display:flex;flex-direction:column;gap:9px">',
    '      <div class="ags-section">Storage &amp; Device</div>',
    '      <div class="ags-field"><label>Device Name</label><input class="ags-input" id="ags-device-name" placeholder="My Android"></div>',
    '      <div class="ags-field"><label>Projects Save Folder on Android</label>',
    '        <div class="ags-input-row">',
    '          <input class="ags-input" id="ags-projects-save-dir" placeholder="Default: app internal storage" autocomplete="off">',
    '          <button type="button" class="ags-btn ags-btn-sm ags-btn-tonal" id="ags-pick-projects-save">Browse…</button>',
    '          <button type="button" class="ags-btn ags-btn-sm" id="ags-reset-projects-save">Reset</button>',
    '        </div>',
    '      </div>',
    '    </div>',

    '    <div style="display:flex;flex-direction:column;gap:6px">',
    '      <div class="ags-section">Sync Behavior &amp; Automation</div>',
    '      <label class="ags-switch-row"><div class="ags-switch-copy"><span class="ags-switch-label">Sync Chats &amp; Artifacts</span><span class="ags-switch-desc">Conversations, plans, annotations &amp; summaries</span></div><input class="ags-switch" type="checkbox" id="ags-sync-chats" checked></label>',
    '      <label class="ags-switch-row"><div class="ags-switch-copy"><span class="ags-switch-label">Skip Heavy System Logs</span><span class="ags-switch-desc">Excludes brain/.system_generated logs</span></div><input class="ags-switch" type="checkbox" id="ags-skip-logs" checked></label>',
    '      <label class="ags-switch-row"><div class="ags-switch-copy"><span class="ags-switch-label">Sync Project Files &amp; Repos</span><span class="ags-switch-desc">Respects .gitignore + default ignores</span></div><input class="ags-switch" type="checkbox" id="ags-sync-files" checked></label>',
    '      <label class="ags-switch-row"><div class="ags-switch-copy"><span class="ags-switch-label">Include Default Projects Folder</span><span class="ags-switch-desc">$HOME/.gemini/config/projects/*</span></div><input class="ags-switch" type="checkbox" id="ags-def-proj" checked></label>',
    '      <label class="ags-switch-row"><div class="ags-switch-copy"><span class="ags-switch-label">Share Project Repo List</span><span class="ags-switch-desc">Syncs project names &amp; repo links with Laptop</span></div><input class="ags-switch" type="checkbox" id="ags-sync-reg" checked></label>',
    '      <label class="ags-switch-row"><div class="ags-switch-copy"><span class="ags-switch-label">Propagate File Deletions</span><span class="ags-switch-desc">Backs up removed files to .sync-trash first</span></div><input class="ags-switch" type="checkbox" id="ags-prop-del" checked></label>',
    '      <div class="ags-field" style="margin-top:4px"><label>Chat Conflict Policy</label><select class="ags-select" id="ags-chat-conflict"><option value="ask">Ask me on conflict (PC is Main by default)</option><option value="pc_wins">PC is Main (always keep PC chat version)</option><option value="auto_merge">Auto-merge both sides chronologically</option><option value="keep_local">Always keep Android chat version</option><option value="keep_remote">Always keep Remote chat version</option></select></div>',
    '      <div class="ags-row" style="margin-top:4px">',
    '        <div class="ags-field"><label>File Conflict Policy</label><select class="ags-select" id="ags-conflict"><option value="newest">Newest wins</option><option value="keep_both">Keep both</option><option value="local_wins">Android wins</option><option value="remote_wins">Remote wins</option></select></div>',
    '        <div class="ags-field"><label>Max Size (MB)</label><input class="ags-input" id="ags-max-mb" type="number" min="1" max="200" value="25"></div>',
    '      </div>',
    '      <div class="ags-field" style="margin-top:4px"><label>Sync Recent Chats Only</label><select class="ags-select" id="ags-chat-max-age"><option value="0">All chats (no age limit)</option><option value="30">Last 30 days</option><option value="90">Last 90 days</option><option value="180">Last 180 days</option></select></div>',
    '      <label class="ags-switch-row"><div class="ags-switch-copy"><span class="ags-switch-label">Skip Legacy .pb Chats</span><span class="ags-switch-desc">Only sync modern SQLite .db chats</span></div><input class="ags-switch" type="checkbox" id="ags-skip-legacy-pb"></label>',
    '      <div class="ags-row" style="align-items:center;margin-top:4px">',
    '        <label class="ags-switch-row"><div class="ags-switch-copy"><span class="ags-switch-label">Instant Watch Sync</span><span class="ags-switch-desc">Auto-sync delta on idle</span></div><input class="ags-switch" type="checkbox" id="ags-watch-sync"></label>',
    '        <div class="ags-field"><label>Idle Delay</label><select class="ags-select" id="ags-watch-debounce"><option value="10">10 sec</option><option value="15">15 sec</option><option value="30">30 sec</option><option value="60">60 sec</option></select></div>',
    '      </div>',
    '      <label class="ags-switch-row"><div class="ags-switch-copy"><span class="ags-switch-label">Wi-Fi Only for Project Files</span><span class="ags-switch-desc">Sync tiny chat deltas on cellular; wait for Wi-Fi for project repos</span></div><input class="ags-switch" type="checkbox" id="ags-wifi-only-proj"></label>',
    '      <label class="ags-switch-row"><div class="ags-switch-copy"><span class="ags-switch-label">Notify on Background Pull</span><span class="ags-switch-desc">Android notification when new messages arrive</span></div><input class="ags-switch" type="checkbox" id="ags-notify-pull" checked></label>',
    '      <label class="ags-switch-row"><div class="ags-switch-copy"><span class="ags-switch-label">Auto-Refresh UI on Pull</span><span class="ags-switch-desc">Soft-refreshes chat list automatically (~1s)</span></div><input class="ags-switch" type="checkbox" id="ags-auto-refresh" checked></label>',
    '      <div class="ags-row" style="align-items:center;margin-top:4px">',
    '        <label class="ags-switch-row"><div class="ags-switch-copy"><span class="ags-switch-label">Auto-Pull (JobScheduler)</span><span class="ags-switch-desc">Periodic background pull (pushes remain manual)</span></div><input class="ags-switch" type="checkbox" id="ags-auto-sync"></label>',
    '        <div class="ags-field"><label>Interval</label><select class="ags-select" id="ags-auto-int"><option value="5">Every 5 min</option><option value="15">Every 15 min</option><option value="30">Every 30 min</option><option value="60">Every 60 min</option></select></div>',
    '      </div>',
    '    </div>',
    '    <div style="display:flex;flex-direction:column;gap:8px">',
    '      <div class="ags-section">Direct Home Wi-Fi (LAN) Fast-Sync</div>',
    '      <label class="ags-switch-row"><div class="ags-switch-copy"><span class="ags-switch-label">Prefer Local Wi-Fi Fast-Sync</span><span class="ags-switch-desc">Syncs directly with laptop in ms on home Wi-Fi</span></div><input class="ags-switch" type="checkbox" id="ags-lan-enabled"></label>',
    '      <label class="ags-switch-row"><div class="ags-switch-copy"><span class="ags-switch-label">Sync Project Files Over LAN (30–80 MB/s)</span><span class="ags-switch-desc">Transfers code &amp; large files directly PC ↔ Android — zero GitHub timeouts</span></div><input class="ags-switch" type="checkbox" id="ags-lan-sync-proj" checked></label>',
    '      <div class="ags-pair-card">',
    '        <div class="ags-field"><label>⚡ 1-Tap Pair With PC (paste agysync://pair?... code)</label>',
    '          <div class="ags-input-row"><input class="ags-input" id="ags-lan-pair-code" placeholder="agysync://pair?u=...&amp;s=..." autocomplete="off"><button type="button" class="ags-btn ags-btn-sm ags-btn-primary" id="ags-lan-pair-apply">Pair</button></div>',
    '        </div>',
    '      </div>',
    '      <div class="ags-field"><label>Laptop LAN URL</label>',
    '        <div class="ags-input-row"><input class="ags-input" id="ags-lan-url" placeholder="http://192.168.1.42:45171" autocomplete="off"><button type="button" class="ags-btn ags-btn-sm ags-btn-tonal" id="ags-lan-discover">Discover</button></div>',
    '      </div>',
    '      <div class="ags-field"><label>LAN Pairing Secret (from PC Sync Settings)</label><input class="ags-input" id="ags-lan-secret" type="password" placeholder="Paste secret from PC Sync Settings" autocomplete="off"></div>',
    '      <label class="ags-switch-row"><div class="ags-switch-copy"><span class="ags-switch-label">Auto-Fallback to Cloud</span><span class="ags-switch-desc">Use GitHub/Drive automatically when away from Wi-Fi</span></div><input class="ags-switch" type="checkbox" id="ags-lan-fallback" checked></label>',
    '      <div><button type="button" class="ags-btn ags-btn-sm ags-btn-tonal" id="ags-lan-test">Test Wi-Fi LAN Connection</button></div>',
    '    </div>',
    '  </div>',
    '  <div class="ags-dialog-foot">',
    '    <button type="button" class="ags-btn ags-btn-ghost" id="ags-cancel-settings">Close</button>',
    '    <button type="button" class="ags-btn ags-btn-tonal" id="ags-save">Save</button>',
    '    <button type="button" class="ags-btn ags-btn-primary" id="ags-save-sync">Save &amp; Sync All</button>',
    '  </div>',
    '</div>'
  ].join('\n');
  document.body.appendChild(settingsBackdrop);

  // Interactive Chat Conflict Resolver Dialog
  var conflictBackdrop = document.createElement('div');
  conflictBackdrop.id = 'ags-conflict-backdrop';
  conflictBackdrop.innerHTML = [
    '<div class="ags-dialog ags-dialog-lg" role="dialog" aria-modal="true">',
    '  <div class="ags-dialog-head">',
    '    <div style="min-width:0;flex:1">',
    '      <h3 id="ags-cf-title" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">Resolve Chat Conflict</h3>',
    '      <div id="ags-cf-subtitle" style="font-size:11px;color:var(--ags-dim);margin-top:2px"></div>',
    '    </div>',
    '    <span class="ags-pill warn" style="flex-shrink:0">Action Needed</span>',
    '  </div>',
    '  <div class="ags-dialog-body">',
    '    <div class="ags-cf-presets">',
    '      <button type="button" class="ags-cf-preset" id="ags-cf-preset-remote" data-ags-cf-mode="keep_remote">',
    '        <strong id="ags-cf-lbl-remote">💻 Keep PC Version (Main)</strong>',
    '        <small id="ags-cf-sub-remote">Discard local side (backed up)</small>',
    '      </button>',
    '      <button type="button" class="ags-cf-preset" id="ags-cf-preset-local" data-ags-cf-mode="keep_local">',
    '        <strong id="ags-cf-lbl-local">📱 Keep Android Version</strong>',
    '        <small id="ags-cf-sub-local">Discard remote side (backed up)</small>',
    '      </button>',
    '      <button type="button" class="ags-cf-preset" id="ags-cf-preset-merge" data-ags-cf-mode="merge_both">',
    '        <strong>⇄ Merge Both Sides</strong>',
    '        <small>Keep all Android &amp; PC messages in time order</small>',
    '      </button>',
    '      <button type="button" class="ags-cf-preset" id="ags-cf-preset-custom" data-ags-cf-mode="custom_messages">',
    '        <strong>☑ Pick Specific Messages</strong>',
    '        <small>Check/uncheck individual messages below</small>',
    '      </button>',
    '    </div>',
    '    <div class="ags-cf-summary" id="ags-cf-summary"></div>',
    '    <div class="ags-cf-cols" id="ags-cf-cols">',
    '      <div class="ags-cf-col">',
    '        <div class="ags-cf-col-head">',
    '          <div class="ags-cf-col-title" id="ags-cf-col-local-title">📱 Android Messages</div>',
    '          <div style="display:flex;gap:4px">',
    '            <button type="button" class="ags-btn ags-btn-sm" id="ags-cf-all-local">All</button>',
    '            <button type="button" class="ags-btn ags-btn-sm ags-btn-ghost" id="ags-cf-none-local">None</button>',
    '          </div>',
    '        </div>',
    '        <div class="ags-cf-list" id="ags-cf-local-list"></div>',
    '      </div>',
    '      <div class="ags-cf-col">',
    '        <div class="ags-cf-col-head">',
    '          <div class="ags-cf-col-title" id="ags-cf-col-remote-title">💻 PC Messages</div>',
    '          <div style="display:flex;gap:4px">',
    '            <button type="button" class="ags-btn ags-btn-sm" id="ags-cf-all-remote">All</button>',
    '            <button type="button" class="ags-btn ags-btn-sm ags-btn-ghost" id="ags-cf-none-remote">None</button>',
    '          </div>',
    '        </div>',
    '        <div class="ags-cf-list" id="ags-cf-remote-list"></div>',
    '      </div>',
    '    </div>',
    '  </div>',
    '  <div class="ags-dialog-foot" style="flex-wrap:wrap">',
    '    <label class="ags-cf-apply-all" id="ags-cf-apply-all-wrap"><input type="checkbox" id="ags-cf-apply-all"><span>Apply to all remaining</span></label>',
    '    <button type="button" class="ags-btn ags-btn-ghost" id="ags-cf-skip">Skip Chat</button>',
    '    <button type="button" class="ags-btn ags-btn-primary" id="ags-cf-apply">Apply Choice</button>',
    '  </div>',
    '</div>'
  ].join('\n');
  document.body.appendChild(conflictBackdrop);

  // Floating Bottom Progress Toast
  var toast = document.createElement('div');
  toast.id = 'ags-banner';
  toast.innerHTML = [
    '<div class="ags-toast-row">',
    '  <div class="ags-toast-msg" id="ags-toast-msg"></div>',
    '  <div style="display:flex;gap:5px;flex-shrink:0">',
    '    <button type="button" class="ags-btn ags-btn-sm ags-btn-danger" id="ags-toast-stop" style="display:none">■ Stop</button>',
    '    <button type="button" class="ags-btn ags-btn-sm ags-btn-ok" id="ags-toast-soft-refresh" style="display:none">↻ Refresh</button>',
    '    <button type="button" class="ags-btn ags-btn-sm" id="ags-toast-reload" style="display:none">↻ Core</button>',
    '    <button type="button" class="ags-btn ags-btn-sm" id="ags-toast-log-btn">Logs ▴</button>',
    '    <button type="button" class="ags-btn ags-btn-sm ags-btn-ghost" id="ags-toast-close">×</button>',
    '  </div>',
    '</div>',
    '<div class="ags-progress" id="ags-toast-prog" style="display:none"><div id="ags-toast-fill"></div></div>',
    '<div class="ags-file-prog" id="ags-toast-file">',
    '  <div class="ags-file-row"><span class="ags-file-name" id="ags-toast-file-name"></span><span class="ags-file-stat" id="ags-toast-file-stat"></span></div>',
    '  <div class="ags-progress ok"><div id="ags-toast-file-fill"></div></div>',
    '</div>',
    '<div class="ags-toast-log" id="ags-toast-log"></div>'
  ].join('');
  document.body.appendChild(toast);

  // Cache references
  els.backdrop = backdrop;
  els.modal = backdrop.querySelector('#ag-sync-modal');
  els.settingsBackdrop = settingsBackdrop;
  els.conflictBackdrop = conflictBackdrop;
  els.cfTitle = conflictBackdrop.querySelector('#ags-cf-title');
  els.cfSubtitle = conflictBackdrop.querySelector('#ags-cf-subtitle');
  els.cfLblLocal = conflictBackdrop.querySelector('#ags-cf-lbl-local');
  els.cfSubLocal = conflictBackdrop.querySelector('#ags-cf-sub-local');
  els.cfLblRemote = conflictBackdrop.querySelector('#ags-cf-lbl-remote');
  els.cfSubRemote = conflictBackdrop.querySelector('#ags-cf-sub-remote');
  els.cfColLocalTitle = conflictBackdrop.querySelector('#ags-cf-col-local-title');
  els.cfColRemoteTitle = conflictBackdrop.querySelector('#ags-cf-col-remote-title');
  els.cfLocalList = conflictBackdrop.querySelector('#ags-cf-local-list');
  els.cfRemoteList = conflictBackdrop.querySelector('#ags-cf-remote-list');
  els.cfPresetMerge = conflictBackdrop.querySelector('#ags-cf-preset-merge');
  els.cfPresetCustom = conflictBackdrop.querySelector('#ags-cf-preset-custom');
  els.cfCols = conflictBackdrop.querySelector('#ags-cf-cols');
  els.cfSummary = conflictBackdrop.querySelector('#ags-cf-summary');
  els.cfApplyAllWrap = conflictBackdrop.querySelector('#ags-cf-apply-all-wrap');
  els.cfApplyAll = conflictBackdrop.querySelector('#ags-cf-apply-all');
  els.cfSkip = conflictBackdrop.querySelector('#ags-cf-skip');
  els.cfApply = conflictBackdrop.querySelector('#ags-cf-apply');
  els.sub = backdrop.querySelector('#ags-sub');
  els.paneProjects = backdrop.querySelector('#ags-pane-projects');
  els.paneHealth = backdrop.querySelector('#ags-pane-health');
  els.paneTransfers = backdrop.querySelector('#ags-pane-transfers');
  els.badgeProjects = backdrop.querySelector('#ags-badge-projects');
  els.badgeHealth = backdrop.querySelector('#ags-badge-health');
  els.badgeTransfers = backdrop.querySelector('#ags-badge-transfers');
  els.hlHeadline = backdrop.querySelector('#ags-hl-headline');
  els.hlStatChats = backdrop.querySelector('#ags-hl-chats');
  els.hlStatSize = backdrop.querySelector('#ags-hl-size');
  els.hlStatDeltas = backdrop.querySelector('#ags-hl-deltas');
  els.hlStatBackups = backdrop.querySelector('#ags-hl-backups');
  els.hlChatList = backdrop.querySelector('#ags-hl-chat-list');
  els.bkSub = backdrop.querySelector('#ags-bk-sub');
  els.bkList = backdrop.querySelector('#ags-bk-list');
  els.fcAll = backdrop.querySelector('#ags-fc-all');
  els.fcOk = backdrop.querySelector('#ags-fc-ok');
  els.fcErr = backdrop.querySelector('#ags-fc-err');
  els.statusCard = backdrop.querySelector('#ags-status-card');
  els.statusDot = backdrop.querySelector('#ags-status-dot');
  els.statusTitle = backdrop.querySelector('#ags-status-title');
  els.statusSub = backdrop.querySelector('#ags-status-sub');
  els.projectsSaveDirQuick = backdrop.querySelector('#ags-projects-save-quick');
  els.parentList = backdrop.querySelector('#ags-parent-list');
  els.mapList = backdrop.querySelector('#ags-map-list');
  els.softRefreshBtn = backdrop.querySelector('#ags-soft-refresh');
  els.reloadBtn = backdrop.querySelector('#ags-reload-core');
  els.txPhase = backdrop.querySelector('#ags-tx-phase');
  els.txSummary = backdrop.querySelector('#ags-tx-summary');
  els.txProgWrap = backdrop.querySelector('#ags-tx-prog');
  els.txProgFill = backdrop.querySelector('#ags-tx-fill');
  els.txFileBox = backdrop.querySelector('#ags-tx-file');
  els.txFileName = backdrop.querySelector('#ags-tx-file-name');
  els.txFileStat = backdrop.querySelector('#ags-tx-file-stat');
  els.txFileFill = backdrop.querySelector('#ags-tx-file-fill');
  els.txList = backdrop.querySelector('#ags-tx-list');
  els.logBox = backdrop.querySelector('#ags-log');

  els.banner = toast;
  els.toastMsg = toast.querySelector('#ags-toast-msg');
  els.toastProgWrap = toast.querySelector('#ags-toast-prog');
  els.toastProgFill = toast.querySelector('#ags-toast-fill');
  els.toastFileBox = toast.querySelector('#ags-toast-file');
  els.toastFileName = toast.querySelector('#ags-toast-file-name');
  els.toastFileStat = toast.querySelector('#ags-toast-file-stat');
  els.toastFileFill = toast.querySelector('#ags-toast-file-fill');
  els.toastLog = toast.querySelector('#ags-toast-log');
  els.toastSoftRefreshBtn = toast.querySelector('#ags-toast-soft-refresh');
  els.toastReloadBtn = toast.querySelector('#ags-toast-reload');
  els.toastStopBtn = toast.querySelector('#ags-toast-stop');

  els.ghRepo = settingsBackdrop.querySelector('#ags-gh-repo');
  els.ghBranch = settingsBackdrop.querySelector('#ags-gh-branch');
  els.ghBasePath = settingsBackdrop.querySelector('#ags-gh-base');
  els.ghToken = settingsBackdrop.querySelector('#ags-gh-token');
  els.gdFolder = settingsBackdrop.querySelector('#ags-gd-folder');
  els.gdClientId = settingsBackdrop.querySelector('#ags-gd-client-id');
  els.gdClientSecret = settingsBackdrop.querySelector('#ags-gd-client-secret');
  els.gdRefreshToken = settingsBackdrop.querySelector('#ags-gd-refresh');
  els.gdBadge = settingsBackdrop.querySelector('#ags-gd-badge');
  els.gdDisconnectBtn = settingsBackdrop.querySelector('#ags-gd-disconnect');
  els.fileSyncDir = settingsBackdrop.querySelector('#ags-file-dir');
  els.projectsSaveDir = settingsBackdrop.querySelector('#ags-projects-save-dir');
  els.deviceName = settingsBackdrop.querySelector('#ags-device-name');
  els.syncChats = settingsBackdrop.querySelector('#ags-sync-chats');
  els.skipLogs = settingsBackdrop.querySelector('#ags-skip-logs');
  els.syncFiles = settingsBackdrop.querySelector('#ags-sync-files');
  els.includeDefProj = settingsBackdrop.querySelector('#ags-def-proj');
  els.syncRegistry = settingsBackdrop.querySelector('#ags-sync-reg');
  els.propagateDeletes = settingsBackdrop.querySelector('#ags-prop-del');
  els.chatConflictMode = settingsBackdrop.querySelector('#ags-chat-conflict');
  els.conflictPolicy = settingsBackdrop.querySelector('#ags-conflict');
  els.maxFileSize = settingsBackdrop.querySelector('#ags-max-mb');
  els.chatMaxAge = settingsBackdrop.querySelector('#ags-chat-max-age');
  els.skipLegacyPb = settingsBackdrop.querySelector('#ags-skip-legacy-pb');
  els.watchSync = settingsBackdrop.querySelector('#ags-watch-sync');
  els.watchDebounce = settingsBackdrop.querySelector('#ags-watch-debounce');
  els.wifiOnlyProjects = settingsBackdrop.querySelector('#ags-wifi-only-proj');
  els.notifyPull = settingsBackdrop.querySelector('#ags-notify-pull');
  els.autoRefresh = settingsBackdrop.querySelector('#ags-auto-refresh');
  els.autoSync = settingsBackdrop.querySelector('#ags-auto-sync');
  els.autoInterval = settingsBackdrop.querySelector('#ags-auto-int');
  els.lanEnabled = settingsBackdrop.querySelector('#ags-lan-enabled');
  els.lanSyncProjects = settingsBackdrop.querySelector('#ags-lan-sync-proj');
  els.lanPairCode = settingsBackdrop.querySelector('#ags-lan-pair-code');
  els.lanUrl = settingsBackdrop.querySelector('#ags-lan-url');
  els.lanSecret = settingsBackdrop.querySelector('#ags-lan-secret');
  els.lanFallback = settingsBackdrop.querySelector('#ags-lan-fallback');

  applyTheme(state.themeChoice);

  // Sync quick & settings Save Folder inputs live
  els.projectsSaveDirQuick.addEventListener('input', function () {
    els.projectsSaveDir.value = els.projectsSaveDirQuick.value;
  });
  els.projectsSaveDirQuick.addEventListener('change', function () {
    els.projectsSaveDir.value = els.projectsSaveDirQuick.value.trim();
    saveFormConfig(true);
  });
  els.projectsSaveDir.addEventListener('input', function () {
    els.projectsSaveDirQuick.value = els.projectsSaveDir.value;
  });

  function resetSaveFolder() {
    els.projectsSaveDir.value = '';
    els.projectsSaveDirQuick.value = '';
    saveFormConfig(true);
    setBanner('info', 'Reset Projects Save Folder to app default.');
  }
  backdrop.querySelector('#ags-pick-save-quick').addEventListener('click', function () { SyncApi.pickDirectory('projectsSaveDir'); });
  backdrop.querySelector('#ags-reset-save-quick').addEventListener('click', resetSaveFolder);
  settingsBackdrop.querySelector('#ags-pick-projects-save').addEventListener('click', function () { SyncApi.pickDirectory('projectsSaveDir'); });
  settingsBackdrop.querySelector('#ags-reset-projects-save').addEventListener('click', resetSaveFolder);
  settingsBackdrop.querySelector('#ags-pick-sync-dir').addEventListener('click', function () { SyncApi.pickDirectory('syncDir'); });

  // Shell & Dialog events
  backdrop.addEventListener('click', function (e) { if (e.target === backdrop) closeSyncModal(); });
  backdrop.querySelector('#ags-close').addEventListener('click', closeSyncModal);
  backdrop.querySelector('#ags-open-settings').addEventListener('click', openSettingsModal);
  backdrop.querySelector('#ags-status-toggle').addEventListener('click', function () { els.statusCard.classList.toggle('open'); });
  backdrop.querySelector('#ags-add-parent').addEventListener('click', function () { SyncApi.pickDirectory('parentDir'); });
  backdrop.querySelector('#ags-add-map').addEventListener('click', function () { SyncApi.pickDirectory('project'); });

  settingsBackdrop.addEventListener('click', function (e) { if (e.target === settingsBackdrop) closeSettingsModal(); });
  settingsBackdrop.querySelector('#ags-close-settings').addEventListener('click', closeSettingsModal);
  settingsBackdrop.querySelector('#ags-cancel-settings').addEventListener('click', closeSettingsModal);
  settingsBackdrop.querySelector('#ags-save').addEventListener('click', function () {
    if (saveFormConfig(false)) closeSettingsModal();
  });
  settingsBackdrop.querySelector('#ags-save-sync').addEventListener('click', function () {
    if (!saveFormConfig(true)) return;
    closeSettingsModal();
    triggerGlobalAction('sync');
  });
  settingsBackdrop.querySelector('#ags-gd-disconnect').addEventListener('click', function () {
    var r = SyncApi.disconnectGoogle();
    if (r && r.config) populateForm(r.config, SyncApi.getStatus());
    setBanner('info', 'Disconnected Google Drive.');
  });

  // Theme selector buttons
  var themeBtns = settingsBackdrop.querySelectorAll('[data-ags-theme-choice]');
  for (var tb = 0; tb < themeBtns.length; tb++) {
    themeBtns[tb].addEventListener('click', function () {
      applyTheme(this.getAttribute('data-ags-theme-choice'));
    });
  }

  // Bottom NavigationBar
  var navBtns = backdrop.querySelectorAll('[data-ags-nav]');
  for (var nb = 0; nb < navBtns.length; nb++) {
    navBtns[nb].addEventListener('click', function () {
      switchNav(this.getAttribute('data-ags-nav'));
    });
  }

  // Search & Filter Chips
  var searchInput = backdrop.querySelector('#ags-search');
  var searchBox = backdrop.querySelector('#ags-search-box');
  searchInput.addEventListener('input', function () {
    readInlineMappingEdits();
    state.projSearch = searchInput.value.trim().toLowerCase();
    searchBox.classList.toggle('has-val', !!state.projSearch);
    renderMappings();
  });
  backdrop.querySelector('#ags-search-clear').addEventListener('click', function () {
    readInlineMappingEdits();
    searchInput.value = '';
    state.projSearch = '';
    searchBox.classList.remove('has-val');
    renderMappings();
  });

  var pFilters = backdrop.querySelectorAll('[data-pfilter]');
  for (var pf = 0; pf < pFilters.length; pf++) {
    pFilters[pf].addEventListener('click', function () {
      readInlineMappingEdits();
      state.projFilter = this.getAttribute('data-pfilter');
      for (var k = 0; k < pFilters.length; k++) {
        pFilters[k].classList.toggle('selected', pFilters[k].getAttribute('data-pfilter') === state.projFilter);
      }
      renderMappings();
    });
  }

  var tFilters = backdrop.querySelectorAll('[data-tfilter]');
  for (var tf = 0; tf < tFilters.length; tf++) {
    tFilters[tf].addEventListener('click', function () {
      state.txFilter = this.getAttribute('data-tfilter');
      for (var k = 0; k < tFilters.length; k++) {
        tFilters[k].classList.toggle('selected', tFilters[k].getAttribute('data-tfilter') === state.txFilter);
      }
      renderLogs();
    });
  }
  backdrop.querySelector('#ags-toggle-raw').addEventListener('click', function () {
    var open = els.logBox.classList.toggle('open');
    this.classList.toggle('selected', open);
  });

  // Reload core & Soft Refresh buttons
  function triggerSoftRefresh() { closeSyncModal(); SyncApi.softRefresh(); }
  function triggerRestart() { closeSyncModal(); SyncApi.restartCore(); }
  if (els.softRefreshBtn) els.softRefreshBtn.addEventListener('click', triggerSoftRefresh);
  if (els.toastSoftRefreshBtn) els.toastSoftRefreshBtn.addEventListener('click', triggerSoftRefresh);
  els.reloadBtn.addEventListener('click', triggerRestart);
  els.toastReloadBtn.addEventListener('click', triggerRestart);
  backdrop.querySelector('#ags-reload-always').addEventListener('click', triggerRestart);

  // Health, Selective Chats, Backups & LAN events
  backdrop.querySelector('#ags-hl-refresh').addEventListener('click', refreshHealthAndBackups);
  backdrop.querySelector('#ags-hl-search').addEventListener('input', function () {
    state.chatHealthSearch = this.value || '';
    renderHealth();
  });
  backdrop.querySelector('#ags-hl-compact').addEventListener('click', function () {
    if (state.busy) return;
    var s = state.health && state.health.summary;
    if (!s || !s.totalDeltaCount) {
      setBanner('ok', 'All chats are already compact (0 pending deltas).');
      return;
    }
    var estMb = ((s.totalChatBytes || 0) * 0.25 / (1024 * 1024)).toFixed(1);
    if (!window.confirm('Compact merges remote delta files into a fresh full snapshot on GitHub by uploading the full chat DB (~' + estMb + ' MB compressed) from this device.\n\nTip: Small delta chains (1–4 deltas) do NOT need compacting, and compacting is faster from PC.\n\nContinue compacting from Android?')) return;
    allowBannerForUserAction();
    setBusy(true);
    setBanner('info', 'Compacting remote delta chains and pruning old blobs...');
    SyncApi.compactRemote('');
  });
  els.hlChatList.addEventListener('click', function (e) {
    var btn = e.target && e.target.closest ? e.target.closest('button') : null;
    if (!btn) return;
    var exclId = btn.getAttribute('data-ags-excl');
    if (exclId) {
      var idx = state.excludedChatIds.indexOf(exclId);
      if (idx >= 0) state.excludedChatIds.splice(idx, 1);
      else state.excludedChatIds.push(exclId);
      saveFormConfig(true);
      refreshHealthAndBackups();
      setBanner('info', idx >= 0 ? 'Chat included in sync.' : 'Chat excluded from sync.');
      return;
    }
    var cmpId = btn.getAttribute('data-ags-compact');
    if (cmpId && !state.busy) {
      var chatItem = null;
      var chatsArr = (state.health && state.health.chats) || [];
      for (var ci = 0; ci < chatsArr.length; ci++) {
        if (chatsArr[ci].convId === cmpId) { chatItem = chatsArr[ci]; break; }
      }
      var estUpload = chatItem ? fmtBytes(Math.round((chatItem.size || 0) * 0.24)) : 'the full chat DB';
      if (!window.confirm('Compact replaces this chat\'s remote deltas with a fresh full base snapshot by uploading ~' + estUpload + ' from Android.\n\nOnly needed when a chat accumulates many deltas (5+). Tip: Compacting from PC is faster.\n\nContinue?')) return;
      allowBannerForUserAction();
      setBusy(true);
      setBanner('info', 'Compacting chat ' + esc(cmpId.slice(0, 8)) + '...');
      SyncApi.compactRemote(cmpId);
    }
  });
  var bFilters = backdrop.querySelectorAll('[data-ags-bfilter]');
  for (var bf = 0; bf < bFilters.length; bf++) {
    bFilters[bf].addEventListener('click', function () {
      state.backupFilter = this.getAttribute('data-ags-bfilter');
      for (var k = 0; k < bFilters.length; k++) {
        bFilters[k].classList.toggle('selected', bFilters[k].getAttribute('data-ags-bfilter') === state.backupFilter);
      }
      renderBackups();
    });
  }
  backdrop.querySelector('#ags-bk-clear').addEventListener('click', function () {
    if (!window.confirm('Permanently delete all local conflict backups and trashed files?')) return;
    var r = SyncApi.clearBackups('all');
    setBanner(r && r.ok ? 'ok' : 'err', esc((r && (r.message || r.error)) || 'Done'));
    refreshHealthAndBackups();
  });
  els.bkList.addEventListener('click', function (e) {
    var btn = e.target && e.target.closest ? e.target.closest('button') : null;
    if (!btn) return;
    var restoreId = btn.getAttribute('data-ags-restore');
    if (restoreId) {
      if (!window.confirm('Restore this backup? Your current copy will be saved in conflicts/ first.')) return;
      var r = SyncApi.restoreBackup(restoreId);
      setBanner(r && r.ok ? 'ok' : 'err', esc((r && (r.message || r.error)) || 'Done'));
      if (r && r.ok && r.chatsChanged && els.toastSoftRefreshBtn) els.toastSoftRefreshBtn.style.display = 'inline-flex';
      refreshHealthAndBackups();
      return;
    }
    var delId = btn.getAttribute('data-ags-del-bk');
    if (delId) {
      var dr = SyncApi.deleteBackup(delId);
      setBanner(dr && dr.ok ? 'ok' : 'err', esc((dr && (dr.message || dr.error)) || 'Done'));
      refreshHealthAndBackups();
    }
  });
  settingsBackdrop.querySelector('#ags-lan-pair-apply').addEventListener('click', function () {
    var code = els.lanPairCode ? els.lanPairCode.value.trim() : '';
    if (!code) {
      setBanner('err', 'Paste the agysync://pair?... code from PC Sync Settings first.');
      return;
    }
    var r = SyncApi.applyLanPairCode(code);
    if (r && r.ok) {
      if (els.lanPairCode) els.lanPairCode.value = '';
      if (r.config) populateForm(r.config, SyncApi.getStatus());
      allowBannerForUserAction();
      setBusy(true);
      setBanner('info', esc(r.message || 'Paired with PC') + ' — testing Wi-Fi LAN...');
    } else {
      setBanner('err', esc((r && r.error) || 'Invalid pairing code'));
    }
  });
  settingsBackdrop.querySelector('#ags-lan-discover').addEventListener('click', function () {
    allowBannerForUserAction();
    setBusy(true);
    setBanner('info', 'Scanning home Wi-Fi for Antigravity PC LAN Sync server...');
    SyncApi.discoverLan();
  });
  settingsBackdrop.querySelector('#ags-lan-test').addEventListener('click', function () {
    if (!saveFormConfig(true)) return;
    allowBannerForUserAction();
    setBusy(true);
    setBanner('info', 'Testing Direct Wi-Fi LAN connection to laptop...');
    SyncApi.testLan();
  });

  // Toast controls
  if (els.toastStopBtn) {
    els.toastStopBtn.addEventListener('click', function () {
      els.toastStopBtn.disabled = true;
      var r = SyncApi.cancel();
      setBanner('info', esc((r && r.message) || 'Cancelling active sync...'));
    });
  }
  toast.querySelector('#ags-toast-close').addEventListener('click', function () {
    state.toastDismissed = true;
    state.bannerAllowed = false;
    setBanner('', '');
  });
  toast.querySelector('#ags-toast-log-btn').addEventListener('click', function () {
    var open = els.toastLog.classList.toggle('open');
    this.textContent = open ? 'Logs ▾' : 'Logs ▴';
  });

  // Parent Folders removal
  els.parentList.addEventListener('click', function (e) {
    var idx = e.target && e.target.getAttribute ? e.target.getAttribute('data-rm-parent') : null;
    if (idx !== null) {
      state.parentDirs.splice(parseInt(idx, 10), 1);
      renderParentDirs();
      saveFormConfig(true);
    }
  });

  // Expandable Project Cards events
  els.mapList.addEventListener('change', function (e) {
    var t = e.target;
    if (!t || !t.getAttribute) return;
    if (t.getAttribute('data-map-dir') !== null || t.getAttribute('data-map-enabled') !== null) {
      saveFormConfig(true);
    }
  });

  els.mapList.addEventListener('click', function (e) {
    var t = e.target;
    if (!t) return;
    if (t.getAttribute && t.getAttribute('data-map-enabled') !== null) return;
    var btn = t.closest ? t.closest('button') : (t.tagName === 'BUTTON' ? t : null);
    if (btn) {
      var folderIdx = btn.getAttribute('data-proj-folder');
      if (folderIdx !== null) { SyncApi.pickDirectory('projectEdit:' + folderIdx); return; }
      var rmIdx = btn.getAttribute('data-rm-map');
      if (rmIdx !== null) {
        readInlineMappingEdits();
        state.mappings.splice(parseInt(rmIdx, 10), 1);
        renderMappings();
        saveFormConfig(true);
        return;
      }
      var syncProj = btn.getAttribute('data-proj-sync');
      if (syncProj) {
        if (!saveFormConfig(true)) return;
        allowBannerForUserAction();
        state.fabPct = null;
        state.fabDir = '';
        setBusy(true);
        setBanner('info', 'Syncing project ' + esc(syncProj) + '...');
        SyncApi.runProject(syncProj, 'bidirectional');
        return;
      }
      var testProj = btn.getAttribute('data-proj-test');
      if (testProj) {
        if (!saveFormConfig(true)) return;
        allowBannerForUserAction();
        setBusy(true);
        setBanner('info', 'Testing repository for ' + esc(testProj) + '...');
        SyncApi.testProject(testProj);
        return;
      }
      if (btn.getAttribute('data-proj-save')) {
        saveFormConfig(false);
        return;
      }
      return;
    }
    var head = t.closest ? t.closest('[data-toggle-proj]') : null;
    if (head) {
      readInlineMappingEdits();
      var pname = head.getAttribute('data-toggle-proj');
      state.expanded[pname] = !state.expanded[pname];
      renderMappings();
    }
  });

  // Backend tabs inside Settings
  var tabBtns = settingsBackdrop.querySelectorAll('[data-tab]');
  for (var t = 0; t < tabBtns.length; t++) {
    tabBtns[t].addEventListener('click', function () { switchTab(this.getAttribute('data-tab')); });
  }

  // Interactive Chat Conflict Resolver events
  var cfPresetBtns = conflictBackdrop.querySelectorAll('[data-ags-cf-mode]');
  for (var cp = 0; cp < cfPresetBtns.length; cp++) {
    cfPresetBtns[cp].addEventListener('click', function () {
      selectConflictMode(this.getAttribute('data-ags-cf-mode'));
    });
  }
  function onConflictListChange(e) {
    if (e.target && e.target.type === 'checkbox') {
      var card = e.target.closest ? e.target.closest('.ags-cf-msg') : e.target.parentElement;
      if (card) card.classList.toggle('unchecked', !e.target.checked);
      state.conflictMode = 'custom_messages';
      updateConflictApplyButton();
    }
  }
  els.cfLocalList.addEventListener('change', onConflictListChange);
  els.cfRemoteList.addEventListener('change', onConflictListChange);
  conflictBackdrop.querySelector('#ags-cf-all-local').addEventListener('click', function () {
    setConflictSideChecked('local', true);
    state.conflictMode = 'custom_messages';
    updateConflictApplyButton();
  });
  conflictBackdrop.querySelector('#ags-cf-none-local').addEventListener('click', function () {
    setConflictSideChecked('local', false);
    state.conflictMode = 'custom_messages';
    updateConflictApplyButton();
  });
  conflictBackdrop.querySelector('#ags-cf-all-remote').addEventListener('click', function () {
    setConflictSideChecked('remote', true);
    state.conflictMode = 'custom_messages';
    updateConflictApplyButton();
  });
  conflictBackdrop.querySelector('#ags-cf-none-remote').addEventListener('click', function () {
    setConflictSideChecked('remote', false);
    state.conflictMode = 'custom_messages';
    updateConflictApplyButton();
  });
  els.cfSkip.addEventListener('click', function () { submitConflictDecision('skip'); });
  els.cfApply.addEventListener('click', function () { submitConflictDecision(); });

  // Global actions across both main modal and settings dialog
  var actionRoots = [backdrop, settingsBackdrop];
  for (var ar = 0; ar < actionRoots.length; ar++) {
    var actionBtns = actionRoots[ar].querySelectorAll('[data-ags-action]');
    for (var a = 0; a < actionBtns.length; a++) {
      actionBtns[a].addEventListener('click', function () {
        triggerGlobalAction(this.getAttribute('data-ags-action'));
      });
    }
  }
}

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


})();
