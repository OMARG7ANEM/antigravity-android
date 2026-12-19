'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { ConfigStore, hasGlobalStoreConfigured } = require('./config');
const {
  CHATS_PREFIX,
  SUMMARIES_KEY,
  PROJECT_REGISTRY_KEY,
  inferCategory,
  inferProject,
  sanitizeProjectName,
  isConversationDbKey,
  conversationIdFromKey,
  makeChatDeltaKey,
  computeProjectRegistryContentHash
} = require('./path-rules');
const { LocalScanner, sha256Buffer, exportProjectRegistryJson, mergeProjectRegistryJson } = require('./scanner');
const { planSync, normalizeDirection, isPullOnly } = require('./planner');
const {
  exportSummariesJson,
  computeSummariesContentHash,
  computeConversationDigest,
  hasStepIdxGap,
  computeConversationRowIndex,
  loadConversationRowIndex,
  saveConversationRowIndex,
  deleteConversationRowIndex,
  measureGzipSize,
  extractConversationDelta,
  applyConversationDeltas,
  mergeConversationDb,
  inspectConversationConflict,
  buildCustomMergedConversationDb,
  adoptRemoteDbPreservingLocalMeta,
  getConversationTitle,
  updateConversationSummaryStepCount
} = require('./sqlite-helper');
const { GitHubProvider } = require('./providers/github');
const { GoogleDriveProvider, startGoogleOAuthFlow } = require('./providers/gdrive');
const { FileProvider, buildArchiveBuffer, parseArchiveBuffer } = require('./providers/file');
const {
  detectGitHubRemote,
  discoverAllProjects,
  testProjectRepo,
  prefetchProjectHeads,
  syncSingleProjectRepo
} = require('./providers/github-project');
const maintenance = require('./maintenance');
const { LanSyncServer } = require('./lan-server');

const MAX_LOG_LINES = 200;
const DELTA_MAX_CHAIN = 30;
const DELTA_MAX_CHAIN_BYTES = 16 * 1024 * 1024;  // 16 MB cumulative chain cap
const DELTA_MAX_PACKET_BYTES = 8 * 1024 * 1024;  // 8 MB single delta packet cap
const DELTA_MAX_WIRE_RATIO = 0.70;               // Use delta whenever it saves >= 30% vs compressed full DB

function effectiveWireSize(entry) {
  if (!entry) return 0;
  if (Number(entry.wireSize || 0) > 0) return Number(entry.wireSize);
  const chunks = Number(entry.chunks || 0);
  if (entry.encoding === 'gzip' && chunks > 1) {
    return Math.max(1, (chunks - 1) * 512 * 1024 + 256 * 1024);
  }
  return Math.max(0, Number(entry.size || 0));
}

function cloneEntry(e) {
  if (!e) return null;
  const copy = { ...e };
  if (Array.isArray(e.deltas)) {
    copy.deltas = e.deltas.map(d => ({ ...d }));
  }
  return copy;
}

const APP_OPEN_PULL_COOLDOWN_MS = 25_000;

function effectiveProjectDirection(globalDir, projDir) {
  if (globalDir === 'pull_new') {
    if (projDir === 'push_only') return null;
    return 'pull_new';
  }
  if (globalDir === 'push' || globalDir === 'pull') return globalDir;
  if (projDir === 'pull_only') return 'pull';
  if (projDir === 'push_only') return 'push';
  return 'bidirectional';
}

function inferSideLabel(deviceId, platformHint, fallback = 'Remote') {
  const id = String(deviceId || '').toLowerCase();
  const p = String(platformHint || '').toLowerCase();
  if (id.startsWith('android-') || p === 'android') return 'Android';
  if (id.startsWith('laptop-') || p === 'windows' || p === 'macos' || p === 'linux' || p === 'pc') return 'PC';
  return fallback;
}

function isConversationPbKey(key) {
  return typeof key === 'string' && key.startsWith('chats/conversations/') && key.endsWith('.pb');
}

class SyncEngine extends EventEmitter {
  constructor(syncHome) {
    super();
    this.configStore = new ConfigStore(syncHome);
    this.running = false;
    this.phase = 'idle';
    this.progressCurrent = 0;
    this.progressTotal = 0;
    this.logs = [];
    this.autoTimer = null;
    this.watchHandle = null;
    this.watchTimer = null;
    this.watchBusyRetries = 0;
    this.projectWatchHandles = new Map();
    this.projectWatchTimer = null;
    this.pendingWatchProjects = new Set();
    this.lastSyncFinishMs = 0;
    this.lastAppOpenPullMs = 0;
    this.activeSyncIsAuto = false;
    this.activeSyncDirection = 'bidirectional';
    this.activeAbort = null;
    this.activeConflict = null;
    this.lanServer = new LanSyncServer(this);
  }

  cancelSync() {
    if (!this.running) return { ok: true, message: 'No sync is currently running' };
    if (this.activeConflict) {
      const pending = this.activeConflict;
      this.activeConflict = null;
      try { pending.resolve({ choice: 'skip', cancelled: true }); } catch {}
    }
    if (this.activeAbort) {
      try { this.activeAbort.abort(new Error('Sync cancelled by user')); } catch {}
    }
    this.log('[WARN] Cancellation requested — stopping after current step...');
    return { ok: true, message: 'Cancelling active sync...' };
  }

  resolveConflict(conflictId, resolution) {
    if (!this.activeConflict) {
      return { ok: false, error: 'No conflict prompt is currently waiting for a decision' };
    }
    if (conflictId && this.activeConflict.id !== conflictId) {
      return { ok: false, error: 'Conflict ID does not match the active conflict' };
    }
    const pending = this.activeConflict;
    this.activeConflict = null;
    pending.resolve(resolution || { choice: 'skip' });
    this.emit('event', { type: 'conflict_resolved', timestamp: Date.now(), data: { conflictId: pending.id } });
    return { ok: true };
  }

  _askUserConflict(payload) {
    return new Promise(resolve => {
      if (this.activeAbort && this.activeAbort.signal.aborted) {
        return resolve({ choice: 'skip', cancelled: true });
      }
      const conflictId = payload.conflictId || ('cf-' + crypto.randomBytes(6).toString('hex'));
      const fullPayload = { ...payload, conflictId };
      this.activeConflict = { id: conflictId, payload: fullPayload, resolve };
      this._progress(`Conflict in "${fullPayload.title || fullPayload.key}" — choose PC or Android version`, this.progressCurrent, this.progressTotal, null);
      this.emit('event', { type: 'conflict_prompt', timestamp: Date.now(), data: fullPayload });
    });
  }

  log(msg) {
    const d = new Date();
    const pad = n => String(n).padStart(2, '0');
    const line = `[${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}] ${msg}`;
    this.logs.push(line);
    if (this.logs.length > MAX_LOG_LINES) this.logs.shift();
    this.emit('event', { type: 'log', timestamp: Date.now(), data: { line } });
  }

  _progress(phase, current = 0, total = 0, file = null) {
    this.phase = phase;
    this.progressCurrent = current;
    this.progressTotal = total;
    this.emit('event', {
      type: 'progress',
      timestamp: Date.now(),
      data: {
        phase,
        current,
        total,
        running: this.running,
        isAuto: this.activeSyncIsAuto,
        direction: this.activeSyncDirection,
        file
      }
    });
  }

  getConfig() {
    return this.configStore.loadConfig();
  }

  getPublicConfig() {
    return this.configStore.toPublicConfig(this.configStore.loadConfig());
  }

  updateConfig(patch) {
    const cfg = this.configStore.updateConfig(patch);
    this.rescheduleAutoSync();
    this.rescheduleWatchSync();
    this.syncLanServer().catch(() => {});
    const pub = this.configStore.toPublicConfig(cfg);
    this.emit('event', { type: 'config_updated', timestamp: Date.now(), data: { config: pub } });
    return pub;
  }

  getStatus() {
    const cfg = this.configStore.loadConfig();
    const state = this.configStore.loadState();
    const projectStates = {};
    for (const [name, ps] of Object.entries(state.projectStates || {})) {
      projectStates[name] = {
        lastSyncAt: ps.lastSyncAt || 0,
        githubRepo: ps.githubRepo || '',
        githubBranch: ps.githubBranch || '',
        lastCommitSha: ps.lastCommitSha || '',
        lastSummary: ps.lastSummary || '',
        lastError: ps.lastError || '',
        trackedCount: Object.keys(ps.baseEntries || {}).length
      };
    }
    return {
      ok: true,
      running: this.running,
      isAuto: this.activeSyncIsAuto,
      direction: this.activeSyncDirection,
      phase: this.phase,
      progressCurrent: this.progressCurrent,
      progressTotal: this.progressTotal,
      provider: cfg.provider,
      autoSyncEnabled: cfg.autoSyncEnabled,
      autoSyncIntervalMinutes: cfg.autoSyncIntervalMinutes,
      lastSyncAt: state.lastSyncAt,
      lastProvider: state.lastProvider,
      lastSummary: state.lastSummary,
      lastError: state.lastError,
      trackedCount: Object.keys(state.baseEntries || {}).length,
      appDataDir: cfg.appDataDir,
      defaultProjectsDir: cfg.defaultProjectsDir,
      projectStates,
      pendingConflict: this.activeConflict ? this.activeConflict.payload : null,
      watchSyncActive: Boolean(this.watchHandle),
      watchProjectsActive: this.projectWatchHandles.size > 0,
      lanInfo: this.lanServer.getInfo(),
      logs: [...this.logs]
    };
  }

  /**
   * Checks remote when the app opens and pulls ONLY if there are new remote updates.
   * Never pushes local edits and never clobbers unpushed local changes.
   */
  triggerAppOpenPull() {
    if (this.running) return { ok: true, started: false, reason: 'busy' };
    const now = Date.now();
    if (this.lastAppOpenPullMs > 0 && (now - this.lastAppOpenPullMs) < APP_OPEN_PULL_COOLDOWN_MS) {
      return { ok: true, started: false, reason: 'cooldown' };
    }
    if (this.lastSyncFinishMs > 0 && (now - this.lastSyncFinishMs) < APP_OPEN_PULL_COOLDOWN_MS) {
      return { ok: true, started: false, reason: 'recent_sync' };
    }
    const cfg = this.configStore.loadConfig();
    const hasDedicated = (cfg.projectMappings || []).some(m => m && m.enabled !== false && m.githubRepo && m.githubRepo.trim());
    if (!hasGlobalStoreConfigured(cfg) && !hasDedicated) {
      return { ok: true, started: false, reason: 'not_configured' };
    }
    this.lastAppOpenPullMs = now;
    this.runSync({ direction: 'pull_new', dryRun: false, isAuto: true, interactive: false }).catch(() => {});
    return { ok: true, started: true };
  }

  rescheduleAutoSync() {
    if (this.autoTimer) {
      clearInterval(this.autoTimer);
      this.autoTimer = null;
    }
    const cfg = this.configStore.loadConfig();
    if (!cfg.autoSyncEnabled) return;
    const ms = Math.max(1, Number(cfg.autoSyncIntervalMinutes || 15)) * 60 * 1000;
    this.log(`Auto-sync scheduled every ${cfg.autoSyncIntervalMinutes} min (${cfg.provider} + all project repos)`);
    this.autoTimer = setInterval(() => {
      if (!this.running) {
        this.runSync({ direction: 'pull_new', dryRun: false, isAuto: true, interactive: false }).catch(() => {});
      }
    }, ms);
    if (this.autoTimer.unref) this.autoTimer.unref();
  }

  stopAutoSync() {
    if (this.autoTimer) {
      clearInterval(this.autoTimer);
      this.autoTimer = null;
    }
  }

  rescheduleWatchSync() {
    this.stopWatchSync();
    const cfg = this.configStore.loadConfig();
    const debounceMs = Math.max(5, Number(cfg.watchDebounceSeconds || 15)) * 1000;
    if (cfg.watchSyncEnabled && cfg.syncChats && cfg.appDataDir) {
      const convDir = path.join(cfg.appDataDir, 'conversations');
      if (fs.existsSync(convDir)) {
        try {
          this.watchHandle = fs.watch(convDir, (eventType, filename) => {
            const name = String(filename || '');
            if (!name || name.endsWith('.agysync-tmp') || name.endsWith('-shm')) return;
            if (!name.endsWith('.db') && !name.endsWith('.db-wal') && !name.endsWith('.pb')) return;
            if (this.running || (Date.now() - this.lastSyncFinishMs) < 4000) return;
            this._scheduleWatchTrigger(convDir, debounceMs);
          });
          if (this.watchHandle.unref) this.watchHandle.unref();
          this.log(`[Watch] Smart Watch Sync active on conversations/ (${Math.round(debounceMs / 1000)}s idle debounce)`);
        } catch (e) {
          this.log(`[WARN] Smart Watch Sync unavailable: ${e && e.message ? e.message : e}`);
          this.watchHandle = null;
        }
      }
    }
    this._rescheduleProjectWatchers(cfg, debounceMs);
  }

  _rescheduleProjectWatchers(cfg, debounceMs) {
    if (!cfg || !cfg.watchProjectsEnabled || !cfg.syncFiles) return;
    const { isIgnoredFile, mergeGitIgnorePatterns } = require('./path-rules');
    const scanner = new LocalScanner(cfg, this.configStore.syncHome, this.configStore.tempDir);
    const roots = scanner.resolveProjectRoots();
    let watched = 0;
    for (const proj of cfg.projectMappings || []) {
      if (!proj || proj.enabled === false || !proj.githubRepo || !proj.githubRepo.trim()) continue;
      const dir = roots.get(proj.name);
      if (!dir || !fs.existsSync(dir)) continue;
      const ignores = mergeGitIgnorePatterns(dir, cfg.ignorePatterns, proj.customIgnores);
      try {
        const handle = fs.watch(dir, { recursive: true }, (eventType, filename) => {
          const rel = String(filename || '').replace(/\\/g, '/');
          if (!rel || isIgnoredFile(rel, ignores)) return;
          if (this.running || (Date.now() - this.lastSyncFinishMs) < 4000) return;
          this.pendingWatchProjects.add(proj.name);
          this._scheduleProjectWatchTrigger(debounceMs);
        });
        if (handle.unref) handle.unref();
        this.projectWatchHandles.set(proj.name, handle);
        watched++;
      } catch {}
    }
    if (watched > 0) {
      this.log(`[Watch] Project Watch-on-Idle active on ${watched} project folder(s) (${Math.round(debounceMs / 1000)}s idle debounce)`);
    }
  }

  _scheduleProjectWatchTrigger(delayMs) {
    // Push is manual-only (triggered only when user presses Sync), so local project
    // edits do not auto-push in the background.
    if (this.projectWatchTimer) {
      clearTimeout(this.projectWatchTimer);
      this.projectWatchTimer = null;
    }
    this.pendingWatchProjects.clear();
  }

  _scheduleWatchTrigger(convDir, delayMs) {
    // Push is manual-only (triggered only when user presses Sync), so local chat
    // writes do not auto-push in the background.
    if (this.watchTimer) {
      clearTimeout(this.watchTimer);
      this.watchTimer = null;
    }
  }

  stopWatchSync() {
    if (this.watchTimer) {
      clearTimeout(this.watchTimer);
      this.watchTimer = null;
    }
    if (this.watchHandle) {
      try { this.watchHandle.close(); } catch {}
      this.watchHandle = null;
    }
    if (this.projectWatchTimer) {
      clearTimeout(this.projectWatchTimer);
      this.projectWatchTimer = null;
    }
    for (const handle of this.projectWatchHandles.values()) {
      try { handle.close(); } catch {}
    }
    this.projectWatchHandles.clear();
    this.pendingWatchProjects.clear();
    this.watchBusyRetries = 0;
  }

  async syncLanServer() {
    return this.lanServer.syncWithConfig();
  }

  stopLanServer() {
    this.lanServer.stop();
  }

  getLanInfo() {
    return this.lanServer.getInfo();
  }

  revealLanSecret() {
    const cfg = this.configStore.loadConfig();
    if (!cfg.lanSyncSecret) {
      cfg.lanSyncSecret = crypto.randomBytes(16).toString('hex');
      this.configStore.saveConfig(cfg);
    }
    const info = this.lanServer.getInfo();
    const pairCode = info.primaryUrl
      ? `agysync://pair?u=${encodeURIComponent(info.primaryUrl)}&s=${encodeURIComponent(cfg.lanSyncSecret)}&n=${encodeURIComponent(cfg.deviceName || 'Laptop')}`
      : '';
    return { ok: true, secret: cfg.lanSyncSecret, pairCode, info };
  }

  listBackups() {
    const cfg = this.configStore.loadConfig();
    return maintenance.listBackups(this.configStore.syncHome, cfg.appDataDir);
  }

  restoreBackup(id) {
    if (this.running) return { ok: false, error: 'Cannot restore while a sync is running' };
    const cfg = this.configStore.loadConfig();
    const scanner = new LocalScanner(cfg, this.configStore.syncHome, this.configStore.tempDir);
    const res = maintenance.restoreBackup(this.configStore.syncHome, cfg, scanner, id, this.configStore.tempDir);
    if (res.ok) this.log('[Restore] ' + res.message);
    return res;
  }

  deleteBackup(id) {
    return maintenance.deleteBackup(this.configStore.syncHome, id);
  }

  clearBackups(kind) {
    const res = maintenance.clearBackups(this.configStore.syncHome, kind);
    if (res.ok) this.log('[Backups] ' + res.message);
    return res;
  }

  getHealthReport() {
    const cfg = this.configStore.loadConfig();
    const state = this.configStore.loadState();
    return maintenance.getHealthReport(this.configStore.syncHome, cfg, state);
  }

  async compactRemote(convId = '') {
    if (this.running) return { ok: false, error: 'Another sync operation is already running' };
    this.running = true;
    this.activeAbort = new AbortController();
    try {
      const cfg = this.configStore.loadConfig();
      const state = this.configStore.loadState();
      const scanner = new LocalScanner(cfg, this.configStore.syncHome, this.configStore.tempDir);
      const provider = this._createProvider(cfg, null);
      if (typeof provider.setAbortSignal === 'function') provider.setAbortSignal(this.activeAbort.signal);
      const res = await maintenance.compactRemoteChats({
        cfg, state, provider, scanner,
        syncHome: this.configStore.syncHome,
        tempDir: this.configStore.tempDir,
        convId,
        onProgress: (m, c, t, f) => this._progress(m, c, t, f),
        onLog: line => this.log(line)
      });
      if (res.ok) this.configStore.saveState(state);
      return res;
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      this.log('[ERR] Compact failed: ' + msg);
      return { ok: false, error: msg };
    } finally {
      this.phase = 'idle';
      this.progressCurrent = 0;
      this.progressTotal = 0;
      this.activeAbort = null;
      this.lastSyncFinishMs = Date.now();
      this.running = false;
    }
  }

  discoverProjects(extraScanDir) {
    const cfg = this.configStore.loadConfig();
    const found = discoverAllProjects(cfg, extraScanDir);
    const byName = new Map((cfg.projectMappings || []).map(m => [m.name, { ...m }]));
    const byPath = new Map((cfg.projectMappings || []).filter(m => m.localPath).map(m => [path.resolve(m.localPath).toLowerCase(), m]));

    let added = 0;
    let reposDetected = 0;

    for (const item of found) {
      const normPath = path.resolve(item.localPath).toLowerCase();
      const existing = byPath.get(normPath) || byName.get(item.name);
      if (!existing) {
        let uniqueName = item.name;
        if (byName.has(uniqueName)) {
          const parentTag = sanitizeProjectName(path.basename(path.dirname(item.localPath)));
          uniqueName = sanitizeProjectName(`${parentTag}-${item.name}`) || `${item.name}-2`;
        }
        const entry = {
          name: uniqueName,
          localPath: item.localPath,
          enabled: true,
          githubRepo: item.githubRepo || '',
          githubBranch: item.githubBranch || 'main',
          githubBasePath: '',
          githubToken: '',
          syncDirection: 'bidirectional'
        };
        byName.set(uniqueName, entry);
        byPath.set(normPath, entry);
        added++;
        if (item.githubRepo) reposDetected++;
      } else {
        if (!existing.localPath) existing.localPath = item.localPath;
        if (!existing.githubRepo && item.githubRepo) {
          existing.githubRepo = item.githubRepo;
          existing.githubBranch = item.githubBranch || 'main';
          reposDetected++;
        }
      }
    }

    cfg.projectMappings = [...byName.values()];
    this.configStore.saveConfig(cfg);
    const msg = `Discovered ${found.length} project folder(s): ${added} newly added, ${reposDetected} GitHub repo(s) auto-detected`;
    this.log('[OK] ' + msg);
    return {
      ok: true,
      discoveredCount: found.length,
      added,
      reposDetected,
      message: msg,
      config: this.configStore.toPublicConfig(cfg)
    };
  }

  inspectFolder(dirPath) {
    const resolved = path.resolve(dirPath);
    const name = sanitizeProjectName(path.basename(resolved));
    const git = detectGitHubRemote(resolved);
    return {
      ok: true,
      path: resolved,
      name,
      githubRepo: git ? git.githubRepo : '',
      githubBranch: git ? git.githubBranch : 'main'
    };
  }

  async testProjectConnection(projectName) {
    const cfg = this.configStore.loadConfig();
    const project = (cfg.projectMappings || []).find(m => m.name === projectName);
    if (!project || !project.githubRepo) {
      return { ok: false, message: `Project '${projectName}' has no dedicated GitHub repository set` };
    }
    const res = await testProjectRepo(cfg, project);
    this.log((res.ok ? '[OK] [' : '[ERR] [') + projectName + '] ' + res.message);
    return { ...res, project: projectName, message: `[${projectName}] ${res.message}` };
  }

  _createProvider(cfg, providerOverride) {
    const p = providerOverride || cfg.provider || 'github';
    if (p === 'gdrive') return new GoogleDriveProvider(cfg, this.configStore);
    if (p === 'file') return new FileProvider(cfg.fileSyncDir);
    return new GitHubProvider(cfg);
  }

  async testConnection(providerOverride) {
    const cfg = this.configStore.loadConfig();
    try {
      const provider = this._createProvider(cfg, providerOverride);
      const res = await provider.testConnection();
      this.log((res.ok ? '[OK] ' : '[ERR] ') + res.message);
      return { ...res, provider: provider.id };
    } catch (e) {
      this.log('[ERR] ' + e.message);
      return { ok: false, provider: providerOverride || cfg.provider, message: e.message };
    }
  }

  async startGoogleAuth() {
    this.log('Starting Google Drive OAuth flow in browser...');
    const res = await startGoogleOAuthFlow(this.configStore);
    this.log('[OK] ' + res.message);
    return { ...res, config: this.getPublicConfig() };
  }

  disconnectGoogle() {
    return this.updateConfig({ clearGdriveAuth: true });
  }

  async exportArchiveBuffer() {
    if (this.running) throw new Error('Another sync operation is already running');
    this.running = true;
    try {
      this._progress('Scanning chats & all project files...', 0, 0);
      const cfg = this.configStore.loadConfig();
      const scanner = new LocalScanner(cfg, this.configStore.syncHome, this.configStore.tempDir);
      const items = scanner.scan(true);
      this._progress(`Packing ${items.size} items...`, 1, 2);
      const built = buildArchiveBuffer(cfg, items);
      this.log(`[OK] Exported ${built.count} chats & project files to .agysync.zip`);
      return built;
    } finally {
      this.phase = 'idle';
      this.running = false;
    }
  }

  async exportArchiveToFile(outPath) {
    const built = await this.exportArchiveBuffer();
    const resolved = path.resolve(outPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(resolved, built.buffer);
    return { ok: true, exportedCount: built.count, path: resolved, message: `Exported ${built.count} items to ${resolved}` };
  }

  async importArchiveBuffer(zipBuf) {
    if (this.running) throw new Error('Another sync operation is already running');
    this.running = true;
    try {
      const cfg = this.configStore.loadConfig();
      const scanner = new LocalScanner(cfg, this.configStore.syncHome, this.configStore.tempDir);
      const maxBytes = Math.max(1, Number(cfg.maxFileSizeMb || 25)) * 1024 * 1024;

      this._progress('Reading .agysync.zip archive...', 0, 0);
      const snap = parseArchiveBuffer(zipBuf, maxBytes);

      this._progress('Scanning local chats & files...', 0, 0);
      const localItems = scanner.scan(true);
      const localMap = {};
      for (const [k, v] of localItems.entries()) localMap[k] = v.entry;

      const plan = planSync({}, localMap, snap.manifest.entries, cfg, 'bidirectional', null, scanner.getProtectedLocalKeys());
      const conflictByKey = new Map(plan.conflicts.map(c => [c.key, c]));
      let importedCount = 0;
      let mergedCount = 0;
      let chatsChanged = false;
      let registryChanged = false;

      const pullAndMerge = [...plan.toPull, ...plan.toMerge];
      for (let i = 0; i < pullAndMerge.length; i++) {
        const key = pullAndMerge[i];
        this._progress(`Importing ${key}`, i + 1, pullAndMerge.length);
        const bytes = snap.payloads.get(key);
        if (!bytes) continue;

        const existing = localItems.get(key);
        const remoteEntry = snap.manifest.entries[key];
        const mtime = remoteEntry ? remoteEntry.mtimeMs : Date.now();

        if (isConversationDbKey(key) && existing) {
          const mRes = mergeConversationDb(existing.readBytes(), bytes, this.configStore.tempDir);
          if (mRes) {
            if (mRes.status === 'unchanged' || mRes.status === 'local_ahead') continue;
            scanner.saveConflictBackup(key, existing.readBytes(), false, cfg.deviceName);
            scanner.writePulledItem(key, mRes.mergedBytes, mtime);
            updateConversationSummaryStepCount(cfg.appDataDir, conversationIdFromKey(key), mRes.mergedSteps);
            importedCount++;
            mergedCount++;
            chatsChanged = true;
            continue;
          }
        }

        const conflict = conflictByKey.get(key);
        if (conflict && existing && key !== SUMMARIES_KEY && key !== PROJECT_REGISTRY_KEY) {
          scanner.saveConflictBackup(key, existing.readBytes(), conflict.resolution === 'keep_both', cfg.deviceName);
        }
        scanner.writePulledItem(key, bytes, mtime);
        importedCount++;
        if (key === PROJECT_REGISTRY_KEY) registryChanged = true;
        if (key.startsWith(CHATS_PREFIX)) chatsChanged = true;
      }

      if (registryChanged) this.configStore.saveConfig(cfg);

      const st = this.configStore.loadState();
      st.lastSyncAt = Date.now();
      st.lastProvider = 'file';
      st.lastSummary = `Imported ${importedCount} items (${mergedCount} chats merged, ${plan.conflicts.length} conflicts backed up)`;
      st.lastError = '';
      this.configStore.saveState(st);
      this.log('[OK] ' + st.lastSummary);

      return {
        ok: true,
        importedCount,
        mergedCount,
        conflictCount: plan.conflicts.length,
        chatsChanged,
        config: this.configStore.toPublicConfig(cfg),
        message: st.lastSummary
      };
    } finally {
      this.phase = 'idle';
      this.running = false;
    }
  }

  async importArchiveFromFile(filePath) {
    const buf = fs.readFileSync(path.resolve(filePath));
    return this.importArchiveBuffer(buf);
  }

  async runSync({
    direction = 'bidirectional',
    dryRun = false,
    provider: providerOverride = null,
    project: projectFilter = null,
    isAuto = false,
    interactive = false,
    chatsOnly = false
  } = {}) {
    if (this.running) {
      return { ok: false, error: 'Sync is already in progress' };
    }
    this.running = true;
    this.activeAbort = new AbortController();
    const normDir = normalizeDirection(direction);
    this.activeSyncIsAuto = Boolean(isAuto);
    this.activeSyncDirection = normDir;
    const cfg = this.configStore.loadConfig();
    const state = this.configStore.loadState();
    const scanner = new LocalScanner(cfg, this.configStore.syncHome, this.configStore.tempDir);
    const activeProviderName = providerOverride || cfg.provider || 'github';
    const singleProjectOnly = Boolean(projectFilter && String(projectFilter).trim());

    let chatsChanged = false;
    let aggPush = 0, aggPull = 0, aggMerge = 0, aggDel = 0, aggConflicts = 0, aggUnchanged = 0;
    let repoSucceeded = 0, repoFailed = 0;
    const projectResults = [];
    let globalPlanJson = null;
    let globalError = null;

    try {
      if (!singleProjectOnly && cfg.autoDiscoverGitRepos) {
        this._autoAttachGitRemotes(cfg, scanner);
      }

      const initialDedicated = (cfg.projectMappings || []).filter(m => {
        if (!m || !m.githubRepo || !m.githubRepo.trim()) return false;
        if (singleProjectOnly) return m.name === String(projectFilter).trim();
        return m.enabled !== false && cfg.syncFiles;
      });
      const hasDedicated = initialDedicated.length > 0;

      // Phase 1: Global store (Chats, project-registry.json, and non-dedicated projects)
      if (!singleProjectOnly && (providerOverride || hasGlobalStoreConfigured(cfg) || !hasDedicated)) {
        this.log(`${dryRun ? '[Preview]' : isAuto ? '[Auto]' : '[Sync]'} Global ${normDir} via ${activeProviderName}...`);
        try {
          const gRes = await this._runGlobalStorePhase(cfg, state, scanner, normDir, dryRun, providerOverride, { interactive, isAuto });
          chatsChanged = gRes.chatsChanged;
          globalPlanJson = gRes.planJson;
          aggPush += gRes.planJson.pushCount;
          aggPull += gRes.planJson.pullCount;
          aggMerge += gRes.planJson.mergeCount || 0;
          aggDel += gRes.planJson.deleteLocalCount + gRes.planJson.deleteRemoteCount;
          aggConflicts += gRes.planJson.conflictCount;
          aggUnchanged += gRes.planJson.unchangedCount;
          if (gRes.registryChanged && !dryRun) {
            this.configStore.saveConfig(cfg);
          }
          // Save state immediately after Phase 1 so chat baseline is never lost if a project repo fails
          if (!dryRun) {
            this.configStore.saveState(state);
          }
        } catch (ge) {
          globalError = ge.message || String(ge);
          this.log('[ERR] Global sync: ' + globalError);
          if (!hasDedicated) throw ge;
        }
      }

      // Phase 2: Dedicated Per-Project GitHub Repositories (re-evaluated after registry merge!)
      const targets = chatsOnly ? [] : (cfg.projectMappings || []).filter(m => {
        if (!m || !m.githubRepo || !m.githubRepo.trim()) return false;
        if (singleProjectOnly) return m.name === String(projectFilter).trim();
        return m.enabled !== false && cfg.syncFiles;
      });

      if (singleProjectOnly && !targets.length) {
        throw new Error(`Project '${projectFilter}' not found or has no dedicated GitHub repo configured`);
      }

      const projectRoots = scanner.resolveProjectRoots();
      const prefetchedHeads = targets.length > 1
        ? await prefetchProjectHeads(cfg, targets, this.activeAbort ? this.activeAbort.signal : null)
        : new Map();
      for (let i = 0; i < targets.length; i++) {
        if (this.activeAbort && this.activeAbort.signal.aborted) {
          throw new Error('Sync cancelled by user');
        }
        const proj = targets[i];
        const projDir = projectRoots.get(proj.name) || path.join(cfg.defaultProjectsDir, proj.name);
        if (!dryRun) fs.mkdirSync(projDir, { recursive: true });

        const projDirMode = effectiveProjectDirection(normDir, proj.syncDirection);
        if (!projDirMode) continue;
        this.log(`${dryRun ? '[Preview]' : '[Repo]'} ${proj.name} (${proj.githubRepo}@${proj.githubBranch || 'main'}${projDirMode !== 'bidirectional' ? ` • ${projDirMode}` : ''})`);
        this._progress(`Syncing ${proj.name} (${i + 1}/${targets.length})...`, i + 1, targets.length);

        if (!state.projectStates[proj.name]) {
          state.projectStates[proj.name] = {
            lastSyncAt: 0, githubRepo: proj.githubRepo, githubBranch: proj.githubBranch || 'main',
            lastCommitSha: '', lastSummary: '', lastError: '', baseEntries: {}, statCache: {}
          };
        }
        const pRes = await syncSingleProjectRepo({
          cfg,
          project: proj,
          projectDir: projDir,
          scanner,
          projectState: state.projectStates[proj.name],
          direction: projDirMode,
          dryRun,
          abortSignal: this.activeAbort ? this.activeAbort.signal : null,
          prefetchedHead: prefetchedHeads.get(proj.name) || null,
          onCheckpoint: dryRun ? null : () => this.configStore.saveState(state),
          onProgress: (msg, cur, tot, fileInfo) => this._progress(msg, cur, tot, fileInfo || null),
          onLog: line => this.log(line)
        });
        projectResults.push(pRes);

        if (pRes.ok) {
          repoSucceeded++;
          if (pRes.plan) {
            aggPush += pRes.plan.pushCount || 0;
            aggPull += pRes.plan.pullCount || 0;
            aggMerge += pRes.plan.mergeCount || 0;
            aggDel += (pRes.plan.deleteLocalCount || 0) + (pRes.plan.deleteRemoteCount || 0);
            aggConflicts += pRes.plan.conflictCount || 0;
            aggUnchanged += pRes.plan.unchangedCount || 0;
          }
          // Persist project baseline immediately after each repo completes!
          if (!dryRun) {
            this.configStore.saveState(state);
          }
          this.log('[OK] ' + pRes.message);
        } else {
          repoFailed++;
          this.log('[ERR] ' + pRes.message);
        }
      }

      const planOut = globalPlanJson || {
        pushCount: aggPush,
        pullCount: aggPull,
        mergeCount: aggMerge,
        deleteLocalCount: 0,
        deleteRemoteCount: aggDel,
        conflictCount: aggConflicts,
        unchangedCount: aggUnchanged,
        toPush: [], toPull: [], toMerge: [], toDeleteLocal: [], toDeleteRemote: [], conflicts: []
      };
      const allOk = !globalError && repoFailed === 0;
      const mergeStr = aggMerge ? `, ${aggMerge} merged` : '';
      const finalMsg = `${dryRun ? 'Preview' : 'Synced'}: +${aggPush} pushed, ${aggPull} pulled${mergeStr}, ${aggDel} deleted, ${aggConflicts} conflicts`
        + (targets.length ? ` (${repoSucceeded}/${targets.length} project repos)` : '');

      if (!dryRun) {
        state.lastSyncAt = Date.now();
        state.lastProvider = targets.length ? `${activeProviderName}+${targets.length}repos` : activeProviderName;
        state.lastSummary = finalMsg;
        state.lastError = allOk ? '' : (globalError || `${repoFailed} project repo(s) failed`);
        this.configStore.saveState(state);
      }

      if (!dryRun && allOk && (aggPush > 0 || aggMerge > 0)) {
        this.lanServer.broadcastChange(singleProjectOnly ? 'project' : 'chats', singleProjectOnly ? String(projectFilter).trim() : '');
      }
      this.log((allOk ? '[OK] ' : '[WARN] ') + finalMsg);
      const result = {
        ok: allOk,
        dryRun,
        isAuto: Boolean(isAuto),
        direction: normDir,
        pushed: aggPush,
        pulled: aggPull,
        merged: aggMerge,
        provider: activeProviderName,
        plan: planOut,
        projectResults,
        chatsChanged,
        config: this.configStore.toPublicConfig(cfg),
        message: finalMsg,
        ...(allOk ? {} : { error: globalError || `${repoFailed} project repo(s) had errors — check log` })
      };
      this.emit('event', { type: 'sync_complete', timestamp: Date.now(), data: result });
      return result;
    } catch (e) {
      const errMsg = e.message || String(e);
      state.lastError = errMsg;
      this.configStore.saveState(state);
      this.log('[ERR] ' + errMsg);
      const errRes = { ok: false, isAuto: Boolean(isAuto), direction: normDir, error: errMsg, provider: activeProviderName, projectResults };
      this.emit('event', { type: 'sync_complete', timestamp: Date.now(), data: errRes });
      return errRes;
    } finally {
      this.phase = 'idle';
      this.progressCurrent = 0;
      this.progressTotal = 0;
      this.activeAbort = null;
      this.activeConflict = null;
      this.lastSyncFinishMs = Date.now();
      this.activeSyncIsAuto = false;
      this.activeSyncDirection = 'bidirectional';
      this.running = false;
    }
  }

  async _resolveChatDifference({
    cfg, scanner, key, localBefore, remoteEntry, remoteBytes, baseEntry, remoteManifest,
    mRes, dl, diffType, localUnmodifiedVsBase, interactive, isAuto, normDir, localItems, localBaseOverrides,
    effectivePushKeys, verifiedAgainstRemoteKeys, mergeCommonPrefixByKey, remoteRowIndexByKey,
    batchState
  }) {
    const convId = conversationIdFromKey(key);
    const title = getConversationTitle(cfg.appDataDir, convId) || convId;
    const mode = cfg.chatConflictMode || 'ask';
    const localSide = inferSideLabel(cfg.deviceId, cfg.platform, 'PC');
    const remoteSide = inferSideLabel(
      remoteEntry && remoteEntry.deviceId,
      remoteManifest && remoteManifest.updatedByPlatform,
      localSide === 'PC' ? 'Android' : 'PC'
    );
    const remoteDeviceName = (remoteEntry && remoteEntry.deviceId && remoteEntry.deviceId === (remoteManifest && remoteManifest.updatedByDeviceId) && remoteManifest.updatedByDeviceName)
      ? remoteManifest.updatedByDeviceName
      : ((remoteEntry && remoteEntry.deviceId) || remoteSide);
    const pcChoice = (localSide === 'PC') ? 'keep_local' : (remoteSide === 'PC' ? 'keep_remote' : 'keep_local');

    const localSteps = mRes ? mRes.localSteps : Number((localBefore.entry && localBefore.entry.stepCount) || 0);
    const remoteSteps = mRes ? mRes.remoteSteps : Number((remoteEntry && remoteEntry.stepCount) || 0);
    const commonPrefix = mRes ? mRes.commonPrefix : 0;
    const addedFromLocal = mRes ? mRes.addedFromLocal : Math.max(0, localSteps - commonPrefix);
    const addedFromRemote = mRes ? mRes.addedFromRemote : Math.max(0, remoteSteps - commonPrefix);
    const canMergeBoth = Boolean(mRes && mRes.mergedBytes && diffType === 'diverged');
    const canPickMessages = Boolean(mRes && (addedFromLocal > 0 || addedFromRemote > 0));
    const fmtSize = b => b >= 1024 * 1024 ? `${(b / (1024 * 1024)).toFixed(2)} MB` : b >= 1024 ? `${(b / 1024).toFixed(1)} KB` : `${b} B`;

    // PC is Main: pcChoice is 'keep_local' on PC and 'keep_remote' on Android (when remote is PC)
    let decision = { choice: pcChoice };
    if (diffType === 'remote_ahead' && mode !== 'keep_local') {
      // Remote only APPENDED new messages on top of this exact chat: nothing local is lost,
      // so add them seamlessly (never counts as an override).
      decision = { choice: 'keep_remote', appendOnly: true };
    } else if (diffType === 'diverged' && addedFromLocal === 0 && addedFromRemote === 0
        && commonPrefix === localSteps && localSteps === remoteSteps && mode !== 'keep_local') {
      // All chat steps are 100% identical; only auxiliary SQLite metadata rows changed.
      decision = { choice: canMergeBoth ? 'merge_both' : 'keep_remote', auxOnly: true };
    } else if (diffType === 'remote_ahead' && mode === 'keep_local') {
      decision = { choice: 'skip' };
    } else if (localUnmodifiedVsBase && remoteSide === 'PC' && mode !== 'keep_local') {
      // The PC (Main) changed/resolved this chat and this device made no changes since the
      // last sync: follow the PC version (local copy backed up) without asking again.
      decision = { choice: 'keep_remote', followMain: true };
    } else if (mode === 'pc_wins') {
      decision = { choice: pcChoice };
    } else if (mode === 'keep_local') {
      decision = { choice: 'keep_local' };
    } else if (mode === 'keep_remote') {
      decision = { choice: 'keep_remote' };
    } else if (mode === 'auto_merge') {
      if (diffType === 'remote_ahead') decision = { choice: 'keep_remote' };
      else if (localUnmodifiedVsBase) decision = { choice: 'keep_remote' };
      else if (diffType === 'remote_behind') decision = { choice: pcChoice };
      else if (canMergeBoth) decision = { choice: 'merge_both' };
      else decision = { choice: pcChoice };
    } else if (mode === 'ask') {
      if (batchState && batchState.choice && (batchState.choice !== 'merge_both' || canMergeBoth)) {
        decision = { choice: batchState.choice, fromBatch: true };
      } else if (interactive) {
        const inspected = mRes
          ? inspectConversationConflict(localBefore.readBytes(), remoteBytes, commonPrefix, this.configStore.tempDir)
          : null;
        decision = await this._askUserConflict({
          kind: 'chat_db',
          diffType: diffType || 'diverged',
          primarySide: 'PC',
          defaultChoice: pcChoice,
          canMergeBoth,
          canPickMessages,
          key,
          conversationId: convId,
          title,
          commonPrefix,
          localSide,
          localDeviceName: cfg.deviceName || localSide,
          localSteps,
          localMtimeMs: (localBefore.entry && localBefore.entry.mtimeMs) || 0,
          localAddedSteps: addedFromLocal,
          localMessages: inspected ? inspected.localMessages : [],
          remoteSide,
          remoteDeviceName,
          remoteSteps,
          remoteMtimeMs: (remoteEntry && remoteEntry.mtimeMs) || 0,
          remoteAddedSteps: addedFromRemote,
          remoteMessages: inspected ? inspected.remoteMessages : []
        });
        if (decision && decision.applyToAll && decision.choice && decision.choice !== 'custom_messages' && !decision.cancelled && batchState) {
          batchState.choice = decision.choice;
        }
      } else {
        // Non-interactive (Auto-Sync or CLI) in 'ask' mode: NEVER silently overwrite local chat!
        decision = { choice: 'skip', autoSkipped: true };
      }
    }

    if (decision && decision.cancelled) {
      throw new Error('Sync cancelled by user');
    }
    const choice = (decision && decision.choice) || 'skip';

    if (choice === 'skip') {
      if (baseEntry) localBaseOverrides[key] = cloneEntry(baseEntry);
      else delete localBaseOverrides[key];
      const why = decision && decision.autoSkipped
        ? ' — skipped so PC is never overwritten automatically (click Sync Now to choose)'
        : ' — skipped';
      this.log(`[Protect] "${title}" differs between PC (Main) & ${remoteSide} (${localSteps} vs ${remoteSteps} steps)${why}`);
      return { chatsChanged: false, mergedDelta: 0, pulledDelta: 0 };
    }

    if (choice === 'keep_local') {
      scanner.saveConflictBackup(key, remoteBytes, false, remoteDeviceName);
      if (isPullOnly(normDir)) {
        if (baseEntry) localBaseOverrides[key] = cloneEntry(baseEntry);
        else delete localBaseOverrides[key];
        this.log(`[Main PC] "${title}": kept PC version (${localSteps} steps); ignored ${remoteSide} pull`);
        return { chatsChanged: false, mergedDelta: 0, pulledDelta: 0 };
      }
      const rIdx = (dl && dl.rowIndex) || computeConversationRowIndex(remoteBytes, this.configStore.tempDir);
      if (rIdx) remoteRowIndexByKey.set(key, rIdx);
      verifiedAgainstRemoteKeys.add(key);
      if (mRes && commonPrefix >= 0 && localSteps >= remoteSteps) {
        mergeCommonPrefixByKey.set(key, commonPrefix);
      }
      if (localItems.has(key) && localItems.get(key).entry) {
        localItems.get(key).entry.mtimeMs = Math.max(localItems.get(key).entry.mtimeMs || 0, Date.now());
      }
      if (!effectivePushKeys.includes(key)) effectivePushKeys.push(key);
      this.log(`[Main PC] "${title}": kept PC version (${localSteps} steps); syncing PC -> ${remoteSide}`);
      return { chatsChanged: false, mergedDelta: 1, pulledDelta: 0 };
    }

    if (choice === 'keep_remote') {
      // ALWAYS save a full standalone backup of local PC chat before replacing!
      scanner.saveConflictBackup(key, localBefore.readBytes(), false, cfg.deviceName);
      const adopted = (dl && dl.pureFastForward)
        ? remoteBytes
        : (mRes && mRes.status === 'fast_forward_remote' && mRes.mergedBytes)
          ? mRes.mergedBytes
          : (adoptRemoteDbPreservingLocalMeta(localBefore.readBytes(), remoteBytes, this.configStore.tempDir) || remoteBytes);
      const mtime = (remoteEntry && remoteEntry.mtimeMs) || Date.now();
      try {
        scanner.writePulledItem(key, adopted, mtime);
      } catch (we) {
        if (baseEntry) localBaseOverrides[key] = cloneEntry(baseEntry);
        else delete localBaseOverrides[key];
        this.log(`[WARN] "${title}": ${we.message} — skipped safely`);
        return { chatsChanged: false, mergedDelta: 0, pulledDelta: 0 };
      }
      const dig = (dl && dl.pureFastForward && dl.digest)
        ? dl.digest
        : computeConversationDigest(adopted, this.configStore.tempDir);
      const finalSteps = dig ? dig.stepCount : remoteSteps;
      updateConversationSummaryStepCount(cfg.appDataDir, convId, finalSteps, true);
      const rIdx = (dl && dl.rowIndex) || computeConversationRowIndex(adopted, this.configStore.tempDir);
      if (rIdx) saveConversationRowIndex(this.configStore.syncHome, convId, rIdx);
      const ov = cloneEntry(remoteEntry) || { ...localBefore.entry };
      ov.sha256 = sha256Buffer(adopted);
      if (dig) {
        ov.contentHash = dig.contentHash;
        ov.stepCount = dig.stepCount;
        if (dig.genCount) ov.genCount = dig.genCount;
        if (dig.execCount) ov.execCount = dig.execCount;
        if (dig.parentCount) ov.parentCount = dig.parentCount;
        if (dig.battleCount) ov.battleCount = dig.battleCount;
      }
      localBaseOverrides[key] = ov;
      const viaTxt = (dl && dl.viaDelta) ? ` via ${fmtSize(dl.transferBytes)} delta` : '';
      this.log(`[Chat] "${title}": updated to ${remoteSide} version (${finalSteps} steps${viaTxt}; PC copy backed up)`);
      return { chatsChanged: true, mergedDelta: 0, pulledDelta: 1 };
    }

    if (choice === 'custom_messages' && mRes) {
      const cRes = buildCustomMergedConversationDb(
        localBefore.readBytes(),
        remoteBytes,
        commonPrefix,
        decision.selectedLocalStepIdxs || [],
        decision.selectedRemoteStepIdxs || [],
        this.configStore.tempDir
      );
      if (cRes) {
        scanner.saveConflictBackup(key, localBefore.readBytes(), false, cfg.deviceName);
        try {
          scanner.writePulledItem(key, cRes.mergedBytes, Date.now());
        } catch (we) {
          if (baseEntry) localBaseOverrides[key] = cloneEntry(baseEntry);
          else delete localBaseOverrides[key];
          this.log(`[WARN] "${title}": ${we.message} — skipped safely`);
          return { chatsChanged: false, mergedDelta: 0, pulledDelta: 0 };
        }
        updateConversationSummaryStepCount(cfg.appDataDir, convId, cRes.mergedSteps, true);
        const customEntry = {
          key,
          sha256: sha256Buffer(cRes.mergedBytes),
          contentHash: cRes.contentHash,
          stepCount: cRes.mergedSteps,
          ...(cRes.digest && cRes.digest.genCount ? { genCount: cRes.digest.genCount } : {}),
          ...(cRes.digest && cRes.digest.execCount ? { execCount: cRes.digest.execCount } : {}),
          ...(cRes.digest && cRes.digest.parentCount ? { parentCount: cRes.digest.parentCount } : {}),
          ...(cRes.digest && cRes.digest.battleCount ? { battleCount: cRes.digest.battleCount } : {}),
          size: cRes.mergedBytes.length,
          mtimeMs: Date.now(),
          deleted: false,
          deviceId: cfg.deviceId,
          category: 'chats',
          project: ''
        };
        localItems.set(key, { entry: customEntry, readBytes: () => cRes.mergedBytes });
        if (isPullOnly(normDir)) {
          if (remoteEntry) localBaseOverrides[key] = cloneEntry(remoteEntry);
          else if (baseEntry) localBaseOverrides[key] = cloneEntry(baseEntry);
        } else {
          localBaseOverrides[key] = customEntry;
        }
        verifiedAgainstRemoteKeys.add(key);
        if (cRes.mergedSteps >= remoteSteps) mergeCommonPrefixByKey.set(key, commonPrefix);
        const rIdx = (dl && dl.rowIndex) || computeConversationRowIndex(remoteBytes, this.configStore.tempDir);
        if (rIdx) remoteRowIndexByKey.set(key, rIdx);
        if (!isPullOnly(normDir) && !effectivePushKeys.includes(key)) effectivePushKeys.push(key);
        this.log(`[Conflict] "${title}": kept selected messages (+${cRes.selectedLocalCount} PC & +${cRes.selectedRemoteCount} ${remoteSide} steps -> ${cRes.mergedSteps} total)`);
        return { chatsChanged: true, mergedDelta: 1, pulledDelta: 0 };
      }
    }

    // merge_both (chronological merge of all messages from both devices)
    if (!mRes || !mRes.mergedBytes) {
      // Fallback: protect PC (Main) if merge isn't applicable
      if (baseEntry) localBaseOverrides[key] = cloneEntry(baseEntry);
      else delete localBaseOverrides[key];
      this.log(`[Protect] "${title}": cannot merge non-trajectory chat; kept PC version safe`);
      return { chatsChanged: false, mergedDelta: 0, pulledDelta: 0 };
    }
    scanner.saveConflictBackup(key, localBefore.readBytes(), false, cfg.deviceName);
    try {
      scanner.writePulledItem(key, mRes.mergedBytes, Date.now());
    } catch (we) {
      if (baseEntry) localBaseOverrides[key] = cloneEntry(baseEntry);
      else delete localBaseOverrides[key];
      this.log(`[WARN] "${title}": ${we.message} — skipped safely`);
      return { chatsChanged: false, mergedDelta: 0, pulledDelta: 0 };
    }
    updateConversationSummaryStepCount(cfg.appDataDir, convId, mRes.mergedSteps);
    const mergedDigest = computeConversationDigest(mRes.mergedBytes, this.configStore.tempDir);
    const mergedEntry = {
      key,
      sha256: sha256Buffer(mRes.mergedBytes),
      contentHash: mRes.contentHash,
      stepCount: mRes.mergedSteps,
      ...(mergedDigest && mergedDigest.genCount ? { genCount: mergedDigest.genCount } : {}),
      ...(mergedDigest && mergedDigest.execCount ? { execCount: mergedDigest.execCount } : {}),
      ...(mergedDigest && mergedDigest.parentCount ? { parentCount: mergedDigest.parentCount } : {}),
      ...(mergedDigest && mergedDigest.battleCount ? { battleCount: mergedDigest.battleCount } : {}),
      size: mRes.mergedBytes.length,
      mtimeMs: Date.now(),
      deleted: false,
      deviceId: cfg.deviceId,
      category: 'chats',
      project: ''
    };
    localItems.set(key, { entry: mergedEntry, readBytes: () => mRes.mergedBytes });
    if (isPullOnly(normDir)) {
      if (remoteEntry) localBaseOverrides[key] = cloneEntry(remoteEntry);
      else if (baseEntry) localBaseOverrides[key] = cloneEntry(baseEntry);
    } else {
      localBaseOverrides[key] = mergedEntry;
    }
    verifiedAgainstRemoteKeys.add(key);
    mergeCommonPrefixByKey.set(key, commonPrefix);
    const rIdx = (dl && dl.rowIndex) || computeConversationRowIndex(remoteBytes, this.configStore.tempDir);
    if (rIdx) remoteRowIndexByKey.set(key, rIdx);
    if (!isPullOnly(normDir) && !effectivePushKeys.includes(key)) effectivePushKeys.push(key);
    const viaTxt = (dl && dl.viaDelta) ? ` via ${fmtSize(dl.transferBytes)} delta` : '';
    this.log(`[Merge] "${title}": merged +${addedFromLocal} PC & +${addedFromRemote} ${remoteSide} messages${viaTxt} -> ${mRes.mergedSteps} total`);
    return { chatsChanged: true, mergedDelta: 1, pulledDelta: 0 };
  }

  async _handleConversationDbSync({
    cfg, scanner, provider, key, localBefore, remoteEntry, baseEntry, remoteManifest,
    step, totalSteps, labelPrefix, interactive, isAuto, normDir,
    localItems, localBaseOverrides, effectivePushKeys, verifiedAgainstRemoteKeys,
    mergeCommonPrefixByKey, remoteRowIndexByKey, batchState
  }) {
    const fmtSize = b => b >= 1024 * 1024 ? `${(b / (1024 * 1024)).toFixed(2)} MB` : b >= 1024 ? `${(b / 1024).toFixed(1)} KB` : `${b} B`;
    const mtime = (remoteEntry && remoteEntry.mtimeMs) || Date.now();
    const dl = await this._downloadRemoteConversation(
      provider, key, remoteEntry, localBefore, baseEntry, step, totalSteps, labelPrefix
    );
    const remoteBytes = dl.bytes;

    if (!localBefore) {
      // Paranoid safety guard: NEVER blindly overwrite an existing chat file on disk!
      try {
        const diskTarget = scanner.resolveLocalTarget(key);
        if (fs.existsSync(diskTarget)) {
          this.log(`[Protect] Refused to overwrite existing local chat ${key} (missing from scan index)`);
          if (baseEntry) localBaseOverrides[key] = cloneEntry(baseEntry);
          return { chatsChanged: false, mergedDelta: 0, pulledDelta: 0 };
        }
      } catch {}
      scanner.writePulledItem(key, remoteBytes, mtime);
      const deltaNote = dl.deltaCount > 0 ? ` + ${dl.deltaCount} delta(s)` : '';
      this.log(`↓ Pulled ${key} (${fmtSize(dl.transferBytes)}${deltaNote}) [${step}/${totalSteps}]`);
      const dig = dl.digest || computeConversationDigest(remoteBytes, this.configStore.tempDir);
      const rIdx = dl.rowIndex || computeConversationRowIndex(remoteBytes, this.configStore.tempDir);
      if (rIdx) saveConversationRowIndex(this.configStore.syncHome, conversationIdFromKey(key), rIdx);
      if (dig) {
        updateConversationSummaryStepCount(cfg.appDataDir, conversationIdFromKey(key), dig.stepCount);
        const ov = cloneEntry(remoteEntry) || { key };
        ov.contentHash = dig.contentHash;
        ov.stepCount = dig.stepCount;
        localBaseOverrides[key] = ov;
      }
      return { chatsChanged: true, mergedDelta: 0, pulledDelta: 1 };
    }

    const localUnmodifiedVsBase = Boolean(
      baseEntry && !baseEntry.deleted && (
        (localBefore.entry.contentHash && baseEntry.contentHash)
          ? (localBefore.entry.contentHash === baseEntry.contentHash)
          : (localBefore.entry.sha256 === baseEntry.sha256)
      )
    );

    const mRes = mergeConversationDb(localBefore.readBytes(), remoteBytes, this.configStore.tempDir);
    if (!mRes) {
      return this._resolveChatDifference({
        cfg, scanner, key, localBefore, remoteEntry, remoteBytes, baseEntry, remoteManifest,
        mRes: null, dl, diffType: 'remote_different', localUnmodifiedVsBase, interactive, isAuto, normDir,
        localItems, localBaseOverrides, effectivePushKeys, verifiedAgainstRemoteKeys,
        mergeCommonPrefixByKey, remoteRowIndexByKey, batchState
      });
    }

    if (mRes.status === 'unchanged') {
      this.log(`[Skip] ${key}: chat unchanged (${mRes.localSteps} steps)`);
      const rIdx = dl.rowIndex || computeConversationRowIndex(remoteBytes, this.configStore.tempDir);
      if (rIdx) saveConversationRowIndex(this.configStore.syncHome, conversationIdFromKey(key), rIdx);
      const ov = cloneEntry(remoteEntry) || { ...localBefore.entry };
      ov.contentHash = mRes.contentHash;
      ov.stepCount = mRes.localSteps;
      localBaseOverrides[key] = ov;
      return { chatsChanged: false, mergedDelta: 0, pulledDelta: 0 };
    }

    if (mRes.status === 'local_ahead') {
      if (normDir === 'pull_new') {
        if (baseEntry) localBaseOverrides[key] = cloneEntry(baseEntry);
        else delete localBaseOverrides[key];
        this.log(`[Keep] ${key}: local ahead by +${mRes.addedFromLocal} message(s) (waiting for manual Sync to push)`);
        return { chatsChanged: false, mergedDelta: 0, pulledDelta: 0 };
      }
      // If local wasn't modified since base (or user explicitly requested Pull), remote has FEWER steps
      // (e.g., reverted/compacted on the other device) — ALWAYS route through difference check!
      if (localUnmodifiedVsBase || normDir === 'pull') {
        return this._resolveChatDifference({
          cfg, scanner, key, localBefore, remoteEntry, remoteBytes, baseEntry, remoteManifest,
          mRes, dl, diffType: 'remote_behind', localUnmodifiedVsBase, interactive, isAuto, normDir,
          localItems, localBaseOverrides, effectivePushKeys, verifiedAgainstRemoteKeys,
          mergeCommonPrefixByKey, remoteRowIndexByKey, batchState
        });
      }
      this.log(`[Push] ${key}: local ahead by +${mRes.addedFromLocal} messages (${mRes.localSteps} total)`);
      verifiedAgainstRemoteKeys.add(key);
      const rIdx = dl.rowIndex || computeConversationRowIndex(remoteBytes, this.configStore.tempDir);
      if (rIdx) remoteRowIndexByKey.set(key, rIdx);
      if (!effectivePushKeys.includes(key)) effectivePushKeys.push(key);
      return { chatsChanged: false, mergedDelta: 0, pulledDelta: 0 };
    }

    const diffType = mRes.status === 'fast_forward_remote' ? 'remote_ahead' : 'diverged';
    return this._resolveChatDifference({
      cfg, scanner, key, localBefore, remoteEntry, remoteBytes, baseEntry, remoteManifest,
      mRes, dl, diffType, localUnmodifiedVsBase, interactive, isAuto, normDir,
      localItems, localBaseOverrides, effectivePushKeys, verifiedAgainstRemoteKeys,
      mergeCommonPrefixByKey, remoteRowIndexByKey, batchState
    });
  }

  async _resolveLegacyPbDifference({
    cfg, scanner, key, localBefore, remoteEntry, remoteBytes, baseEntry, remoteManifest,
    interactive, normDir, localBaseOverrides, effectivePushKeys, batchState
  }) {
    const convId = conversationIdFromKey(key);
    const title = getConversationTitle(cfg.appDataDir, convId) || convId;
    const mode = cfg.chatConflictMode || 'ask';
    const localSide = inferSideLabel(cfg.deviceId, cfg.platform, 'PC');
    const remoteSide = inferSideLabel(
      remoteEntry && remoteEntry.deviceId,
      remoteManifest && remoteManifest.updatedByPlatform,
      localSide === 'PC' ? 'Android' : 'PC'
    );
    const remoteDeviceName = (remoteEntry && remoteEntry.deviceId) || remoteSide;
    const pcChoice = (localSide === 'PC') ? 'keep_local' : (remoteSide === 'PC' ? 'keep_remote' : 'keep_local');

    const localUnmodifiedVsBase = Boolean(
      baseEntry && !baseEntry.deleted && (
        (localBefore.entry.contentHash && baseEntry.contentHash)
          ? (localBefore.entry.contentHash === baseEntry.contentHash)
          : (localBefore.entry.sha256 === baseEntry.sha256)
      )
    );

    let decision = { choice: pcChoice };
    if (localUnmodifiedVsBase && remoteSide === 'PC' && mode !== 'keep_local') {
      // The PC (Main) updated this legacy chat and this device made no changes since the
      // last sync: follow the PC version (local copy backed up) without asking again.
      decision = { choice: 'keep_remote', followMain: true };
    } else if (mode === 'pc_wins') {
      decision = { choice: pcChoice };
    } else if (mode === 'keep_local') {
      decision = { choice: 'keep_local' };
    } else if (mode === 'keep_remote') {
      decision = { choice: 'keep_remote' };
    } else if (mode === 'auto_merge') {
      decision = ((localBefore.entry.mtimeMs || 0) >= ((remoteEntry && remoteEntry.mtimeMs) || 0))
        ? { choice: 'keep_local' }
        : { choice: 'keep_remote' };
    } else if (mode === 'ask') {
      if (batchState && batchState.choice && batchState.choice !== 'merge_both') {
        decision = { choice: batchState.choice, fromBatch: true };
      } else if (interactive) {
        decision = await this._askUserConflict({
          kind: 'chat_pb',
          diffType: 'legacy_pb',
          primarySide: 'PC',
          defaultChoice: pcChoice,
          canMergeBoth: false,
          canPickMessages: false,
          key,
          conversationId: convId,
          title,
          commonPrefix: 0,
          localSide,
          localDeviceName: cfg.deviceName || localSide,
          localSteps: 0,
          localSize: localBefore.entry ? localBefore.entry.size : 0,
          localMtimeMs: (localBefore.entry && localBefore.entry.mtimeMs) || 0,
          localAddedSteps: 0,
          localMessages: [],
          remoteSide,
          remoteDeviceName,
          remoteSteps: 0,
          remoteSize: remoteBytes.length,
          remoteMtimeMs: (remoteEntry && remoteEntry.mtimeMs) || 0,
          remoteAddedSteps: 0,
          remoteMessages: []
        });
        if (decision && decision.applyToAll && decision.choice && decision.choice !== 'custom_messages' && !decision.cancelled && batchState) {
          batchState.choice = decision.choice;
        }
      } else {
        decision = { choice: 'skip', autoSkipped: true };
      }
    }

    if (decision && decision.cancelled) throw new Error('Sync cancelled by user');
    const choice = (decision && decision.choice) || 'skip';
    if (choice === 'skip') {
      if (baseEntry) localBaseOverrides[key] = cloneEntry(baseEntry);
      else delete localBaseOverrides[key];
      this.log(`[Protect] Legacy chat "${title}" differs between PC (Main) & ${remoteSide} — skipped`);
      return { chatsChanged: false, pulledDelta: 0 };
    }
    if (choice === 'keep_local') {
      scanner.saveConflictBackup(key, remoteBytes, false, remoteDeviceName);
      if (isPullOnly(normDir)) {
        if (baseEntry) localBaseOverrides[key] = cloneEntry(baseEntry);
        else delete localBaseOverrides[key];
        return { chatsChanged: false, pulledDelta: 0 };
      }
      if (!effectivePushKeys.includes(key)) effectivePushKeys.push(key);
      this.log(`[Main PC] Legacy chat "${title}": kept PC version; syncing PC -> ${remoteSide}`);
      return { chatsChanged: false, pulledDelta: 0 };
    }
    scanner.saveConflictBackup(key, localBefore.readBytes(), false, cfg.deviceName);
    scanner.writePulledItem(key, remoteBytes, (remoteEntry && remoteEntry.mtimeMs) || Date.now());
    this.log(`[Chat] Legacy chat "${title}": updated to ${remoteSide} version (PC copy backed up)`);
    return { chatsChanged: true, pulledDelta: 1 };
  }

  async _runGlobalStorePhase(cfg, state, scanner, normDir, dryRun, providerOverride, runOpts = {}) {
    const interactive = Boolean(runOpts && runOpts.interactive);
    const isAuto = Boolean(runOpts && runOpts.isAuto);
    const prevBaseEntries = {};
    for (const [k, e] of Object.entries(state.baseEntries || {})) {
      prevBaseEntries[k] = cloneEntry(e);
    }
    const provider = this._createProvider(cfg, providerOverride);
    if (typeof provider.setAbortSignal === 'function' && this.activeAbort) {
      provider.setAbortSignal(this.activeAbort.signal);
    }
    this._progress(`Connecting to ${provider.id}...`, 0, 0);
    const storeCacheKey = typeof provider.getStoreCacheKey === 'function' ? provider.getStoreCacheKey() : '';
    const canUseCache = Boolean(
      storeCacheKey && state.lastRemoteStoreKey === storeCacheKey
      && state.lastRemoteHeadSha && state.lastRemoteManifest
    );
    const remoteManifest = canUseCache
      ? await provider.fetchRemoteManifest(state.lastRemoteHeadSha, state.lastRemoteManifest)
      : await provider.fetchRemoteManifest();
    const saveRemoteCache = () => {
      if (storeCacheKey && provider.lastHeadSha && provider.lastRemoteManifest) {
        state.lastRemoteStoreKey = storeCacheKey;
        state.lastRemoteHeadSha = provider.lastHeadSha;
        state.lastRemoteManifest = provider.lastRemoteManifest;
      }
    };

    // Ultra-fast app-open pull short-circuit: remote HEAD SHA has not moved since last sync,
    // so there is zero new remote content to pull — skip scanning local SQLite DBs!
    const prevBaseCount = Object.keys(state.baseEntries || {}).length;
    if (!dryRun && normDir === 'pull_new' && provider.usedFastPath && prevBaseCount > 0) {
      return {
        planJson: {
          pushCount: 0, pullCount: 0, mergeCount: 0, deleteLocalCount: 0, deleteRemoteCount: 0,
          conflictCount: 0, unchangedCount: prevBaseCount,
          toPush: [], toPull: [], toMerge: [], toDeleteLocal: [], toDeleteRemote: [], conflicts: []
        },
        chatsChanged: false,
        registryChanged: false
      };
    }

    let registryChanged = false;

    // Pre-merge project-registry.json BEFORE scanning local files so dedicated-repo
    // projects never accidentally leak into the global sync repository!
    if (!dryRun && cfg.syncProjectRegistry !== false && normDir !== 'push') {
      const remoteRegEntry = remoteManifest.entries && remoteManifest.entries[PROJECT_REGISTRY_KEY];
      if (remoteRegEntry && !remoteRegEntry.deleted) {
        const localRegNow = exportProjectRegistryJson(cfg);
        const localRegHash = localRegNow ? computeProjectRegistryContentHash(localRegNow) : '';
        if (!remoteRegEntry.contentHash || remoteRegEntry.contentHash !== localRegHash) {
          try {
            const regBytes = await provider.downloadFile(PROJECT_REGISTRY_KEY, remoteRegEntry);
            const added = mergeProjectRegistryJson(regBytes, cfg);
            if (added > 0) {
              registryChanged = true;
              this.configStore.saveConfig(cfg);
              this.log(`[Registry] Synced ${added} project repo mapping(s) from remote`);
            }
          } catch {}
        }
      }
    }

    this._progress('Scanning local chats & shared files...', 0, 0);
    const localItems = scanner.scan(false);
    const localMap = {};
    for (const [k, v] of localItems.entries()) localMap[k] = v.entry;
    const excludedProjects = scanner.getExcludedGlobalProjects();
    const protectedKeys = scanner.getProtectedLocalKeys();
    for (const [pk, reason] of scanner.getProtectedLocalReasons().entries()) {
      this.log(`[Protect] Skipped ${pk}: ${reason} (kept safe from overwrite)`);
    }

    const plan = planSync(state.baseEntries || {}, localMap, remoteManifest.entries || {}, cfg, normDir, excludedProjects, protectedKeys);
    const planJson = {
      pushCount: plan.pushCount,
      pullCount: plan.pullCount,
      mergeCount: plan.mergeCount,
      deleteLocalCount: plan.deleteLocalCount,
      deleteRemoteCount: plan.deleteRemoteCount,
      conflictCount: plan.conflictCount,
      unchangedCount: plan.unchangedCount,
      toPush: plan.toPush,
      toPull: plan.toPull,
      toMerge: plan.toMerge,
      toDeleteLocal: plan.toDeleteLocal,
      toDeleteRemote: plan.toDeleteRemote,
      conflicts: plan.conflicts
    };

    if (dryRun) {
      return { planJson, chatsChanged: false, registryChanged };
    }

    const deferredKeys = plan.deferredKeys || new Set();

    if (!plan.hasChanges()) {
      state.baseEntries = {};
      for (const [k, e] of Object.entries(remoteManifest.entries || {})) {
        if (protectedKeys.has(k) || deferredKeys.has(k)) continue;
        if (e && !e.deleted) state.baseEntries[k] = cloneEntry(e);
      }
      for (const pk of protectedKeys) {
        if (prevBaseEntries[pk] && !prevBaseEntries[pk].deleted) {
          state.baseEntries[pk] = cloneEntry(prevBaseEntries[pk]);
        }
      }
      for (const dk of deferredKeys) {
        if (prevBaseEntries[dk] && !prevBaseEntries[dk].deleted) {
          state.baseEntries[dk] = cloneEntry(prevBaseEntries[dk]);
        }
      }
      saveRemoteCache();
      return { planJson, chatsChanged: false, registryChanged };
    }

    const conflictByKey = new Map(plan.conflicts.map(c => [c.key, c]));
    const totalSteps = plan.toPull.length + plan.toMerge.length + plan.toDeleteLocal.length + plan.toPush.length + plan.toDeleteRemote.length;
    let step = 0;
    let chatsChanged = false;

    const nextManifest = {
      schemaVersion: 1,
      updatedAt: Date.now(),
      updatedByDeviceId: cfg.deviceId,
      updatedByDeviceName: cfg.deviceName,
      updatedByPlatform: cfg.platform || process.platform,
      entries: {}
    };
    for (const [k, e] of Object.entries(remoteManifest.entries || {})) {
      nextManifest.entries[k] = cloneEntry(e);
    }
    const localBaseOverrides = {};
    const effectivePushKeys = [...plan.toPush];
    const verifiedAgainstRemoteKeys = new Set();
    const mergeCommonPrefixByKey = new Map();
    const remoteRowIndexByKey = new Map();
    const pendingRowIndexSaves = new Map();
    const extraRemoteDeletes = [];
    const batchState = { choice: null };
    let actualMergedCount = 0;
    let actualPulledCount = 0;

    // 1. Apply pulls (every existing local chat goes through _handleConversationDbSync / _resolveLegacyPbDifference!)
    const fmtSize = b => b >= 1024 * 1024 ? `${(b / (1024 * 1024)).toFixed(2)} MB` : b >= 1024 ? `${(b / 1024).toFixed(1)} KB` : `${b} B`;
    for (const key of plan.toPull) {
      step++;
      const remoteEntry = remoteManifest.entries[key];
      const baseEntry = state.baseEntries && state.baseEntries[key];
      const mtime = remoteEntry ? remoteEntry.mtimeMs : Date.now();
      const localBefore = localItems.get(key);

      if (isConversationDbKey(key)) {
        const res = await this._handleConversationDbSync({
          cfg, scanner, provider, key, localBefore, remoteEntry, baseEntry, remoteManifest,
          step, totalSteps, labelPrefix: 'Pulling', interactive, isAuto, normDir,
          localItems, localBaseOverrides, effectivePushKeys, verifiedAgainstRemoteKeys,
          mergeCommonPrefixByKey, remoteRowIndexByKey, batchState
        });
        if (res.chatsChanged) chatsChanged = true;
        actualMergedCount += res.mergedDelta;
        actualPulledCount += res.pulledDelta;
        continue;
      }

      const estSize = effectiveWireSize(remoteEntry);
      this._progress(`Pulling ${key}`, step, totalSteps, { direction: 'pull', name: key, loaded: 0, total: estSize, pct: 0 });
      const remoteBytes = await provider.downloadFile(key, remoteEntry, fp => {
        this._progress(`Pulling ${key}`, step, totalSteps, fp);
      });
      this._progress(`Pulled ${key}`, step, totalSteps, { direction: 'pull', name: key, loaded: remoteBytes.length, total: remoteBytes.length, pct: 100 });

      if (isConversationPbKey(key)) {
        if (!localBefore) {
          try {
            const diskTarget = scanner.resolveLocalTarget(key);
            if (fs.existsSync(diskTarget)) {
              this.log(`[Protect] Refused to overwrite existing legacy chat ${key}`);
              if (baseEntry) localBaseOverrides[key] = cloneEntry(baseEntry);
              continue;
            }
          } catch {}
        } else {
          const pbRes = await this._resolveLegacyPbDifference({
            cfg, scanner, key, localBefore, remoteEntry, remoteBytes, baseEntry, remoteManifest,
            interactive, normDir, localBaseOverrides, effectivePushKeys, batchState
          });
          if (pbRes.chatsChanged) chatsChanged = true;
          actualPulledCount += pbRes.pulledDelta;
          continue;
        }
      }

      const conflict = conflictByKey.get(key);
      if (conflict && localBefore && key !== SUMMARIES_KEY && key !== PROJECT_REGISTRY_KEY) {
        scanner.saveConflictBackup(key, localBefore.readBytes(), conflict.resolution === 'keep_both', cfg.deviceName);
      }

      scanner.writePulledItem(key, remoteBytes, mtime);
      actualPulledCount++;
      this.log(`↓ Pulled ${key} (${fmtSize(remoteBytes.length)}) [${step}/${totalSteps}]`);
      if (key === PROJECT_REGISTRY_KEY) {
        registryChanged = true;
      } else if (key.startsWith(CHATS_PREFIX)) {
        chatsChanged = true;
      }
    }

    // 2. Smart message-level & JSON merges (toMerge)
    for (const key of plan.toMerge) {
      step++;
      const remoteEntry = remoteManifest.entries[key];
      const baseEntry = state.baseEntries && state.baseEntries[key];
      const mtime = remoteEntry ? remoteEntry.mtimeMs : Date.now();
      const localBefore = localItems.get(key);

      if (isConversationDbKey(key)) {
        const res = await this._handleConversationDbSync({
          cfg, scanner, provider, key, localBefore, remoteEntry, baseEntry, remoteManifest,
          step, totalSteps, labelPrefix: 'Merging', interactive, isAuto, normDir,
          localItems, localBaseOverrides, effectivePushKeys, verifiedAgainstRemoteKeys,
          mergeCommonPrefixByKey, remoteRowIndexByKey, batchState
        });
        if (res.chatsChanged) chatsChanged = true;
        actualMergedCount += res.mergedDelta;
        actualPulledCount += res.pulledDelta;
        continue;
      }

      const estSize = effectiveWireSize(remoteEntry);
      this._progress(`Pulling to merge ${key}`, step, totalSteps, { direction: 'pull', name: key, loaded: 0, total: estSize, pct: 0 });
      const remoteBytes = await provider.downloadFile(key, remoteEntry, fp => {
        this._progress(`Pulling to merge ${key}`, step, totalSteps, fp);
      });
      this._progress(`Merging ${key}`, step, totalSteps, { direction: 'pull', name: key, loaded: remoteBytes.length, total: remoteBytes.length, pct: 100 });

      if (key === SUMMARIES_KEY) {
        const remoteHash = (remoteEntry && remoteEntry.contentHash) || computeSummariesContentHash(remoteBytes);
        scanner.writePulledItem(key, remoteBytes, mtime);
        const mergedSum = exportSummariesJson(cfg.appDataDir, this.configStore.tempDir);
        const mergedHash = mergedSum ? computeSummariesContentHash(mergedSum) : '';
        if (mergedSum && mergedHash && mergedHash !== remoteHash && !isPullOnly(normDir)) {
          const entry = {
            key, sha256: sha256Buffer(mergedSum), contentHash: mergedHash,
            size: mergedSum.length, mtimeMs: Date.now(), deleted: false,
            deviceId: cfg.deviceId, category: 'chats', project: ''
          };
          localItems.set(key, { entry, readBytes: () => mergedSum });
          if (!effectivePushKeys.includes(key)) effectivePushKeys.push(key);
          actualMergedCount++;
        } else {
          localBaseOverrides[key] = { ...remoteEntry, contentHash: remoteHash || mergedHash };
        }
        chatsChanged = true;
        continue;
      }

      if (key === PROJECT_REGISTRY_KEY) {
        const remoteHash = (remoteEntry && remoteEntry.contentHash) || computeProjectRegistryContentHash(remoteBytes);
        const added = mergeProjectRegistryJson(remoteBytes, cfg);
        if (added > 0) registryChanged = true;
        const mergedReg = exportProjectRegistryJson(cfg);
        const mergedHash = mergedReg ? computeProjectRegistryContentHash(mergedReg) : '';
        if (mergedReg && mergedHash && mergedHash !== remoteHash && !isPullOnly(normDir)) {
          const entry = {
            key, sha256: sha256Buffer(mergedReg), contentHash: mergedHash,
            size: mergedReg.length, mtimeMs: Date.now(), deleted: false,
            deviceId: cfg.deviceId, category: 'chats', project: ''
          };
          localItems.set(key, { entry, readBytes: () => mergedReg });
          if (!effectivePushKeys.includes(key)) effectivePushKeys.push(key);
          actualMergedCount++;
        } else {
          localBaseOverrides[key] = { ...remoteEntry, contentHash: remoteHash || mergedHash };
        }
      }
    }

    // 3. Apply local deletions safely
    for (const key of plan.toDeleteLocal) {
      step++;
      this._progress(`Removing local ${key}`, step, totalSteps);
      scanner.trashLocalItem(key);
      if (isConversationDbKey(key)) {
        deleteConversationRowIndex(this.configStore.syncHome, conversationIdFromKey(key));
      }
      if (key.startsWith(CHATS_PREFIX)) chatsChanged = true;
    }

    // 4. Prepare uploads (using Message-Only Delta packets for updated conversation .db chats!)
    const uploads = new Map();
    for (const key of effectivePushKeys) {
      step++;
      this._progress(`Preparing upload ${key}`, step, totalSteps);
      let item = localItems.get(key);
      if (!item) continue;
      const conflict = conflictByKey.get(key);
      if (conflict && conflict.resolution === 'local_wins') {
        try {
          const re = remoteManifest.entries[key];
          if (re && !re.deleted) {
            const losing = await provider.downloadFile(key, re);
            scanner.saveConflictBackup(key, losing, false, re.deviceId || 'remote');
          }
        } catch {}
      }

      let localBytes = item.readBytes();
      const remoteEntry = remoteManifest.entries && remoteManifest.entries[key];
      const baseEntry = state.baseEntries && state.baseEntries[key];

      if (isConversationDbKey(key) && remoteEntry && !remoteEntry.deleted) {
        let remoteSteps = Number(remoteEntry.stepCount || 0);
        let localSteps = Number(item.entry.stepCount || 0);

        // Guard against stale local overwrite (e.g., Antigravity Core flushing an older in-RAM
        // DB over a freshly pulled chat): NEVER overwrite newer remote messages on bidirectional sync
        // (unless local intentionally deleted interior steps on an unchanged remote).
        if (normDir !== 'push' && remoteSteps > 0 && localSteps < remoteSteps
            && !verifiedAgainstRemoteKeys.has(key)
            && !(conflict && conflict.resolution === 'local_wins')
            && !(baseEntry && baseEntry.contentHash && remoteEntry.contentHash
                 && baseEntry.contentHash === remoteEntry.contentHash
                 && hasStepIdxGap(localBytes, this.configStore.tempDir))) {
          const guardRes = await this._handleConversationDbSync({
            cfg, scanner, provider, key, localBefore: item, remoteEntry, baseEntry, remoteManifest,
            step, totalSteps, labelPrefix: 'Checking', interactive, isAuto, normDir,
            localItems, localBaseOverrides, effectivePushKeys, verifiedAgainstRemoteKeys,
            mergeCommonPrefixByKey, remoteRowIndexByKey, batchState
          });
          if (guardRes.chatsChanged) chatsChanged = true;
          actualMergedCount += guardRes.mergedDelta;
          actualPulledCount += guardRes.pulledDelta;
          // Unless conflict resolution explicitly updated localItems for push (keep_local/merge_both/custom), skip upload!
          if (!verifiedAgainstRemoteKeys.has(key)) {
            continue;
          }
          item = localItems.get(key);
          if (!item) continue;
          localBytes = item.readBytes();
          localSteps = Number(item.entry.stepCount || 0);
        }
        const existingDeltas = Array.isArray(remoteEntry.deltas) ? remoteEntry.deltas : [];
        const existingDeltaBytes = existingDeltas.reduce((acc, d) => acc + Number((d && d.size) || 0), 0);
        const isConcurrentMerge = mergeCommonPrefixByKey.has(key);
        const safeBaseMatch = Boolean(
          verifiedAgainstRemoteKeys.has(key)
          || (baseEntry && baseEntry.contentHash && remoteEntry.contentHash && baseEntry.contentHash === remoteEntry.contentHash)
        );
        const canTryDelta = remoteSteps > 0
          && localSteps >= remoteSteps
          && safeBaseMatch
          && !(conflict && conflict.resolution === 'local_wins')
          && existingDeltas.length < DELTA_MAX_CHAIN
          && existingDeltaBytes < DELTA_MAX_CHAIN_BYTES;

        if (canTryDelta) {
          const convId = conversationIdFromKey(key);
          const prevRowIndex = remoteRowIndexByKey.get(key)
            || loadConversationRowIndex(this.configStore.syncHome, convId);
          const delta = extractConversationDelta(localBytes, {
            fromStep: remoteSteps,
            prevGenCount: isConcurrentMerge ? 0 : Number(remoteEntry.genCount || 0),
            prevExecCount: isConcurrentMerge ? 0 : Number(remoteEntry.execCount || 0),
            prevParentCount: isConcurrentMerge ? 0 : Number(remoteEntry.parentCount || 0),
            prevBattleCount: isConcurrentMerge ? 0 : Number(remoteEntry.battleCount || 0),
            startStepOverride: isConcurrentMerge ? mergeCommonPrefixByKey.get(key) : -1,
            prevRowIndex,
            expectedFromHash: remoteEntry.contentHash || ''
          }, this.configStore.tempDir);

          if (delta && delta.gzippedBytes.length <= DELTA_MAX_PACKET_BYTES) {
            const deltaLen = delta.gzippedBytes.length;
            const fullWireBytes = localBytes.length < 32 * 1024
              ? localBytes.length
              : Math.min(localBytes.length, measureGzipSize(localBytes));
            const maxWorthwhileDelta = Math.floor(fullWireBytes * DELTA_MAX_WIRE_RATIO);
            if (deltaLen <= maxWorthwhileDelta) {
              const seq = existingDeltas.length + 1;
              const deltaKey = makeChatDeltaKey(key, seq, remoteSteps, delta.toStep, delta.toHash);
              uploads.set(deltaKey, delta.gzippedBytes);

              // Preserve base .db's sha256/encoding/chunks on remote; append delta reference!
              const updatedEntry = cloneEntry(remoteEntry);
              updatedEntry.baseStepCount = Number(remoteEntry.baseStepCount || remoteSteps);
              updatedEntry.contentHash = delta.toHash;
              updatedEntry.stepCount = delta.toStep;
              if (delta.genCount) updatedEntry.genCount = delta.genCount;
              if (delta.execCount) updatedEntry.execCount = delta.execCount;
              if (delta.parentCount) updatedEntry.parentCount = delta.parentCount;
              if (delta.battleCount) updatedEntry.battleCount = delta.battleCount;
              updatedEntry.size = localBytes.length;
              updatedEntry.mtimeMs = Date.now();
              updatedEntry.deviceId = cfg.deviceId;
              updatedEntry.deltas = [
                ...existingDeltas.map(d => ({ ...d })),
                {
                  key: deltaKey,
                  fromStep: remoteSteps,
                  toStep: delta.toStep,
                  fromHash: remoteEntry.contentHash || '',
                  toHash: delta.toHash,
                  size: deltaLen,
                  genCount: delta.genCount,
                  execCount: delta.execCount,
                  parentCount: delta.parentCount,
                  battleCount: delta.battleCount
                }
              ];
              nextManifest.entries[key] = updatedEntry;
              delete localBaseOverrides[key];
              if (delta.rowIndex) pendingRowIndexSaves.set(convId, delta.rowIndex);
              const addedSteps = Math.max(0, delta.toStep - remoteSteps);
              const savedPct = fullWireBytes > 0 ? Math.max(0, Math.round((1 - deltaLen / fullWireBytes) * 100)) : 0;
              const exactTag = delta.exactDiff ? ', exact' : '';
              this.log(`↑ Delta ${key}: +${addedSteps} new message step(s) (${fmtSize(deltaLen)} vs ${fmtSize(fullWireBytes)} full, saved ${savedPct}%${exactTag})`);
              continue;
            }
          }
        }

        // Full base push / compaction: clean up any old remote delta blobs for this chat
        if (existingDeltas.length > 0) {
          for (const d of existingDeltas) {
            if (d && d.key) extraRemoteDeletes.push(d.key);
          }
          this.log(`[Compact] ${key}: compacting ${existingDeltas.length} delta(s) into fresh base snapshot`);
        }
      }

      uploads.set(key, localBytes);
      const fullEntry = cloneEntry(item.entry);
      if (isConversationDbKey(key)) {
        fullEntry.baseStepCount = Number(fullEntry.stepCount || 0);
        delete fullEntry.deltas;
        const rIdx = computeConversationRowIndex(localBytes, this.configStore.tempDir);
        if (rIdx) pendingRowIndexSaves.set(conversationIdFromKey(key), rIdx);
      }
      nextManifest.entries[key] = fullEntry;
      delete localBaseOverrides[key];
    }

    const now = Date.now();
    for (const key of plan.toDeleteRemote) {
      const prev = remoteManifest.entries && remoteManifest.entries[key];
      if (prev && Array.isArray(prev.deltas)) {
        for (const d of prev.deltas) {
          if (d && d.key) extraRemoteDeletes.push(d.key);
        }
      }
      nextManifest.entries[key] = {
        key, sha256: '', contentHash: '', size: 0, mtimeMs: now, deleted: true,
        deviceId: cfg.deviceId, category: inferCategory(key), project: inferProject(key)
      };
    }

    const allRemoteDeletes = [...plan.toDeleteRemote, ...extraRemoteDeletes];

    // Reflect actual push/pull/merge counts
    planJson.pushCount = uploads.size;
    planJson.pullCount = actualPulledCount;
    planJson.mergeCount = actualMergedCount;

    if (uploads.size > 0 || allRemoteDeletes.length > 0) {
      const mText = actualMergedCount ? `, ${actualMergedCount} merged` : '';
      const msg = `sync(${cfg.deviceName}): +${uploads.size} pushed, ${actualPulledCount} pulled${mText}, ${plan.toDeleteLocal.length + plan.toDeleteRemote.length} deleted`;
      await provider.applyBatch(
        nextManifest,
        uploads,
        allRemoteDeletes,
        msg,
        (pMsg, cur, tot, fileInfo) => this._progress(pMsg, cur, tot, fileInfo || null),
        line => this.log(line)
      );
      for (const [cid, rIdx] of pendingRowIndexSaves.entries()) {
        saveConversationRowIndex(this.configStore.syncHome, cid, rIdx);
      }
      for (const delKey of plan.toDeleteRemote) {
        if (isConversationDbKey(delKey)) {
          deleteConversationRowIndex(this.configStore.syncHome, conversationIdFromKey(delKey));
        }
      }
    }

    state.baseEntries = {};
    for (const [k, e] of Object.entries(nextManifest.entries)) {
      if (protectedKeys.has(k) || deferredKeys.has(k)) continue;
      if (e && !e.deleted) state.baseEntries[k] = cloneEntry(e);
    }
    for (const [k, e] of Object.entries(localBaseOverrides)) {
      if (e && !e.deleted) state.baseEntries[k] = cloneEntry(e);
    }
    for (const pk of protectedKeys) {
      if (prevBaseEntries[pk] && !prevBaseEntries[pk].deleted) {
        state.baseEntries[pk] = cloneEntry(prevBaseEntries[pk]);
      }
    }
    for (const dk of deferredKeys) {
      if (prevBaseEntries[dk] && !prevBaseEntries[dk].deleted) {
        state.baseEntries[dk] = cloneEntry(prevBaseEntries[dk]);
      }
    }
    saveRemoteCache();
    return { planJson, chatsChanged, registryChanged };
  }

  /**
   * Downloads a remote conversation .db as cheaply as possible:
   *  1. If we already have a local copy and remote has incremental deltas starting from our
   *     local hash (or our shared base hash), downloads ONLY the tiny delta packets (~5-50 KB)
   *     and applies them locally — verified cryptographically against remoteEntry.contentHash!
   *  2. Otherwise (fresh device or mismatch), downloads the full base .db + applies any deltas.
   */
  async _downloadRemoteConversation(provider, key, remoteEntry, localBefore, baseEntry, step, totalSteps, labelPrefix) {
    const deltas = (remoteEntry && Array.isArray(remoteEntry.deltas)) ? remoteEntry.deltas : [];
    const expectedHash = (remoteEntry && remoteEntry.contentHash) || '';

    // Fast Path: try downloading ONLY needed incremental delta packets!
    if (localBefore && deltas.length > 0 && expectedHash) {
      const localHash = (localBefore.entry && localBefore.entry.contentHash) || '';
      const localSteps = Number((localBefore.entry && localBefore.entry.stepCount) || 0);
      const baseHash = (baseEntry && baseEntry.contentHash) || '';

      let matchIdx = -1;
      let pureFastForward = false;
      let truncateTails = false;

      // Exact hash match against local (pure fast-forward append!)
      if (localHash) {
        for (let i = 0; i < deltas.length; i++) {
          if (deltas[i] && deltas[i].fromHash === localHash) {
            matchIdx = i;
            pureFastForward = true;
            break;
          }
        }
      }
      // Exact hash match against shared base (concurrent divergence: reconstruct remote from local prefix!)
      if (matchIdx < 0 && baseHash && baseHash !== localHash) {
        for (let i = 0; i < deltas.length; i++) {
          if (deltas[i] && deltas[i].fromHash === baseHash) {
            matchIdx = i;
            truncateTails = true;
            break;
          }
        }
      }
      // Step-range match fallback (e.g. first delta on top of legacy synced local DB)
      if (matchIdx < 0 && localSteps >= Number(deltas[0].fromStep || 0)) {
        for (let i = 0; i < deltas.length; i++) {
          const d = deltas[i];
          if (d && Number(d.fromStep || 0) <= localSteps && (Number(d.toStep || 0) > localSteps || d.toHash !== localHash)) {
            matchIdx = i;
            truncateTails = true;
            break;
          }
        }
      }

      if (matchIdx >= 0) {
        try {
          const needed = deltas.slice(matchIdx);
          const downloadedBufs = [];
          let transferBytes = 0;
          for (let i = 0; i < needed.length; i++) {
            const dRef = needed[i];
            const dEst = Number(dRef.size || 0);
            const dEntry = { size: dEst, chunks: Number(dRef.chunks || 0) };
            const label = `${labelPrefix} delta ${i + 1}/${needed.length} for ${key}`;
            this._progress(label, step, totalSteps, { direction: 'pull', name: dRef.key, loaded: 0, total: dEst, pct: 0 });
            const buf = await provider.downloadFile(dRef.key, dEntry, fp => {
              this._progress(label, step, totalSteps, fp);
            });
            downloadedBufs.push(buf);
            transferBytes += buf.length;
          }
          const applied = applyConversationDeltas(localBefore.readBytes(), downloadedBufs, this.configStore.tempDir, {
            verifyPrefix: true,
            truncateTails,
            expectedFinalHash: expectedHash
          });
          if (applied) {
            this._progress(`${labelPrefix} ${key}`, step, totalSteps, {
              direction: 'pull', name: key, loaded: transferBytes, total: transferBytes, pct: 100
            });
            return {
              bytes: applied.dbBytes,
              digest: applied.digest,
              rowIndex: applied.rowIndex || null,
              viaDelta: true,
              pureFastForward,
              deltaCount: needed.length,
              transferBytes
            };
          }
        } catch {}
      }
    }

    // Fallback / Fresh Device Path: download base .db + apply all deltas on top
    const estSize = effectiveWireSize(remoteEntry);
    this._progress(`${labelPrefix} ${key}`, step, totalSteps, { direction: 'pull', name: key, loaded: 0, total: estSize, pct: 0 });
    const baseBytes = await provider.downloadFile(key, remoteEntry, fp => {
      this._progress(`${labelPrefix} ${key}`, step, totalSteps, fp);
    });
    let transferBytes = baseBytes.length;

    if (deltas.length > 0) {
      const deltaBufs = [];
      for (let i = 0; i < deltas.length; i++) {
        const dRef = deltas[i];
        const dEntry = { size: Number(dRef.size || 0), chunks: Number(dRef.chunks || 0) };
        const label = `${labelPrefix} delta ${i + 1}/${deltas.length} for ${key}`;
        const buf = await provider.downloadFile(dRef.key, dEntry, fp => {
          this._progress(label, step, totalSteps, fp);
        });
        deltaBufs.push(buf);
        transferBytes += buf.length;
      }
      const applied = applyConversationDeltas(baseBytes, deltaBufs, this.configStore.tempDir, {
        verifyPrefix: true,
        truncateTails: false,
        expectedFinalHash: expectedHash
      }) || applyConversationDeltas(baseBytes, deltaBufs, this.configStore.tempDir, {
        verifyPrefix: false,
        truncateTails: false,
        expectedFinalHash: ''
      });
      if (applied) {
        this._progress(`${labelPrefix} ${key}`, step, totalSteps, {
          direction: 'pull', name: key, loaded: transferBytes, total: transferBytes, pct: 100
        });
        return {
          bytes: applied.dbBytes,
          digest: applied.digest,
          rowIndex: applied.rowIndex || null,
          viaDelta: false,
          pureFastForward: false,
          deltaCount: deltas.length,
          transferBytes
        };
      }
    }

    this._progress(`${labelPrefix} ${key}`, step, totalSteps, {
      direction: 'pull', name: key, loaded: baseBytes.length, total: baseBytes.length, pct: 100
    });
    return {
      bytes: baseBytes,
      digest: null,
      viaDelta: false,
      pureFastForward: false,
      deltaCount: 0,
      transferBytes
    };
  }

  _autoAttachGitRemotes(cfg, scanner) {
    const roots = scanner.resolveProjectRoots();
    const byName = new Map((cfg.projectMappings || []).map(m => [m.name, { ...m }]));
    let changed = false;
    for (const [name, dir] of roots.entries()) {
      const existing = byName.get(name);
      if (existing && existing.githubRepo) continue;
      const git = detectGitHubRemote(dir);
      if (git) {
        if (!existing) {
          byName.set(name, {
            name, localPath: dir, enabled: true,
            githubRepo: git.githubRepo, githubBranch: git.githubBranch,
            githubBasePath: '', githubToken: '', syncDirection: 'bidirectional'
          });
        } else {
          existing.githubRepo = git.githubRepo;
          existing.githubBranch = git.githubBranch;
        }
        changed = true;
      }
    }
    if (changed) {
      cfg.projectMappings = [...byName.values()];
      this.configStore.saveConfig(cfg);
    }
  }
}

module.exports = { SyncEngine };
