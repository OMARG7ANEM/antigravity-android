'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { DEFAULT_IGNORES, sanitizeProjectName } = require('./path-rules');

const MANIFEST_FILENAME = 'sync-manifest.json';
const PAYLOAD_PREFIX = 'payload/';

function defaultSyncHome() {
  return process.env.AGY_SYNC_HOME
    ? path.resolve(process.env.AGY_SYNC_HOME)
    : path.join(os.homedir(), '.gemini', 'antigravity-sync');
}

function defaultAppDataDir() {
  if (process.env.AGY_APP_DATA_DIR) return path.resolve(process.env.AGY_APP_DATA_DIR);
  const primary = path.join(os.homedir(), '.gemini', 'antigravity');
  const alt = path.join(os.homedir(), '.gemini', 'antigravity-app');
  if (fs.existsSync(primary)) return primary;
  if (fs.existsSync(alt)) return alt;
  return primary;
}

function defaultProjectsDir() {
  return process.env.AGY_PROJECTS_DIR
    ? path.resolve(process.env.AGY_PROJECTS_DIR)
    : path.join(os.homedir(), '.gemini', 'config', 'projects');
}

function maskSecret(secret) {
  if (!secret) return '';
  if (secret.length <= 8) return '••••••••';
  return secret.slice(0, 4) + '••••' + secret.slice(-4);
}

function cleanFsPath(p) {
  if (typeof p !== 'string') return '';
  return p.trim().replace(/^["']+|["']+$/g, '').trim();
}

function cleanBasePath(p, fallback = 'antigravity-sync') {
  if (p === undefined || p === null) return fallback;
  return String(p).trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

function normalizeProjectSyncDirection(d) {
  if (d === 'pull_only' || d === 'push_only') return d;
  return 'bidirectional';
}

function normalizeCustomIgnores(raw) {
  if (Array.isArray(raw)) {
    return [...new Set(raw.map(s => String(s || '').trim()).filter(Boolean))];
  }
  if (typeof raw === 'string' && raw.trim()) {
    return [...new Set(raw.split(/[\r\n,]+/).map(s => s.trim()).filter(Boolean))];
  }
  return [];
}

function normalizeMapping(raw, existingTokens, existingDirections, existingOverrides = null) {
  if (!raw || typeof raw !== 'object') return null;
  const name = sanitizeProjectName(raw.name);
  if (!name) return null;
  const localPath = cleanFsPath(raw.localPath);
  const githubRepo = typeof raw.githubRepo === 'string' ? raw.githubRepo.trim() : '';
  if (!localPath && !githubRepo) return null;

  let githubToken = '';
  if (raw.clearGithubToken) {
    githubToken = '';
  } else if (typeof raw.githubToken === 'string' && raw.githubToken.trim() && !raw.githubToken.includes('••••')) {
    githubToken = raw.githubToken.trim();
  } else if (existingTokens && existingTokens.has(name)) {
    githubToken = existingTokens.get(name);
  }

  let syncDirection = normalizeProjectSyncDirection(raw.syncDirection);
  if (!raw.syncDirection && existingDirections && existingDirections.has(name)) {
    syncDirection = existingDirections.get(name);
  }

  const prevOv = existingOverrides && existingOverrides.get(name);
  let maxFileSizeMb = 0;
  if (raw.maxFileSizeMb !== undefined && raw.maxFileSizeMb !== null && raw.maxFileSizeMb !== '') {
    const n = Math.round(Number(raw.maxFileSizeMb));
    if (Number.isFinite(n) && n > 0) maxFileSizeMb = Math.max(1, Math.min(200, n));
  } else if (prevOv && prevOv.maxFileSizeMb > 0 && raw.maxFileSizeMb === undefined) {
    maxFileSizeMb = prevOv.maxFileSizeMb;
  }

  let customIgnores = [];
  if (raw.customIgnores !== undefined) {
    customIgnores = normalizeCustomIgnores(raw.customIgnores);
  } else if (prevOv && Array.isArray(prevOv.customIgnores)) {
    customIgnores = [...prevOv.customIgnores];
  }

  return {
    name,
    localPath,
    enabled: raw.enabled !== false,
    githubRepo,
    githubBranch: (typeof raw.githubBranch === 'string' && raw.githubBranch.trim()) ? raw.githubBranch.trim() : 'main',
    githubBasePath: cleanBasePath(raw.githubBasePath, ''),
    githubToken,
    syncDirection,
    maxFileSizeMb,
    customIgnores
  };
}

function createDefaultConfig() {
  const host = os.hostname() || 'Laptop';
  return {
    deviceId: 'laptop-' + crypto.randomBytes(6).toString('hex'),
    deviceName: host,
    platform: process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux',
    provider: 'github',
    appDataDir: defaultAppDataDir(),
    defaultProjectsDir: defaultProjectsDir(),

    syncChats: true,
    skipSystemLogs: true,
    chatMaxAgeDays: 0,
    skipLegacyPbChats: false,
    excludedChatIds: [],
    syncFiles: true,
    includeDefaultProjects: true,
    syncProjectRegistry: true,
    autoDiscoverGitRepos: true,
    projectParentDirs: [],
    projectMappings: [],
    ignorePatterns: [...DEFAULT_IGNORES],
    maxFileSizeMb: 25,

    conflictPolicy: 'newest',
    chatConflictMode: 'ask',
    propagateDeletes: true,
    propagateChatDeletes: false,
    autoSyncEnabled: false,
    autoSyncIntervalMinutes: 15,
    watchSyncEnabled: false,
    watchProjectsEnabled: false,
    watchDebounceSeconds: 15,
    wifiOnlyProjects: false,

    lanSyncEnabled: false,
    lanSyncPort: 45171,
    lanSyncSecret: '',
    lanPeerUrl: '',
    lanFallbackToCloud: true,
    lanSyncProjects: true,

    githubRepo: '',
    githubBranch: 'main',
    githubBasePath: 'antigravity-sync',
    githubToken: '',

    gdriveFolderName: 'AntigravitySync',
    gdriveFolderId: '',
    gdriveClientId: '',
    gdriveClientSecret: '',
    gdriveRefreshToken: '',
    gdriveAccessToken: '',
    gdriveTokenExpiresAt: 0,

    fileSyncDir: ''
  };
}

function effectiveTokenFor(cfg, project) {
  if (project && project.githubToken && project.githubToken.trim()) {
    return project.githubToken.trim();
  }
  return (cfg && cfg.githubToken) ? cfg.githubToken.trim() : '';
}

function effectiveMaxFileSizeMb(cfg, project) {
  const projLimit = project ? Math.round(Number(project.maxFileSizeMb || 0)) : 0;
  if (Number.isFinite(projLimit) && projLimit > 0) {
    return Math.max(1, Math.min(200, projLimit));
  }
  const globalLimit = Math.round(Number((cfg && cfg.maxFileSizeMb) || 25));
  return Math.max(1, Math.min(200, Number.isFinite(globalLimit) ? globalLimit : 25));
}

function hasGlobalStoreConfigured(cfg) {
  if (!cfg) return false;
  if (cfg.provider === 'github') return Boolean(cfg.githubRepo && cfg.githubRepo.trim() && cfg.githubToken && cfg.githubToken.trim());
  if (cfg.provider === 'gdrive') return Boolean(cfg.gdriveRefreshToken || cfg.gdriveAccessToken);
  if (cfg.provider === 'file') return Boolean(cfg.fileSyncDir && cfg.fileSyncDir.trim());
  return false;
}

class ConfigStore {
  constructor(syncHome) {
    this.syncHome = syncHome || defaultSyncHome();
    this.configFile = path.join(this.syncHome, 'config.json');
    this.stateFile = path.join(this.syncHome, 'state.json');
    this.tempDir = path.join(this.syncHome, 'tmp');
    fs.mkdirSync(this.syncHome, { recursive: true });
    fs.mkdirSync(this.tempDir, { recursive: true });
  }

  loadConfig() {
    const base = createDefaultConfig();
    if (!fs.existsSync(this.configFile)) {
      this.saveConfig(base);
      return base;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.configFile, 'utf8'));
      const merged = { ...base, ...parsed };
      if (!merged.deviceId) merged.deviceId = base.deviceId;
      if (!merged.appDataDir) merged.appDataDir = base.appDataDir;
      if (!merged.defaultProjectsDir) merged.defaultProjectsDir = base.defaultProjectsDir;
      merged.projectParentDirs = Array.isArray(merged.projectParentDirs)
        ? [...new Set(merged.projectParentDirs.map(s => String(s || '').trim()).filter(Boolean))]
        : [];
      merged.projectMappings = Array.isArray(merged.projectMappings)
        ? merged.projectMappings.map(m => normalizeMapping(m, null)).filter(Boolean)
        : [];
      merged.excludedChatIds = Array.isArray(merged.excludedChatIds)
        ? [...new Set(merged.excludedChatIds.map(s => String(s || '').trim()).filter(Boolean))]
        : [];
      merged.chatMaxAgeDays = Math.max(0, Math.min(3650, Math.round(Number(merged.chatMaxAgeDays || 0))));
      merged.watchDebounceSeconds = Math.max(5, Math.min(120, Math.round(Number(merged.watchDebounceSeconds || 15))));
      merged.lanSyncPort = Math.max(1024, Math.min(65535, Math.round(Number(merged.lanSyncPort || 45171))));
      if (!Array.isArray(merged.ignorePatterns) || !merged.ignorePatterns.length) {
        merged.ignorePatterns = [...DEFAULT_IGNORES];
      }
      return merged;
    } catch {
      return base;
    }
  }

  saveConfig(cfg) {
    fs.mkdirSync(this.syncHome, { recursive: true });
    const tmp = this.configFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, this.configFile);
  }

  updateConfig(patch) {
    const cfg = this.loadConfig();
    if (!patch || typeof patch !== 'object') return cfg;

    const strFields = [
      'deviceName', 'githubRepo', 'githubBranch', 'gdriveClientId'
    ];
    for (const k of strFields) {
      if (typeof patch[k] === 'string') cfg[k] = patch[k].trim();
    }
    for (const k of ['appDataDir', 'defaultProjectsDir', 'fileSyncDir']) {
      if (typeof patch[k] === 'string') cfg[k] = cleanFsPath(patch[k]);
    }
    if (typeof patch.provider === 'string' && ['github', 'gdrive', 'file'].includes(patch.provider)) {
      cfg.provider = patch.provider;
    }
    if (typeof patch.githubBasePath === 'string') {
      cfg.githubBasePath = cleanBasePath(patch.githubBasePath, 'antigravity-sync');
    }
    if (typeof patch.gdriveFolderName === 'string' && patch.gdriveFolderName.trim()) {
      const nextName = patch.gdriveFolderName.trim();
      if (nextName !== cfg.gdriveFolderName) {
        cfg.gdriveFolderName = nextName;
        cfg.gdriveFolderId = '';
      }
    }

    const boolFields = [
      'syncChats', 'skipSystemLogs', 'skipLegacyPbChats', 'syncFiles', 'includeDefaultProjects',
      'syncProjectRegistry', 'autoDiscoverGitRepos',
      'propagateDeletes', 'propagateChatDeletes', 'autoSyncEnabled',
      'watchSyncEnabled', 'watchProjectsEnabled', 'wifiOnlyProjects',
      'lanSyncEnabled', 'lanFallbackToCloud', 'lanSyncProjects'
    ];
    for (const k of boolFields) {
      if (typeof patch[k] === 'boolean') cfg[k] = patch[k];
    }
    if (typeof patch.chatMaxAgeDays === 'number' && Number.isFinite(patch.chatMaxAgeDays)) {
      cfg.chatMaxAgeDays = Math.max(0, Math.min(3650, Math.round(patch.chatMaxAgeDays)));
    }
    if (typeof patch.watchDebounceSeconds === 'number' && Number.isFinite(patch.watchDebounceSeconds)) {
      cfg.watchDebounceSeconds = Math.max(5, Math.min(120, Math.round(patch.watchDebounceSeconds)));
    }
    if (typeof patch.lanSyncPort === 'number' && Number.isFinite(patch.lanSyncPort)) {
      cfg.lanSyncPort = Math.max(1024, Math.min(65535, Math.round(patch.lanSyncPort)));
    }
    if (typeof patch.lanPeerUrl === 'string') {
      cfg.lanPeerUrl = patch.lanPeerUrl.trim().replace(/\/+$/, '');
    }
    if (patch.regenerateLanSecret) {
      cfg.lanSyncSecret = crypto.randomBytes(16).toString('hex');
    } else if (patch.clearLanSyncSecret) {
      cfg.lanSyncSecret = '';
    } else if (typeof patch.lanSyncSecret === 'string' && patch.lanSyncSecret.trim() && !patch.lanSyncSecret.includes('••••')) {
      cfg.lanSyncSecret = patch.lanSyncSecret.trim();
    }
    if (cfg.lanSyncEnabled && !cfg.lanSyncSecret) {
      cfg.lanSyncSecret = crypto.randomBytes(16).toString('hex');
    }
    if (Array.isArray(patch.excludedChatIds)) {
      cfg.excludedChatIds = [...new Set(patch.excludedChatIds.map(s => String(s || '').trim()).filter(Boolean))];
    }
    if (typeof patch.maxFileSizeMb === 'number' && Number.isFinite(patch.maxFileSizeMb)) {
      cfg.maxFileSizeMb = Math.max(1, Math.min(200, Math.round(patch.maxFileSizeMb)));
    }
    if (typeof patch.autoSyncIntervalMinutes === 'number' && Number.isFinite(patch.autoSyncIntervalMinutes)) {
      cfg.autoSyncIntervalMinutes = Math.max(1, Math.min(1440, Math.round(patch.autoSyncIntervalMinutes)));
    }
    if (typeof patch.conflictPolicy === 'string'
        && ['newest', 'keep_both', 'local_wins', 'remote_wins'].includes(patch.conflictPolicy)) {
      cfg.conflictPolicy = patch.conflictPolicy;
    }
    if (typeof patch.chatConflictMode === 'string'
        && ['ask', 'pc_wins', 'auto_merge', 'keep_local', 'keep_remote'].includes(patch.chatConflictMode)) {
      cfg.chatConflictMode = patch.chatConflictMode;
    }

    if (patch.clearGithubToken) cfg.githubToken = '';
    else if (typeof patch.githubToken === 'string' && patch.githubToken.trim() && !patch.githubToken.includes('••••')) {
      cfg.githubToken = patch.githubToken.trim();
    }

    if (patch.clearGdriveClientSecret) cfg.gdriveClientSecret = '';
    else if (typeof patch.gdriveClientSecret === 'string' && patch.gdriveClientSecret.trim() && !patch.gdriveClientSecret.includes('••••')) {
      cfg.gdriveClientSecret = patch.gdriveClientSecret.trim();
    }

    if (patch.clearGdriveAuth) {
      cfg.gdriveRefreshToken = '';
      cfg.gdriveAccessToken = '';
      cfg.gdriveTokenExpiresAt = 0;
    } else {
      if (typeof patch.gdriveRefreshToken === 'string' && patch.gdriveRefreshToken.trim() && !patch.gdriveRefreshToken.includes('••••')) {
        cfg.gdriveRefreshToken = patch.gdriveRefreshToken.trim();
        cfg.gdriveAccessToken = '';
        cfg.gdriveTokenExpiresAt = 0;
      }
      if (typeof patch.gdriveAccessToken === 'string' && patch.gdriveAccessToken.trim() && !patch.gdriveAccessToken.includes('••••')) {
        cfg.gdriveAccessToken = patch.gdriveAccessToken.trim();
        cfg.gdriveTokenExpiresAt = Date.now() + 50 * 60 * 1000;
      }
    }

    if (Array.isArray(patch.projectParentDirs)) {
      cfg.projectParentDirs = [...new Set(patch.projectParentDirs.map(s => cleanFsPath(String(s || ''))).filter(Boolean))];
    }

    if (Array.isArray(patch.projectMappings)) {
      const existingTokens = new Map();
      const existingDirections = new Map();
      const existingOverrides = new Map();
      for (const prev of cfg.projectMappings || []) {
        if (!prev) continue;
        if (prev.githubToken) existingTokens.set(prev.name, prev.githubToken);
        if (prev.syncDirection) existingDirections.set(prev.name, prev.syncDirection);
        existingOverrides.set(prev.name, {
          maxFileSizeMb: prev.maxFileSizeMb || 0,
          customIgnores: Array.isArray(prev.customIgnores) ? prev.customIgnores : []
        });
      }
      const seen = new Map();
      for (const raw of patch.projectMappings) {
        const norm = normalizeMapping(raw, existingTokens, existingDirections, existingOverrides);
        if (norm) seen.set(norm.name, norm);
      }
      cfg.projectMappings = [...seen.values()];
    }

    if (Array.isArray(patch.ignorePatterns)) {
      const cleaned = patch.ignorePatterns.map(s => String(s || '').trim()).filter(Boolean);
      if (cleaned.length) cfg.ignorePatterns = cleaned;
    }

    this.saveConfig(cfg);
    return cfg;
  }

  toPublicConfig(cfg) {
    return {
      deviceId: cfg.deviceId,
      deviceName: cfg.deviceName,
      platform: cfg.platform,
      provider: cfg.provider,
      appDataDir: cfg.appDataDir,
      defaultProjectsDir: cfg.defaultProjectsDir,
      syncChats: cfg.syncChats,
      skipSystemLogs: cfg.skipSystemLogs,
      chatMaxAgeDays: cfg.chatMaxAgeDays || 0,
      skipLegacyPbChats: Boolean(cfg.skipLegacyPbChats),
      excludedChatIds: cfg.excludedChatIds || [],
      syncFiles: cfg.syncFiles,
      includeDefaultProjects: cfg.includeDefaultProjects,
      syncProjectRegistry: cfg.syncProjectRegistry,
      autoDiscoverGitRepos: cfg.autoDiscoverGitRepos,
      projectParentDirs: cfg.projectParentDirs || [],
      projectMappings: (cfg.projectMappings || []).map(m => ({
        name: m.name,
        localPath: m.localPath,
        enabled: m.enabled !== false,
        githubRepo: m.githubRepo || '',
        githubBranch: m.githubBranch || 'main',
        githubBasePath: m.githubBasePath || '',
        syncDirection: normalizeProjectSyncDirection(m.syncDirection),
        maxFileSizeMb: Number(m.maxFileSizeMb || 0),
        customIgnores: Array.isArray(m.customIgnores) ? m.customIgnores : [],
        hasGithubToken: Boolean(m.githubToken),
        githubTokenMasked: maskSecret(m.githubToken)
      })),
      ignorePatterns: cfg.ignorePatterns,
      maxFileSizeMb: cfg.maxFileSizeMb,
      conflictPolicy: cfg.conflictPolicy,
      chatConflictMode: cfg.chatConflictMode || 'ask',
      propagateDeletes: cfg.propagateDeletes,
      propagateChatDeletes: cfg.propagateChatDeletes,
      autoSyncEnabled: cfg.autoSyncEnabled,
      autoSyncIntervalMinutes: cfg.autoSyncIntervalMinutes,
      watchSyncEnabled: Boolean(cfg.watchSyncEnabled),
      watchProjectsEnabled: Boolean(cfg.watchProjectsEnabled),
      watchDebounceSeconds: cfg.watchDebounceSeconds || 15,
      wifiOnlyProjects: Boolean(cfg.wifiOnlyProjects),

      lanSyncEnabled: Boolean(cfg.lanSyncEnabled),
      lanSyncPort: cfg.lanSyncPort || 45171,
      lanPeerUrl: cfg.lanPeerUrl || '',
      lanFallbackToCloud: cfg.lanFallbackToCloud !== false,
      lanSyncProjects: cfg.lanSyncProjects !== false,
      hasLanSyncSecret: Boolean(cfg.lanSyncSecret),
      lanSyncSecretMasked: maskSecret(cfg.lanSyncSecret),

      githubRepo: cfg.githubRepo,
      githubBranch: cfg.githubBranch,
      githubBasePath: cfg.githubBasePath,
      hasGithubToken: Boolean(cfg.githubToken),
      githubTokenMasked: maskSecret(cfg.githubToken),

      gdriveFolderName: cfg.gdriveFolderName,
      gdriveFolderId: cfg.gdriveFolderId,
      gdriveClientId: cfg.gdriveClientId,
      hasGdriveClientSecret: Boolean(cfg.gdriveClientSecret),
      gdriveConnected: Boolean(cfg.gdriveRefreshToken || cfg.gdriveAccessToken),
      gdriveHasRefreshToken: Boolean(cfg.gdriveRefreshToken),

      fileSyncDir: cfg.fileSyncDir
    };
  }

  loadState() {
    const empty = {
      lastSyncAt: 0,
      lastProvider: '',
      lastSummary: '',
      lastError: '',
      lastRemoteHeadSha: '',
      lastRemoteStoreKey: '',
      lastRemoteManifest: null,
      baseEntries: {},
      projectStates: {}
    };
    if (!fs.existsSync(this.stateFile)) return empty;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      return {
        ...empty,
        ...parsed,
        baseEntries: parsed.baseEntries || {},
        projectStates: parsed.projectStates || {}
      };
    } catch {
      return empty;
    }
  }

  saveState(state) {
    fs.mkdirSync(this.syncHome, { recursive: true });
    const tmp = this.stateFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tmp, this.stateFile);
  }
}

module.exports = {
  MANIFEST_FILENAME,
  PAYLOAD_PREFIX,
  ConfigStore,
  defaultSyncHome,
  defaultAppDataDir,
  defaultProjectsDir,
  maskSecret,
  effectiveTokenFor,
  effectiveMaxFileSizeMb,
  hasGlobalStoreConfigured
};
