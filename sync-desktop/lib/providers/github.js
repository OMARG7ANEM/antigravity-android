'use strict';

const https = require('node:https');
const zlib = require('node:zlib');
const { MANIFEST_FILENAME, PAYLOAD_PREFIX } = require('../config');
const { isChatDeltaKey, convKeyFromDeltaKey } = require('../path-rules');

const ORIGINAL_FETCH = global.fetch;
const API_BASE = 'https://api.github.com';
const BATCH_MAX_FILES = 20;
const BATCH_MAX_BYTES = 4 * 1024 * 1024; // 4 MB compressed per commit so large chats commit immediately
const CHUNK_SIZE_BYTES = 512 * 1024; // 512 KB per blob (682 KB base64) -> finishes well under GitHub's ~60s edge timeout
const SMALL_CONCURRENCY = 2;
const LARGE_FILE_BYTES = 256 * 1024; // >= 256 KB uploaded sequentially so each request gets full uplink bandwidth
const REQUEST_TIMEOUT_MS = 90_000;
const IDLE_SOCKET_TIMEOUT_MS = 60_000;
const GZIP_MIN_BYTES = 32 * 1024;
const STREAM_CHUNK_BYTES = 64 * 1024;

function encodePath(p) {
  return String(p || '').split('/').map(seg => encodeURIComponent(seg)).join('/');
}

function fmtSize(bytes) {
  const n = Number(bytes || 0);
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

function chunkSuffix(idx) {
  return `.agychunk.${String(idx).padStart(3, '0')}`;
}

function parseOwnerRepo(raw) {
  let s = String(raw || '').trim()
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/^\/+|\/+$/g, '');
  const parts = s.split('/');
  if (parts.length < 2 || !parts[0] || !parts[1]) {
    throw new Error("GitHub repository must be in 'owner/repo' format");
  }
  return { owner: parts[0], repo: parts[1] };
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

function isPriorityKey(key) {
  return key === 'chats/summaries/summaries-export.json'
    || key === 'chats/project-registry.json'
    || key === 'chats/agyhub_summaries_proto.pb'
    || String(key || '').startsWith('chats/chat-deltas/');
}

function maybeCompressForWire(rawBuf) {
  const buf = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(rawBuf || '');
  if (buf.length < GZIP_MIN_BYTES) {
    return { wireBuf: buf, encoding: '' };
  }
  // Skip re-compressing already-gzipped payloads (e.g. .agydelta.gz)
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    return { wireBuf: buf, encoding: '' };
  }
  try {
    const gz = zlib.gzipSync(buf, { level: 6 });
    if (gz.length < buf.length * 0.9) {
      return { wireBuf: gz, encoding: 'gzip' };
    }
  } catch {}
  return { wireBuf: buf, encoding: '' };
}

function splitUploadBatches(preparedItems) {
  const batches = [];
  let current = [];
  let currentBytes = 0;
  for (const item of preparedItems) {
    const size = item.wireBuf.length;
    if (current.length > 0 && (current.length >= BATCH_MAX_FILES || currentBytes + size > BATCH_MAX_BYTES)) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(item);
    currentBytes += size;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/**
 * Streaming HTTPS request over a fresh TLS socket (agent: false) so blob uploads
 * never hit stale keep-alive 401/reset glitches and emit real-time byte progress.
 */
function streamHttpsJson({ url, method, headers, bodyBuf, abortSignal, onUploadBytes, onDownloadBytes }) {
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
      reqHeaders['Content-Type'] = 'application/json';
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
        const text = Buffer.concat(chunks).toString('utf8');
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch {}
        finish(null, {
          ok: resp.statusCode >= 200 && resp.statusCode < 300,
          status: resp.statusCode || 0,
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

class GitHubProvider {
  constructor(cfg) {
    const { owner, repo } = parseOwnerRepo(cfg.githubRepo);
    this.owner = owner;
    this.repo = repo;
    this.branch = (cfg.githubBranch || 'main').trim() || 'main';
    this.basePath = String(cfg.githubBasePath || 'antigravity-sync').replace(/^\/+|\/+$/g, '');
    this.token = String(cfg.githubToken || '').trim();
    if (!this.token) {
      throw new Error('GitHub Personal Access Token (PAT) is required');
    }
    this.remoteTreeShas = new Map();
    this.lastRemoteManifest = { schemaVersion: 1, updatedAt: 0, entries: {} };
    this.lastHeadSha = '';
    this.treeLoaded = false;
    this.usedFastPath = false;
    this.abortSignal = null;
    this.authVerified = false;
  }

  get id() { return 'github'; }

  getStoreCacheKey() {
    return `github:${this.owner}/${this.repo}@${this.branch}/${this.basePath}`;
  }

  setAbortSignal(signal) {
    this.abortSignal = signal || null;
  }

  _checkAborted() {
    if (this.abortSignal && this.abortSignal.aborted) {
      throw new Error('Sync cancelled by user');
    }
  }

  _headers() {
    return {
      Authorization: `Bearer ${this.token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'Antigravity-Desktop-Sync/1.0'
    };
  }

  _repoUrl(suffix) {
    return `${API_BASE}/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}${suffix}`;
  }

  _repoPath(rel) {
    return this.basePath ? `${this.basePath}/${rel}` : rel;
  }

  _isUsingMockFetch() {
    return global.fetch !== ORIGINAL_FETCH;
  }

  async _api(method, suffix, jsonBody, retries = 3, streamOpts = null) {
    let lastResp = null;
    let lastErr = null;
    const bodyBuf = jsonBody !== undefined ? Buffer.from(JSON.stringify(jsonBody), 'utf8') : null;
    // Always use direct node:https with Connection: close (agent: false) for real GitHub calls
    // so Node undici keep-alive pools never drop idle sockets with bare "fetch failed".
    const useStreaming = !this._isUsingMockFetch();

    for (let attempt = 0; attempt <= retries; attempt++) {
      this._checkAborted();
      const timeoutCtrl = new AbortController();
      const timer = useStreaming
        ? null
        : setTimeout(() => timeoutCtrl.abort(new Error(`GitHub request timed out after ${REQUEST_TIMEOUT_MS / 1000}s`)), REQUEST_TIMEOUT_MS);
      const onParentAbort = () => timeoutCtrl.abort(new Error('Sync cancelled by user'));
      if (!useStreaming && this.abortSignal) this.abortSignal.addEventListener('abort', onParentAbort, { once: true });

      try {
        let respObj;
        if (useStreaming) {
          respObj = await streamHttpsJson({
            url: this._repoUrl(suffix),
            method,
            headers: this._headers(),
            bodyBuf,
            abortSignal: this.abortSignal,
            onUploadBytes: streamOpts && streamOpts.onUploadBytes,
            onDownloadBytes: streamOpts && streamOpts.onDownloadBytes
          });
        } else {
          const headers = this._headers();
          const opts = { method, headers, signal: timeoutCtrl.signal };
          if (bodyBuf !== null) {
            headers['Content-Type'] = 'application/json';
            opts.body = bodyBuf.toString('utf8');
          }
          const resp = await fetch(this._repoUrl(suffix), opts);
          const text = await resp.text();
          let data = null;
          try { data = text ? JSON.parse(text) : null; } catch {}
          respObj = { ok: resp.ok, status: resp.status, data, text };
        }

        lastResp = respObj;
        if (respObj.ok) {
          this.authVerified = true;
          return lastResp;
        }

        const transient401 = respObj.status === 401 && this.authVerified;
        const retryable = transient401 || respObj.status === 429 || respObj.status >= 500
          || (respObj.status === 403 && /rate limit|abuse|secondary/i.test(respObj.text || ''));
        if (!retryable || attempt === retries) {
          return lastResp;
        }
        const waitMs = transient401 ? 3000 * (attempt + 1) : 2000 * (attempt + 1);
        await sleep(waitMs, this.abortSignal);
      } catch (e) {
        if (this.abortSignal && this.abortSignal.aborted) {
          throw new Error('Sync cancelled by user');
        }
        const causeMsg = e && e.cause && (e.cause.code || e.cause.message)
          ? ` (${e.cause.code || e.cause.message})` : '';
        const wrapped = causeMsg && e && e.message && !e.message.includes(causeMsg.trim())
          ? new Error(`${e.message}${causeMsg}`) : e;
        lastErr = wrapped;
        if (attempt === retries) throw wrapped;
        await sleep(2000 * (attempt + 1), this.abortSignal);
      } finally {
        if (timer) clearTimeout(timer);
        if (!useStreaming && this.abortSignal) this.abortSignal.removeEventListener('abort', onParentAbort);
      }
    }
    if (lastResp) return lastResp;
    throw lastErr || new Error('GitHub request failed');
  }

  async testConnection() {
    try {
      const r = await this._api('GET', '', undefined, 1);
      if (!r.ok) {
        return { ok: false, message: `GitHub API HTTP ${r.status}: ${(r.data && r.data.message) || r.text.slice(0, 160)}` };
      }
      if (r.data && r.data.permissions && r.data.permissions.push === false) {
        return { ok: false, message: `Token lacks write (push) permission on ${this.owner}/${this.repo}` };
      }
      return {
        ok: true,
        message: `Connected to ${this.owner}/${this.repo}${r.data && r.data.private ? ' (private)' : ' (public)'} on branch '${this.branch}'`
      };
    } catch (e) {
      return { ok: false, message: 'GitHub connection failed: ' + e.message };
    }
  }

  async _getBranchHeadSha() {
    const r = await this._api('GET', `/git/ref/heads/${encodePath(this.branch)}`, undefined, 2);
    if (r.status === 404 || r.status === 409) return null;
    if (!r.ok) throw new Error(`GitHub ref lookup failed (${r.status}): ${(r.data && r.data.message) || r.text}`);
    return r.data && r.data.object ? r.data.object.sha : null;
  }

  async _bootstrapBranch() {
    const info = await this._api('GET', '');
    if (info.ok && info.data && info.data.default_branch && info.data.default_branch !== this.branch) {
      const defRef = await this._api('GET', `/git/ref/heads/${encodePath(info.data.default_branch)}`);
      if (defRef.ok && defRef.data && defRef.data.object) {
        const cr = await this._api('POST', '/git/refs', {
          ref: `refs/heads/${this.branch}`,
          sha: defRef.data.object.sha
        });
        if (cr.ok) return defRef.data.object.sha;
      }
    }

    const initPath = this._repoPath('.antigravity-sync');
    const put = await this._api('PUT', `/contents/${encodePath(initPath)}`, {
      message: 'Initialize Antigravity Sync repository',
      content: Buffer.from('Antigravity Sync store\n', 'utf8').toString('base64'),
      branch: this.branch
    });
    if (!put.ok) {
      throw new Error(`Failed initializing empty GitHub repo (${put.status}): ${(put.data && put.data.message) || put.text}`);
    }
    const sha = await this._getBranchHeadSha();
    if (!sha) throw new Error(`Initialized repo, but could not resolve branch '${this.branch}'`);
    return sha;
  }

  async _getCommitTreeSha(commitSha) {
    const r = await this._api('GET', `/git/commits/${commitSha}`);
    if (!r.ok) throw new Error(`GitHub commit fetch failed (${r.status})`);
    return r.data.tree.sha;
  }

  async _downloadBlob(sha, onDownloadBytes = null) {
    const r = await this._api('GET', `/git/blobs/${sha}`, undefined, 3,
      onDownloadBytes ? { onDownloadBytes } : null);
    if (!r.ok) throw new Error(`GitHub blob fetch failed (${r.status})`);
    return Buffer.from(String(r.data.content || '').replace(/\s+/g, ''), 'base64');
  }

  async _createBlob(buf, onUploadBytes = null) {
    const wire = Buffer.from(buf);
    const streamOpts = (onUploadBytes || wire.length >= 64 * 1024)
      ? { onUploadBytes: onUploadBytes || (() => {}) }
      : null;
    const r = await this._api('POST', '/git/blobs', {
      content: wire.toString('base64'),
      encoding: 'base64'
    }, 3, streamOpts);
    if (!r.ok) {
      const hint = r.status === 401
        ? (this.authVerified
          ? ' (GitHub temporarily rejected this upload chunk — click Sync All again to resume from the last saved batch)'
          : ' (Check that your GitHub PAT is valid and not expired, with Contents: Read & Write permission)')
        : '';
      throw new Error(`GitHub blob upload failed (${r.status}): ${(r.data && r.data.message) || r.text}${hint}`);
    }
    return r.data.sha;
  }

  async _ensureTreeLoaded() {
    if (this.treeLoaded || !this.lastHeadSha) return;
    const treeSha = await this._getCommitTreeSha(this.lastHeadSha);
    const treeResp = await this._api('GET', `/git/trees/${treeSha}?recursive=1`);
    if (!treeResp.ok) throw new Error(`GitHub tree fetch failed (${treeResp.status})`);
    this.remoteTreeShas.clear();
    for (const item of (treeResp.data && treeResp.data.tree) || []) {
      if (item.type === 'blob' && item.path && item.sha) {
        this.remoteTreeShas.set(item.path, item.sha);
      }
    }
    this.treeLoaded = true;
  }

  async fetchRemoteManifest(cachedHeadSha = '', cachedManifest = null) {
    this.remoteTreeShas.clear();
    this.treeLoaded = false;
    this.usedFastPath = false;
    const headSha = await this._getBranchHeadSha();
    this.lastHeadSha = headSha || '';
    if (!headSha) {
      this.lastRemoteManifest = { schemaVersion: 1, updatedAt: 0, entries: {} };
      return this.lastRemoteManifest;
    }
    if (cachedHeadSha && headSha === cachedHeadSha && cachedManifest && cachedManifest.entries) {
      this.lastRemoteManifest = {
        schemaVersion: 1,
        updatedAt: 0,
        ...cachedManifest,
        entries: cachedManifest.entries || {}
      };
      this.usedFastPath = true;
      return this.lastRemoteManifest;
    }
    await this._ensureTreeLoaded();
    const manifestSha = this.remoteTreeShas.get(this._repoPath(MANIFEST_FILENAME));
    if (!manifestSha) {
      this.lastRemoteManifest = { schemaVersion: 1, updatedAt: 0, entries: {} };
      return this.lastRemoteManifest;
    }
    const raw = await this._downloadBlob(manifestSha);
    try {
      const parsed = JSON.parse(raw.toString('utf8'));
      this.lastRemoteManifest = { schemaVersion: 1, updatedAt: 0, ...parsed, entries: parsed.entries || {} };
      return this.lastRemoteManifest;
    } catch {
      this.lastRemoteManifest = { schemaVersion: 1, updatedAt: 0, entries: {} };
      return this.lastRemoteManifest;
    }
  }

  async _downloadSingleRepoPath(repoPath, keyLabel, reportBytes) {
    if (!this.treeLoaded && this.lastHeadSha) {
      await this._ensureTreeLoaded();
    }
    const blobSha = this.remoteTreeShas.get(repoPath);
    if (blobSha) {
      return this._downloadBlob(blobSha, reportBytes);
    }
    const r = await this._api('GET', `/contents/${encodePath(repoPath)}?ref=${encodeURIComponent(this.branch)}`);
    if (!r.ok) throw new Error(`GitHub download failed (${r.status}) for ${keyLabel}`);
    if (r.data && r.data.content && r.data.encoding === 'base64') {
      return Buffer.from(r.data.content.replace(/\s+/g, ''), 'base64');
    }
    if (r.data && r.data.sha) {
      return this._downloadBlob(r.data.sha, reportBytes);
    }
    throw new Error('Empty GitHub response for ' + keyLabel);
  }

  async downloadFile(key, entry, onFileProgress = null) {
    const numChunks = Number((entry && entry.chunks) || 0);
    let raw;

    if (numChunks > 1) {
      const parts = [];
      const isGz = entry && entry.encoding === 'gzip';
      const declaredWire = Number((entry && entry.wireSize) || 0);
      // Estimate actual compressed transfer bytes — NEVER mix compressed wire chunks with uncompressed DB size!
      const estTotal = declaredWire > 0
        ? declaredWire
        : (isGz
            ? Math.max(1, (numChunks - 1) * CHUNK_SIZE_BYTES + Math.round(CHUNK_SIZE_BYTES * 0.5))
            : Math.max(numChunks * CHUNK_SIZE_BYTES, Number((entry && entry.size) || 0)));
      let completedBytes = 0;
      for (let c = 0; c < numChunks; c++) {
        this._checkAborted();
        const rp = this._repoPath(PAYLOAD_PREFIX + key + chunkSuffix(c));
        const partLabel = `part ${c + 1}/${numChunks}`;
        const chunkBytes = await this._downloadSingleRepoPath(rp, `${key} [${partLabel}]`,
          onFileProgress ? (loaded, total) => {
            const approxChunkRaw = Math.round(loaded * 0.74);
            const curTotal = Math.max(estTotal, completedBytes + approxChunkRaw);
            const curLoaded = Math.min(curTotal, completedBytes + approxChunkRaw);
            const pct = Math.min(99, Math.round(((c + (total > 0 ? Math.min(1, loaded / total) : 0.5)) / numChunks) * 100));
            onFileProgress({ direction: 'pull', name: key, loaded: curLoaded, total: curTotal, pct, partLabel });
          } : null);
        parts.push(chunkBytes);
        completedBytes += chunkBytes.length;
        if (onFileProgress) {
          const isFinal = (c === numChunks - 1);
          const curTotal = isFinal ? completedBytes : Math.max(completedBytes, estTotal);
          const pct = isFinal ? 100 : Math.min(99, Math.round(((c + 1) / numChunks) * 100));
          onFileProgress({ direction: 'pull', name: key, loaded: completedBytes, total: curTotal, pct, partLabel });
        }
      }
      raw = Buffer.concat(parts);
    } else {
      const repoPath = this._repoPath(PAYLOAD_PREFIX + key);
      const declaredWire = Number((entry && entry.wireSize) || 0);
      const reportBytes = onFileProgress
        ? (loaded, total) => {
            const estTotal = total || (declaredWire > 0 ? Math.round(declaredWire * 1.35) : Math.round((entry && entry.size ? entry.size : 0) * 1.35));
            const pct = estTotal > 0 ? Math.min(100, Math.round((loaded / estTotal) * 100)) : 0;
            onFileProgress({ direction: 'pull', name: key, loaded, total: estTotal || loaded, pct });
          }
        : null;
      raw = await this._downloadSingleRepoPath(repoPath, key, reportBytes);
    }

    const enc = entry && entry.encoding;
    if (enc === 'gzip' && raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b) {
      return zlib.gunzipSync(raw);
    }
    return raw;
  }

  /**
   * Compresses large payloads (>32 KB) transparently with gzip, splits any wire payload
   * > 512 KB into 512 KB chunks so no single POST ever hits GitHub's ~60s request auth
   * timeout, streams live byte progress per file/part, and commits in resumable batches.
   */
  async applyBatch(newManifest, uploads, deletes, commitMessage, onProgress, onLog = null) {
    if (!this.treeLoaded && this.lastHeadSha) {
      await this._ensureTreeLoaded();
    }
    let headSha = await this._getBranchHeadSha();
    if (!headSha) headSha = await this._bootstrapBranch();
    let baseTreeSha = await this._getCommitTreeSha(headSha);

    const prevEntries = (this.lastRemoteManifest && this.lastRemoteManifest.entries) || {};
    const prepared = [];
    for (const [key, buf] of uploads.entries()) {
      const { wireBuf, encoding } = maybeCompressForWire(buf);
      const chunks = wireBuf.length > CHUNK_SIZE_BYTES ? Math.ceil(wireBuf.length / CHUNK_SIZE_BYTES) : 0;
      if (newManifest.entries && newManifest.entries[key]) {
        if (encoding) newManifest.entries[key].encoding = encoding;
        else delete newManifest.entries[key].encoding;
        if (chunks > 1) newManifest.entries[key].chunks = chunks;
        else delete newManifest.entries[key].chunks;
        if (encoding === 'gzip' || chunks > 1) newManifest.entries[key].wireSize = wireBuf.length;
        else delete newManifest.entries[key].wireSize;
      } else if (isChatDeltaKey(key) && newManifest.entries) {
        const parentConvKey = convKeyFromDeltaKey(key);
        const parentEntry = parentConvKey && newManifest.entries[parentConvKey];
        if (parentEntry && Array.isArray(parentEntry.deltas)) {
          const ref = parentEntry.deltas.find(d => d && d.key === key);
          if (ref) {
            if (chunks > 1) ref.chunks = chunks;
            else delete ref.chunks;
          }
        }
      }
      prepared.push({ key, wireBuf, rawSize: buf.length, encoding, chunks });
    }

    prepared.sort((a, b) => {
      const pa = isPriorityKey(a.key) ? 0 : 1;
      const pb = isPriorityKey(b.key) ? 0 : 1;
      if (pa !== pb) return pa - pb;
      return a.wireBuf.length - b.wireBuf.length;
    });

    const uploadBatches = splitUploadBatches(prepared);
    if (uploadBatches.length === 0) uploadBatches.push([]);

    const progressiveManifest = {
      ...newManifest,
      entries: { ...prevEntries }
    };

    const totalFiles = prepared.length;
    let uploadedSoFar = 0;

    for (let bIdx = 0; bIdx < uploadBatches.length; bIdx++) {
      this._checkAborted();
      const batch = uploadBatches[bIdx];
      const isLastBatch = bIdx === uploadBatches.length - 1;
      const batchLabel = uploadBatches.length > 1 ? `[Batch ${bIdx + 1}/${uploadBatches.length}] ` : '';

      const maxInBatch = batch.reduce((m, it) => Math.max(m, it.wireBuf.length), 0);
      const concurrency = maxInBatch >= LARGE_FILE_BYTES ? 1 : SMALL_CONCURRENCY;

      const treeItems = [];
      for (let i = 0; i < batch.length; i += concurrency) {
        this._checkAborted();
        const slice = batch.slice(i, i + concurrency);
        const results = await Promise.all(slice.map(async item => {
          const sizeTag = `${fmtSize(item.wireBuf.length)}${item.encoding === 'gzip' ? ' gz' : ''}`;
          const wireLen = item.wireBuf.length;
          const prevEntry = prevEntries[item.key];
          const prevChunks = Number((prevEntry && prevEntry.chunks) || 0);
          const itemTreeEntries = [];

          if (item.chunks > 1) {
            // Upload in 512 KB chunks sequentially so every HTTP POST completes fast (~15-30s)
            for (let c = 0; c < item.chunks; c++) {
              this._checkAborted();
              const start = c * CHUNK_SIZE_BYTES;
              const end = Math.min(start + CHUNK_SIZE_BYTES, wireLen);
              const chunkBuf = item.wireBuf.subarray(start, end);
              const partLabel = `part ${c + 1}/${item.chunks}`;

              if (onProgress) {
                const basePct = Math.round((start / wireLen) * 100);
                onProgress(`${batchLabel}Uploading ${item.key}`, uploadedSoFar, totalFiles, {
                  direction: 'upload', name: item.key, loaded: start, total: wireLen, pct: basePct, sizeTag, partLabel
                });
              }

              const chunkSha = await this._createBlob(chunkBuf, (sentBytes, jsonTotal) => {
                if (!onProgress) return;
                const chunkFrac = jsonTotal > 0 ? Math.min(1, sentBytes / jsonTotal) : 0;
                const loaded = Math.min(wireLen, start + Math.round(chunkFrac * chunkBuf.length));
                const pct = Math.min(100, Math.round((loaded / wireLen) * 100));
                onProgress(`${batchLabel}Uploading ${item.key}`, uploadedSoFar, totalFiles, {
                  direction: 'upload', name: item.key, loaded, total: wireLen, pct, sizeTag, partLabel
                });
              });

              itemTreeEntries.push({
                path: this._repoPath(PAYLOAD_PREFIX + item.key + chunkSuffix(c)),
                mode: '100644',
                type: 'blob',
                sha: chunkSha
              });
            }
            // Remove old unchunked blob or excess old trailing chunks if any
            const oldSinglePath = this._repoPath(PAYLOAD_PREFIX + item.key);
            if (this.remoteTreeShas.has(oldSinglePath)) {
              itemTreeEntries.push({ path: oldSinglePath, mode: '100644', type: 'blob', sha: null });
            }
            for (let oc = item.chunks; oc < prevChunks; oc++) {
              const oldCp = this._repoPath(PAYLOAD_PREFIX + item.key + chunkSuffix(oc));
              if (this.remoteTreeShas.has(oldCp)) {
                itemTreeEntries.push({ path: oldCp, mode: '100644', type: 'blob', sha: null });
              }
            }
          } else {
            if (onProgress) {
              onProgress(`${batchLabel}Uploading ${item.key}`, uploadedSoFar, totalFiles, {
                direction: 'upload', name: item.key, loaded: 0, total: wireLen, pct: 0, sizeTag
              });
            }
            const blobSha = await this._createBlob(item.wireBuf, (sentBytes, jsonTotal) => {
              if (!onProgress) return;
              const pct = jsonTotal > 0 ? Math.min(100, Math.round((sentBytes / jsonTotal) * 100)) : 0;
              const mappedLoaded = Math.round((pct / 100) * wireLen);
              onProgress(`${batchLabel}Uploading ${item.key}`, uploadedSoFar, totalFiles, {
                direction: 'upload', name: item.key, loaded: mappedLoaded, total: wireLen, pct, sizeTag
              });
            });
            itemTreeEntries.push({
              path: this._repoPath(PAYLOAD_PREFIX + item.key),
              mode: '100644',
              type: 'blob',
              sha: blobSha
            });
            for (let oc = 0; oc < prevChunks; oc++) {
              const oldCp = this._repoPath(PAYLOAD_PREFIX + item.key + chunkSuffix(oc));
              if (this.remoteTreeShas.has(oldCp)) {
                itemTreeEntries.push({ path: oldCp, mode: '100644', type: 'blob', sha: null });
              }
            }
          }

          uploadedSoFar++;
          if (onProgress) {
            onProgress(`${batchLabel}Uploaded ${item.key}`, uploadedSoFar, totalFiles, {
              direction: 'upload', name: item.key, loaded: wireLen, total: wireLen, pct: 100, sizeTag
            });
          }
          if (onLog) {
            const chunkNote = item.chunks > 1 ? `, ${item.chunks} parts` : '';
            onLog(`↑ Uploaded ${item.key} (${sizeTag}${chunkNote}) [${uploadedSoFar}/${totalFiles}]`);
          }
          return { item, itemTreeEntries };
        }));
        for (const { item, itemTreeEntries } of results) {
          for (const te of itemTreeEntries) treeItems.push(te);
          if (newManifest.entries && newManifest.entries[item.key]) {
            progressiveManifest.entries[item.key] = newManifest.entries[item.key];
          } else if (isChatDeltaKey(item.key) && newManifest.entries) {
            const parentConvKey = convKeyFromDeltaKey(item.key);
            if (parentConvKey && newManifest.entries[parentConvKey]) {
              progressiveManifest.entries[parentConvKey] = newManifest.entries[parentConvKey];
            }
          }
        }
      }

      if (isLastBatch) {
        for (const delKey of deletes) {
          const rp = this._repoPath(PAYLOAD_PREFIX + delKey);
          if (!this.remoteTreeShas.size || this.remoteTreeShas.has(rp)) {
            treeItems.push({ path: rp, mode: '100644', type: 'blob', sha: null });
          }
          const prevDel = prevEntries[delKey];
          let prevDelChunks = Number((prevDel && prevDel.chunks) || 0);
          if (prevDelChunks <= 1 && isChatDeltaKey(delKey)) {
            const parentConvKey = convKeyFromDeltaKey(delKey);
            const parentPrev = parentConvKey && prevEntries[parentConvKey];
            const prevRef = parentPrev && Array.isArray(parentPrev.deltas)
              ? parentPrev.deltas.find(d => d && d.key === delKey) : null;
            if (prevRef && prevRef.chunks) prevDelChunks = Number(prevRef.chunks);
          }
          for (let oc = 0; oc < prevDelChunks; oc++) {
            const oldCp = this._repoPath(PAYLOAD_PREFIX + delKey + chunkSuffix(oc));
            if (!this.remoteTreeShas.size || this.remoteTreeShas.has(oldCp)) {
              treeItems.push({ path: oldCp, mode: '100644', type: 'blob', sha: null });
            }
          }
          if (newManifest.entries && newManifest.entries[delKey]) {
            progressiveManifest.entries[delKey] = newManifest.entries[delKey];
          }
        }
        progressiveManifest.entries = newManifest.entries;
      }

      if (onProgress) {
        onProgress(`${batchLabel}Committing batch (${batch.length} file${batch.length === 1 ? '' : 's'})...`, uploadedSoFar, totalFiles, null);
      }
      const manifestSha = await this._createBlob(Buffer.from(JSON.stringify(progressiveManifest, null, 2), 'utf8'));
      treeItems.push({
        path: this._repoPath(MANIFEST_FILENAME),
        mode: '100644',
        type: 'blob',
        sha: manifestSha
      });

      const treeResp = await this._api('POST', '/git/trees', { base_tree: baseTreeSha, tree: treeItems });
      if (!treeResp.ok) throw new Error(`GitHub create tree failed (${treeResp.status}): ${(treeResp.data && treeResp.data.message) || treeResp.text}`);

      const msg = (commitMessage || 'sync(laptop): update chats and files')
        + (uploadBatches.length > 1 ? ` (${bIdx + 1}/${uploadBatches.length})` : '');
      const commitResp = await this._api('POST', '/git/commits', {
        message: msg,
        tree: treeResp.data.sha,
        parents: [headSha]
      });
      if (!commitResp.ok) throw new Error(`GitHub create commit failed (${commitResp.status}): ${(commitResp.data && commitResp.data.message) || commitResp.text}`);

      const refResp = await this._api('PATCH', `/git/refs/heads/${encodePath(this.branch)}`, {
        sha: commitResp.data.sha,
        force: false
      });
      if (!refResp.ok) {
        throw new Error(`GitHub ref update failed (${refResp.status} — remote changed concurrently, please re-run sync)`);
      }

      headSha = commitResp.data.sha;
      baseTreeSha = treeResp.data.sha;
      this.lastHeadSha = headSha;
      if (onLog && uploadBatches.length > 1) {
        onLog(`✓ Saved batch ${bIdx + 1}/${uploadBatches.length} to GitHub (${uploadedSoFar}/${totalFiles} files)`);
      }
    }
    this.lastHeadSha = headSha;
    this.lastRemoteManifest = newManifest;
  }

  /**
   * Returns any `chats/chat-deltas/...` keys present in the remote Git tree that are
   * no longer referenced by any entry in `manifest` (e.g. from interrupted runs).
   */
  listOrphanDeltaKeys(manifest) {
    const referenced = new Set();
    const entries = (manifest && manifest.entries) || {};
    for (const e of Object.values(entries)) {
      if (e && !e.deleted && Array.isArray(e.deltas)) {
        for (const d of e.deltas) {
          if (d && d.key) referenced.add(d.key);
        }
      }
    }
    const prefix = this._repoPath(PAYLOAD_PREFIX + 'chats/chat-deltas/');
    const payloadPrefix = this._repoPath(PAYLOAD_PREFIX);
    const orphans = [];
    for (const repoPath of this.remoteTreeShas.keys()) {
      if (!repoPath.startsWith(prefix)) continue;
      const relKey = repoPath.slice(payloadPrefix.length);
      const baseKey = relKey.replace(/\.agychunk\.\d{3}$/, '');
      if (!referenced.has(baseKey)) {
        orphans.push(relKey);
      }
    }
    return orphans;
  }
}

module.exports = { GitHubProvider, CHUNK_SIZE_BYTES };
