'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { fileURLToPath } = require('node:url');
const {
  FILES_PREFIX,
  isValidSyncKey,
  isIgnoredFile,
  isLikelyTextBytes,
  normalizeLineEndings,
  sanitizeProjectName,
  mergeGitIgnorePatterns
} = require('../path-rules');
const { planSync } = require('../planner');
const { effectiveTokenFor } = require('../config');
const { SUMMARIES_DB_NAME } = require('../sqlite-helper');
const { mergeTextThreeWay } = require('../text-merge');

const API_BASE = 'https://api.github.com';
const GITHUB_REMOTE_RE = /(?:https?:\/\/(?:[^@\s]+@)?github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\s*$/;

function gitBlobSha1(buf) {
  const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || '');
  const header = Buffer.from(`blob ${data.length}\0`, 'ascii');
  return crypto.createHash('sha1').update(header).update(data).digest('hex');
}

function encodePath(p) {
  return String(p || '').split('/').map(seg => encodeURIComponent(seg)).join('/');
}

function parseOwnerRepo(raw) {
  let s = String(raw || '').trim()
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/^\/+|\/+$/g, '');
  const parts = s.split('/');
  if (parts.length < 2 || !parts[0] || !parts[1]) {
    throw new Error(`Invalid GitHub repo '${raw}' (expected owner/repo)`);
  }
  return { owner: parts[0], repo: parts[1] };
}

/** Reads <projectDir>/.git/config & HEAD to detect GitHub owner/repo and branch. */
function detectGitHubRemote(projectDir) {
  if (!projectDir) return null;
  const gitDir = path.join(projectDir, '.git');
  if (!fs.existsSync(gitDir) || !fs.statSync(gitDir).isDirectory()) return null;

  let repo = null;
  const cfgPath = path.join(gitDir, 'config');
  if (fs.existsSync(cfgPath)) {
    try {
      const lines = fs.readFileSync(cfgPath, 'utf8').split(/\r?\n/);
      let inOrigin = false;
      let anyRepo = null;
      for (const raw of lines) {
        const t = raw.trim();
        if (t.startsWith('[')) {
          inOrigin = t.toLowerCase() === '[remote "origin"]';
          continue;
        }
        if (t.toLowerCase().startsWith('url') && t.includes('=')) {
          const urlVal = t.slice(t.indexOf('=') + 1).trim();
          const m = GITHUB_REMOTE_RE.exec(urlVal);
          if (m) {
            const candidate = `${m[1]}/${m[2]}`;
            if (inOrigin) { repo = candidate; break; }
            if (!anyRepo) anyRepo = candidate;
          }
        }
      }
      if (!repo) repo = anyRepo;
    } catch {}
  }
  if (!repo) return null;

  let branch = 'main';
  const headPath = path.join(gitDir, 'HEAD');
  if (fs.existsSync(headPath)) {
    try {
      const first = fs.readFileSync(headPath, 'utf8').split(/\r?\n/)[0].trim();
      if (first.startsWith('ref: refs/heads/')) {
        const b = first.slice('ref: refs/heads/'.length).trim();
        if (b) branch = b;
      }
    } catch {}
  }
  return { githubRepo: repo, githubBranch: branch };
}

/** Extracts workspace paths from Antigravity's conversation_summaries.db. */
function discoverWorkspacePathsFromAntigravity(appDataDir) {
  const dirs = [];
  if (!appDataDir) return dirs;
  const dbPath = path.join(appDataDir, SUMMARIES_DB_NAME);
  if (!fs.existsSync(dbPath)) return dirs;
  let sqlite;
  try { sqlite = require('node:sqlite'); } catch { return dirs; }

  try {
    const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare("SELECT DISTINCT workspace_uris FROM conversation_summaries WHERE workspace_uris IS NOT NULL AND workspace_uris != '' AND workspace_uris != '[]'").all();
    db.close();
    const seen = new Set();
    for (const r of rows) {
      let uris;
      try { uris = JSON.parse(r.workspace_uris); } catch { continue; }
      if (!Array.isArray(uris)) continue;
      for (const u of uris) {
        if (typeof u !== 'string' || !u.startsWith('file://')) continue;
        try {
          const p = path.resolve(fileURLToPath(u));
          const lower = p.toLowerCase().replace(/\\/g, '/');
          if (lower.includes('/.gemini/antigravity/playground')) continue;
          if (!seen.has(lower) && fs.existsSync(p) && fs.statSync(p).isDirectory()) {
            seen.add(lower);
            dirs.push(p);
          }
        } catch {}
      }
    }
  } catch {}
  return dirs;
}

/**
 * Discovers Antigravity projects from:
 *   1. All configured cfg.projectParentDirs (immediate subdirectories)
 *   2. cfg.defaultProjectsDir (~/.gemini/config/projects/*)
 *   3. Antigravity conversation_summaries.db workspace_uris
 *   4. Optional extraScanDir
 * For each folder, auto-detects any GitHub remote in .git/config + branch.
 */
function discoverAllProjects(cfg, extraScanDir) {
  const candidates = [];
  const seenPaths = new Set();
  const addDir = (dirPath, source) => {
    if (!dirPath) return;
    const resolved = path.resolve(dirPath);
    const key = resolved.toLowerCase();
    if (seenPaths.has(key)) return;
    if (!fs.existsSync(resolved)) return;
    try {
      if (!fs.statSync(resolved).isDirectory()) return;
    } catch { return; }
    seenPaths.add(key);
    candidates.push({ localPath: resolved, source });
  };

  const scanChildren = (parentDir, source) => {
    if (!parentDir || !fs.existsSync(parentDir)) return;
    try {
      for (const d of fs.readdirSync(parentDir, { withFileTypes: true })) {
        if (d.isDirectory() && !d.name.startsWith('.')) {
          addDir(path.join(parentDir, d.name), source);
        }
      }
    } catch {}
  };

  if (extraScanDir) scanChildren(extraScanDir, 'scan');
  for (const parent of cfg.projectParentDirs || []) {
    scanChildren(parent, 'parent');
  }
  if (cfg.includeDefaultProjects && cfg.defaultProjectsDir) {
    scanChildren(cfg.defaultProjectsDir, 'default');
  }
  for (const wsDir of discoverWorkspacePathsFromAntigravity(cfg.appDataDir)) {
    addDir(wsDir, 'antigravity');
  }
  for (const existing of cfg.projectMappings || []) {
    if (existing.localPath) addDir(existing.localPath, 'mapped');
  }

  return candidates.map(c => {
    const git = detectGitHubRemote(c.localPath);
    const baseName = sanitizeProjectName(path.basename(c.localPath));
    return {
      name: baseName,
      localPath: c.localPath,
      source: c.source,
      githubRepo: git ? git.githubRepo : '',
      githubBranch: git ? git.githubBranch : 'main'
    };
  }).filter(p => p.name);
}

function fmtBytes(b) {
  const n = Number(b || 0);
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

async function ghApi(owner, repo, token, method, suffix, jsonBody, retries = 3, authCtx = null) {
  const url = `${API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}${suffix}`;
  let lastResp = null;
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(new Error('GitHub request timed out after 90s')), 90_000);
    try {
      const headers = {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'Antigravity-Desktop-Sync/1.0'
      };
      const opts = { method, headers, signal: ctrl.signal };
      if (jsonBody !== undefined) {
        headers['Content-Type'] = 'application/json';
        opts.body = JSON.stringify(jsonBody);
      }
      const resp = await fetch(url, opts);
      const text = await resp.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch {}
      lastResp = { ok: resp.ok, status: resp.status, data, text };
      if (resp.ok) {
        if (authCtx) authCtx.verified = true;
        return lastResp;
      }
      const transient401 = resp.status === 401 && authCtx && authCtx.verified;
      const retryable = transient401 || resp.status === 429 || resp.status >= 500
        || (resp.status === 403 && /rate limit|abuse|secondary/i.test(text));
      if (!retryable || attempt === retries) return lastResp;
      await new Promise(r => setTimeout(r, (transient401 ? 3000 : 1500) * (attempt + 1)));
    } catch (e) {
      lastErr = e;
      if (attempt === retries) throw e;
      await new Promise(r => setTimeout(r, 1500 * (attempt + 1)));
    } finally {
      clearTimeout(timer);
    }
  }
  if (lastResp) return lastResp;
  throw lastErr || new Error('GitHub request failed');
}

async function testProjectRepo(cfg, project) {
  try {
    const token = effectiveTokenFor(cfg, project);
    if (!token) return { ok: false, message: 'GitHub PAT required (set global PAT or per-project PAT)' };
    const { owner, repo } = parseOwnerRepo(project.githubRepo);
    const r = await ghApi(owner, repo, token, 'GET', '');
    if (!r.ok) {
      return { ok: false, message: `HTTP ${r.status}: ${(r.data && r.data.message) || r.text.slice(0, 140)}` };
    }
    if (r.data && r.data.permissions && r.data.permissions.push === false) {
      return { ok: false, message: `PAT lacks push permission to ${owner}/${repo}` };
    }
    return {
      ok: true,
      message: `Connected to ${owner}/${repo}${r.data && r.data.private ? ' (private)' : ''} @ ${project.githubBranch || 'main'}`
    };
  } catch (e) {
    return { ok: false, message: e.message || String(e) };
  }
}

function parseGitIgnoreText(text, basePatterns) {
  const merged = Array.isArray(basePatterns) ? [...basePatterns] : [];
  if (!text) return merged;
  for (const line of String(text).split(/\r?\n/)) {
    let t = line.trim();
    if (!t || t.startsWith('#') || t.startsWith('!')) continue;
    if (t.startsWith('/')) t = t.slice(1);
    if (t.endsWith('/')) t = t.slice(0, -1);
    if (t) merged.push(t);
  }
  return merged;
}

function scanProjectWithGitSha1(projectDir, projectName, cfg, extraIgnores = null) {
  const items = new Map();
  if (!projectDir || !fs.existsSync(projectDir)) return items;
  const maxBytes = Math.max(1, Number(cfg.maxFileSizeMb || 25)) * 1024 * 1024;
  const ignores = extraIgnores || mergeGitIgnorePatterns(projectDir, cfg.ignorePatterns);

  function walk(dir, relDir) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const d of entries) {
      const rel = relDir ? `${relDir}/${d.name}` : d.name;
      if (isIgnoredFile(rel, ignores)) continue;
      const full = path.join(dir, d.name);
      if (d.isDirectory()) {
        walk(full, rel);
      } else if (d.isFile()) {
        let st;
        try { st = fs.statSync(full); } catch { continue; }
        if (st.size > maxBytes) continue;
        const key = `${FILES_PREFIX}${projectName}/${rel}`;
        if (!isValidSyncKey(key)) continue;
        try {
          const bytes = fs.readFileSync(full);
          const rawSha = gitBlobSha1(bytes);
          let lfSha = rawSha;
          if (isLikelyTextBytes(bytes)) {
            const norm = normalizeLineEndings(bytes);
            if (norm.length !== bytes.length) {
              lfSha = gitBlobSha1(norm);
            }
          }
          items.set(key, {
            rawSha,
            lfSha,
            entry: {
              key,
              sha256: rawSha,
              size: bytes.length,
              mtimeMs: Math.round(st.mtimeMs),
              deleted: false,
              deviceId: cfg.deviceId,
              category: 'files',
              project: projectName
            },
            readBytes: () => fs.readFileSync(full)
          });
        } catch {}
      }
    }
  }
  walk(projectDir, '');
  return items;
}

/**
 * Aligns CRLF-only text differences with remote/base Git blob SHA-1 so Windows <-> Android
 * line-ending differences never cause false re-pushes or ping-pong commits.
 */
function alignLineEndingShas(localItems, remoteEntries, baseEntries) {
  for (const [key, item] of localItems.entries()) {
    if (!item || !item.lfSha || item.lfSha === item.rawSha) continue;
    const rSha = remoteEntries && remoteEntries[key] ? remoteEntries[key].sha256 : '';
    const bSha = baseEntries && baseEntries[key] ? baseEntries[key].sha256 : '';
    if (rSha && item.lfSha === rSha) {
      item.entry.sha256 = rSha;
    } else if (bSha && item.lfSha === bSha) {
      item.entry.sha256 = bSha;
    }
  }
}

/**
 * Performs a 3-way sync (or dry-run preview) for one project directly against
 * its dedicated GitHub repository using native Git Blob SHA-1 digests.
 */
async function syncSingleProjectRepo({
  cfg,
  project,
  projectDir,
  scanner,
  projectState,
  direction = 'bidirectional',
  dryRun = false,
  onProgress = null,
  onLog = null
}) {
  const branch = (project.githubBranch || 'main').trim() || 'main';
  const basePrefix = String(project.githubBasePath || '').replace(/^\/+|\/+$/g, '');
  const result = { name: project.name, repo: project.githubRepo, branch, ok: false };
  const authCtx = { verified: false };

  try {
    const token = effectiveTokenFor(cfg, project);
    if (!token) throw new Error('GitHub PAT is required (set global PAT or per-project PAT)');
    const { owner, repo } = parseOwnerRepo(project.githubRepo);

    // Reset baseline if the local project directory changed (or is completely empty while baseEntries remembers an old folder)
    const currentLocalDir = projectDir ? path.resolve(projectDir) : '';
    const prevLocalDir = projectState.lastLocalDir ? path.resolve(projectState.lastLocalDir) : '';
    const dirChanged = Boolean(prevLocalDir && currentLocalDir && prevLocalDir.toLowerCase() !== currentLocalDir.toLowerCase());
    let dirEmpty = true;
    try {
      dirEmpty = !projectDir || !fs.existsSync(projectDir) || fs.readdirSync(projectDir).length === 0;
    } catch { dirEmpty = true; }
    if (dirChanged || (dirEmpty && Object.keys(projectState.baseEntries || {}).length > 0)) {
      projectState.baseEntries = {};
      projectState.lastCommitSha = '';
    }

    // 1. Fetch remote branch head & check commit fast-path!
    let headResp = await ghApi(owner, repo, token, 'GET', `/git/ref/heads/${encodePath(branch)}`, undefined, 3, authCtx);
    let headSha = (headResp.ok && headResp.data && headResp.data.object) ? headResp.data.object.sha : null;
    if (!headResp.ok && headResp.status !== 404 && headResp.status !== 409) {
      throw new Error(`GitHub ref lookup failed (${headResp.status}): ${(headResp.data && headResp.data.message) || headResp.text}`);
    }

    const baseEntries = projectState.baseEntries || {};
    const baseCount = Object.keys(baseEntries).length;
    if (headSha && projectState.lastCommitSha && headSha === projectState.lastCommitSha
        && baseCount > 0 && projectState.githubRepo === project.githubRepo) {
      const quickLocal = scanProjectWithGitSha1(projectDir, project.name, cfg);
      alignLineEndingShas(quickLocal, baseEntries, baseEntries);
      if (quickLocal.size === baseCount) {
        let allMatch = true;
        for (const [k, bEntry] of Object.entries(baseEntries)) {
          const lItem = quickLocal.get(k);
          if (!lItem || lItem.entry.sha256 !== bEntry.sha256) {
            allMatch = false;
            break;
          }
        }
        if (allMatch) {
          result.ok = true;
          result.dryRun = dryRun;
          result.plan = {
            pushCount: 0, pullCount: 0, deleteLocalCount: 0, deleteRemoteCount: 0,
            conflictCount: 0, unchangedCount: baseCount,
            toPush: [], toPull: [], toDeleteLocal: [], toDeleteRemote: [], conflicts: []
          };
          if (!dryRun) {
            projectState.lastSyncAt = Date.now();
            projectState.lastSummary = `Up to date (${baseCount} files)`;
            projectState.lastError = '';
          }
          result.message = `${project.name}: Up to date (${baseCount} files)`;
          return result;
        }
      }
    }

    const remoteBlobShas = new Map();
    const remoteEntries = {};
    let remoteCommitTimeMs = Date.now();
    let baseTreeSha = null;
    let effectiveIgnores = mergeGitIgnorePatterns(projectDir, cfg.ignorePatterns);

    if (headSha) {
      const commitResp = await ghApi(owner, repo, token, 'GET', `/git/commits/${headSha}`);
      if (!commitResp.ok) throw new Error(`GitHub commit fetch failed (${commitResp.status})`);
      baseTreeSha = commitResp.data.tree.sha;
      const dateIso = (commitResp.data.committer && commitResp.data.committer.date)
        || (commitResp.data.author && commitResp.data.author.date);
      if (dateIso) {
        const parsedTs = Date.parse(dateIso);
        if (Number.isFinite(parsedTs)) remoteCommitTimeMs = parsedTs;
      }

      const treeResp = await ghApi(owner, repo, token, 'GET', `/git/trees/${baseTreeSha}?recursive=1`);
      if (!treeResp.ok) throw new Error(`GitHub tree fetch failed (${treeResp.status})`);
      const treeList = (treeResp.data && treeResp.data.tree) || [];
      const prefixSlash = basePrefix ? `${basePrefix}/` : '';

      // If local .gitignore does not exist yet (first pull), pre-load remote .gitignore rules!
      const localGi = projectDir ? path.join(projectDir, '.gitignore') : '';
      if (localGi && !fs.existsSync(localGi)) {
        const remoteGiPath = prefixSlash ? `${prefixSlash}.gitignore` : '.gitignore';
        const giNode = treeList.find(it => it && it.type === 'blob' && it.path === remoteGiPath && it.sha);
        if (giNode) {
          try {
            const giResp = await ghApi(owner, repo, token, 'GET', `/git/blobs/${giNode.sha}`);
            if (giResp.ok && giResp.data && giResp.data.content) {
              const giText = Buffer.from(String(giResp.data.content).replace(/\s+/g, ''), 'base64').toString('utf8');
              effectiveIgnores = parseGitIgnoreText(giText, effectiveIgnores);
            }
          } catch {}
        }
      }

      for (const item of treeList) {
        if (item.type !== 'blob' || !item.path || !item.sha) continue;
        let relPath = item.path;
        if (prefixSlash) {
          if (!relPath.startsWith(prefixSlash)) continue;
          relPath = relPath.slice(prefixSlash.length);
        }
        if (!relPath || isIgnoredFile(relPath, effectiveIgnores)) continue;
        const key = `${FILES_PREFIX}${project.name}/${relPath}`;
        if (!isValidSyncKey(key)) continue;
        remoteBlobShas.set(key, item.sha);
        remoteEntries[key] = {
          key,
          sha256: item.sha,
          size: Number(item.size || 0),
          mtimeMs: remoteCommitTimeMs,
          deleted: false,
          deviceId: 'github',
          category: 'files',
          project: project.name
        };
      }
    }

    // 2. Scan local project folder with Git Blob SHA-1 + CRLF/LF normalization alignment
    const localItems = scanProjectWithGitSha1(projectDir, project.name, cfg, effectiveIgnores);
    alignLineEndingShas(localItems, remoteEntries, baseEntries);
    const localEntries = {};
    for (const [k, v] of localItems.entries()) localEntries[k] = v.entry;

    // Safety guard: never wipe an entire remote GitHub repo when local folder is empty
    if (Object.keys(localEntries).length === 0 && Object.keys(remoteEntries).length > 0
        && Object.keys(projectState.baseEntries || {}).length > 0) {
      projectState.baseEntries = {};
      projectState.lastCommitSha = '';
    }

    // 3. Run 3-way merge planner
    const filesOnlyCfg = {
      syncChats: false,
      syncFiles: true,
      conflictPolicy: cfg.conflictPolicy,
      propagateDeletes: cfg.propagateDeletes,
      propagateChatDeletes: false
    };
    const plan = planSync(projectState.baseEntries || {}, localEntries, remoteEntries, filesOnlyCfg, direction);
    const planJson = {
      pushCount: plan.pushCount,
      pullCount: plan.pullCount,
      deleteLocalCount: plan.deleteLocalCount,
      deleteRemoteCount: plan.deleteRemoteCount,
      conflictCount: plan.conflictCount,
      unchangedCount: plan.unchangedCount,
      toPush: plan.toPush,
      toPull: plan.toPull,
      toDeleteLocal: plan.toDeleteLocal,
      toDeleteRemote: plan.toDeleteRemote,
      conflicts: plan.conflicts
    };

    result.ok = true;
    result.dryRun = dryRun;
    result.plan = planJson;

    if (dryRun) {
      result.message = `${project.name}: ${plan.summaryText()} (${plan.unchangedCount} unchanged)`;
      return result;
    }

    if (!plan.hasChanges()) {
      projectState.lastSyncAt = Date.now();
      projectState.githubRepo = project.githubRepo;
      projectState.githubBranch = branch;
      projectState.lastCommitSha = headSha || '';
      projectState.lastLocalDir = currentLocalDir;
      projectState.lastSummary = `Up to date (${plan.unchangedCount} files)`;
      projectState.lastError = '';
      projectState.baseEntries = { ...remoteEntries };
      result.message = `${project.name}: ${projectState.lastSummary}`;
      return result;
    }

    const conflictByKey = new Map(plan.conflicts.map(c => [c.key, c]));
    const nextBase = { ...remoteEntries };
    const shortKey = k => k.slice(`${FILES_PREFIX}${project.name}/`.length);

    // 3b. Attempt clean 3-way line-level auto-merge for concurrently edited text/code files!
    let autoMergedCount = 0;
    if (plan.conflicts.length && direction === 'bidirectional') {
      const remainingConflicts = [];
      for (const c of plan.conflicts) {
        const key = c.key;
        const baseEntry = projectState.baseEntries && projectState.baseEntries[key];
        const remoteSha = remoteBlobShas.get(key);
        const localItem = localItems.get(key);
        let mergedCleanly = false;
        if (baseEntry && baseEntry.sha256 && remoteSha && localItem) {
          try {
            const localBytes = localItem.readBytes();
            if (isLikelyTextBytes(localBytes) && localBytes.length <= 2 * 1024 * 1024) {
              const [baseResp, remResp] = await Promise.all([
                ghApi(owner, repo, token, 'GET', `/git/blobs/${baseEntry.sha256}`, undefined, 2, authCtx),
                ghApi(owner, repo, token, 'GET', `/git/blobs/${remoteSha}`, undefined, 2, authCtx)
              ]);
              if (baseResp.ok && baseResp.data && baseResp.data.content && remResp.ok && remResp.data && remResp.data.content) {
                const baseBytes = Buffer.from(String(baseResp.data.content).replace(/\s+/g, ''), 'base64');
                const remoteBytes = Buffer.from(String(remResp.data.content).replace(/\s+/g, ''), 'base64');
                const m = mergeTextThreeWay(baseBytes, localBytes, remoteBytes);
                if (m && m.ok && m.mergedBytes) {
                  scanner.writePulledItem(key, m.mergedBytes, Date.now());
                  const mergedSha = gitBlobSha1(m.mergedBytes);
                  localItems.set(key, {
                    rawSha: mergedSha,
                    lfSha: mergedSha,
                    entry: { ...localItem.entry, sha256: mergedSha, size: m.mergedBytes.length, mtimeMs: Date.now() },
                    readBytes: () => m.mergedBytes
                  });
                  const pullIdx = plan.toPull.indexOf(key);
                  if (pullIdx >= 0) plan.toPull.splice(pullIdx, 1);
                  if (mergedSha !== remoteSha) {
                    if (!plan.toPush.includes(key)) plan.toPush.push(key);
                  } else {
                    const pushIdx = plan.toPush.indexOf(key);
                    if (pushIdx >= 0) plan.toPush.splice(pushIdx, 1);
                  }
                  conflictByKey.delete(key);
                  autoMergedCount++;
                  mergedCleanly = true;
                  if (onLog) {
                    onLog(`[Merge] [${project.name}] Auto-merged ${shortKey(key)} (${m.localHunks} local + ${m.remoteHunks} remote edit(s))`);
                  }
                }
              }
            }
          } catch {}
        }
        if (!mergedCleanly) remainingConflicts.push(c);
      }
      plan.conflicts = remainingConflicts;
      planJson.conflicts = remainingConflicts;
      planJson.conflictCount = remainingConflicts.length;
      planJson.pushCount = plan.toPush.length;
      planJson.pullCount = plan.toPull.length;
      planJson.mergeCount = autoMergedCount;
    }

    const totalOps = plan.toPull.length + plan.toDeleteLocal.length + plan.toPush.length + plan.toDeleteRemote.length;
    let step = 0;

    // 4. Pull remote files
    for (const key of plan.toPull) {
      step++;
      const relName = shortKey(key);
      const rEntry = remoteEntries[key];
      const estSize = rEntry ? Number(rEntry.size || 0) : 0;
      if (onProgress) {
        onProgress(`[${project.name}] Pulling ${relName}`, step, totalOps, {
          direction: 'pull', name: `${project.name}/${relName}`, loaded: 0, total: estSize, pct: 0
        });
      }
      const blobSha = remoteBlobShas.get(key);
      if (!blobSha) continue;
      const bResp = await ghApi(owner, repo, token, 'GET', `/git/blobs/${blobSha}`, undefined, 3, authCtx);
      if (!bResp.ok) throw new Error(`GitHub blob fetch failed (${bResp.status}) for ${key}`);
      const bytes = Buffer.from(String(bResp.data.content || '').replace(/\s+/g, ''), 'base64');

      const conflict = conflictByKey.get(key);
      const localBefore = localItems.get(key);
      if (conflict && localBefore) {
        scanner.saveConflictBackup(key, localBefore.readBytes(), conflict.resolution === 'keep_both', cfg.deviceName);
      }
      scanner.writePulledItem(key, bytes, remoteCommitTimeMs);
      if (onProgress) {
        onProgress(`[${project.name}] Pulled ${relName}`, step, totalOps, {
          direction: 'pull', name: `${project.name}/${relName}`, loaded: bytes.length, total: bytes.length, pct: 100
        });
      }
      if (onLog) onLog(`↓ [${project.name}] Pulled ${relName} (${fmtBytes(bytes.length)}) [${step}/${totalOps}]`);
    }

    // 5. Apply local deletions safely
    for (const key of plan.toDeleteLocal) {
      step++;
      if (onProgress) onProgress(`[${project.name}] Removing local ${shortKey(key)}`, step, totalOps);
      scanner.trashLocalItem(key);
      delete nextBase[key];
    }

    // 6. Push all local changes in ONE clean atomic Git commit
    if (plan.toPush.length || plan.toDeleteRemote.length) {
      if (!headSha) {
        // Auto-bootstrap empty repository or new branch
        const info = await ghApi(owner, repo, token, 'GET', '');
        if (info.ok && info.data && info.data.default_branch && info.data.default_branch !== branch) {
          const defRef = await ghApi(owner, repo, token, 'GET', `/git/ref/heads/${encodePath(info.data.default_branch)}`);
          if (defRef.ok && defRef.data && defRef.data.object) {
            const cr = await ghApi(owner, repo, token, 'POST', '/git/refs', {
              ref: `refs/heads/${branch}`,
              sha: defRef.data.object.sha
            });
            if (cr.ok) headSha = defRef.data.object.sha;
          }
        }
        if (!headSha) {
          const put = await ghApi(owner, repo, token, 'PUT', '/contents/README.md', {
            message: 'Initialize repository',
            content: Buffer.from(`# ${repo}\n`, 'utf8').toString('base64'),
            branch
          });
          if (!put.ok) throw new Error(`Failed initializing empty repo (${put.status}): ${(put.data && put.data.message) || put.text}`);
          const ref2 = await ghApi(owner, repo, token, 'GET', `/git/ref/heads/${encodePath(branch)}`);
          headSha = ref2.data && ref2.data.object && ref2.data.object.sha;
        }
        const cResp = await ghApi(owner, repo, token, 'GET', `/git/commits/${headSha}`);
        baseTreeSha = cResp.data.tree.sha;
      }

      const treeItems = [];
      for (const key of plan.toPush) {
        step++;
        const rel = shortKey(key);
        const item = localItems.get(key);
        if (!item) continue;
        const bytes = item.readBytes();
        if (onProgress) {
          onProgress(`[${project.name}] Uploading ${rel}`, step, totalOps, {
            direction: 'upload', name: `${project.name}/${rel}`, loaded: 0, total: bytes.length, pct: 0
          });
        }
        const conflict = conflictByKey.get(key);
        if (conflict && conflict.resolution === 'local_wins') {
          const rSha = remoteBlobShas.get(key);
          if (rSha) {
            try {
              const bResp = await ghApi(owner, repo, token, 'GET', `/git/blobs/${rSha}`, undefined, 3, authCtx);
              if (bResp.ok) {
                const losing = Buffer.from(String(bResp.data.content || '').replace(/\s+/g, ''), 'base64');
                scanner.saveConflictBackup(key, losing, false, 'remote');
              }
            } catch {}
          }
        }
        const blobResp = await ghApi(owner, repo, token, 'POST', '/git/blobs', {
          content: Buffer.from(bytes).toString('base64'),
          encoding: 'base64'
        }, 3, authCtx);
        if (!blobResp.ok) throw new Error(`Blob upload failed (${blobResp.status}) for ${key}`);
        if (onProgress) {
          onProgress(`[${project.name}] Uploaded ${rel}`, step, totalOps, {
            direction: 'upload', name: `${project.name}/${rel}`, loaded: bytes.length, total: bytes.length, pct: 100
          });
        }
        if (onLog) onLog(`↑ [${project.name}] Uploaded ${rel} (${fmtBytes(bytes.length)}) [${step}/${totalOps}]`);
        treeItems.push({
          path: basePrefix ? `${basePrefix}/${rel}` : rel,
          mode: '100644',
          type: 'blob',
          sha: blobResp.data.sha
        });
        nextBase[key] = { ...item.entry, sha256: blobResp.data.sha };
      }

      for (const delKey of plan.toDeleteRemote) {
        step++;
        if (onProgress) onProgress(`[${project.name}] Deleting remote ${shortKey(delKey)}`, step, totalOps);
        if (remoteBlobShas.has(delKey)) {
          const rel = shortKey(delKey);
          treeItems.push({
            path: basePrefix ? `${basePrefix}/${rel}` : rel,
            mode: '100644',
            type: 'blob',
            sha: null
          });
        }
        delete nextBase[delKey];
      }

      if (treeItems.length) {
        const treeResp = await ghApi(owner, repo, token, 'POST', '/git/trees', { base_tree: baseTreeSha, tree: treeItems }, 3, authCtx);
        if (!treeResp.ok) {
          const hint = treeResp.status === 404
            ? ` (Check that your GitHub PAT has Contents: Read & Write access on ${owner}/${repo}, or set project to Receive Only)`
            : '';
          throw new Error(`Create tree failed (${treeResp.status}): ${(treeResp.data && treeResp.data.message) || treeResp.text}${hint}`);
        }
        const commitResp = await ghApi(owner, repo, token, 'POST', '/git/commits', {
          message: `sync(${cfg.deviceName}): ${plan.summaryText()}`,
          tree: treeResp.data.sha,
          parents: [headSha]
        });
        if (!commitResp.ok) throw new Error(`Create commit failed (${commitResp.status})`);
        const refResp = await ghApi(owner, repo, token, 'PATCH', `/git/refs/heads/${encodePath(branch)}`, {
          sha: commitResp.data.sha,
          force: false
        });
        if (!refResp.ok) throw new Error(`Ref update failed (${refResp.status} — remote changed; re-run sync)`);
        headSha = commitResp.data.sha;
      }
    }

    const sumTxt = plan.summaryText() + (autoMergedCount ? `, ${autoMergedCount} merged` : '');
    projectState.lastSyncAt = Date.now();
    projectState.githubRepo = project.githubRepo;
    projectState.githubBranch = branch;
    projectState.lastCommitSha = headSha || '';
    projectState.lastLocalDir = currentLocalDir;
    projectState.lastSummary = sumTxt;
    projectState.lastError = '';
    projectState.baseEntries = nextBase;

    result.message = `${project.name}: ${sumTxt}`;
    return result;
  } catch (e) {
    const err = e.message || String(e);
    projectState.lastError = err;
    result.ok = false;
    result.error = err;
    result.message = `${project.name} failed: ${err}`;
    return result;
  }
}

module.exports = {
  gitBlobSha1,
  detectGitHubRemote,
  discoverWorkspacePathsFromAntigravity,
  discoverAllProjects,
  testProjectRepo,
  syncSingleProjectRepo
};
