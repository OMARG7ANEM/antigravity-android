'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  CHATS_PREFIX,
  FILES_PREFIX,
  SUMMARIES_KEY,
  PROJECT_REGISTRY_KEY,
  PROJECT_DEFS_PREFIX,
  ALLOWED_CHAT_DIRS,
  ALLOWED_CHAT_ROOT_FILES,
  isValidSyncKey,
  isAllowedChatRelPath,
  isChatKeyExcludedByConfig,
  isIgnoredFile,
  isAnnotationKey,
  isProjectDefKey,
  isLikelyTextBytes,
  computeNormalizedTextHash,
  computeAnnotationContentHash,
  computeProjectRegistryContentHash,
  computeProjectDefContentHash,
  sanitizeProjectName,
  mergeGitIgnorePatterns
} = require('./path-rules');
const { pathToFileURL } = require('node:url');
const {
  SUMMARIES_DB_NAME,
  readStandaloneDbBytes,
  writeDbAtomically,
  computeConversationDigest,
  computeSummariesContentHash,
  exportSummariesJson,
  mergeSummariesJson
} = require('./sqlite-helper');

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function isInside(rootDir, targetPath) {
  const root = path.resolve(rootDir);
  const target = path.resolve(targetPath);
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function timestampSlug() {
  const d = new Date();
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function exportProjectRegistryJson(cfg) {
  const projects = (cfg.projectMappings || [])
    .filter(m => m && m.githubRepo && m.githubRepo.trim())
    .map(m => ({
      name: m.name,
      enabled: m.enabled !== false,
      githubRepo: m.githubRepo.trim(),
      githubBranch: (m.githubBranch || 'main').trim() || 'main',
      githubBasePath: (m.githubBasePath || '').trim()
    }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  if (!projects.length) return null;
  return Buffer.from(JSON.stringify({ schemaVersion: 1, projects }, null, 2), 'utf8');
}

function mergeProjectRegistryJson(jsonBytes, cfg) {
  if (!jsonBytes || !jsonBytes.length || !cfg) return 0;
  let parsed;
  try { parsed = JSON.parse(Buffer.from(jsonBytes).toString('utf8')); } catch { return 0; }
  const incoming = Array.isArray(parsed && parsed.projects) ? parsed.projects : [];
  if (!incoming.length) return 0;

  const byName = new Map((cfg.projectMappings || []).map(m => [m.name, { ...m }]));
  let addedOrUpdated = 0;

  for (const item of incoming) {
    if (!item) continue;
    const name = sanitizeProjectName(item.name);
    const repo = typeof item.githubRepo === 'string' ? item.githubRepo.trim() : '';
    const branch = (typeof item.githubBranch === 'string' && item.githubBranch.trim()) ? item.githubBranch.trim() : 'main';
    const basePath = typeof item.githubBasePath === 'string' ? item.githubBasePath.trim() : '';
    const enabled = item.enabled !== false;
    if (!name || !repo) continue;

    const existing = byName.get(name);
    if (!existing) {
      const defaultLoc = cfg.defaultProjectsDir ? path.join(cfg.defaultProjectsDir, name) : '';
      byName.set(name, {
        name,
        localPath: defaultLoc,
        enabled,
        githubRepo: repo,
        githubBranch: branch,
        githubBasePath: basePath,
        githubToken: '',
        syncDirection: 'bidirectional'
      });
      addedOrUpdated++;
    } else if (!existing.githubRepo) {
      existing.githubRepo = repo;
      existing.githubBranch = branch;
      existing.githubBasePath = basePath;
      addedOrUpdated++;
    }
  }

  if (addedOrUpdated > 0) {
    cfg.projectMappings = [...byName.values()];
  }
  return addedOrUpdated;
}

class LocalScanner {
  constructor(cfg, syncHome, tempDir) {
    this.cfg = cfg;
    this.syncHome = syncHome;
    this.tempDir = tempDir;
    this.appDataDir = cfg.appDataDir;
    this.defaultProjectsDir = cfg.defaultProjectsDir;
    this.lastProtectedKeys = new Set();
    this.lastProtectedReasons = new Map();
  }

  getProtectedLocalKeys() {
    return new Set(this.lastProtectedKeys);
  }

  getProtectedLocalReasons() {
    return new Map(this.lastProtectedReasons);
  }

  _protectKey(key, reason) {
    if (!key) return;
    this.lastProtectedKeys.add(key);
    if (reason) this.lastProtectedReasons.set(key, reason);
  }

  getExcludedGlobalProjects() {
    const excluded = new Set();
    for (const m of this.cfg.projectMappings || []) {
      if (m && (m.enabled === false || (m.githubRepo && m.githubRepo.trim()))) {
        excluded.add(m.name);
      }
    }
    return excluded;
  }

  scan(includeDedicatedRepoProjects = true) {
    const items = new Map();
    this.lastProtectedKeys = new Set();
    this.lastProtectedReasons = new Map();
    const maxBytes = Math.max(1, Number(this.cfg.maxFileSizeMb || 25)) * 1024 * 1024;

    if (this.cfg.syncChats && this.appDataDir && fs.existsSync(this.appDataDir)) {
      this._scanChats(maxBytes, items);
    }
    if (this.cfg.syncProjectRegistry !== false) {
      const regBuf = exportProjectRegistryJson(this.cfg);
      if (regBuf && regBuf.length) {
        items.set(PROJECT_REGISTRY_KEY, {
          entry: {
            key: PROJECT_REGISTRY_KEY,
            sha256: sha256Buffer(regBuf),
            contentHash: computeProjectRegistryContentHash(regBuf),
            size: regBuf.length,
            mtimeMs: Date.now(),
            deleted: false,
            deviceId: this.cfg.deviceId,
            category: 'chats',
            project: ''
          },
          readBytes: () => regBuf
        });
      }
    }
    if (this.cfg.syncFiles) {
      this._scanProjects(maxBytes, includeDedicatedRepoProjects, items);
    }
    return items;
  }

  _scanChats(maxBytes, out) {
    for (const rootFile of ALLOWED_CHAT_ROOT_FILES) {
      const full = path.join(this.appDataDir, rootFile);
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        const st = fs.statSync(full);
        const key = `chats/${rootFile}`;
        if (st.size <= maxBytes) {
          this._addFile(key, full, st, 'chats', '', out);
        } else {
          this._protectKey(key, `exceeds max size (${(st.size / (1024 * 1024)).toFixed(1)} MB)`);
        }
      }
    }

    for (const sub of ALLOWED_CHAT_DIRS) {
      const dir = path.join(this.appDataDir, sub);
      if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
        this._walkChatDir(dir, sub, maxBytes, out);
      }
    }

    this._scanProjectDefs(maxBytes, out);

    const sumBytes = exportSummariesJson(this.appDataDir, this.tempDir);
    if (sumBytes && sumBytes.length > 0 && sumBytes.length <= maxBytes) {
      const sumDb = path.join(this.appDataDir, SUMMARIES_DB_NAME);
      const mtimeMs = fs.existsSync(sumDb) ? Math.round(fs.statSync(sumDb).mtimeMs) : Date.now();
      out.set(SUMMARIES_KEY, {
        entry: {
          key: SUMMARIES_KEY,
          sha256: sha256Buffer(sumBytes),
          contentHash: computeSummariesContentHash(sumBytes),
          size: sumBytes.length,
          mtimeMs,
          deleted: false,
          deviceId: this.cfg.deviceId,
          category: 'chats',
          project: ''
        },
        readBytes: () => sumBytes
      });
    }
  }

  _scanProjectDefs(maxBytes, out) {
    if (!this.defaultProjectsDir || !fs.existsSync(this.defaultProjectsDir)) return;
    let entries;
    try { entries = fs.readdirSync(this.defaultProjectsDir, { withFileTypes: true }); } catch { return; }
    for (const d of entries) {
      if (!d.isFile() || !d.name.endsWith('.json') || d.name === 'outside-of-project.json') continue;
      const full = path.join(this.defaultProjectsDir, d.name);
      try {
        const st = fs.statSync(full);
        if (st.size === 0 || st.size > Math.min(maxBytes, 512 * 1024)) continue;
        const bytes = fs.readFileSync(full);
        const parsed = JSON.parse(bytes.toString('utf8'));
        if (!parsed || !parsed.id || !parsed.name || parsed.sidecar) continue;
        const key = PROJECT_DEFS_PREFIX + d.name;
        if (!isValidSyncKey(key)) continue;
        const contentHash = computeProjectDefContentHash(bytes);
        out.set(key, {
          entry: {
            key,
            sha256: sha256Buffer(bytes),
            contentHash,
            size: bytes.length,
            mtimeMs: Math.round(st.mtimeMs),
            deleted: false,
            deviceId: this.cfg.deviceId,
            category: 'chats',
            project: ''
          },
          readBytes: () => bytes
        });
      } catch {}
    }
  }

  _remapProjectDefBytes(incomingBytes, targetFile) {
    try {
      const parsed = JSON.parse(Buffer.from(incomingBytes).toString('utf8'));
      if (!parsed || !parsed.id) return incomingBytes;

      // Preserve existing valid local projectResources if already present on this PC
      if (fs.existsSync(targetFile)) {
        try {
          const existing = JSON.parse(fs.readFileSync(targetFile, 'utf8'));
          const exRes = existing && existing.projectResources && existing.projectResources.resources;
          if (Array.isArray(exRes) && exRes.length) {
            const firstUri = (exRes[0].gitFolder && exRes[0].gitFolder.folderUri) || exRes[0].folderUri || '';
            if (firstUri.startsWith('file://')) {
              let p = decodeURIComponent(firstUri.replace(/^file:\/\//i, ''));
              if (/^\/[a-zA-Z]:/.test(p)) p = p.slice(1);
              if (fs.existsSync(p)) {
                parsed.projectResources = existing.projectResources;
                return Buffer.from(JSON.stringify(parsed, null, 2), 'utf8');
              }
            }
          }
        } catch {}
      }

      const roots = this.resolveProjectRoots();
      const lowerRoots = new Map();
      for (const [n, dir] of roots.entries()) lowerRoots.set(n.toLowerCase(), dir);
      const nameKey = String(parsed.name || '').trim().toLowerCase();
      let matchedDir = lowerRoots.get(nameKey) || '';
      if (!matchedDir && parsed.projectResources && Array.isArray(parsed.projectResources.resources)) {
        for (const r of parsed.projectResources.resources) {
          const u = (r && r.gitFolder && r.gitFolder.folderUri) || (r && r.folderUri) || '';
          if (!u) continue;
          let s = u.replace(/^file:\/\//i, '');
          try { s = decodeURIComponent(s); } catch {}
          s = s.replace(/\\/g, '/').replace(/\/+$/, '');
          const base = s.slice(s.lastIndexOf('/') + 1).trim().toLowerCase();
          if (base && lowerRoots.has(base)) { matchedDir = lowerRoots.get(base); break; }
        }
      }
      if (!matchedDir && this.defaultProjectsDir && parsed.name) {
        const safe = sanitizeProjectName(parsed.name);
        if (safe) {
          matchedDir = path.join(this.defaultProjectsDir, safe);
          fs.mkdirSync(matchedDir, { recursive: true });
        }
      }
      if (matchedDir) {
        const uri = pathToFileURL(path.resolve(matchedDir)).href;
        if (!parsed.projectResources || !Array.isArray(parsed.projectResources.resources) || !parsed.projectResources.resources.length) {
          parsed.projectResources = { resources: [{ folderUri: uri }] };
        } else {
          for (const r of parsed.projectResources.resources) {
            if (r && r.gitFolder && r.gitFolder.folderUri) r.gitFolder.folderUri = uri;
            else if (r && r.folderUri) r.folderUri = uri;
          }
        }
      }
      return Buffer.from(JSON.stringify(parsed, null, 2), 'utf8');
    } catch {
      return incomingBytes;
    }
  }

  _walkChatDir(dir, relPrefix, maxBytes, out) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const dirent of entries) {
      const rel = `${relPrefix}/${dirent.name}`;
      if (!isAllowedChatRelPath(rel, this.cfg.skipSystemLogs)) continue;
      const full = path.join(dir, dirent.name);
      if (dirent.isDirectory()) {
        this._walkChatDir(full, rel, maxBytes, out);
      } else if (dirent.isFile()) {
        const key = CHATS_PREFIX + rel;
        if (!isValidSyncKey(key)) continue;
        if (isChatKeyExcludedByConfig(key, this.cfg)) continue;
        let st;
        try { st = fs.statSync(full); } catch {
          this._protectKey(key, 'unreadable local file');
          continue;
        }
        // Conversation .db chats compress ~75-80% with gzip and transfer via tiny deltas + 512 KB chunks,
        // so allow up to at least 150 MB to prevent growing active chats from vanishing at the 25 MB limit.
        const isConvDb = dirent.name.endsWith('.db') && rel.startsWith('conversations/');
        const effectiveMax = isConvDb ? Math.max(maxBytes, 150 * 1024 * 1024) : maxBytes;
        if (st.size > effectiveMax) {
          this._protectKey(key, `exceeds max size (${(st.size / (1024 * 1024)).toFixed(1)} MB > ${Math.round(effectiveMax / (1024 * 1024))} MB)`);
          continue;
        }
        if (dirent.name.endsWith('.db')) {
          try {
            const bytes = readStandaloneDbBytes(full, this.tempDir);
            const digest = computeConversationDigest(bytes, this.tempDir);
            let mtimeMs = Math.round(st.mtimeMs);
            const wal = full + '-wal';
            if (fs.existsSync(wal)) {
              mtimeMs = Math.max(mtimeMs, Math.round(fs.statSync(wal).mtimeMs));
            }
            out.set(key, {
              entry: {
                key,
                sha256: sha256Buffer(bytes),
                contentHash: digest ? digest.contentHash : '',
                stepCount: digest ? digest.stepCount : 0,
                ...(digest && digest.genCount ? { genCount: digest.genCount } : {}),
                ...(digest && digest.execCount ? { execCount: digest.execCount } : {}),
                ...(digest && digest.parentCount ? { parentCount: digest.parentCount } : {}),
                ...(digest && digest.battleCount ? { battleCount: digest.battleCount } : {}),
                size: bytes.length,
                mtimeMs,
                deleted: false,
                deviceId: this.cfg.deviceId,
                category: 'chats',
                project: ''
              },
              readBytes: () => bytes
            });
          } catch (e) {
            this._protectKey(key, `locked or unreadable chat DB (${e && e.message ? e.message : 'read error'})`);
          }
        } else {
          this._addFile(key, full, st, 'chats', '', out);
        }
      }
    }
  }

  resolveProjectRoots() {
    const roots = new Map();
    const addChildren = parentDir => {
      if (!parentDir || !fs.existsSync(parentDir)) return;
      try {
        for (const d of fs.readdirSync(parentDir, { withFileTypes: true })) {
          if (d.isDirectory() && !d.name.startsWith('.')) {
            const safe = sanitizeProjectName(d.name);
            if (safe) roots.set(safe, path.join(parentDir, d.name));
          }
        }
      } catch {}
    };

    if (this.cfg.includeDefaultProjects && this.defaultProjectsDir) {
      addChildren(this.defaultProjectsDir);
    }
    for (const parentDir of this.cfg.projectParentDirs || []) {
      addChildren(parentDir);
    }
    for (const m of this.cfg.projectMappings || []) {
      const safe = sanitizeProjectName(m && m.name);
      if (!safe) continue;
      if (m.localPath) roots.set(safe, path.resolve(m.localPath));
      else if (this.defaultProjectsDir) roots.set(safe, path.resolve(this.defaultProjectsDir, safe));
    }
    return roots;
  }

  _scanProjects(maxBytes, includeDedicated, out) {
    const excluded = new Set();
    for (const m of this.cfg.projectMappings || []) {
      if (m.enabled === false || (!includeDedicated && m.githubRepo && m.githubRepo.trim())) {
        excluded.add(m.name);
      }
    }
    const roots = this.resolveProjectRoots();
    for (const [projectName, rootDir] of roots.entries()) {
      if (excluded.has(projectName)) continue;
      if (!fs.existsSync(rootDir) || !fs.statSync(rootDir).isDirectory()) continue;
      const ignores = mergeGitIgnorePatterns(rootDir, this.cfg.ignorePatterns);
      this._walkProjectDir(rootDir, projectName, '', ignores, maxBytes, out);
    }
  }

  _walkProjectDir(dir, projectName, relDir, ignores, maxBytes, out) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const dirent of entries) {
      const rel = relDir ? `${relDir}/${dirent.name}` : dirent.name;
      if (isIgnoredFile(rel, ignores)) continue;
      const full = path.join(dir, dirent.name);
      if (dirent.isDirectory()) {
        this._walkProjectDir(full, projectName, rel, ignores, maxBytes, out);
      } else if (dirent.isFile()) {
        const key = `${FILES_PREFIX}${projectName}/${rel}`;
        if (!isValidSyncKey(key)) continue;
        let st;
        try { st = fs.statSync(full); } catch {
          this._protectKey(key, 'unreadable local file');
          continue;
        }
        if (st.size > maxBytes) {
          this._protectKey(key, `exceeds max size (${(st.size / (1024 * 1024)).toFixed(1)} MB)`);
          continue;
        }
        this._addFile(key, full, st, 'files', projectName, out);
      }
    }
  }

  _addFile(key, fullPath, st, category, project, out) {
    try {
      const bytes = fs.readFileSync(fullPath);
      const sha256 = sha256Buffer(bytes);
      let contentHash = '';
      if (isAnnotationKey(key)) {
        contentHash = computeAnnotationContentHash(bytes);
      } else if ((category === 'files' || key.startsWith('chats/brain/')) && isLikelyTextBytes(bytes)) {
        contentHash = computeNormalizedTextHash(bytes);
      }
      out.set(key, {
        entry: {
          key,
          sha256,
          contentHash,
          size: bytes.length,
          mtimeMs: Math.round(st.mtimeMs),
          deleted: false,
          deviceId: this.cfg.deviceId,
          category,
          project
        },
        readBytes: () => fs.readFileSync(fullPath)
      });
    } catch (e) {
      this._protectKey(key, `unreadable local file (${e && e.message ? e.message : 'read error'})`);
    }
  }

  resolveLocalTarget(key) {
    if (!isValidSyncKey(key)) throw new Error('Invalid sync key: ' + key);
    if (isProjectDefKey(key)) {
      const name = key.slice(PROJECT_DEFS_PREFIX.length);
      const target = path.resolve(this.defaultProjectsDir, name);
      if (!isInside(this.defaultProjectsDir, target)) throw new Error('Project def path escaped defaultProjectsDir: ' + key);
      return target;
    }
    if (key.startsWith(CHATS_PREFIX)) {
      const rel = key.slice(CHATS_PREFIX.length);
      const target = path.resolve(this.appDataDir, rel);
      if (!isInside(this.appDataDir, target)) throw new Error('Chat path escaped appDataDir: ' + key);
      return target;
    }
    if (key.startsWith(FILES_PREFIX)) {
      const rest = key.slice(FILES_PREFIX.length);
      const slash = rest.indexOf('/');
      const projectName = sanitizeProjectName(rest.slice(0, slash));
      const relPath = rest.slice(slash + 1);
      if (!projectName || !relPath) throw new Error('Malformed file sync key: ' + key);

      const roots = this.resolveProjectRoots();
      let projectRoot = roots.get(projectName);
      if (!projectRoot) {
        projectRoot = path.resolve(this.defaultProjectsDir, projectName);
        if (!isInside(this.defaultProjectsDir, projectRoot)) {
          throw new Error('Project root escaped defaultProjectsDir: ' + projectName);
        }
      }
      const target = path.resolve(projectRoot, relPath);
      if (!isInside(projectRoot, target)) throw new Error('File path escaped project root: ' + key);
      return target;
    }
    throw new Error('Unsupported sync key: ' + key);
  }

  writePulledItem(key, bytes, mtimeMs) {
    if (key === SUMMARIES_KEY) {
      mergeSummariesJson(this.appDataDir, bytes, path.basename(this.appDataDir), this.resolveProjectRoots());
      return;
    }
    if (key === PROJECT_REGISTRY_KEY) {
      mergeProjectRegistryJson(bytes, this.cfg);
      return;
    }
    const target = this.resolveLocalTarget(key);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (isProjectDefKey(key)) {
      const remapped = this._remapProjectDefBytes(bytes, target);
      const tmp = target + '.agysync-tmp';
      fs.writeFileSync(tmp, remapped);
      fs.renameSync(tmp, target);
    } else if (key.startsWith('chats/conversations/') && target.endsWith('.db')) {
      writeDbAtomically(target, bytes);
    } else {
      const tmp = target + '.agysync-tmp';
      fs.writeFileSync(tmp, bytes);
      fs.renameSync(tmp, target);
    }
    if (mtimeMs && mtimeMs > 0) {
      try {
        const dt = new Date(mtimeMs);
        fs.utimesSync(target, dt, dt);
      } catch {}
    }
  }

  saveConflictBackup(key, losingBytes, inlineSibling, deviceTag) {
    try {
      const ts = timestampSlug();
      let dest;
      if (inlineSibling && key.startsWith(FILES_PREFIX)) {
        const orig = this.resolveLocalTarget(key);
        const ext = path.extname(orig);
        const base = path.basename(orig, ext);
        const cleanTag = String(deviceTag || 'remote').replace(/[^A-Za-z0-9_-]/g, '');
        dest = path.join(path.dirname(orig), `${base}.conflict-${cleanTag}-${ts}${ext}`);
      } else {
        dest = path.join(this.syncHome, 'conflicts', ts, ...key.split('/'));
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, losingBytes);
      return dest;
    } catch {
      return null;
    }
  }

  trashLocalItem(key) {
    if (key === SUMMARIES_KEY || key === PROJECT_REGISTRY_KEY) return;
    try {
      const target = this.resolveLocalTarget(key);
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) return;
      const dest = path.join(this.syncHome, '.sync-trash', timestampSlug(), ...key.split('/'));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      try { fs.renameSync(target, dest); } catch {
        fs.copyFileSync(target, dest);
        fs.unlinkSync(target);
      }
    } catch {}
  }
}

module.exports = { LocalScanner, sha256Buffer, exportProjectRegistryJson, mergeProjectRegistryJson };
