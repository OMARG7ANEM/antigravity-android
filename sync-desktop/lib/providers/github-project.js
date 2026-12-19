'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const https = require('node:https');
const { fileURLToPath } = require('node:url');
const {
  FILES_PREFIX,
  isValidSyncKey,
  isIgnoredFile,
  isLikelyTextBytes,
  normalizeLineEndings,
  sanitizeProjectName,
  parseGitIgnoreText,
  mergeGitIgnorePatterns
} = require('../path-rules');
const { planSync } = require('../planner');
const { effectiveTokenFor, effectiveMaxFileSizeMb } = require('../config');
const { SUMMARIES_DB_NAME } = require('../sqlite-helper');
const { mergeTextThreeWay } = require('../text-merge');

const ORIGINAL_FETCH = global.fetch;
const API_BASE = 'https://api.github.com';
const REQUEST_TIMEOUT_MS = 90_000;
const IDLE_SOCKET_TIMEOUT_MS = 60_000;
const STREAM_CHUNK_BYTES = 64 * 1024;
const SMALL_CONCURRENCY = 4;
const LARGE_FILE_BYTES = 256 * 1024;
const BATCH_MAX_FILES = 20;
const BATCH_MAX_BYTES = 4 * 1024 * 1024;
const RACY_MTIME_WINDOW_MS = 2000;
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

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(new Error('Sync cancelled by user'));
    const t = setTimeout(resolve, ms);
    if (signal) {
      signal.addEventListener('abort', () => {
        clearTimeout(t);
        reject(new Error('Sync cancelled by user'));
      }, { once: true });
    }
  });
}

function streamHttpsRequest({
  url,
  method,
  headers,
  bodyBuf = null,
  expectRaw = false,
  abortSignal = null,
  onUploadBytes = null,
  onDownloadBytes = null
}) {
  return new Promise((resolve, reject) => {
    if (abortSignal && abortSignal.aborted) {
      return reject(new Error('Sync cancelled by user'));
    }
    const parsed = new URL(url);
    const reqHeaders = {
      ...headers,
      Connection: 'close'
    };
    if (bodyBuf) {
      if (!reqHeaders['Content-Type']) reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = String(bodyBuf.length);
    }

    let settled = false;
    const finish = (err, res) => {
      if (settled) return;
      settled = true;
      if (abortSignal) abortSignal.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(res);
    };

    const req = https.request({
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port || 443,
      path: parsed.pathname + parsed.search,
      method,
      headers: reqHeaders,
      agent: false
    }, resp => {
      const totalResp = Number(resp.headers['content-length'] || 0);
      const contentType = String(resp.headers['content-type'] || '');
      const chunks = [];
      let received = 0;
      let lastEmit = 0;

      resp.on('data', chunk => {
        chunks.push(chunk);
        received += chunk.length;
        if (onDownloadBytes) {
          const now = Date.now();
          if (now - lastEmit >= 160 || (totalResp > 0 && received >= totalResp)) {
            lastEmit = now;
            onDownloadBytes(received, totalResp);
          }
        }
      });
      resp.on('end', () => {
        if (onDownloadBytes) onDownloadBytes(received, totalResp || received);
        const rawBuf = Buffer.concat(chunks);
        const ok = resp.statusCode >= 200 && resp.statusCode < 300;
        if (expectRaw && ok && !/application\/(vnd\.github\+)?json/i.test(contentType)) {
          finish(null, {
            ok,
            status: resp.statusCode || 0,
            contentType,
            rawBuf,
            data: null,
            text: ''
          });
          return;
        }
        const text = rawBuf.toString('utf8');
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch {}
        finish(null, {
          ok,
          status: resp.statusCode || 0,
          contentType,
          rawBuf,
          data,
          text
        });
      });
      resp.on('error', err => finish(err));
    });

    req.setTimeout(IDLE_SOCKET_TIMEOUT_MS, () => {
      req.destroy(new Error(`GitHub connection stalled for ${IDLE_SOCKET_TIMEOUT_MS / 1000}s`));
    });
    req.on('error', err => finish(err));

    const onAbort = () => {
      req.destroy(new Error('Sync cancelled by user'));
    };
    if (abortSignal) abortSignal.addEventListener('abort', onAbort, { once: true });

    if (!bodyBuf || bodyBuf.length === 0) {
      req.end();
      return;
    }

    const totalLen = bodyBuf.length;
    let offset = 0;
    let lastEmit = 0;
    const writeMore = () => {
      if (settled) return;
      while (offset < totalLen) {
        if (abortSignal && abortSignal.aborted) {
          req.destroy(new Error('Sync cancelled by user'));
          return;
        }
        const end = Math.min(offset + STREAM_CHUNK_BYTES, totalLen);
        const chunk = bodyBuf.subarray(offset, end);
        offset = end;
        const ok = req.write(chunk);
        if (onUploadBytes) {
          const now = Date.now();
          if (now - lastEmit >= 160 || offset >= totalLen) {
            lastEmit = now;
            onUploadBytes(offset, totalLen);
          }
        }
        if (!ok) {
          req.once('drain', writeMore);
          return;
        }
      }
      req.end();
    };
    writeMore();
  });
}

async function ghApi(owner, repo, token, method, suffix, jsonBody, retries = 3, authCtx = null, opts = null) {
  const url = `${API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}${suffix}`;
  const abortSignal = opts && opts.abortSignal ? opts.abortSignal : null;
  const expectRaw = Boolean(opts && opts.expectRaw);
  const acceptHeader = (opts && opts.accept) || (expectRaw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json');
  const bodyBuf = jsonBody !== undefined ? Buffer.from(JSON.stringify(jsonBody), 'utf8') : null;
  const isMockFetch = global.fetch !== ORIGINAL_FETCH;
  // Always use direct node:https with Connection: close (agent: false) for real GitHub calls
  // so Node undici keep-alive pools never throw bare "TypeError: fetch failed" on closed sockets.
  const useStreaming = !isMockFetch;

  let lastResp = null;
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (abortSignal && abortSignal.aborted) {
      throw new Error('Sync cancelled by user');
    }
    const ctrl = new AbortController();
    const timer = useStreaming
      ? null
      : setTimeout(() => ctrl.abort(new Error(`GitHub request timed out after ${REQUEST_TIMEOUT_MS / 1000}s`)), REQUEST_TIMEOUT_MS);
    const onParentAbort = () => ctrl.abort(new Error('Sync cancelled by user'));
    if (!useStreaming && abortSignal) abortSignal.addEventListener('abort', onParentAbort, { once: true });

    try {
      const headers = {
        Authorization: `Bearer ${token}`,
        Accept: acceptHeader,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'Antigravity-Desktop-Sync/1.0'
      };
      let respObj;
      if (useStreaming) {
        respObj = await streamHttpsRequest({
          url,
          method,
          headers,
          bodyBuf,
          expectRaw,
          abortSignal,
          onUploadBytes: opts && opts.onUploadBytes,
          onDownloadBytes: opts && opts.onDownloadBytes
        });
      } else {
        const fetchOpts = { method, headers, signal: ctrl.signal };
        if (bodyBuf !== null) {
          headers['Content-Type'] = 'application/json';
          fetchOpts.body = bodyBuf.toString('utf8');
        }
        const resp = await fetch(url, fetchOpts);
        const contentType = (resp.headers && typeof resp.headers.get === 'function')
          ? String(resp.headers.get('content-type') || '')
          : '';
        if (expectRaw && resp.ok && typeof resp.arrayBuffer === 'function'
            && contentType && !/application\/(vnd\.github\+)?json/i.test(contentType)) {
          const rawBuf = Buffer.from(await resp.arrayBuffer());
          respObj = { ok: resp.ok, status: resp.status, contentType, rawBuf, data: null, text: '' };
        } else {
          const text = await resp.text();
          let data = null;
          try { data = text ? JSON.parse(text) : null; } catch {}
          respObj = { ok: resp.ok, status: resp.status, contentType, rawBuf: null, data, text };
        }
      }
      lastResp = respObj;
      if (respObj.ok) {
        if (authCtx) authCtx.verified = true;
        return lastResp;
      }
      const transient401 = respObj.status === 401 && authCtx && authCtx.verified;
      const retryable = transient401 || respObj.status === 429 || respObj.status >= 500
        || (respObj.status === 403 && /rate limit|abuse|secondary/i.test(respObj.text || ''));
      if (!retryable || attempt === retries) return lastResp;
      await sleep((transient401 ? 3000 : 1500) * (attempt + 1), abortSignal);
    } catch (e) {
      if (abortSignal && abortSignal.aborted) {
        throw new Error('Sync cancelled by user');
      }
      const causeMsg = e && e.cause && (e.cause.code || e.cause.message)
        ? ` (${e.cause.code || e.cause.message})` : '';
      const wrapped = causeMsg && e && e.message && !e.message.includes(causeMsg.trim())
        ? new Error(`${e.message}${causeMsg}`) : e;
      lastErr = wrapped;
      if (attempt === retries) throw wrapped;
      await sleep(1500 * (attempt + 1), abortSignal);
    } finally {
      if (timer) clearTimeout(timer);
      if (!useStreaming && abortSignal) abortSignal.removeEventListener('abort', onParentAbort);
    }
  }
  if (lastResp) return lastResp;
  throw lastErr || new Error('GitHub request failed');
}

async function downloadGitBlob(owner, repo, token, sha, { authCtx = null, abortSignal = null, onDownloadBytes = null } = {}) {
  const bResp = await ghApi(owner, repo, token, 'GET', `/git/blobs/${sha}`, undefined, 3, authCtx, {
    expectRaw: true,
    abortSignal,
    onDownloadBytes
  });
  if (!bResp.ok) {
    throw new Error(`GitHub blob fetch failed (${bResp.status})`);
  }
  if (bResp.rawBuf && !(bResp.data && typeof bResp.data.content === 'string' && bResp.data.encoding === 'base64')) {
    return bResp.rawBuf;
  }
  return Buffer.from(String((bResp.data && bResp.data.content) || '').replace(/\s+/g, ''), 'base64');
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

async function runConcurrentPool(items, concurrency, workerFn) {
  if (!items || !items.length) return [];
  const limit = Math.max(1, Math.min(concurrency || 1, items.length));
  const results = new Array(items.length);
  let nextIdx = 0;
  async function worker() {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      results[idx] = await workerFn(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: limit }, () => worker()));
  return results;
}

/**
 * Concurrently prefetches remote branch HEAD commit SHAs for multiple projects in parallel
 * so Sync All checks 3-10 projects in ~1 RTT instead of sequentially.
 */
async function prefetchProjectHeads(cfg, projects, abortSignal = null) {
  const out = new Map();
  if (!Array.isArray(projects) || projects.length < 2) return out;
  const apiOpts = abortSignal ? { abortSignal } : null;
  await runConcurrentPool(projects, SMALL_CONCURRENCY, async proj => {
    try {
      const token = effectiveTokenFor(cfg, proj);
      if (!token || !proj.githubRepo) return;
      const { owner, repo } = parseOwnerRepo(proj.githubRepo);
      const branch = (proj.githubBranch || 'main').trim() || 'main';
      const r = await ghApi(owner, repo, token, 'GET', `/git/ref/heads/${encodePath(branch)}`, undefined, 1, null, apiOpts);
      if (r.ok && r.data && r.data.object && r.data.object.sha) {
        out.set(proj.name, { ok: true, headSha: r.data.object.sha });
      } else if (r.status === 404 || r.status === 409) {
        out.set(proj.name, { ok: true, headSha: null });
      }
    } catch {}
  });
  return out;
}

function scanProjectWithGitSha1(
  projectDir,
  projectName,
  cfg,
  extraIgnores = null,
  outProtectedKeys = null,
  prevStatCache = null,
  outStatCache = null,
  maxFileSizeMbOverride = 0
) {
  const items = new Map();
  if (!projectDir || !fs.existsSync(projectDir)) return items;
  const limitMb = maxFileSizeMbOverride > 0
    ? Math.max(1, Math.min(200, Number(maxFileSizeMbOverride)))
    : Math.max(1, Number(cfg.maxFileSizeMb || 25));
  const maxBytes = limitMb * 1024 * 1024;
  const ignores = extraIgnores || mergeGitIgnorePatterns(projectDir, cfg.ignorePatterns);
  const nowMs = Date.now();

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
        const key = `${FILES_PREFIX}${projectName}/${rel}`;
        if (!isValidSyncKey(key)) continue;
        let st;
        try { st = fs.statSync(full); } catch {
          if (outProtectedKeys) outProtectedKeys.add(key);
          continue;
        }
        if (st.size > maxBytes) {
          if (outProtectedKeys) outProtectedKeys.add(key);
          continue;
        }
        const mtimeMs = Math.round(st.mtimeMs);
        const cached = prevStatCache && prevStatCache[key];
        const canReuseStat = Boolean(
          cached && cached.rawSha
          && cached.size === st.size
          && Math.abs(Number(cached.mtimeMs || 0) - mtimeMs) <= 1
          && (nowMs - mtimeMs) >= RACY_MTIME_WINDOW_MS
        );
        try {
          let rawSha;
          let lfSha;
          let size = st.size;
          if (canReuseStat) {
            rawSha = cached.rawSha;
            lfSha = cached.lfSha || rawSha;
          } else {
            const bytes = fs.readFileSync(full);
            size = bytes.length;
            rawSha = gitBlobSha1(bytes);
            lfSha = rawSha;
            if (isLikelyTextBytes(bytes)) {
              const norm = normalizeLineEndings(bytes);
              if (norm.length !== bytes.length) {
                lfSha = gitBlobSha1(norm);
              }
            }
          }
          if (outStatCache) {
            outStatCache[key] = lfSha !== rawSha
              ? { size, mtimeMs, rawSha, lfSha }
              : { size, mtimeMs, rawSha };
          }
          items.set(key, {
            rawSha,
            lfSha,
            entry: {
              key,
              sha256: rawSha,
              size,
              mtimeMs,
              deleted: false,
              deviceId: cfg.deviceId,
              category: 'files',
              project: projectName
            },
            readBytes: () => fs.readFileSync(full)
          });
        } catch {
          if (outProtectedKeys) outProtectedKeys.add(key);
        }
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
  abortSignal = null,
  prefetchedHead = null,
  onCheckpoint = null,
  onProgress = null,
  onLog = null
}) {
  const branch = (project.githubBranch || 'main').trim() || 'main';
  const basePrefix = String(project.githubBasePath || '').replace(/^\/+|\/+$/g, '');
  const maxFileSizeMb = effectiveMaxFileSizeMb(cfg, project);
  const maxBytes = maxFileSizeMb * 1024 * 1024;
  const projCustomIgnores = Array.isArray(project.customIgnores) ? project.customIgnores : [];
  const result = { name: project.name, repo: project.githubRepo, branch, ok: false };
  const authCtx = { verified: false };
  const apiOpts = abortSignal ? { abortSignal } : null;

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
      projectState.statCache = {};
      projectState.lastCommitSha = '';
    }

    // 1. Fetch remote branch head (or reuse parallel-prefetched head!) & check commit fast-path!
    let headSha = null;
    if (prefetchedHead && prefetchedHead.ok) {
      headSha = prefetchedHead.headSha;
      authCtx.verified = true;
    } else {
      const headResp = await ghApi(owner, repo, token, 'GET', `/git/ref/heads/${encodePath(branch)}`, undefined, 3, authCtx, apiOpts);
      headSha = (headResp.ok && headResp.data && headResp.data.object) ? headResp.data.object.sha : null;
      if (!headResp.ok && headResp.status !== 404 && headResp.status !== 409) {
        throw new Error(`GitHub ref lookup failed (${headResp.status}): ${(headResp.data && headResp.data.message) || headResp.text}`);
      }
    }

    const prevStatCache = projectState.statCache || {};
    const baseEntries = projectState.baseEntries || {};
    const baseCount = Object.keys(baseEntries).length;
    if (headSha && projectState.lastCommitSha && headSha === projectState.lastCommitSha
        && baseCount > 0 && projectState.githubRepo === project.githubRepo) {
      if (direction === 'pull_new') {
        // Remote branch HEAD has not moved since last sync — nothing new to pull!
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
      const quickIgnores = mergeGitIgnorePatterns(projectDir, cfg.ignorePatterns, projCustomIgnores);
      const nextQuickStatCache = {};
      const quickLocal = scanProjectWithGitSha1(
        projectDir, project.name, cfg, quickIgnores, null, prevStatCache, nextQuickStatCache, maxFileSizeMb
      );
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
            projectState.statCache = nextQuickStatCache;
          }
          result.message = `${project.name}: Up to date (${baseCount} files)`;
          return result;
        }
      }
    }

    const remoteBlobShas = new Map();
    const remoteAllBlobShas = new Set();
    const remoteEntries = {};
    let remoteCommitTimeMs = Date.now();
    let baseTreeSha = null;
    let effectiveIgnores = mergeGitIgnorePatterns(projectDir, cfg.ignorePatterns, projCustomIgnores);
    let skippedRemoteLarge = 0;

    if (headSha) {
      const commitResp = await ghApi(owner, repo, token, 'GET', `/git/commits/${headSha}`, undefined, 3, authCtx, apiOpts);
      if (!commitResp.ok) throw new Error(`GitHub commit fetch failed (${commitResp.status})`);
      baseTreeSha = commitResp.data.tree.sha;
      const dateIso = (commitResp.data.committer && commitResp.data.committer.date)
        || (commitResp.data.author && commitResp.data.author.date);
      if (dateIso) {
        const parsedTs = Date.parse(dateIso);
        if (Number.isFinite(parsedTs)) remoteCommitTimeMs = parsedTs;
      }

      const treeResp = await ghApi(owner, repo, token, 'GET', `/git/trees/${baseTreeSha}?recursive=1`, undefined, 3, authCtx, apiOpts);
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
            const giBuf = await downloadGitBlob(owner, repo, token, giNode.sha, { authCtx, abortSignal });
            effectiveIgnores = parseGitIgnoreText(giBuf.toString('utf8'), effectiveIgnores);
            if (projCustomIgnores.length) effectiveIgnores = [...effectiveIgnores, ...projCustomIgnores];
          } catch {}
        }
      }

      for (const item of treeList) {
        if (item.type !== 'blob' || !item.path || !item.sha) continue;
        remoteAllBlobShas.add(item.sha);
        let relPath = item.path;
        if (prefixSlash) {
          if (!relPath.startsWith(prefixSlash)) continue;
          relPath = relPath.slice(prefixSlash.length);
        }
        if (!relPath || isIgnoredFile(relPath, effectiveIgnores)) continue;
        const itemSize = Number(item.size || 0);
        if (itemSize > maxBytes) {
          skippedRemoteLarge++;
          continue;
        }
        const key = `${FILES_PREFIX}${project.name}/${relPath}`;
        if (!isValidSyncKey(key)) continue;
        remoteBlobShas.set(key, item.sha);
        remoteEntries[key] = {
          key,
          sha256: item.sha,
          size: itemSize,
          mtimeMs: remoteCommitTimeMs,
          deleted: false,
          deviceId: 'github',
          category: 'files',
          project: project.name
        };
      }
    }

    // 2. Scan local project folder with Git Blob SHA-1 + stat cache + CRLF/LF normalization alignment
    const protectedLocalKeys = new Set();
    const nextStatCache = {};
    const localItems = scanProjectWithGitSha1(
      projectDir, project.name, cfg, effectiveIgnores, protectedLocalKeys, prevStatCache, nextStatCache, maxFileSizeMb
    );
    alignLineEndingShas(localItems, remoteEntries, baseEntries);
    const localEntries = {};
    for (const [k, v] of localItems.entries()) localEntries[k] = v.entry;

    if (skippedRemoteLarge > 0 && onLog) {
      onLog(`[Skip] [${project.name}] Skipped ${skippedRemoteLarge} file(s) larger than ${maxFileSizeMb} MB (raise Max File Size in Settings or per-project limit to include them)`);
    }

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
    const plan = planSync(projectState.baseEntries || {}, localEntries, remoteEntries, filesOnlyCfg, direction, null, protectedLocalKeys);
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

    const deferredKeys = plan.deferredKeys || new Set();
    const prevBaseEntries = projectState.baseEntries || {};

    if (!plan.hasChanges()) {
      const cleanBase = { ...remoteEntries };
      for (const pk of protectedLocalKeys) delete cleanBase[pk];
      for (const dk of deferredKeys) {
        if (prevBaseEntries[dk]) cleanBase[dk] = prevBaseEntries[dk];
        else delete cleanBase[dk];
      }
      projectState.lastSyncAt = Date.now();
      projectState.githubRepo = project.githubRepo;
      projectState.githubBranch = branch;
      if (deferredKeys.size === 0) {
        projectState.lastCommitSha = headSha || '';
      }
      projectState.lastLocalDir = currentLocalDir;
      projectState.lastSummary = deferredKeys.size === 0
        ? `Up to date (${plan.unchangedCount} files)`
        : `${deferredKeys.size} file(s) need manual Sync to merge`;
      projectState.lastError = '';
      projectState.baseEntries = cleanBase;
      projectState.statCache = nextStatCache;
      result.message = `${project.name}: ${projectState.lastSummary}`;
      return result;
    }

    const conflictByKey = new Map(plan.conflicts.map(c => [c.key, c]));
    const nextBase = { ...remoteEntries };
    for (const pk of protectedLocalKeys) delete nextBase[pk];
    for (const dk of deferredKeys) {
      if (prevBaseEntries[dk]) nextBase[dk] = prevBaseEntries[dk];
      else delete nextBase[dk];
    }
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
              const [baseBytes, remoteBytes] = await Promise.all([
                downloadGitBlob(owner, repo, token, baseEntry.sha256, { authCtx, abortSignal }),
                downloadGitBlob(owner, repo, token, remoteSha, { authCtx, abortSignal })
              ]);
              if (baseBytes && remoteBytes) {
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

    // 4. Pull remote files (small files <256 KB concurrently, large files sequentially for full bandwidth)
    const smallPulls = [];
    const largePulls = [];
    for (const key of plan.toPull) {
      const rEntry = remoteEntries[key];
      const estSize = rEntry ? Number(rEntry.size || 0) : 0;
      if (estSize >= LARGE_FILE_BYTES) largePulls.push(key);
      else smallPulls.push(key);
    }

    const pullOne = async key => {
      const curStep = ++step;
      const relName = shortKey(key);
      const rEntry = remoteEntries[key];
      const estSize = rEntry ? Number(rEntry.size || 0) : 0;
      if (onProgress) {
        onProgress(`[${project.name}] Pulling ${relName}`, curStep, totalOps, {
          direction: 'pull', name: `${project.name}/${relName}`, loaded: 0, total: estSize, pct: 0
        });
      }
      const blobSha = remoteBlobShas.get(key);
      if (!blobSha) return;
      const bytes = await downloadGitBlob(owner, repo, token, blobSha, {
        authCtx,
        abortSignal,
        onDownloadBytes: (loaded, total) => {
          const denom = total > 0 ? total : (estSize > 0 ? estSize : loaded);
          const pct = denom > 0 ? Math.min(100, Math.round((loaded * 100) / denom)) : 0;
          if (onProgress) {
            onProgress(`[${project.name}] Pulling ${relName}`, curStep, totalOps, {
              direction: 'pull', name: `${project.name}/${relName}`, loaded, total: denom, pct
            });
          }
        }
      });

      const conflict = conflictByKey.get(key);
      const localBefore = localItems.get(key);
      if (conflict && localBefore) {
        scanner.saveConflictBackup(key, localBefore.readBytes(), conflict.resolution === 'keep_both', cfg.deviceName);
      }
      scanner.writePulledItem(key, bytes, remoteCommitTimeMs);
      const pulledSha = gitBlobSha1(bytes);
      nextStatCache[key] = { size: bytes.length, mtimeMs: Math.round(remoteCommitTimeMs), rawSha: pulledSha };
      if (onProgress) {
        onProgress(`[${project.name}] Pulled ${relName}`, curStep, totalOps, {
          direction: 'pull', name: `${project.name}/${relName}`, loaded: bytes.length, total: bytes.length, pct: 100
        });
      }
      if (onLog) onLog(`↓ [${project.name}] Pulled ${relName} (${fmtBytes(bytes.length)}) [${curStep}/${totalOps}]`);
    };

    if (smallPulls.length) {
      await runConcurrentPool(smallPulls, SMALL_CONCURRENCY, pullOne);
    }
    for (const key of largePulls) {
      await pullOne(key);
    }

    // 5. Apply local deletions safely
    for (const key of plan.toDeleteLocal) {
      step++;
      if (onProgress) onProgress(`[${project.name}] Removing local ${shortKey(key)}`, step, totalOps);
      scanner.trashLocalItem(key);
      delete nextBase[key];
      delete nextStatCache[key];
    }

    // 6. Push local changes in resumable atomic Git commits (batches of 20 files / 4 MB)
    if (plan.toPush.length || plan.toDeleteRemote.length) {
      if (!headSha) {
        // Auto-bootstrap empty repository or new branch
        const info = await ghApi(owner, repo, token, 'GET', '', undefined, 3, authCtx, apiOpts);
        if (info.ok && info.data && info.data.default_branch && info.data.default_branch !== branch) {
          const defRef = await ghApi(owner, repo, token, 'GET', `/git/ref/heads/${encodePath(info.data.default_branch)}`, undefined, 3, authCtx, apiOpts);
          if (defRef.ok && defRef.data && defRef.data.object) {
            const cr = await ghApi(owner, repo, token, 'POST', '/git/refs', {
              ref: `refs/heads/${branch}`,
              sha: defRef.data.object.sha
            }, 3, authCtx, apiOpts);
            if (cr.ok) headSha = defRef.data.object.sha;
          }
        }
        if (!headSha) {
          const put = await ghApi(owner, repo, token, 'PUT', '/contents/README.md', {
            message: 'Initialize repository',
            content: Buffer.from(`# ${repo}\n`, 'utf8').toString('base64'),
            branch
          }, 3, authCtx, apiOpts);
          if (!put.ok) throw new Error(`Failed initializing empty repo (${put.status}): ${(put.data && put.data.message) || put.text}`);
          const ref2 = await ghApi(owner, repo, token, 'GET', `/git/ref/heads/${encodePath(branch)}`, undefined, 3, authCtx, apiOpts);
          headSha = ref2.data && ref2.data.object && ref2.data.object.sha;
        }
        const cResp = await ghApi(owner, repo, token, 'GET', `/git/commits/${headSha}`, undefined, 3, authCtx, apiOpts);
        baseTreeSha = cResp.data.tree.sha;
      }

      // Sort pushes smallest-first and split into resumable commit batches
      const pushPrepared = [];
      for (const key of plan.toPush) {
        const item = localItems.get(key);
        if (!item) continue;
        pushPrepared.push({ key, item, estSize: Number(item.entry.size || 0) });
      }
      pushPrepared.sort((a, b) => a.estSize - b.estSize);

      const pushBatches = [];
      let curBatch = [];
      let curBytes = 0;
      for (const p of pushPrepared) {
        if (curBatch.length > 0 && (curBatch.length >= BATCH_MAX_FILES || curBytes + p.estSize > BATCH_MAX_BYTES)) {
          pushBatches.push(curBatch);
          curBatch = [];
          curBytes = 0;
        }
        curBatch.push(p);
        curBytes += p.estSize;
      }
      if (curBatch.length > 0 || pushBatches.length === 0) pushBatches.push(curBatch);

      for (let bIdx = 0; bIdx < pushBatches.length; bIdx++) {
        const batch = pushBatches[bIdx];
        const isLastBatch = bIdx === pushBatches.length - 1;
        const batchPrefix = pushBatches.length > 1 ? `[Batch ${bIdx + 1}/${pushBatches.length}] ` : '';
        const treeItems = [];

        const smallUploads = batch.filter(p => p.estSize < LARGE_FILE_BYTES);
        const largeUploads = batch.filter(p => p.estSize >= LARGE_FILE_BYTES);

        const uploadOne = async ({ key, item }) => {
          const curStep = ++step;
          const rel = shortKey(key);
          const bytes = item.readBytes();
          if (onProgress) {
            onProgress(`${batchPrefix}[${project.name}] Uploading ${rel}`, curStep, totalOps, {
              direction: 'upload', name: `${project.name}/${rel}`, loaded: 0, total: bytes.length, pct: 0
            });
          }
          const conflict = conflictByKey.get(key);
          if (conflict && conflict.resolution === 'local_wins') {
            const rSha = remoteBlobShas.get(key);
            if (rSha) {
              try {
                const losing = await downloadGitBlob(owner, repo, token, rSha, { authCtx, abortSignal });
                scanner.saveConflictBackup(key, losing, false, 'remote');
              } catch {}
            }
          }
          let uploadedSha = '';
          if (item.rawSha && remoteAllBlobShas.has(item.rawSha)) {
            // Blob already exists verbatim in GitHub's Git object store — zero upload needed!
            uploadedSha = item.rawSha;
          } else {
            const blobResp = await ghApi(owner, repo, token, 'POST', '/git/blobs', {
              content: Buffer.from(bytes).toString('base64'),
              encoding: 'base64'
            }, 4, authCtx, {
              abortSignal,
              onUploadBytes: (sent, totalWire) => {
                const pct = totalWire > 0 ? Math.min(100, Math.round((sent * 100) / totalWire)) : 0;
                const mapped = Math.round((pct * bytes.length) / 100);
                if (onProgress) {
                  onProgress(`${batchPrefix}[${project.name}] Uploading ${rel}`, curStep, totalOps, {
                    direction: 'upload', name: `${project.name}/${rel}`, loaded: mapped, total: bytes.length, pct
                  });
                }
              }
            });
            if (!blobResp.ok) {
              const hint = blobResp.status === 401
                ? (authCtx.verified
                  ? ` (Transient GitHub 401 while uploading ${rel} [${fmtBytes(bytes.length)}] — click Sync again to resume, enable Home Wi-Fi LAN Project Sync, or check Fine-Grained PAT repo access for ${owner}/${repo})`
                  : ` (Check that your GitHub PAT is valid and has Contents: Read & Write on ${owner}/${repo})`)
                : (blobResp.status === 403 || blobResp.status === 404)
                  ? ` (Check that your GitHub PAT grants Contents: Read & Write on ${owner}/${repo})`
                  : (blobResp.status >= 500)
                    ? ` (GitHub server/proxy reset while uploading ${rel} [${fmtBytes(bytes.length)}] — retry or enable Home Wi-Fi LAN Project Sync for large files)`
                    : '';
              throw new Error(`Blob upload failed (${blobResp.status}) for ${rel}: ${(blobResp.data && blobResp.data.message) || blobResp.text}${hint}`);
            }
            uploadedSha = blobResp.data.sha;
            remoteAllBlobShas.add(uploadedSha);
          }
          if (onProgress) {
            onProgress(`${batchPrefix}[${project.name}] Uploaded ${rel}`, curStep, totalOps, {
              direction: 'upload', name: `${project.name}/${rel}`, loaded: bytes.length, total: bytes.length, pct: 100
            });
          }
          if (onLog) onLog(`↑ [${project.name}] Uploaded ${rel} (${fmtBytes(bytes.length)}) [${curStep}/${totalOps}]`);
          treeItems.push({
            path: basePrefix ? `${basePrefix}/${rel}` : rel,
            mode: '100644',
            type: 'blob',
            sha: uploadedSha
          });
          nextBase[key] = { ...item.entry, sha256: uploadedSha };
        };

        if (smallUploads.length) {
          await runConcurrentPool(smallUploads, SMALL_CONCURRENCY, uploadOne);
        }
        for (const p of largeUploads) {
          await uploadOne(p);
        }

        if (isLastBatch) {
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
        }

        if (treeItems.length) {
          const treeResp = await ghApi(owner, repo, token, 'POST', '/git/trees', { base_tree: baseTreeSha, tree: treeItems }, 3, authCtx, apiOpts);
          if (!treeResp.ok) {
            const hint = (treeResp.status === 403 || treeResp.status === 404)
              ? ` (Check that your GitHub PAT has Contents: Read & Write access on ${owner}/${repo}, or set project to Receive Only)`
              : '';
            throw new Error(`Create tree failed (${treeResp.status}): ${(treeResp.data && treeResp.data.message) || treeResp.text}${hint}`);
          }
          const batchMsg = `sync(${cfg.deviceName}): ${plan.summaryText()}`
            + (pushBatches.length > 1 ? ` (${bIdx + 1}/${pushBatches.length})` : '');
          const commitResp = await ghApi(owner, repo, token, 'POST', '/git/commits', {
            message: batchMsg,
            tree: treeResp.data.sha,
            parents: [headSha]
          }, 3, authCtx, apiOpts);
          if (!commitResp.ok) throw new Error(`Create commit failed (${commitResp.status})`);
          const refResp = await ghApi(owner, repo, token, 'PATCH', `/git/refs/heads/${encodePath(branch)}`, {
            sha: commitResp.data.sha,
            force: false
          }, 3, authCtx, apiOpts);
          if (!refResp.ok) throw new Error(`Ref update failed (${refResp.status} — remote changed; re-run sync)`);
          headSha = commitResp.data.sha;
          baseTreeSha = treeResp.data.sha;

          // Checkpoint state after every batch so interrupted large pushes resume seamlessly!
          projectState.lastCommitSha = headSha;
          projectState.githubRepo = project.githubRepo;
          projectState.githubBranch = branch;
          projectState.lastLocalDir = currentLocalDir;
          projectState.baseEntries = { ...nextBase };
          projectState.statCache = nextStatCache;
          if (onCheckpoint) {
            try { onCheckpoint(); } catch {}
          }
          if (onLog && pushBatches.length > 1) {
            onLog(`✓ [${project.name}] Saved batch ${bIdx + 1}/${pushBatches.length} to GitHub`);
          }
        }
      }
    }

    const sumTxt = plan.summaryText() + (autoMergedCount ? `, ${autoMergedCount} merged` : '');
    projectState.lastSyncAt = Date.now();
    projectState.githubRepo = project.githubRepo;
    projectState.githubBranch = branch;
    if (deferredKeys.size === 0) {
      projectState.lastCommitSha = headSha || '';
    }
    projectState.lastLocalDir = currentLocalDir;
    projectState.lastSummary = sumTxt;
    projectState.lastError = '';
    projectState.baseEntries = nextBase;
    projectState.statCache = nextStatCache;

    result.message = `${project.name}: ${sumTxt}`;
    return result;
  } catch (e) {
    if (abortSignal && abortSignal.aborted) {
      throw new Error('Sync cancelled by user');
    }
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
  scanProjectWithGitSha1,
  alignLineEndingShas,
  prefetchProjectHeads,
  syncSingleProjectRepo
};
