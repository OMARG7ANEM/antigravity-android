'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { MANIFEST_FILENAME, PAYLOAD_PREFIX } = require('../config');
const { isValidSyncKey, inferCategory, inferProject } = require('../path-rules');
const { sha256Buffer } = require('../scanner');
const { createZip, readZip } = require('../zip');

function isInside(rootDir, targetPath) {
  const root = path.resolve(rootDir);
  const target = path.resolve(targetPath);
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Shared Sync Directory provider + portable .agysync.zip Archive exporter/importer.
 */
class FileProvider {
  constructor(syncDir) {
    this.syncDir = syncDir ? path.resolve(syncDir) : '';
  }

  get id() { return 'file'; }

  async testConnection() {
    if (!this.syncDir) {
      return { ok: false, message: 'No local sync folder configured (you can still use Export/Import .agysync.zip)' };
    }
    try {
      fs.mkdirSync(this.syncDir, { recursive: true });
      fs.accessSync(this.syncDir, fs.constants.R_OK | fs.constants.W_OK);
      return { ok: true, message: `Local sync folder ready: ${this.syncDir}` };
    } catch (e) {
      return { ok: false, message: `Sync folder not accessible: ${e.message}` };
    }
  }

  _resolveStorePath(key) {
    if (!isValidSyncKey(key)) throw new Error('Invalid sync key: ' + key);
    const payloadRoot = path.resolve(this.syncDir, 'payload');
    const target = path.resolve(payloadRoot, ...key.split('/'));
    if (!isInside(payloadRoot, target)) throw new Error('Path escape blocked: ' + key);
    return target;
  }

  async fetchRemoteManifest() {
    if (!this.syncDir) throw new Error('No local sync directory configured');
    const manifestPath = path.join(this.syncDir, MANIFEST_FILENAME);
    if (!fs.existsSync(manifestPath)) {
      return { schemaVersion: 1, updatedAt: 0, entries: {} };
    }
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    return { schemaVersion: 1, updatedAt: 0, ...parsed, entries: parsed.entries || {} };
  }

  async downloadFile(key) {
    const p = this._resolveStorePath(key);
    if (!fs.existsSync(p)) throw new Error('Missing file in sync folder: ' + key);
    return fs.readFileSync(p);
  }

  async applyBatch(newManifest, uploads, deletes, _msg, onProgress) {
    if (!this.syncDir) throw new Error('No local sync directory configured');
    fs.mkdirSync(this.syncDir, { recursive: true });
    const total = uploads.size + deletes.length + 1;
    let done = 0;

    for (const [key, buf] of uploads.entries()) {
      done++;
      if (onProgress) onProgress(`Writing ${key}`, done, total);
      const target = this._resolveStorePath(key);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const tmp = target + '.agysync-tmp';
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, target);
    }

    for (const delKey of deletes) {
      done++;
      if (onProgress) onProgress(`Removing ${delKey}`, done, total);
      try { fs.unlinkSync(this._resolveStorePath(delKey)); } catch {}
    }

    done++;
    if (onProgress) onProgress('Writing sync-manifest.json', done, total);
    const manifestPath = path.join(this.syncDir, MANIFEST_FILENAME);
    const tmp = manifestPath + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(newManifest, null, 2), 'utf8');
    fs.renameSync(tmp, manifestPath);
  }
}

function buildArchiveBuffer(cfg, localItems) {
  const manifest = {
    schemaVersion: 1,
    updatedAt: Date.now(),
    updatedByDeviceId: cfg.deviceId,
    updatedByDeviceName: cfg.deviceName,
    updatedByPlatform: cfg.platform || process.platform,
    entries: {}
  };
  const zipEntries = [];
  for (const [key, item] of localItems.entries()) {
    manifest.entries[key] = { ...item.entry };
  }
  zipEntries.push({
    name: MANIFEST_FILENAME,
    data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'),
    mtimeMs: manifest.updatedAt
  });
  for (const [key, item] of localItems.entries()) {
    zipEntries.push({
      name: PAYLOAD_PREFIX + key,
      data: item.readBytes(),
      mtimeMs: item.entry.mtimeMs || manifest.updatedAt
    });
  }
  return { buffer: createZip(zipEntries), count: localItems.size, manifest };
}

function parseArchiveBuffer(buf, maxEntryBytes) {
  const files = readZip(buf, maxEntryBytes);
  let manifest = { schemaVersion: 1, updatedAt: 0, entries: {} };
  const payloads = new Map();

  for (const [rawName, data] of files.entries()) {
    const name = rawName.replace(/\\/g, '/').replace(/^\.\//, '');
    if (name === MANIFEST_FILENAME) {
      try {
        const parsed = JSON.parse(data.toString('utf8'));
        manifest = { schemaVersion: 1, updatedAt: 0, ...parsed, entries: parsed.entries || {} };
      } catch {}
    } else if (name.startsWith(PAYLOAD_PREFIX)) {
      const key = name.slice(PAYLOAD_PREFIX.length);
      if (isValidSyncKey(key)) payloads.set(key, data);
    }
  }

  for (const [key, data] of payloads.entries()) {
    if (!manifest.entries[key]) {
      manifest.entries[key] = {
        key,
        sha256: sha256Buffer(data),
        size: data.length,
        mtimeMs: manifest.updatedAt || Date.now(),
        deleted: false,
        deviceId: manifest.updatedByDeviceId || '',
        category: inferCategory(key),
        project: inferProject(key)
      };
    }
  }
  return { manifest, payloads };
}

module.exports = { FileProvider, buildArchiveBuffer, parseArchiveBuffer };
