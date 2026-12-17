'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  CHATS_PREFIX,
  CHAT_DELTAS_PREFIX,
  isValidSyncKey,
  isConversationDbKey,
  isConversationPbKey,
  conversationIdFromKey
} = require('./path-rules');
const { sha256Buffer } = require('./scanner');
const {
  readStandaloneDbBytes,
  computeConversationDigest,
  computeConversationRowIndex,
  saveConversationRowIndex,
  deleteConversationRowIndex,
  applyConversationDeltas,
  getConversationTitle,
  updateConversationSummaryStepCount
} = require('./sqlite-helper');

const MAX_LISTED_BACKUPS = 200;

function isInsideDir(rootDir, targetPath) {
  const root = path.resolve(rootDir);
  const target = path.resolve(targetPath);
  const rel = path.relative(root, target);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function fmtSize(n) {
  const b = Number(n || 0);
  if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(2)} MB`;
  if (b >= 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${b} B`;
}

function walkFiles(dir, relPrefix, out) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const d of entries) {
    const full = path.join(dir, d.name);
    const rel = relPrefix ? `${relPrefix}/${d.name}` : d.name;
    if (d.isDirectory()) {
      walkFiles(full, rel, out);
    } else if (d.isFile()) {
      try {
        const st = fs.statSync(full);
        out.push({ full, rel, size: st.size, mtimeMs: Math.round(st.mtimeMs) });
      } catch {}
    }
  }
}

function pruneEmptyParents(startDir, stopRoot) {
  let cur = path.resolve(startDir);
  const root = path.resolve(stopRoot);
  while (cur !== root && isInsideDir(root, cur)) {
    try {
      const kids = fs.readdirSync(cur);
      if (kids.length > 0) break;
      fs.rmdirSync(cur);
      cur = path.dirname(cur);
    } catch {
      break;
    }
  }
}

/**
 * Lists conflict backups (`syncHome/conflicts/<ts>/<key>`) and trashed files
 * (`syncHome/.sync-trash/<ts>/<key>`), newest first.
 */
function listBackups(syncHome, appDataDir) {
  const items = [];
  let totalBytes = 0;

  const scanRoot = (kind, folderName) => {
    const baseDir = path.join(syncHome, folderName);
    if (!fs.existsSync(baseDir)) return;
    const found = [];
    walkFiles(baseDir, '', found);
    for (const f of found) {
      totalBytes += f.size;
      const slash = f.rel.indexOf('/');
      if (slash <= 0 || slash >= f.rel.length - 1) continue;
      const ts = f.rel.slice(0, slash);
      const key = f.rel.slice(slash + 1);
      if (!isValidSyncKey(key)) continue;
      const isChat = key.startsWith(CHATS_PREFIX);
      let title = key;
      if (isConversationDbKey(key) || isConversationPbKey(key)) {
        const cid = conversationIdFromKey(key);
        const t = appDataDir ? getConversationTitle(appDataDir, cid) : '';
        title = t || cid || key;
      } else {
        title = path.basename(key);
      }
      items.push({
        id: `${kind}/${f.rel}`,
        kind,
        timestamp: ts,
        key,
        title,
        size: f.size,
        mtimeMs: f.mtimeMs,
        isChat
      });
    }
  };

  scanRoot('conflict', 'conflicts');
  scanRoot('trash', '.sync-trash');

  items.sort((a, b) => (b.mtimeMs - a.mtimeMs) || (a.id < b.id ? 1 : -1));
  return {
    ok: true,
    totalCount: items.length,
    totalBytes,
    items: items.slice(0, MAX_LISTED_BACKUPS)
  };
}

function resolveBackupId(syncHome, id) {
  if (typeof id !== 'string' || !id.trim()) {
    throw new Error('Backup ID is required');
  }
  const clean = id.replace(/\\/g, '/').trim();
  let kind;
  let folder;
  let rest;
  if (clean.startsWith('conflict/')) {
    kind = 'conflict';
    folder = 'conflicts';
    rest = clean.slice('conflict/'.length);
  } else if (clean.startsWith('trash/')) {
    kind = 'trash';
    folder = '.sync-trash';
    rest = clean.slice('trash/'.length);
  } else {
    throw new Error('Invalid backup ID namespace');
  }
  const slash = rest.indexOf('/');
  if (slash <= 0 || slash >= rest.length - 1) throw new Error('Malformed backup ID');
  const ts = rest.slice(0, slash);
  const key = rest.slice(slash + 1);
  if (!isValidSyncKey(key)) throw new Error('Invalid sync key in backup ID');

  const rootDir = path.join(syncHome, folder);
  const fullPath = path.resolve(rootDir, ts, ...key.split('/'));
  if (!isInsideDir(rootDir, fullPath)) {
    throw new Error('Backup path escaped backup directory');
  }
  return { kind, rootDir, fullPath, ts, key };
}

/**
 * Safely restores a backed-up chat or file to its original local location.
 * Backs up any currently-existing local copy first so restoring is always reversible.
 */
function restoreBackup(syncHome, cfg, scanner, id, tempDir) {
  const info = resolveBackupId(syncHome, id);
  if (!fs.existsSync(info.fullPath) || !fs.statSync(info.fullPath).isFile()) {
    throw new Error('Backup file no longer exists');
  }
  const bytes = fs.readFileSync(info.fullPath);

  // Preserve current copy before overwriting
  try {
    const existingTarget = scanner.resolveLocalTarget(info.key);
    if (fs.existsSync(existingTarget) && fs.statSync(existingTarget).isFile()) {
      const prevBytes = isConversationDbKey(info.key)
        ? readStandaloneDbBytes(existingTarget, tempDir)
        : fs.readFileSync(existingTarget);
      scanner.saveConflictBackup(info.key, prevBytes, false, 'before-restore');
    }
  } catch {}

  scanner.writePulledItem(info.key, bytes, Date.now());
  const isChat = info.key.startsWith(CHATS_PREFIX);
  if (isConversationDbKey(info.key)) {
    const cid = conversationIdFromKey(info.key);
    const dig = computeConversationDigest(bytes, tempDir);
    if (dig && cfg.appDataDir) {
      updateConversationSummaryStepCount(cfg.appDataDir, cid, dig.stepCount, true);
    }
    deleteConversationRowIndex(syncHome, cid);
  }
  return {
    ok: true,
    key: info.key,
    chatsChanged: isChat,
    message: `Restored ${info.key} (${fmtSize(bytes.length)}) — previous copy saved in conflicts/`
  };
}

function deleteBackup(syncHome, id) {
  const info = resolveBackupId(syncHome, id);
  if (fs.existsSync(info.fullPath)) {
    fs.rmSync(info.fullPath, { force: true });
    pruneEmptyParents(path.dirname(info.fullPath), info.rootDir);
  }
  return { ok: true, message: `Deleted backup ${info.key}` };
}

function clearBackups(syncHome, kind = 'all') {
  const dirs = [];
  if (kind === 'conflict' || kind === 'conflicts' || kind === 'all') {
    dirs.push(path.join(syncHome, 'conflicts'));
  }
  if (kind === 'trash' || kind === 'all') {
    dirs.push(path.join(syncHome, '.sync-trash'));
  }
  let removedFiles = 0;
  let freedBytes = 0;
  for (const d of dirs) {
    if (!fs.existsSync(d)) continue;
    const found = [];
    walkFiles(d, '', found);
    for (const f of found) {
      removedFiles++;
      freedBytes += f.size;
    }
    fs.rmSync(d, { recursive: true, force: true });
  }
  return {
    ok: true,
    removedFiles,
    freedBytes,
    message: removedFiles
      ? `Cleared ${removedFiles} backup file(s), freeing ${fmtSize(freedBytes)}`
      : 'No backups to clear'
  };
}

/**
 * Builds a complete Storage & Repo Health snapshot combining local chats, tracked
 * delta chains in state.json, excluded chat flags, backups, and project repos.
 */
function getHealthReport(syncHome, cfg, state) {
  const baseEntries = (state && state.baseEntries) || {};
  const excludedSet = new Set(Array.isArray(cfg && cfg.excludedChatIds) ? cfg.excludedChatIds : []);
  const maxBytes = Math.max(1, Number((cfg && cfg.maxFileSizeMb) || 25)) * 1024 * 1024;
  const chatMap = new Map();

  let totalDeltaCount = 0;
  let totalDeltaBytes = 0;

  // 1. Seed from tracked state.json entries
  for (const [key, entry] of Object.entries(baseEntries)) {
    if (!entry || entry.deleted) continue;
    if (!isConversationDbKey(key) && !isConversationPbKey(key)) continue;
    const convId = conversationIdFromKey(key);
    const deltas = Array.isArray(entry.deltas) ? entry.deltas : [];
    const dBytes = deltas.reduce((s, d) => s + Number((d && d.size) || 0), 0);
    totalDeltaCount += deltas.length;
    totalDeltaBytes += dBytes;
    chatMap.set(convId, {
      convId,
      key,
      title: (cfg && cfg.appDataDir ? getConversationTitle(cfg.appDataDir, convId) : '') || convId,
      format: key.endsWith('.db') ? 'db' : 'pb',
      size: Number(entry.size || 0),
      stepCount: Number(entry.stepCount || 0),
      deltaCount: deltas.length,
      deltaBytes: dBytes,
      lastModifiedMs: Number(entry.mtimeMs || 0),
      excluded: excludedSet.has(convId) || (Boolean(cfg && cfg.skipLegacyPbChats) && key.endsWith('.pb')),
      oversized: false,
      tracked: true
    });
  }

  // 2. Overlay live local conversation files (captures untracked/oversized/excluded chats too)
  const convDir = cfg && cfg.appDataDir ? path.join(cfg.appDataDir, 'conversations') : '';
  if (convDir && fs.existsSync(convDir)) {
    try {
      for (const d of fs.readdirSync(convDir, { withFileTypes: true })) {
        if (!d.isFile()) continue;
        if (!d.name.endsWith('.db') && !d.name.endsWith('.pb')) continue;
        const key = `chats/conversations/${d.name}`;
        const convId = conversationIdFromKey(key);
        const full = path.join(convDir, d.name);
        let st;
        try { st = fs.statSync(full); } catch { continue; }
        let mtimeMs = Math.round(st.mtimeMs);
        if (d.name.endsWith('.db')) {
          const wal = full + '-wal';
          try { if (fs.existsSync(wal)) mtimeMs = Math.max(mtimeMs, Math.round(fs.statSync(wal).mtimeMs)); } catch {}
        }
        const effectiveMax = d.name.endsWith('.db') ? Math.max(maxBytes, 150 * 1024 * 1024) : maxBytes;
        const existing = chatMap.get(convId);
        if (existing) {
          existing.size = st.size;
          existing.lastModifiedMs = Math.max(existing.lastModifiedMs, mtimeMs);
          existing.oversized = st.size > effectiveMax;
        } else {
          chatMap.set(convId, {
            convId,
            key,
            title: getConversationTitle(cfg.appDataDir, convId) || convId,
            format: d.name.endsWith('.db') ? 'db' : 'pb',
            size: st.size,
            stepCount: 0,
            deltaCount: 0,
            deltaBytes: 0,
            lastModifiedMs: mtimeMs,
            excluded: excludedSet.has(convId) || (Boolean(cfg && cfg.skipLegacyPbChats) && d.name.endsWith('.pb')),
            oversized: st.size > effectiveMax,
            tracked: false
          });
        }
      }
    } catch {}
  }

  const chats = [...chatMap.values()].sort((a, b) =>
    (b.deltaCount - a.deltaCount) || (b.lastModifiedMs - a.lastModifiedMs) || (b.size - a.size)
  );
  let dbChatCount = 0;
  let pbChatCount = 0;
  let totalChatBytes = 0;
  let excludedChatCount = 0;
  for (const c of chats) {
    if (c.format === 'db') dbChatCount++;
    else pbChatCount++;
    totalChatBytes += c.size;
    if (c.excluded) excludedChatCount++;
  }

  const backups = listBackups(syncHome, cfg && cfg.appDataDir);
  const projectRepos = Object.entries((state && state.projectStates) || {}).map(([name, ps]) => ({
    name,
    githubRepo: ps.githubRepo || '',
    githubBranch: ps.githubBranch || 'main',
    trackedCount: Object.keys(ps.baseEntries || {}).length,
    lastSyncAt: ps.lastSyncAt || 0,
    lastSummary: ps.lastSummary || '',
    lastError: ps.lastError || ''
  }));

  return {
    ok: true,
    summary: {
      chatCount: chats.length,
      dbChatCount,
      pbChatCount,
      totalChatBytes,
      totalTrackedEntries: Object.keys(baseEntries).length,
      totalDeltaCount,
      totalDeltaBytes,
      backupCount: backups.totalCount,
      backupBytes: backups.totalBytes,
      projectRepoCount: projectRepos.length,
      excludedChatCount
    },
    chats,
    projectRepos
  };
}

/**
 * Compacts remote delta chains into clean base snapshots and prunes any orphaned
 * `chats/chat-deltas/...` blobs from the remote sync store.
 */
async function compactRemoteChats({ cfg, state, provider, scanner, syncHome, tempDir, convId = '', onProgress, onLog }) {
  const log = msg => { if (onLog) onLog(msg); };
  const prog = (m, c, t, f) => { if (onProgress) onProgress(m, c, t, f || null); };

  prog('Fetching remote manifest for compaction...', 0, 0);
  const remoteManifest = await provider.fetchRemoteManifest();
  const entries = (remoteManifest && remoteManifest.entries) || {};

  const targetKeys = [];
  for (const [key, entry] of Object.entries(entries)) {
    if (!entry || entry.deleted || !isConversationDbKey(key)) continue;
    if (convId && conversationIdFromKey(key) !== convId) continue;
    if (Array.isArray(entry.deltas) && entry.deltas.length > 0) {
      targetKeys.push(key);
    }
  }

  const orphanDeltas = typeof provider.listOrphanDeltaKeys === 'function'
    ? provider.listOrphanDeltaKeys(remoteManifest)
    : [];

  if (!targetKeys.length && !orphanDeltas.length) {
    return {
      ok: true,
      compactedChats: 0,
      prunedDeltas: 0,
      freedBytes: 0,
      message: 'All chats are already compacted (0 delta chains, 0 orphan blobs).'
    };
  }

  const nextManifest = {
    schemaVersion: 1,
    updatedAt: Date.now(),
    updatedByDeviceId: cfg.deviceId,
    updatedByDeviceName: cfg.deviceName,
    updatedByPlatform: cfg.platform || process.platform,
    entries: {}
  };
  for (const [k, e] of Object.entries(entries)) {
    const cp = { ...e };
    if (Array.isArray(e.deltas)) cp.deltas = e.deltas.map(d => ({ ...d }));
    nextManifest.entries[k] = cp;
  }

  const uploads = new Map();
  const deletes = [...orphanDeltas];
  let prunedDeltas = orphanDeltas.length;
  let freedBytes = 0;
  const pendingRowIndexes = new Map();

  for (let i = 0; i < targetKeys.length; i++) {
    const key = targetKeys[i];
    const entry = entries[key];
    const cid = conversationIdFromKey(key);
    const deltas = Array.isArray(entry.deltas) ? entry.deltas : [];
    prog(`Compacting ${cid} (${i + 1}/${targetKeys.length})...`, i + 1, targetKeys.length);

    let fullBytes = null;
    // Fast local reuse: if local .db already matches remoteEntry.contentHash, skip downloading!
    try {
      const localPath = scanner.resolveLocalTarget(key);
      if (fs.existsSync(localPath)) {
        const localRaw = readStandaloneDbBytes(localPath, tempDir);
        const dig = computeConversationDigest(localRaw, tempDir);
        if (dig && entry.contentHash && dig.contentHash === entry.contentHash) {
          fullBytes = localRaw;
        }
      }
    } catch {}

    if (!fullBytes) {
      const baseBytes = await provider.downloadFile(key, entry);
      const deltaBufs = [];
      for (const dRef of deltas) {
        const dEntry = { size: Number(dRef.size || 0), chunks: Number(dRef.chunks || 0) };
        deltaBufs.push(await provider.downloadFile(dRef.key, dEntry));
      }
      const applied = applyConversationDeltas(baseBytes, deltaBufs, tempDir, {
        verifyPrefix: true,
        truncateTails: false,
        expectedFinalHash: entry.contentHash || ''
      }) || applyConversationDeltas(baseBytes, deltaBufs, tempDir, {
        verifyPrefix: false,
        truncateTails: false,
        expectedFinalHash: ''
      });
      if (!applied || !applied.dbBytes) {
        log(`[WARN] Skipped compacting ${key}: could not reconstruct full snapshot`);
        continue;
      }
      fullBytes = applied.dbBytes;
    }

    const dig = computeConversationDigest(fullBytes, tempDir);
    const rIdx = computeConversationRowIndex(fullBytes, tempDir);
    if (rIdx) pendingRowIndexes.set(cid, rIdx);

    uploads.set(key, fullBytes);
    for (const d of deltas) {
      if (d && d.key) {
        deletes.push(d.key);
        prunedDeltas++;
        freedBytes += Number(d.size || 0);
      }
    }

    const compactedEntry = {
      ...entry,
      sha256: sha256Buffer(fullBytes),
      contentHash: (dig && dig.contentHash) || entry.contentHash || '',
      stepCount: (dig && dig.stepCount) || entry.stepCount || 0,
      baseStepCount: (dig && dig.stepCount) || entry.stepCount || 0,
      size: fullBytes.length,
      mtimeMs: Date.now(),
      deviceId: cfg.deviceId
    };
    if (dig) {
      if (dig.genCount) compactedEntry.genCount = dig.genCount;
      if (dig.execCount) compactedEntry.execCount = dig.execCount;
      if (dig.parentCount) compactedEntry.parentCount = dig.parentCount;
      if (dig.battleCount) compactedEntry.battleCount = dig.battleCount;
    }
    delete compactedEntry.deltas;
    delete compactedEntry.chunks;
    delete compactedEntry.encoding;
    nextManifest.entries[key] = compactedEntry;
  }

  const commitMsg = `compact(${cfg.deviceName}): compacted ${uploads.size} chat(s), pruned ${prunedDeltas} delta(s)`;
  await provider.applyBatch(
    nextManifest,
    uploads,
    deletes,
    commitMsg,
    (m, c, t, f) => prog(m, c, t, f),
    line => log(line)
  );

  for (const [cid, rIdx] of pendingRowIndexes.entries()) {
    saveConversationRowIndex(syncHome, cid, rIdx);
  }
  if (state) {
    for (const key of uploads.keys()) {
      if (nextManifest.entries[key]) {
        state.baseEntries[key] = { ...nextManifest.entries[key] };
      }
    }
  }

  const msg = `Compacted ${uploads.size} chat(s) and pruned ${prunedDeltas} delta blob(s) (${fmtSize(freedBytes)} cleaned)`;
  log('[OK] ' + msg);
  return {
    ok: true,
    compactedChats: uploads.size,
    prunedDeltas,
    freedBytes,
    message: msg
  };
}

module.exports = {
  listBackups,
  restoreBackup,
  deleteBackup,
  clearBackups,
  getHealthReport,
  compactRemoteChats
};
