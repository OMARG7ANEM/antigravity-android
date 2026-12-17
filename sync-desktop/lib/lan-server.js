'use strict';

const crypto = require('node:crypto');
const dgram = require('node:dgram');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const zlib = require('node:zlib');
const {
  CHATS_PREFIX,
  FILES_PREFIX,
  SUMMARIES_KEY,
  PROJECT_REGISTRY_KEY,
  isValidSyncKey,
  isConversationDbKey,
  isChatDeltaKey,
  convKeyFromDeltaKey,
  conversationIdFromKey,
  mergeGitIgnorePatterns
} = require('./path-rules');
const { effectiveMaxFileSizeMb } = require('./config');
const { LocalScanner, sha256Buffer, exportProjectRegistryJson } = require('./scanner');
const { gitBlobSha1, scanProjectWithGitSha1 } = require('./providers/github-project');
const {
  readStandaloneDbBytes,
  exportSummariesJson,
  computeConversationDigest,
  computeConversationRowIndex,
  saveConversationRowIndex,
  deleteConversationRowIndex,
  measureGzipSize,
  extractConversationDelta,
  applyConversationDeltas,
  updateConversationSummaryStepCount
} = require('./sqlite-helper');

const LAN_DISCOVERY_PORT = 45172;
const LAN_DISCOVER_MAGIC = 'AGY_LAN_DISCOVER';
const GZIP_MIN_BYTES = 16 * 1024;
const MAX_UPLOAD_BYTES = 180 * 1024 * 1024;

function getLocalLanIps() {
  const ifaces = os.networkInterfaces();
  const preferred = [];
  const other = [];
  for (const [name, addrs] of Object.entries(ifaces || {})) {
    const lowerName = String(name || '').toLowerCase();
    // De-prioritize common virtual adapter names
    const isVirtual = /vethernet|vmware|virtualbox|vbox|hyper-v|wsl|docker|tailscale|loopback/.test(lowerName);
    for (const a of addrs || []) {
      if (!a || a.internal) continue;
      const fam = typeof a.family === 'number' ? (a.family === 4 ? 'IPv4' : 'IPv6') : a.family;
      if (fam !== 'IPv4') continue;
      const ip = a.address || '';
      if (!ip || ip.startsWith('169.254.') || ip === '127.0.0.1') continue;
      const isPrivate = ip.startsWith('192.168.') || ip.startsWith('10.') || /^172\.(1[6-9]|2\d|3[0-1])\./.test(ip);
      if (isPrivate && !isVirtual) preferred.push(ip);
      else other.push(ip);
    }
  }
  return [...new Set([...preferred, ...other])];
}

function getLocalLanUrls(port) {
  const p = Number(port || 45171);
  return getLocalLanIps().map(ip => `http://${ip}:${p}`);
}

function timingSafeMatch(provided, expected) {
  if (!provided || !expected) return false;
  const a = Buffer.from(String(provided), 'utf8');
  const b = Buffer.from(String(expected), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function readReqBody(req, limitBytes = MAX_UPLOAD_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', c => {
      total += c.length;
      if (total > limitBytes) {
        reject(new Error('LAN request exceeds max payload size'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

/**
 * Dedicated token-authenticated Home Wi-Fi (LAN) Fast-Sync listener for PC.
 * Runs on a separate port (`lanSyncPort`, default 45171) so the local Web UI on
 * 127.0.0.1:45170 is NEVER exposed to the network.
 */
class LanSyncServer {
  constructor(engine) {
    this.engine = engine;
    this.server = null;
    this.udpSocket = null;
    this.listeningPort = 0;
    this.lastError = '';
    this._syncChain = Promise.resolve();
  }

  getInfo() {
    const cfg = this.engine.getConfig();
    const port = this.listeningPort || cfg.lanSyncPort || 45171;
    const urls = getLocalLanUrls(port);
    return {
      running: Boolean(this.server && this.listeningPort > 0),
      enabled: Boolean(cfg.lanSyncEnabled),
      port,
      urls,
      primaryUrl: urls[0] || '',
      hasSecret: Boolean(cfg.lanSyncSecret),
      lastError: this.lastError || ''
    };
  }

  syncWithConfig() {
    this._syncChain = this._syncChain.then(() => this._syncWithConfigNow(), () => this._syncWithConfigNow());
    return this._syncChain;
  }

  async _syncWithConfigNow() {
    const cfg = this.engine.getConfig();
    if (!cfg.lanSyncEnabled || !cfg.lanSyncSecret) {
      this.stop();
      return this.getInfo();
    }
    const desiredPort = Math.max(1024, Math.min(65535, Number(cfg.lanSyncPort || 45171)));
    if (this.server && this.listeningPort === desiredPort) {
      return this.getInfo();
    }
    this.stop();
    await this.start(desiredPort);
    return this.getInfo();
  }

  start(port) {
    this.lastError = '';
    return new Promise(resolve => {
      const server = http.createServer((req, res) => {
        this._handleRequest(req, res).catch(err => {
          try { sendJson(res, 500, { ok: false, error: err && err.message ? err.message : String(err) }); } catch {}
        });
      });

      server.on('error', err => {
        this.lastError = err && err.message ? err.message : String(err);
        this.engine.log(`[WARN] LAN Fast-Sync listener error on port ${port}: ${this.lastError}`);
        this.server = null;
        this.listeningPort = 0;
        resolve(false);
      });

      server.listen(port, '0.0.0.0', () => {
        this.server = server;
        this.listeningPort = server.address().port;
        const urls = getLocalLanUrls(this.listeningPort);
        this.engine.log(`[LAN] Home Wi-Fi Fast-Sync active on ${urls[0] || ('0.0.0.0:' + this.listeningPort)}`);
        this._startUdpDiscovery();
        resolve(true);
      });
    });
  }

  _startUdpDiscovery() {
    this._stopUdpDiscovery();
    try {
      const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      sock.on('error', () => {
        try { sock.close(); } catch {}
        if (this.udpSocket === sock) this.udpSocket = null;
      });
      sock.on('message', (msg, rinfo) => {
        try {
          const text = msg.toString('utf8').trim();
          if (text !== LAN_DISCOVER_MAGIC) return;
          const cfg = this.engine.getConfig();
          if (!cfg.lanSyncEnabled || !this.listeningPort) return;
          const urls = getLocalLanUrls(this.listeningPort);
          const reply = Buffer.from(JSON.stringify({
            ok: true,
            service: 'antigravity-lan-sync',
            version: 1,
            deviceName: cfg.deviceName || 'Laptop',
            platform: cfg.platform || 'windows',
            port: this.listeningPort,
            urls
          }), 'utf8');
          sock.send(reply, rinfo.port, rinfo.address);
        } catch {}
      });
      sock.bind(LAN_DISCOVERY_PORT, () => {
        try { sock.setBroadcast(true); } catch {}
      });
      this.udpSocket = sock;
    } catch {}
  }

  _stopUdpDiscovery() {
    if (this.udpSocket) {
      try { this.udpSocket.close(); } catch {}
      this.udpSocket = null;
    }
  }

  stop() {
    this._stopUdpDiscovery();
    if (this.server) {
      try { this.server.close(); } catch {}
      this.server = null;
      this.listeningPort = 0;
    }
  }

  /**
   * Sends a tiny non-secret UDP notification on local Wi-Fi when PC finishes a chat or
   * project update so Android can pull changes over LAN within ~2 seconds (zero polling).
   */
  broadcastChange(scope = 'chats', projectName = '') {
    const cfg = this.engine.getConfig();
    if (!cfg.lanSyncEnabled || !this.listeningPort) return;
    try {
      const sock = this.udpSocket || dgram.createSocket({ type: 'udp4', reuseAddr: true });
      const owned = !this.udpSocket;
      const payload = Buffer.from(JSON.stringify({
        ok: true,
        service: 'antigravity-lan-notify',
        deviceId: cfg.deviceId || '',
        deviceName: cfg.deviceName || 'Laptop',
        scope: String(scope || 'chats'),
        project: String(projectName || ''),
        port: this.listeningPort,
        ts: Date.now()
      }), 'utf8');
      const sendNow = () => {
        try { sock.setBroadcast(true); } catch {}
        sock.send(payload, LAN_DISCOVERY_PORT, '255.255.255.255', () => {
          if (owned) { try { sock.close(); } catch {} }
        });
      };
      if (owned) {
        sock.bind(0, sendNow);
      } else {
        sendNow();
      }
    } catch {}
  }

  async _handleRequest(req, res) {
    const cfg = this.engine.getConfig();
    if (!cfg.lanSyncEnabled || !cfg.lanSyncSecret) {
      return sendJson(res, 503, { ok: false, error: 'LAN Fast-Sync is disabled on this PC' });
    }
    const token = req.headers['x-agy-lan-token'] || '';
    if (!timingSafeMatch(token, cfg.lanSyncSecret)) {
      return sendJson(res, 401, { ok: false, error: 'Invalid LAN pairing secret' });
    }

    const u = new URL(req.url, 'http://127.0.0.1');
    const pathname = u.pathname;

    if (req.method === 'GET' && pathname === '/lan/ping') {
      return sendJson(res, 200, {
        ok: true,
        version: 2,
        supportsProjectSync: cfg.lanSyncProjects !== false,
        deviceId: cfg.deviceId,
        deviceName: cfg.deviceName,
        platform: cfg.platform || process.platform,
        timestamp: Date.now()
      });
    }

    if (req.method === 'GET' && pathname === '/lan/projects') {
      const scanner = new LocalScanner(cfg, this.engine.configStore.syncHome, this.engine.configStore.tempDir);
      const roots = scanner.resolveProjectRoots();
      const list = (cfg.projectMappings || []).filter(m => m && m.enabled !== false).map(m => ({
        name: m.name,
        hasLocalDir: Boolean(roots.get(m.name) && fs.existsSync(roots.get(m.name))),
        githubRepo: m.githubRepo || '',
        githubBranch: m.githubBranch || 'main',
        maxFileSizeMb: effectiveMaxFileSizeMb(cfg, m)
      }));
      return sendJson(res, 200, { ok: true, projects: list });
    }

    if (req.method === 'GET' && pathname === '/lan/project/manifest') {
      const projName = String(u.searchParams.get('name') || '').trim();
      const proj = (cfg.projectMappings || []).find(m => m && m.name === projName);
      const scanner = new LocalScanner(cfg, this.engine.configStore.syncHome, this.engine.configStore.tempDir);
      const roots = scanner.resolveProjectRoots();
      const projDir = roots.get(projName);
      if (!projName || !projDir || !fs.existsSync(projDir)) {
        return sendJson(res, 404, { ok: false, error: 'Project not found on PC: ' + projName });
      }
      const st = this.engine.configStore.loadState();
      const pState = (st.projectStates && st.projectStates[projName]) || {};
      const limitMb = effectiveMaxFileSizeMb(cfg, proj);
      const ignores = mergeGitIgnorePatterns(projDir, cfg.ignorePatterns, proj && proj.customIgnores);
      const nextStatCache = {};
      const protectedKeys = new Set();
      const localItems = scanProjectWithGitSha1(
        projDir, projName, cfg, ignores, protectedKeys, pState.statCache || null, nextStatCache, limitMb
      );
      if (!st.projectStates[projName]) {
        st.projectStates[projName] = {
          lastSyncAt: 0, githubRepo: (proj && proj.githubRepo) || '', githubBranch: (proj && proj.githubBranch) || 'main',
          lastCommitSha: '', lastSummary: '', lastError: '', baseEntries: {}, statCache: nextStatCache
        };
      } else {
        st.projectStates[projName].statCache = nextStatCache;
      }
      try { this.engine.configStore.saveState(st); } catch {}
      const entries = {};
      for (const [k, v] of localItems.entries()) {
        entries[k] = { ...v.entry };
      }
      return sendJson(res, 200, {
        ok: true,
        project: projName,
        maxFileSizeMb: limitMb,
        updatedAt: Date.now(),
        updatedByDeviceId: cfg.deviceId,
        updatedByDeviceName: cfg.deviceName,
        entries
      });
    }

    if (req.method === 'POST' && pathname === '/lan/project/download') {
      const rawBody = await readReqBody(req, 1024 * 1024);
      const body = rawBody.length ? JSON.parse(rawBody.toString('utf8')) : {};
      const projName = String(body.project || '').trim();
      const key = String(body.key || '');
      const expectedPrefix = `${FILES_PREFIX}${projName}/`;
      if (!projName || !isValidSyncKey(key) || !key.startsWith(expectedPrefix)) {
        return sendJson(res, 400, { ok: false, error: 'Invalid project file key' });
      }
      const scanner = new LocalScanner(cfg, this.engine.configStore.syncHome, this.engine.configStore.tempDir);
      const target = scanner.resolveLocalTarget(key);
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
        return sendJson(res, 404, { ok: false, error: 'File not found on PC: ' + key });
      }
      const bytes = fs.readFileSync(target);
      const acceptGz = String(req.headers['accept-encoding'] || '').includes('gzip');
      const alreadyCompressed = /\.(zip|gz|tgz|xz|bz2|7z|jar|apk|png|jpg|jpeg|webp|mp4|webm|woff2)$/i.test(key);
      if (acceptGz && !alreadyCompressed && bytes.length >= GZIP_MIN_BYTES) {
        const gz = zlib.gzipSync(bytes, { level: 4 });
        if (gz.length < bytes.length * 0.9) {
          res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Encoding': 'gzip',
            'Content-Length': gz.length,
            'X-Agy-Raw-Length': String(bytes.length),
            'Cache-Control': 'no-store'
          });
          res.end(gz);
          return;
        }
      }
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': bytes.length,
        'Cache-Control': 'no-store'
      });
      res.end(bytes);
      return;
    }

    if (req.method === 'POST' && pathname === '/lan/project/upload') {
      if (this.engine.running) {
        return sendJson(res, 409, { ok: false, error: 'PC sync is busy; retry shortly' });
      }
      const projName = decodeURIComponent(String(req.headers['x-agy-project'] || '')).trim();
      const key = decodeURIComponent(String(req.headers['x-agy-key'] || ''));
      const mtimeMs = Number(req.headers['x-agy-mtime'] || Date.now());
      const encoding = String(req.headers['x-agy-encoding'] || '').toLowerCase();
      const peerName = String(req.headers['x-agy-device-name'] || 'Android');
      const expectedPrefix = `${FILES_PREFIX}${projName}/`;
      if (!projName || !isValidSyncKey(key) || !key.startsWith(expectedPrefix)) {
        return sendJson(res, 400, { ok: false, error: 'Invalid project upload key: ' + key });
      }
      let rawBytes = await readReqBody(req, MAX_UPLOAD_BYTES);
      if (encoding === 'gzip') {
        rawBytes = zlib.gunzipSync(rawBytes);
      }
      const scanner = new LocalScanner(cfg, this.engine.configStore.syncHome, this.engine.configStore.tempDir);
      try {
        const existingPath = scanner.resolveLocalTarget(key);
        if (fs.existsSync(existingPath) && fs.statSync(existingPath).isFile()) {
          scanner.saveConflictBackup(key, fs.readFileSync(existingPath), false, cfg.deviceName);
        }
      } catch {}
      scanner.writePulledItem(key, rawBytes, mtimeMs);
      const newSha = gitBlobSha1(rawBytes);
      const st = this.engine.configStore.loadState();
      if (!st.projectStates[projName]) {
        st.projectStates[projName] = {
          lastSyncAt: 0, githubRepo: '', githubBranch: 'main', lastCommitSha: '',
          lastSummary: '', lastError: '', baseEntries: {}, statCache: {}
        };
      }
      const ps = st.projectStates[projName];
      if (!ps.statCache) ps.statCache = {};
      ps.statCache[key] = { size: rawBytes.length, mtimeMs: Math.round(mtimeMs), rawSha: newSha };
      ps.lastSyncAt = Date.now();
      ps.lastSummary = `LAN received ${key.slice(expectedPrefix.length)} from ${peerName}`;
      this.engine.configStore.saveState(st);
      this.engine.log(`[LAN] ↓ [${projName}] Received ${key.slice(expectedPrefix.length)} from ${peerName} (${(rawBytes.length / 1024).toFixed(1)} KB)`);
      return sendJson(res, 200, { ok: true, key, sha256: newSha });
    }

    if (req.method === 'POST' && pathname === '/lan/project/delete') {
      if (this.engine.running) {
        return sendJson(res, 409, { ok: false, error: 'PC sync is busy; retry shortly' });
      }
      const rawBody = await readReqBody(req, 512 * 1024);
      const body = rawBody.length ? JSON.parse(rawBody.toString('utf8')) : {};
      const projName = String(body.project || '').trim();
      const key = String(body.key || '');
      const expectedPrefix = `${FILES_PREFIX}${projName}/`;
      if (!projName || !isValidSyncKey(key) || !key.startsWith(expectedPrefix)) {
        return sendJson(res, 400, { ok: false, error: 'Invalid project delete key' });
      }
      if (cfg.propagateDeletes) {
        const scanner = new LocalScanner(cfg, this.engine.configStore.syncHome, this.engine.configStore.tempDir);
        scanner.trashLocalItem(key);
        const st = this.engine.configStore.loadState();
        if (st.projectStates && st.projectStates[projName]) {
          if (st.projectStates[projName].statCache) delete st.projectStates[projName].statCache[key];
        }
        this.engine.configStore.saveState(st);
        this.engine.log(`[LAN] [${projName}] Removed ${key.slice(expectedPrefix.length)} (moved to .sync-trash)`);
      }
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'GET' && pathname === '/lan/manifest') {
      const scanner = new LocalScanner(cfg, this.engine.configStore.syncHome, this.engine.configStore.tempDir);
      const localItems = scanner.scan(false);
      const entries = {};
      for (const [k, v] of localItems.entries()) {
        entries[k] = { ...v.entry };
      }
      return sendJson(res, 200, {
        schemaVersion: 1,
        updatedAt: Date.now(),
        updatedByDeviceId: cfg.deviceId,
        updatedByDeviceName: cfg.deviceName,
        updatedByPlatform: cfg.platform || process.platform,
        entries
      });
    }

    if (req.method === 'POST' && pathname === '/lan/download') {
      const rawBody = await readReqBody(req, 1024 * 1024);
      const body = rawBody.length ? JSON.parse(rawBody.toString('utf8')) : {};
      const key = String(body.key || '');
      if (!isValidSyncKey(key)) {
        return sendJson(res, 400, { ok: false, error: 'Invalid sync key' });
      }
      const bytes = this._readLocalKeyBytes(cfg, key);
      if (bytes === null) {
        return sendJson(res, 404, { ok: false, error: 'Key not found on PC: ' + key });
      }
      const acceptGz = String(req.headers['accept-encoding'] || '').includes('gzip');
      if (acceptGz && bytes.length >= GZIP_MIN_BYTES) {
        const gz = zlib.gzipSync(bytes, { level: 5 });
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Encoding': 'gzip',
          'Content-Length': gz.length,
          'X-Agy-Raw-Length': String(bytes.length),
          'Cache-Control': 'no-store'
        });
        res.end(gz);
      } else {
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': bytes.length,
          'Cache-Control': 'no-store'
        });
        res.end(bytes);
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/lan/delta-download') {
      const rawBody = await readReqBody(req, 1024 * 1024);
      const body = rawBody.length ? JSON.parse(rawBody.toString('utf8')) : {};
      const key = String(body.key || '');
      if (!isConversationDbKey(key)) {
        res.writeHead(204);
        res.end();
        return;
      }
      const bytes = this._readLocalKeyBytes(cfg, key);
      if (!bytes) {
        res.writeHead(204);
        res.end();
        return;
      }
      const delta = extractConversationDelta(bytes, {
        fromStep: Number(body.fromStep || 0),
        expectedFromHash: String(body.fromHash || '')
      }, this.engine.configStore.tempDir);
      const fullWireBytes = bytes.length < GZIP_MIN_BYTES
        ? bytes.length
        : Math.min(bytes.length, measureGzipSize(bytes));
      if (!delta || !delta.gzippedBytes || delta.gzippedBytes.length > Math.floor(fullWireBytes * 0.70)) {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': delta.gzippedBytes.length,
        'X-Agy-To-Hash': delta.toHash || '',
        'X-Agy-To-Step': String(delta.toStep || 0),
        'Cache-Control': 'no-store'
      });
      res.end(delta.gzippedBytes);
      return;
    }

    if (req.method === 'POST' && pathname === '/lan/upload') {
      if (this.engine.running) {
        return sendJson(res, 409, { ok: false, error: 'PC sync is busy; retry shortly' });
      }
      const key = decodeURIComponent(String(req.headers['x-agy-key'] || ''));
      const mtimeMs = Number(req.headers['x-agy-mtime'] || Date.now());
      const encoding = String(req.headers['x-agy-encoding'] || '').toLowerCase();
      const peerName = String(req.headers['x-agy-device-name'] || 'Android');

      const isDelta = isChatDeltaKey(key);
      const targetKey = isDelta ? convKeyFromDeltaKey(key) : key;
      if (!isValidSyncKey(targetKey)) {
        return sendJson(res, 400, { ok: false, error: 'Invalid sync key: ' + key });
      }

      let rawBytes = await readReqBody(req, MAX_UPLOAD_BYTES);
      if (encoding === 'gzip' && !isDelta) {
        rawBytes = zlib.gunzipSync(rawBytes);
      }

      const scanner = new LocalScanner(cfg, this.engine.configStore.syncHome, this.engine.configStore.tempDir);
      const tempDir = this.engine.configStore.tempDir;

      let finalBytes = rawBytes;
      if (isDelta) {
        const localPath = scanner.resolveLocalTarget(targetKey);
        if (!fs.existsSync(localPath)) {
          return sendJson(res, 409, { ok: false, error: 'Base chat not present on PC for delta; send full snapshot' });
        }
        const localRaw = readStandaloneDbBytes(localPath, tempDir);
        const applied = applyConversationDeltas(localRaw, [rawBytes], tempDir, {
          verifyPrefix: true,
          truncateTails: false,
          expectedFinalHash: ''
        });
        if (!applied || !applied.dbBytes) {
          return sendJson(res, 409, { ok: false, error: 'Could not apply LAN delta cleanly; send full snapshot' });
        }
        scanner.saveConflictBackup(targetKey, localRaw, false, cfg.deviceName);
        finalBytes = applied.dbBytes;
      } else if (targetKey !== SUMMARIES_KEY && targetKey !== PROJECT_REGISTRY_KEY) {
        try {
          const existingPath = scanner.resolveLocalTarget(targetKey);
          if (fs.existsSync(existingPath) && fs.statSync(existingPath).isFile()) {
            const prev = isConversationDbKey(targetKey)
              ? readStandaloneDbBytes(existingPath, tempDir)
              : fs.readFileSync(existingPath);
            scanner.saveConflictBackup(targetKey, prev, false, cfg.deviceName);
          }
        } catch {}
      }

      scanner.writePulledItem(targetKey, finalBytes, mtimeMs);
      if (targetKey === PROJECT_REGISTRY_KEY) {
        this.engine.configStore.saveConfig(cfg);
      }

      // Keep PC's state.json baseline aligned so PC doesn't re-push what Android just sent over LAN
      const st = this.engine.configStore.loadState();
      if (isConversationDbKey(targetKey)) {
        const cid = conversationIdFromKey(targetKey);
        const dig = computeConversationDigest(finalBytes, tempDir);
        const rIdx = computeConversationRowIndex(finalBytes, tempDir);
        if (dig) {
          updateConversationSummaryStepCount(cfg.appDataDir, cid, dig.stepCount, true);
          st.baseEntries[targetKey] = {
            key: targetKey,
            sha256: sha256Buffer(finalBytes),
            contentHash: dig.contentHash,
            stepCount: dig.stepCount,
            ...(dig.genCount ? { genCount: dig.genCount } : {}),
            ...(dig.execCount ? { execCount: dig.execCount } : {}),
            ...(dig.parentCount ? { parentCount: dig.parentCount } : {}),
            ...(dig.battleCount ? { battleCount: dig.battleCount } : {}),
            size: finalBytes.length,
            mtimeMs,
            deleted: false,
            deviceId: peerName,
            category: 'chats',
            project: ''
          };
        }
        if (rIdx) saveConversationRowIndex(this.engine.configStore.syncHome, cid, rIdx);
      } else if (targetKey !== SUMMARIES_KEY && targetKey !== PROJECT_REGISTRY_KEY) {
        st.baseEntries[targetKey] = {
          key: targetKey,
          sha256: sha256Buffer(finalBytes),
          contentHash: '',
          size: finalBytes.length,
          mtimeMs,
          deleted: false,
          deviceId: peerName,
          category: targetKey.startsWith(CHATS_PREFIX) ? 'chats' : 'files',
          project: ''
        };
      }
      st.lastSyncAt = Date.now();
      st.lastProvider = 'lan';
      st.lastSummary = `LAN sync received ${targetKey} from ${peerName}`;
      st.lastError = '';
      this.engine.configStore.saveState(st);
      this.engine.log(`[LAN] ↓ Received ${isDelta ? 'delta for ' : ''}${targetKey} from ${peerName} (${(rawBytes.length / 1024).toFixed(1)} KB)`);
      return sendJson(res, 200, { ok: true, key: targetKey });
    }

    if (req.method === 'POST' && pathname === '/lan/delete') {
      if (this.engine.running) {
        return sendJson(res, 409, { ok: false, error: 'PC sync is busy; retry shortly' });
      }
      const rawBody = await readReqBody(req, 512 * 1024);
      const body = rawBody.length ? JSON.parse(rawBody.toString('utf8')) : {};
      const key = String(body.key || '');
      if (!isValidSyncKey(key)) return sendJson(res, 400, { ok: false, error: 'Invalid key' });
      const isChat = key.startsWith(CHATS_PREFIX);
      const allowed = isChat ? Boolean(cfg.propagateChatDeletes) : Boolean(cfg.propagateDeletes);
      if (allowed) {
        const scanner = new LocalScanner(cfg, this.engine.configStore.syncHome, this.engine.configStore.tempDir);
        scanner.trashLocalItem(key);
        if (isConversationDbKey(key)) {
          deleteConversationRowIndex(this.engine.configStore.syncHome, conversationIdFromKey(key));
        }
        const st = this.engine.configStore.loadState();
        delete st.baseEntries[key];
        this.engine.configStore.saveState(st);
        this.engine.log(`[LAN] Removed ${key} (moved to .sync-trash)`);
      }
      return sendJson(res, 200, { ok: true });
    }

    return sendJson(res, 404, { ok: false, error: 'Unknown LAN endpoint' });
  }

  _readLocalKeyBytes(cfg, key) {
    const tempDir = this.engine.configStore.tempDir;
    if (key === SUMMARIES_KEY) {
      return exportSummariesJson(cfg.appDataDir, tempDir);
    }
    if (key === PROJECT_REGISTRY_KEY) {
      return exportProjectRegistryJson(cfg);
    }
    const scanner = new LocalScanner(cfg, this.engine.configStore.syncHome, tempDir);
    const target = scanner.resolveLocalTarget(key);
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) return null;
    if (isConversationDbKey(key)) {
      return readStandaloneDbBytes(target, tempDir);
    }
    return fs.readFileSync(target);
  }
}

module.exports = { LanSyncServer, getLocalLanIps, getLocalLanUrls, LAN_DISCOVERY_PORT, LAN_DISCOVER_MAGIC };
