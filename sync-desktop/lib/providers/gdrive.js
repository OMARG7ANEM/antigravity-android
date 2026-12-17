'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const { exec } = require('node:child_process');
const { MANIFEST_FILENAME, PAYLOAD_PREFIX } = require('../config');

const AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const DRIVE_API = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const FOLDER_MIME = 'application/vnd.google-apps.folder';

function base64Url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function escapeQuery(s) {
  return String(s || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function openExternalUrl(url) {
  if (process.platform === 'win32') {
    exec(`start "" "${url.replace(/"/g, '%22')}"`);
  } else if (process.platform === 'darwin') {
    exec(`open "${url.replace(/"/g, '%22')}"`);
  } else {
    exec(`xdg-open "${url.replace(/"/g, '%22')}"`);
  }
}

/**
 * Starts a loopback PKCE OAuth 2.0 flow in the user's browser and persists tokens via configStore.
 */
function startGoogleOAuthFlow(configStore) {
  const cfg = configStore.loadConfig();
  if (!cfg.gdriveClientId || !cfg.gdriveClientId.trim()) {
    return Promise.reject(new Error('Enter your Google OAuth Client ID (Desktop App type) first'));
  }

  return new Promise((resolve, reject) => {
    const codeVerifier = base64Url(crypto.randomBytes(48));
    const codeChallenge = base64Url(crypto.createHash('sha256').update(codeVerifier).digest());
    const state = base64Url(crypto.randomBytes(24));
    let settled = false;

    const server = http.createServer(async (req, res) => {
      try {
        const u = new URL(req.url, 'http://127.0.0.1');
        if (u.pathname !== '/oauth/callback') {
          res.writeHead(404);
          res.end('Not found');
          return;
        }
        const gotState = u.searchParams.get('state');
        const err = u.searchParams.get('error');
        const code = u.searchParams.get('code');

        if (gotState !== state) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<h2>OAuth state mismatch. Please retry from Antigravity Sync.</h2>');
          finish(new Error('OAuth state mismatch'));
          return;
        }
        if (err) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(`<h2>Google Sign-In cancelled (${err}).</h2>`);
          finish(new Error('Google OAuth error: ' + err));
          return;
        }
        if (!code) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<h2>Missing authorization code.</h2>');
          finish(new Error('Missing authorization code'));
          return;
        }

        const addr = server.address();
        const redirectUri = `http://127.0.0.1:${addr.port}/oauth/callback`;
        const form = new URLSearchParams({
          client_id: cfg.gdriveClientId.trim(),
          code,
          code_verifier: codeVerifier,
          redirect_uri: redirectUri,
          grant_type: 'authorization_code'
        });
        if (cfg.gdriveClientSecret && cfg.gdriveClientSecret.trim()) {
          form.set('client_secret', cfg.gdriveClientSecret.trim());
        }

        const tokenResp = await fetch(TOKEN_ENDPOINT, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: form.toString()
        });
        const tokenJson = await tokenResp.json();
        if (!tokenResp.ok || !tokenJson.access_token) {
          res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<h2>Token exchange failed. Check client ID/secret and retry.</h2>');
          finish(new Error('Token exchange failed: ' + JSON.stringify(tokenJson)));
          return;
        }

        const freshCfg = configStore.loadConfig();
        freshCfg.gdriveAccessToken = tokenJson.access_token;
        if (tokenJson.refresh_token) freshCfg.gdriveRefreshToken = tokenJson.refresh_token;
        freshCfg.gdriveTokenExpiresAt = Date.now() + Math.max(60, Number(tokenJson.expires_in || 3600) - 60) * 1000;
        configStore.saveConfig(freshCfg);

        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body style="font-family:system-ui;background:#0b0e17;color:#f1f5f9;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0"><div style="background:#161b2c;padding:28px 34px;border-radius:16px;text-align:center;max-width:420px"><h2 style="color:#38bdf8;margin-top:0">Google Drive Connected</h2><p style="color:#cbd5e1">Authorization complete! You can close this tab and return to Antigravity Sync.</p></div></body></html>`);
        finish(null, {
          ok: true,
          message: 'Google Drive connected successfully!',
          refreshToken: freshCfg.gdriveRefreshToken ? 'saved' : ''
        });
      } catch (e) {
        finish(e);
      }
    });

    const timer = setTimeout(() => finish(new Error('Google Sign-In timed out (3 min)')), 180_000);

    function finish(err, result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { server.close(); } catch {}
      if (err) reject(err);
      else resolve(result);
    }

    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      const redirectUri = `http://127.0.0.1:${port}/oauth/callback`;
      const params = new URLSearchParams({
        client_id: cfg.gdriveClientId.trim(),
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: DRIVE_SCOPE,
        access_type: 'offline',
        prompt: 'consent',
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        state
      });
      const authUrl = `${AUTH_ENDPOINT}?${params.toString()}`;
      openExternalUrl(authUrl);
    });
  });
}

class GoogleDriveProvider {
  constructor(cfg, configStore) {
    this.cfg = cfg;
    this.configStore = configStore;
    this.folderIdCache = new Map();
    this.fileIdByKey = new Map();
  }

  get id() { return 'gdrive'; }

  async _ensureAccessToken() {
    const now = Date.now();
    if (this.cfg.gdriveAccessToken && (!this.cfg.gdriveTokenExpiresAt || this.cfg.gdriveTokenExpiresAt > now + 30_000)) {
      return this.cfg.gdriveAccessToken;
    }
    if (!this.cfg.gdriveRefreshToken) {
      if (this.cfg.gdriveAccessToken) return this.cfg.gdriveAccessToken;
      throw new Error('Google Drive is not signed in. Click "Sign in with Google" first.');
    }
    if (!this.cfg.gdriveClientId) {
      throw new Error('Google OAuth Client ID is required to refresh the access token');
    }

    const form = new URLSearchParams({
      client_id: this.cfg.gdriveClientId.trim(),
      refresh_token: this.cfg.gdriveRefreshToken.trim(),
      grant_type: 'refresh_token'
    });
    if (this.cfg.gdriveClientSecret && this.cfg.gdriveClientSecret.trim()) {
      form.set('client_secret', this.cfg.gdriveClientSecret.trim());
    }
    const resp = await fetch(TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString()
    });
    const json = await resp.json();
    if (!resp.ok || !json.access_token) {
      throw new Error('Google token refresh failed: ' + JSON.stringify(json));
    }
    this.cfg.gdriveAccessToken = json.access_token;
    this.cfg.gdriveTokenExpiresAt = Date.now() + Math.max(60, Number(json.expires_in || 3600) - 60) * 1000;
    if (this.configStore) this.configStore.saveConfig(this.cfg);
    return this.cfg.gdriveAccessToken;
  }

  async _headers(extra) {
    const token = await this._ensureAccessToken();
    return { Authorization: `Bearer ${token}`, ...(extra || {}) };
  }

  async testConnection() {
    try {
      const rootId = await this._ensureRootFolder();
      const r = await fetch(`${DRIVE_API}/about?fields=user(displayName,emailAddress)`, {
        headers: await this._headers()
      });
      let who = '';
      if (r.ok) {
        const j = await r.json();
        who = (j.user && (j.user.emailAddress || j.user.displayName)) || '';
      }
      return {
        ok: true,
        message: `Connected to Google Drive${who ? ` (${who})` : ''} — folder '${this.cfg.gdriveFolderName}' [${rootId.slice(0, 8)}…]`
      };
    } catch (e) {
      return { ok: false, message: 'Google Drive check failed: ' + e.message };
    }
  }

  async _searchFirstId(q) {
    const url = `${DRIVE_API}/files?q=${encodeURIComponent(q)}&fields=files(id,name)&pageSize=1`;
    const r = await fetch(url, { headers: await this._headers() });
    if (!r.ok) throw new Error(`Drive search failed (${r.status}): ${await r.text()}`);
    const j = await r.json();
    return j.files && j.files.length ? j.files[0].id : null;
  }

  async _createFolder(parentId, name) {
    const r = await fetch(`${DRIVE_API}/files?fields=id`, {
      method: 'POST',
      headers: await this._headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ name, mimeType: FOLDER_MIME, parents: [parentId] })
    });
    if (!r.ok) throw new Error(`Drive create folder failed (${r.status}): ${await r.text()}`);
    return (await r.json()).id;
  }

  async _ensureRootFolder() {
    if (this.cfg.gdriveFolderId) {
      const chk = await fetch(`${DRIVE_API}/files/${encodeURIComponent(this.cfg.gdriveFolderId)}?fields=id,trashed,mimeType`, {
        headers: await this._headers()
      });
      if (chk.ok) {
        const meta = await chk.json();
        if (!meta.trashed && meta.mimeType === FOLDER_MIME) {
          this.folderIdCache.set('', this.cfg.gdriveFolderId);
          return this.cfg.gdriveFolderId;
        }
      }
    }
    const folderName = (this.cfg.gdriveFolderName || 'AntigravitySync').trim();
    const q = `name='${escapeQuery(folderName)}' and mimeType='${FOLDER_MIME}' and trashed=false and 'root' in parents`;
    let id = await this._searchFirstId(q);
    if (!id) id = await this._createFolder('root', folderName);
    this.cfg.gdriveFolderId = id;
    if (this.configStore) this.configStore.saveConfig(this.cfg);
    this.folderIdCache.set('', id);
    return id;
  }

  async _ensureSubfolderPath(rootId, relDir) {
    if (!relDir) return rootId;
    if (this.folderIdCache.has(relDir)) return this.folderIdCache.get(relDir);
    let parentId = rootId;
    let acc = '';
    for (const seg of relDir.split('/').filter(Boolean)) {
      acc = acc ? `${acc}/${seg}` : seg;
      let id = this.folderIdCache.get(acc);
      if (!id) {
        const q = `name='${escapeQuery(seg)}' and mimeType='${FOLDER_MIME}' and '${escapeQuery(parentId)}' in parents and trashed=false`;
        id = await this._searchFirstId(q);
        if (!id) id = await this._createFolder(parentId, seg);
        this.folderIdCache.set(acc, id);
      }
      parentId = id;
    }
    return parentId;
  }

  async _indexDriveFiles(rootId) {
    let pageToken = '';
    do {
      const q = `appProperties has { key='agySyncRoot' and value='${escapeQuery(rootId)}' } and trashed=false`;
      let url = `${DRIVE_API}/files?q=${encodeURIComponent(q)}&fields=nextPageToken,files(id,name,appProperties)&pageSize=1000`;
      if (pageToken) url += `&pageToken=${encodeURIComponent(pageToken)}`;
      const r = await fetch(url, { headers: await this._headers() });
      if (!r.ok) throw new Error(`Drive list failed (${r.status}): ${await r.text()}`);
      const j = await r.json();
      for (const f of j.files || []) {
        const key = f.appProperties && f.appProperties.agySyncKey;
        if (f.id && key) this.fileIdByKey.set(key, f.id);
      }
      pageToken = j.nextPageToken || '';
    } while (pageToken);
  }

  async _downloadById(fileId) {
    const r = await fetch(`${DRIVE_API}/files/${encodeURIComponent(fileId)}?alt=media`, {
      headers: await this._headers()
    });
    if (!r.ok) throw new Error(`Drive download failed (${r.status}): ${await r.text()}`);
    return Buffer.from(await r.arrayBuffer());
  }

  async _createFile(parentId, name, syncKey, buf, mimeType) {
    const rootId = this.folderIdCache.get('') || this.cfg.gdriveFolderId;
    const meta = {
      name,
      parents: [parentId],
      appProperties: { agySyncKey: syncKey, agySyncRoot: rootId }
    };
    const boundary = 'agysync_' + Date.now() + '_' + Math.random().toString(16).slice(2);
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n`, 'utf8'),
      Buffer.from(JSON.stringify(meta), 'utf8'),
      Buffer.from(`\r\n--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`, 'utf8'),
      Buffer.from(buf),
      Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8')
    ]);
    const r = await fetch(`${DRIVE_UPLOAD}/files?uploadType=multipart&fields=id`, {
      method: 'POST',
      headers: await this._headers({ 'Content-Type': `multipart/related; boundary=${boundary}` }),
      body
    });
    if (!r.ok) throw new Error(`Drive upload failed for ${syncKey} (${r.status}): ${await r.text()}`);
    return (await r.json()).id;
  }

  async _updateFileMedia(fileId, buf) {
    const r = await fetch(`${DRIVE_UPLOAD}/files/${encodeURIComponent(fileId)}?uploadType=media`, {
      method: 'PATCH',
      headers: await this._headers({ 'Content-Type': 'application/octet-stream' }),
      body: Buffer.from(buf)
    });
    if (!r.ok) throw new Error(`Drive media update failed (${r.status}): ${await r.text()}`);
  }

  async _deleteFile(fileId) {
    const r = await fetch(`${DRIVE_API}/files/${encodeURIComponent(fileId)}`, {
      method: 'DELETE',
      headers: await this._headers()
    });
    if (!r.ok && r.status !== 404) throw new Error(`Drive delete failed (${r.status})`);
  }

  async fetchRemoteManifest() {
    this.fileIdByKey.clear();
    const rootId = await this._ensureRootFolder();
    await this._indexDriveFiles(rootId);

    let manifestId = this.fileIdByKey.get('__manifest__');
    if (!manifestId) {
      manifestId = await this._searchFirstId(`name='${escapeQuery(MANIFEST_FILENAME)}' and '${escapeQuery(rootId)}' in parents and trashed=false`);
      if (manifestId) this.fileIdByKey.set('__manifest__', manifestId);
    }
    if (!manifestId) return { schemaVersion: 1, updatedAt: 0, entries: {} };
    const raw = await this._downloadById(manifestId);
    try {
      const parsed = JSON.parse(raw.toString('utf8'));
      return { schemaVersion: 1, updatedAt: 0, ...parsed, entries: parsed.entries || {} };
    } catch {
      return { schemaVersion: 1, updatedAt: 0, entries: {} };
    }
  }

  async downloadFile(key) {
    let id = this.fileIdByKey.get(key);
    if (!id) {
      id = await this._searchFirstId(`appProperties has { key='agySyncKey' and value='${escapeQuery(key)}' } and trashed=false`);
      if (id) this.fileIdByKey.set(key, id);
    }
    if (!id) throw new Error('Google Drive file not found for key: ' + key);
    return this._downloadById(id);
  }

  async applyBatch(newManifest, uploads, deletes, _msg, onProgress) {
    const rootId = await this._ensureRootFolder();
    const total = uploads.size + deletes.length + 1;
    let done = 0;

    for (const [key, buf] of uploads.entries()) {
      done++;
      if (onProgress) onProgress(`Uploading ${key}`, done, total);
      const existingId = this.fileIdByKey.get(key);
      if (existingId) {
        await this._updateFileMedia(existingId, buf);
      } else {
        const fullRel = PAYLOAD_PREFIX + key;
        const idx = fullRel.lastIndexOf('/');
        const dirRel = idx > 0 ? fullRel.slice(0, idx) : '';
        const fileName = idx >= 0 ? fullRel.slice(idx + 1) : fullRel;
        const parentId = await this._ensureSubfolderPath(rootId, dirRel);
        const createdId = await this._createFile(parentId, fileName, key, buf, 'application/octet-stream');
        this.fileIdByKey.set(key, createdId);
      }
    }

    for (const delKey of deletes) {
      done++;
      if (onProgress) onProgress(`Removing ${delKey}`, done, total);
      const id = this.fileIdByKey.get(delKey);
      this.fileIdByKey.delete(delKey);
      if (id) await this._deleteFile(id);
    }

    done++;
    if (onProgress) onProgress('Updating sync-manifest.json', done, total);
    const manifestBuf = Buffer.from(JSON.stringify(newManifest, null, 2), 'utf8');
    let manifestId = this.fileIdByKey.get('__manifest__');
    if (!manifestId) {
      manifestId = await this._searchFirstId(`name='${escapeQuery(MANIFEST_FILENAME)}' and '${escapeQuery(rootId)}' in parents and trashed=false`);
    }
    if (manifestId) {
      await this._updateFileMedia(manifestId, manifestBuf);
    } else {
      manifestId = await this._createFile(rootId, MANIFEST_FILENAME, '__manifest__', manifestBuf, 'application/json');
      this.fileIdByKey.set('__manifest__', manifestId);
    }
  }
}

module.exports = { GoogleDriveProvider, startGoogleOAuthFlow };
