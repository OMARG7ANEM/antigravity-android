'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { pathToFileURL } = require('node:url');

const SUMMARIES_DB_NAME = 'conversation_summaries.db';

function tryLoadSqlite() {
  try {
    return require('node:sqlite');
  } catch {
    return null;
  }
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function feedStr(hasher, val) {
  if (val === null || val === undefined) {
    hasher.update('N\n');
    return;
  }
  const s = String(val);
  const b = Buffer.from(s, 'utf8');
  hasher.update(`S${b.length}:`);
  hasher.update(b);
  hasher.update('\n');
}

function feedBlob(hasher, val) {
  if (val === null || val === undefined) {
    hasher.update('N\n');
    return;
  }
  const b = Buffer.isBuffer(val) ? val : Buffer.from(val);
  hasher.update(`B${sha256Hex(b)}\n`);
}

// ---- Minimal Protobuf Helpers (for Antigravity steps.metadata & gen_metadata) ----

function readVarint(buf, pos) {
  let val = 0n;
  let shift = 0n;
  let i = pos;
  while (i < buf.length && i - pos < 10) {
    const b = buf[i++];
    val |= BigInt(b & 0x7f) << shift;
    if (!(b & 0x80)) return { val, next: i };
    shift += 7n;
  }
  return null;
}

function encodeVarint(n) {
  let v = typeof n === 'bigint' ? n : BigInt(n);
  if (v < 0n) v = 0n;
  const bytes = [];
  while (v >= 0x80n) {
    bytes.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  bytes.push(Number(v));
  return Buffer.from(bytes);
}

/**
 * Extracts (timestampMs, stepUuid) from Antigravity steps.metadata protobuf blob.
 * Field 1 (wire 2): google.protobuf.Timestamp { f1=seconds, f2=nanos }
 * Field 12 (wire 2): UTF-8 step invocation UUID
 */
function extractStepMetaInfo(metaBuf) {
  const result = { timestampMs: 0, stepUuid: '' };
  if (!metaBuf || !metaBuf.length) return result;
  const buf = Buffer.isBuffer(metaBuf) ? metaBuf : Buffer.from(metaBuf);
  let i = 0;
  while (i < buf.length) {
    const tagRes = readVarint(buf, i);
    if (!tagRes) break;
    i = tagRes.next;
    const tag = Number(tagRes.val);
    const fieldNum = tag >>> 3;
    const wireType = tag & 7;
    if (wireType === 0) {
      const v = readVarint(buf, i);
      if (!v) break;
      i = v.next;
    } else if (wireType === 1) {
      i += 8;
    } else if (wireType === 2) {
      const lenRes = readVarint(buf, i);
      if (!lenRes) break;
      const len = Number(lenRes.val);
      i = lenRes.next;
      if (len < 0 || i + len > buf.length) break;
      const sub = buf.subarray(i, i + len);
      i += len;
      if (fieldNum === 1 && !result.timestampMs) {
        let j = 0;
        let sec = 0;
        let nanos = 0;
        while (j < sub.length) {
          const st = readVarint(sub, j);
          if (!st) break;
          j = st.next;
          const sf = Number(st.val) >>> 3;
          const sw = Number(st.val) & 7;
          if (sw === 0) {
            const sv = readVarint(sub, j);
            if (!sv) break;
            j = sv.next;
            if (sf === 1) sec = Number(sv.val);
            else if (sf === 2) nanos = Number(sv.val);
          } else {
            break;
          }
        }
        if (sec > 0) {
          result.timestampMs = sec * 1000 + Math.floor(nanos / 1_000_000);
        }
      } else if (fieldNum === 12 && !result.stepUuid && len <= 128) {
        result.stepUuid = sub.toString('utf8');
      }
    } else if (wireType === 5) {
      i += 4;
    } else {
      break;
    }
  }
  return result;
}

/**
 * Inspects & optionally shifts step indices inside gen_metadata.data protobuf field 2
 * (packed varints of step indices). Preserves all other fields byte-for-byte.
 */
function shiftGenMetadataStepIndices(dataBuf, commonPrefix, shiftOffset) {
  if (!dataBuf || !dataBuf.length) {
    return { touchesTail: false, data: dataBuf ? Buffer.from(dataBuf) : Buffer.alloc(0) };
  }
  const buf = Buffer.isBuffer(dataBuf) ? dataBuf : Buffer.from(dataBuf);
  const chunks = [];
  let touchesTail = false;
  let i = 0;

  while (i < buf.length) {
    const fieldStart = i;
    const tagRes = readVarint(buf, i);
    if (!tagRes) return { touchesTail: false, data: buf };
    i = tagRes.next;
    const tag = Number(tagRes.val);
    const fieldNum = tag >>> 3;
    const wireType = tag & 7;

    if (wireType === 0) {
      const v = readVarint(buf, i);
      if (!v) return { touchesTail: false, data: buf };
      i = v.next;
      chunks.push(buf.subarray(fieldStart, i));
    } else if (wireType === 1) {
      if (i + 8 > buf.length) return { touchesTail: false, data: buf };
      i += 8;
      chunks.push(buf.subarray(fieldStart, i));
    } else if (wireType === 2) {
      const lenRes = readVarint(buf, i);
      if (!lenRes) return { touchesTail: false, data: buf };
      const len = Number(lenRes.val);
      i = lenRes.next;
      if (len < 0 || i + len > buf.length) return { touchesTail: false, data: buf };
      const payload = buf.subarray(i, i + len);
      i += len;

      if (fieldNum === 2) {
        // Parse packed varints of step indices
        const shiftedParts = [];
        let p = 0;
        let parseOk = true;
        while (p < payload.length) {
          const iv = readVarint(payload, p);
          if (!iv) { parseOk = false; break; }
          p = iv.next;
          const idxVal = Number(iv.val);
          if (idxVal >= commonPrefix) {
            touchesTail = true;
            shiftedParts.push(encodeVarint(idxVal + shiftOffset));
          } else {
            shiftedParts.push(encodeVarint(idxVal));
          }
        }
        if (parseOk && touchesTail && shiftOffset > 0) {
          const newPayload = Buffer.concat(shiftedParts);
          chunks.push(encodeVarint(tag));
          chunks.push(encodeVarint(newPayload.length));
          chunks.push(newPayload);
        } else {
          chunks.push(buf.subarray(fieldStart, i));
        }
      } else {
        chunks.push(buf.subarray(fieldStart, i));
      }
    } else if (wireType === 5) {
      if (i + 4 > buf.length) return { touchesTail: false, data: buf };
      i += 4;
      chunks.push(buf.subarray(fieldStart, i));
    } else {
      return { touchesTail: false, data: buf };
    }
  }
  return { touchesTail, data: Buffer.concat(chunks) };
}

// ---- Standalone SQLite Copy & Atomic Write ----

function sleepSyncMs(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, ms));
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* fallback busy-wait */ }
  }
}

function readStandaloneDbBytes(sourceDbPath, tempRoot) {
  const walPath = sourceDbPath + '-wal';
  const hasNonEmptyWal = fs.existsSync(walPath) && fs.statSync(walPath).size > 0;
  if (!hasNonEmptyWal) {
    return fs.readFileSync(sourceDbPath);
  }

  const sqlite = tryLoadSqlite();
  if (!sqlite || !sqlite.DatabaseSync) {
    throw new Error(`Cannot safely read live WAL database ${path.basename(sourceDbPath)} without node:sqlite`);
  }

  // Never copy -shm (SQLite rebuilds -shm cleanly from -wal in the temp directory).
  // Never silently fall back to raw sourceDbPath when -wal is non-empty, as that would
  // drop recent uncommitted WAL steps and make sync think this device has an older chat!
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) sleepSyncMs(attempt * 100);
    const workDir = path.join(tempRoot, 'wal-' + crypto.randomBytes(6).toString('hex'));
    fs.mkdirSync(workDir, { recursive: true });
    try {
      const baseName = path.basename(sourceDbPath);
      const tmpDb = path.join(workDir, baseName);
      fs.copyFileSync(sourceDbPath, tmpDb);
      if (fs.existsSync(walPath) && fs.statSync(walPath).size > 0) {
        fs.copyFileSync(walPath, tmpDb + '-wal');
      }

      const db = new sqlite.DatabaseSync(tmpDb);
      try {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      } finally {
        db.close();
      }
      return fs.readFileSync(tmpDb);
    } catch (e) {
      lastErr = e;
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }
  throw new Error(`Failed to snapshot live WAL database ${path.basename(sourceDbPath)}: ${lastErr ? lastErr.message : 'locked'}`);
}

function writeDbAtomically(targetDbPath, bytes) {
  fs.mkdirSync(path.dirname(targetDbPath), { recursive: true });
  const walPath = targetDbPath + '-wal';
  const shmPath = targetDbPath + '-shm';
  const journalPath = targetDbPath + '-journal';

  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) sleepSyncMs(attempt * 80);
    for (const p of [walPath, shmPath, journalPath]) {
      try { if (fs.existsSync(p)) fs.rmSync(p, { force: true }); } catch {}
    }
    if (!fs.existsSync(walPath) || fs.statSync(walPath).size === 0) break;
  }
  if (fs.existsSync(walPath) && fs.statSync(walPath).size > 0) {
    throw new Error(`Cannot overwrite ${path.basename(targetDbPath)} while Antigravity holds its -wal file open — close or switch away from this chat and retry`);
  }

  const tmp = targetDbPath + '.agysync-tmp';
  fs.writeFileSync(tmp, bytes);
  try {
    fs.renameSync(tmp, targetDbPath);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw new Error(`Cannot replace ${path.basename(targetDbPath)} (file may be locked by running Antigravity): ${e.message}`);
  }
  for (const suffix of ['-wal', '-shm']) {
    try { fs.rmSync(targetDbPath + suffix, { force: true }); } catch {}
  }
}

// ---- Semantic Conversation .db Fingerprinting (Cross-Platform Identical with Android) ----

function getTableSet(db) {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
  return new Set(rows.map(r => r.name));
}

function computeConversationDigestFromDb(db) {
  const tables = getTableSet(db);
  if (!tables.has('steps')) return null;

  const hasher = crypto.createHash('sha256');
  hasher.update('agy-conv-v1\n');

  hasher.update('T:trajectory_meta\n');
  if (tables.has('trajectory_meta')) {
    for (const r of db.prepare('SELECT trajectory_id, cascade_id, trajectory_type, source FROM trajectory_meta ORDER BY trajectory_id ASC').all()) {
      feedStr(hasher, r.trajectory_id);
      feedStr(hasher, r.cascade_id);
      feedStr(hasher, Number(r.trajectory_type || 0));
      feedStr(hasher, Number(r.source || 0));
    }
  }

  hasher.update('T:steps\n');
  let stepCount = 0;
  for (const r of db.prepare(
    'SELECT idx, step_type, status, has_subtrajectory, step_format, metadata, error_details, permissions, task_details, render_info, step_payload FROM steps ORDER BY idx ASC'
  ).all()) {
    stepCount++;
    feedStr(hasher, Number(r.idx || 0));
    feedStr(hasher, Number(r.step_type || 0));
    feedStr(hasher, Number(r.status || 0));
    feedStr(hasher, r.has_subtrajectory ? 1 : 0);
    feedStr(hasher, Number(r.step_format || 0));
    feedBlob(hasher, r.metadata);
    feedBlob(hasher, r.error_details);
    feedBlob(hasher, r.permissions);
    feedBlob(hasher, r.task_details);
    feedBlob(hasher, r.render_info);
    feedBlob(hasher, r.step_payload);
  }

  hasher.update('T:gen_metadata\n');
  let genCount = 0;
  if (tables.has('gen_metadata')) {
    for (const r of db.prepare('SELECT idx, size, data FROM gen_metadata ORDER BY idx ASC').all()) {
      genCount++;
      feedStr(hasher, Number(r.idx || 0));
      feedStr(hasher, Number(r.size || 0));
      feedBlob(hasher, r.data);
    }
  }

  hasher.update('T:executor_metadata\n');
  let execCount = 0;
  if (tables.has('executor_metadata')) {
    for (const r of db.prepare('SELECT idx, data FROM executor_metadata ORDER BY idx ASC').all()) {
      execCount++;
      feedStr(hasher, Number(r.idx || 0));
      feedBlob(hasher, r.data);
    }
  }

  hasher.update('T:parent_references\n');
  let parentCount = 0;
  if (tables.has('parent_references')) {
    for (const r of db.prepare('SELECT idx, data FROM parent_references ORDER BY idx ASC').all()) {
      parentCount++;
      feedStr(hasher, Number(r.idx || 0));
      feedBlob(hasher, r.data);
    }
  }

  hasher.update('T:battle_mode_infos\n');
  let battleCount = 0;
  if (tables.has('battle_mode_infos')) {
    for (const r of db.prepare('SELECT idx, data FROM battle_mode_infos ORDER BY idx ASC').all()) {
      battleCount++;
      feedStr(hasher, Number(r.idx || 0));
      feedBlob(hasher, r.data);
    }
  }

  return {
    contentHash: hasher.digest('hex'),
    stepCount,
    genCount,
    execCount,
    parentCount,
    battleCount
  };
}

/**
 * Computes a deterministic cross-platform prefix hash over steps[0 .. upToIdx-1].
 * Byte-identical with Android SqliteSyncHelper.computeStepsPrefixHashFromDb().
 */
function computeStepsPrefixHashFromDb(db, upToIdx) {
  const hasher = crypto.createHash('sha256');
  hasher.update('agy-prefix-v1\n');
  const limit = Math.max(0, Number(upToIdx || 0));
  if (limit > 0) {
    for (const r of db.prepare(
      'SELECT idx, step_type, status, has_subtrajectory, step_format, metadata, error_details, permissions, task_details, render_info, step_payload FROM steps WHERE idx < ? ORDER BY idx ASC'
    ).all(limit)) {
      feedStr(hasher, Number(r.idx || 0));
      feedStr(hasher, Number(r.step_type || 0));
      feedStr(hasher, Number(r.status || 0));
      feedStr(hasher, r.has_subtrajectory ? 1 : 0);
      feedStr(hasher, Number(r.step_format || 0));
      feedBlob(hasher, r.metadata);
      feedBlob(hasher, r.error_details);
      feedBlob(hasher, r.permissions);
      feedBlob(hasher, r.task_details);
      feedBlob(hasher, r.render_info);
      feedBlob(hasher, r.step_payload);
    }
  }
  return hasher.digest('hex');
}

const DELTA_V2_MAGIC = Buffer.from([0x41, 0x47, 0x59, 0x44, 0x32, 0x00]); // "AGYD2\0"

function toNullableBuffer(val) {
  if (val === null || val === undefined) return null;
  return Buffer.isBuffer(val) ? val : Buffer.from(val);
}

function measureGzipSize(buf) {
  if (!buf || !buf.length) return 0;
  return zlib.gzipSync(buf, { level: 6 }).length;
}

/**
 * Encodes a conversation delta into the compact binary-packed AGYD2 envelope and gzips it.
 * Binary protobuf payloads are written raw (no base64 bloat), yielding ~35-45% smaller deltas
 * than v1 JSON-base64 packets while remaining 100% deterministic across Node.js and Android Java.
 */
function encodeConversationDeltaPacketV2(metaFields, steps, genMetadata, executorMetadata, parentReferences, battleModeInfos) {
  const blobChunks = [];
  let blobTotal = 0;
  const pushBlob = val => {
    const b = toNullableBuffer(val);
    if (b === null) return -1;
    if (b.length === 0) return 0;
    blobChunks.push(b);
    blobTotal += b.length;
    return b.length;
  };

  const stepTuples = (steps || []).map(s => [
    Number(s.idx || 0),
    Number(s.step_type || 0),
    Number(s.status || 0),
    s.has_subtrajectory ? 1 : 0,
    Number(s.step_format || 0),
    pushBlob(s.metadata),
    pushBlob(s.error_details),
    pushBlob(s.permissions),
    pushBlob(s.task_details),
    pushBlob(s.render_info),
    pushBlob(s.step_payload)
  ]);

  const genTuples = (genMetadata || []).map(g => {
    const b = toNullableBuffer(g.data);
    const len = pushBlob(b);
    const sz = (g.size !== null && g.size !== undefined) ? Number(g.size) : 0;
    return [Number(g.idx || 0), sz, len];
  });

  const encodeSimple = rows => (rows || []).map(r => [Number(r.idx || 0), pushBlob(r.data)]);

  const header = {
    v: 2,
    ...metaFields,
    steps: stepTuples,
    gen_metadata: genTuples,
    executor_metadata: encodeSimple(executorMetadata),
    parent_references: encodeSimple(parentReferences),
    battle_mode_infos: encodeSimple(battleModeInfos)
  };

  const metaBuf = Buffer.from(JSON.stringify(header), 'utf8');
  const prefix = Buffer.allocUnsafe(10);
  DELTA_V2_MAGIC.copy(prefix, 0);
  prefix.writeUInt32BE(metaBuf.length, 6);

  const rawBinary = Buffer.concat([prefix, metaBuf, ...blobChunks], 10 + metaBuf.length + blobTotal);
  const gzippedBytes = zlib.gzipSync(rawBinary, { level: 6 });
  return { rawBinary, gzippedBytes };
}

/**
 * Decodes either a compact binary v2 ("AGYD2\0") delta OR a legacy v1 JSON-base64 delta
 * (gzipped or uncompressed) into a normalized packet object whose blob columns are Buffers (or null).
 * Returns null on any format/truncation error.
 */
function decodeConversationDeltaPacket(inputBytes) {
  if (!inputBytes || !inputBytes.length) return null;
  let raw = Buffer.isBuffer(inputBytes) ? inputBytes : Buffer.from(inputBytes);
  if (raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b) {
    raw = zlib.gunzipSync(raw);
  }
  if (!raw.length) return null;

  const isV2 = raw.length >= 10
    && raw[0] === DELTA_V2_MAGIC[0] && raw[1] === DELTA_V2_MAGIC[1]
    && raw[2] === DELTA_V2_MAGIC[2] && raw[3] === DELTA_V2_MAGIC[3]
    && raw[4] === DELTA_V2_MAGIC[4] && raw[5] === DELTA_V2_MAGIC[5];

  if (isV2) {
    const metaLen = raw.readUInt32BE(6);
    if (metaLen === 0 || 10 + metaLen > raw.length) return null;
    const meta = JSON.parse(raw.subarray(10, 10 + metaLen).toString('utf8'));
    if (!meta || meta.v !== 2) return null;

    let offset = 10 + metaLen;
    let corrupt = false;
    const readBlob = len => {
      const n = Number(len);
      if (!Number.isFinite(n) || n < -1) { corrupt = true; return null; }
      if (n === -1) return null;
      if (n === 0) return Buffer.alloc(0);
      if (offset + n > raw.length) { corrupt = true; return null; }
      const slice = Buffer.from(raw.subarray(offset, offset + n));
      offset += n;
      return slice;
    };

    const steps = [];
    if (Array.isArray(meta.steps)) {
      for (const t of meta.steps) {
        if (!Array.isArray(t) || t.length < 11) return null;
        steps.push({
          idx: Number(t[0] || 0),
          step_type: Number(t[1] || 0),
          status: Number(t[2] || 0),
          has_subtrajectory: t[3] ? 1 : 0,
          step_format: Number(t[4] || 0),
          metadata: readBlob(t[5]),
          error_details: readBlob(t[6]),
          permissions: readBlob(t[7]),
          task_details: readBlob(t[8]),
          render_info: readBlob(t[9]),
          step_payload: readBlob(t[10])
        });
        if (corrupt) return null;
      }
    }

    const genMetadata = [];
    if (Array.isArray(meta.gen_metadata)) {
      for (const t of meta.gen_metadata) {
        if (!Array.isArray(t) || t.length < 3) return null;
        const data = readBlob(t[2]);
        if (corrupt) return null;
        const sz = (t[1] !== null && t[1] !== undefined) ? Number(t[1]) : 0;
        genMetadata.push({ idx: Number(t[0] || 0), size: sz, data });
      }
    }

    const decodeSimple = tuples => {
      const out = [];
      if (Array.isArray(tuples)) {
        for (const t of tuples) {
          if (!Array.isArray(t) || t.length < 2) { corrupt = true; return []; }
          const data = readBlob(t[1]);
          if (corrupt) return [];
          out.push({ idx: Number(t[0] || 0), data });
        }
      }
      return out;
    };

    const executorMetadata = decodeSimple(meta.executor_metadata);
    const parentReferences = decodeSimple(meta.parent_references);
    const battleModeInfos = decodeSimple(meta.battle_mode_infos);
    if (corrupt || offset !== raw.length) return null;

    return {
      ...meta,
      steps,
      gen_metadata: genMetadata,
      executor_metadata: executorMetadata,
      parent_references: parentReferences,
      battle_mode_infos: battleModeInfos
    };
  }

  // Legacy v1 JSON-base64 delta packet (100% backwards-compatible)
  const delta = JSON.parse(raw.toString('utf8'));
  if (!delta || delta.v !== 1) return null;
  const steps = Array.isArray(delta.steps) ? delta.steps.map(s => ({
    idx: Number(s.idx || 0),
    step_type: Number(s.step_type || 0),
    status: Number(s.status || 0),
    has_subtrajectory: s.has_subtrajectory ? 1 : 0,
    step_format: Number(s.step_format || 0),
    metadata: b64ToBlob(s.metadata),
    error_details: b64ToBlob(s.error_details),
    permissions: b64ToBlob(s.permissions),
    task_details: b64ToBlob(s.task_details),
    render_info: b64ToBlob(s.render_info),
    step_payload: b64ToBlob(s.step_payload)
  })) : [];
  const genMetadata = Array.isArray(delta.gen_metadata) ? delta.gen_metadata.map(g => {
    const data = b64ToBlob(g.data);
    const sz = (g.size !== null && g.size !== undefined) ? Number(g.size) : 0;
    return { idx: Number(g.idx || 0), size: sz, data };
  }) : [];
  const decodeV1Simple = arr => Array.isArray(arr) ? arr.map(r => ({ idx: Number(r.idx || 0), data: b64ToBlob(r.data) })) : [];

  return {
    ...delta,
    steps,
    gen_metadata: genMetadata,
    executor_metadata: decodeV1Simple(delta.executor_metadata),
    parent_references: decodeV1Simple(delta.parent_references),
    battle_mode_infos: decodeV1Simple(delta.battle_mode_infos)
  };
}

function blobToB64(val) {
  if (val === null || val === undefined) return null;
  const buf = Buffer.isBuffer(val) ? val : Buffer.from(val);
  return buf.toString('base64');
}

function b64ToBlob(val) {
  if (val === null || val === undefined) return null;
  return Buffer.from(String(val), 'base64');
}

function findMinGenIdxForStep(db, startStepIdx, totalGenCount) {
  let minIdx = -1;
  for (const gr of db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx ASC').all()) {
    const res = shiftGenMetadataStepIndices(gr.data, startStepIdx, 0);
    if (res.touchesTail) {
      minIdx = Number(gr.idx || 0);
      break;
    }
  }
  if (minIdx >= 0) return Math.max(0, minIdx - 2);
  return Math.max(0, Number(totalGenCount || 0) - 5);
}

function hashGenRow16(size, data) {
  const h = crypto.createHash('sha256');
  feedStr(h, Number(size || 0));
  feedBlob(h, data);
  return h.digest('hex').slice(0, 16);
}

function hashSimpleRow16(data) {
  const h = crypto.createHash('sha256');
  feedBlob(h, data);
  return h.digest('hex').slice(0, 16);
}

/**
 * Computes a compact per-row hash map (16-hex-char SHA-256 per idx across all 5 tables)
 * alongside the full semantic digest, enabling 100% exact message-level delta diffing.
 */
function computeConversationRowIndexFromDb(db) {
  const tables = getTableSet(db);
  if (!tables.has('steps')) return null;
  const digest = computeConversationDigestFromDb(db);
  if (!digest) return null;

  const steps = {};
  let maxStepIdx = -1;
  for (const r of db.prepare(
    'SELECT idx, step_type, status, has_subtrajectory, step_format, metadata, error_details, permissions, task_details, render_info, step_payload FROM steps ORDER BY idx ASC'
  ).all()) {
    const idx = Number(r.idx || 0);
    if (idx > maxStepIdx) maxStepIdx = idx;
    steps[String(idx)] = hashStepRow(r).slice(0, 16);
  }

  const gen_metadata = {};
  let maxGenIdx = -1;
  if (tables.has('gen_metadata')) {
    for (const r of db.prepare('SELECT idx, size, data FROM gen_metadata ORDER BY idx ASC').all()) {
      const idx = Number(r.idx || 0);
      if (idx > maxGenIdx) maxGenIdx = idx;
      gen_metadata[String(idx)] = hashGenRow16(r.size, r.data);
    }
  }

  const readSimpleMap = tbl => {
    const map = {};
    let maxIdx = -1;
    if (tables.has(tbl)) {
      for (const r of db.prepare(`SELECT idx, data FROM "${tbl}" ORDER BY idx ASC`).all()) {
        const idx = Number(r.idx || 0);
        if (idx > maxIdx) maxIdx = idx;
        map[String(idx)] = hashSimpleRow16(r.data);
      }
    }
    return { map, nextIdx: maxIdx + 1 };
  };

  const execRes = readSimpleMap('executor_metadata');
  const parentRes = readSimpleMap('parent_references');
  const battleRes = readSimpleMap('battle_mode_infos');

  const trajectoryMetaIds = [];
  if (tables.has('trajectory_meta')) {
    for (const r of db.prepare('SELECT trajectory_id FROM trajectory_meta ORDER BY trajectory_id ASC').all()) {
      trajectoryMetaIds.push(String(r.trajectory_id || ''));
    }
  }

  return {
    v: 1,
    contentHash: digest.contentHash,
    stepCount: digest.stepCount,
    nextStepIdx: maxStepIdx + 1,
    nextGenIdx: maxGenIdx + 1,
    nextExecIdx: execRes.nextIdx,
    nextParentIdx: parentRes.nextIdx,
    nextBattleIdx: battleRes.nextIdx,
    trajectory_meta_ids: trajectoryMetaIds,
    steps,
    gen_metadata,
    executor_metadata: execRes.map,
    parent_references: parentRes.map,
    battle_mode_infos: battleRes.map
  };
}

function computeConversationRowIndex(dbBytes, tempRoot) {
  if (!dbBytes || !dbBytes.length) return null;
  const sqlite = tryLoadSqlite();
  if (!sqlite || !sqlite.DatabaseSync) return null;
  const workDir = path.join(tempRoot, 'ridx-' + crypto.randomBytes(6).toString('hex'));
  fs.mkdirSync(workDir, { recursive: true });
  let db = null;
  try {
    const tmpDb = path.join(workDir, 'conv.db');
    fs.writeFileSync(tmpDb, dbBytes);
    db = new sqlite.DatabaseSync(tmpDb, { readOnly: true });
    return computeConversationRowIndexFromDb(db);
  } catch {
    return null;
  } finally {
    if (db) { try { db.close(); } catch {} }
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

function rowIndexPathFor(syncHome, convId) {
  if (!syncHome || !convId) return '';
  const safeId = String(convId).replace(/[^A-Za-z0-9._-]/g, '_');
  return path.join(syncHome, 'delta-index', `${safeId}.json`);
}

function loadConversationRowIndex(syncHome, convId) {
  const p = rowIndexPathFor(syncHome, convId);
  if (!p || !fs.existsSync(p)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (parsed && parsed.v === 1 && parsed.contentHash && parsed.steps) return parsed;
  } catch {}
  return null;
}

function saveConversationRowIndex(syncHome, convId, rowIndex) {
  if (!syncHome || !convId || !rowIndex || rowIndex.v !== 1) return;
  const p = rowIndexPathFor(syncHome, convId);
  if (!p) return;
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const tmp = p + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(rowIndex), 'utf8');
    fs.renameSync(tmp, p);
  } catch {}
}

function deleteConversationRowIndex(syncHome, convId) {
  const p = rowIndexPathFor(syncHome, convId);
  if (!p) return;
  try { fs.rmSync(p, { force: true }); } catch {}
}

/**
 * Extracts a compact gzipped Message-Only Delta packet containing ONLY the steps and
 * auxiliary metadata added/updated since the last synced state.
 * - When `opts.prevRowIndex` matches `opts.expectedFromHash`, performs 100% exact per-row
 *   diffing across all 5 tables (zero wasted overlap bytes; catches edits to earlier steps
 *   or metadata rows; falls back cleanly to full snapshot if any row was deleted).
 * - Otherwise uses the backward-compatible `fromStep - 2` tail window.
 */
function extractConversationDelta(dbBytes, opts, tempRoot) {
  if (!dbBytes || !dbBytes.length) return null;
  const sqlite = tryLoadSqlite();
  if (!sqlite || !sqlite.DatabaseSync) return null;

  const fromStep = Math.max(0, Number((opts && opts.fromStep) || 0));
  const prevGenCount = Math.max(0, Number((opts && opts.prevGenCount) || 0));
  const prevExecCount = Math.max(0, Number((opts && opts.prevExecCount) || 0));
  const prevParentCount = Math.max(0, Number((opts && opts.prevParentCount) || 0));
  const prevBattleCount = Math.max(0, Number((opts && opts.prevBattleCount) || 0));
  const startStepOverride = (opts && typeof opts.startStepOverride === 'number' && opts.startStepOverride >= 0)
    ? opts.startStepOverride : -1;
  const prevRowIndex = opts && opts.prevRowIndex && opts.prevRowIndex.v === 1 ? opts.prevRowIndex : null;
  const expectedFromHash = (opts && opts.expectedFromHash) || '';
  const useExactDiff = Boolean(
    prevRowIndex
    && prevRowIndex.steps
    && (!expectedFromHash || prevRowIndex.contentHash === expectedFromHash)
  );

  const workDir = path.join(tempRoot, 'dext-' + crypto.randomBytes(6).toString('hex'));
  fs.mkdirSync(workDir, { recursive: true });
  let db = null;
  try {
    const tmpDb = path.join(workDir, 'conv.db');
    fs.writeFileSync(tmpDb, dbBytes);
    db = new sqlite.DatabaseSync(tmpDb, { readOnly: true });
    const tables = getTableSet(db);
    if (!tables.has('steps')) return null;

    const digest = computeConversationDigestFromDb(db);
    if (!digest) return null;
    if (digest.stepCount < fromStep) return null;

    const rowIndex = computeConversationRowIndexFromDb(db);
    const trajectoryMeta = [];
    const curMetaIds = new Set();
    if (tables.has('trajectory_meta')) {
      for (const r of db.prepare('SELECT trajectory_id, cascade_id, trajectory_type, source FROM trajectory_meta ORDER BY trajectory_id ASC').all()) {
        const tid = r.trajectory_id || '';
        curMetaIds.add(tid);
        trajectoryMeta.push({
          trajectory_id: tid,
          cascade_id: r.cascade_id || '',
          trajectory_type: Number(r.trajectory_type || 0),
          source: Number(r.source || 0)
        });
      }
    }

    let startStepIdx;
    let truncateFromStep;
    let startGenIdx;
    let truncateFromGen;
    let startExecIdx;
    let truncateFromExec;
    let startParentIdx;
    let truncateFromParent;
    let startBattleIdx;
    let truncateFromBattle;
    let steps = [];
    let genMetadata = [];
    let executorMetadata = [];
    let parentReferences = [];
    let battleModeInfos = [];

    if (useExactDiff && rowIndex) {
      // Check trajectory_meta deletions
      if (Array.isArray(prevRowIndex.trajectory_meta_ids)) {
        for (const oldTid of prevRowIndex.trajectory_meta_ids) {
          if (!curMetaIds.has(oldTid)) return null;
        }
      }
      // Check deletions across all 5 indexed tables
      const checkNoDeletes = (prevMap, curMap) => {
        if (!prevMap) return true;
        for (const k of Object.keys(prevMap)) {
          if (!Object.prototype.hasOwnProperty.call(curMap, k)) return false;
        }
        return true;
      };
      if (!checkNoDeletes(prevRowIndex.steps, rowIndex.steps)) return null;
      if (!checkNoDeletes(prevRowIndex.gen_metadata, rowIndex.gen_metadata)) return null;
      if (!checkNoDeletes(prevRowIndex.executor_metadata, rowIndex.executor_metadata)) return null;
      if (!checkNoDeletes(prevRowIndex.parent_references, rowIndex.parent_references)) return null;
      if (!checkNoDeletes(prevRowIndex.battle_mode_infos, rowIndex.battle_mode_infos)) return null;

      // Collect ONLY added or modified step rows
      const changedStepIdxs = new Set();
      for (const [k, h] of Object.entries(rowIndex.steps)) {
        if (prevRowIndex.steps[k] !== h) changedStepIdxs.add(Number(k));
      }
      if (changedStepIdxs.size > 0) {
        for (const r of db.prepare(
          'SELECT idx, step_type, status, has_subtrajectory, step_format, metadata, error_details, permissions, task_details, render_info, step_payload FROM steps ORDER BY idx ASC'
        ).all()) {
          const idx = Number(r.idx || 0);
          if (!changedStepIdxs.has(idx)) continue;
          steps.push({
            idx,
            step_type: Number(r.step_type || 0),
            status: Number(r.status || 0),
            has_subtrajectory: r.has_subtrajectory ? 1 : 0,
            step_format: Number(r.step_format || 0),
            metadata: toNullableBuffer(r.metadata),
            error_details: toNullableBuffer(r.error_details),
            permissions: toNullableBuffer(r.permissions),
            task_details: toNullableBuffer(r.task_details),
            render_info: toNullableBuffer(r.render_info),
            step_payload: toNullableBuffer(r.step_payload)
          });
        }
      }

      const prevNextStep = typeof prevRowIndex.nextStepIdx === 'number' ? prevRowIndex.nextStepIdx : fromStep;
      startStepIdx = steps.length > 0 ? Math.min(steps[0].idx, prevNextStep) : prevNextStep;
      truncateFromStep = prevNextStep;

      // Collect ONLY added or modified gen_metadata rows
      const prevGenMap = prevRowIndex.gen_metadata || {};
      const changedGenIdxs = new Set();
      for (const [k, h] of Object.entries(rowIndex.gen_metadata)) {
        if (prevGenMap[k] !== h) changedGenIdxs.add(Number(k));
      }
      if (tables.has('gen_metadata') && changedGenIdxs.size > 0) {
        for (const r of db.prepare('SELECT idx, size, data FROM gen_metadata ORDER BY idx ASC').all()) {
          const idx = Number(r.idx || 0);
          if (!changedGenIdxs.has(idx)) continue;
          genMetadata.push({ idx, size: Number(r.size || 0), data: toNullableBuffer(r.data) });
        }
      }
      truncateFromGen = typeof prevRowIndex.nextGenIdx === 'number' ? prevRowIndex.nextGenIdx : prevGenCount;
      startGenIdx = truncateFromGen;

      const diffSimpleTable = (tbl, prevMap, curMap) => {
        if (!tables.has(tbl)) return [];
        const pMap = prevMap || {};
        const changed = new Set();
        for (const [k, h] of Object.entries(curMap)) {
          if (pMap[k] !== h) changed.add(Number(k));
        }
        if (!changed.size) return [];
        const out = [];
        for (const r of db.prepare(`SELECT idx, data FROM "${tbl}" ORDER BY idx ASC`).all()) {
          const idx = Number(r.idx || 0);
          if (!changed.has(idx)) continue;
          out.push({ idx, data: toNullableBuffer(r.data) });
        }
        return out;
      };

      executorMetadata = diffSimpleTable('executor_metadata', prevRowIndex.executor_metadata, rowIndex.executor_metadata);
      parentReferences = diffSimpleTable('parent_references', prevRowIndex.parent_references, rowIndex.parent_references);
      battleModeInfos = diffSimpleTable('battle_mode_infos', prevRowIndex.battle_mode_infos, rowIndex.battle_mode_infos);
      truncateFromExec = typeof prevRowIndex.nextExecIdx === 'number' ? prevRowIndex.nextExecIdx : prevExecCount;
      truncateFromParent = typeof prevRowIndex.nextParentIdx === 'number' ? prevRowIndex.nextParentIdx : prevParentCount;
      truncateFromBattle = typeof prevRowIndex.nextBattleIdx === 'number' ? prevRowIndex.nextBattleIdx : prevBattleCount;
      startExecIdx = truncateFromExec;
      startParentIdx = truncateFromParent;
      startBattleIdx = truncateFromBattle;
    } else {
      startStepIdx = Math.max(0, fromStep - 2);
      if (startStepOverride >= 0 && startStepOverride < startStepIdx) {
        startStepIdx = startStepOverride;
      }
      truncateFromStep = startStepIdx;

      startGenIdx = tables.has('gen_metadata')
        ? (prevGenCount > 0 ? Math.max(0, prevGenCount - 2) : findMinGenIdxForStep(db, startStepIdx, digest.genCount))
        : 0;
      startExecIdx = tables.has('executor_metadata')
        ? (prevExecCount > 0 ? Math.max(0, prevExecCount - 1) : Math.max(0, digest.execCount - 3))
        : 0;
      startParentIdx = tables.has('parent_references')
        ? (prevParentCount > 0 ? Math.max(0, prevParentCount - 1) : 0)
        : 0;
      startBattleIdx = tables.has('battle_mode_infos')
        ? (prevBattleCount > 0 ? Math.max(0, prevBattleCount - 1) : 0)
        : 0;
      truncateFromGen = startGenIdx;
      truncateFromExec = startExecIdx;
      truncateFromParent = startParentIdx;
      truncateFromBattle = startBattleIdx;

      for (const r of db.prepare(
        'SELECT idx, step_type, status, has_subtrajectory, step_format, metadata, error_details, permissions, task_details, render_info, step_payload FROM steps WHERE idx >= ? ORDER BY idx ASC'
      ).all(startStepIdx)) {
        steps.push({
          idx: Number(r.idx || 0),
          step_type: Number(r.step_type || 0),
          status: Number(r.status || 0),
          has_subtrajectory: r.has_subtrajectory ? 1 : 0,
          step_format: Number(r.step_format || 0),
          metadata: toNullableBuffer(r.metadata),
          error_details: toNullableBuffer(r.error_details),
          permissions: toNullableBuffer(r.permissions),
          task_details: toNullableBuffer(r.task_details),
          render_info: toNullableBuffer(r.render_info),
          step_payload: toNullableBuffer(r.step_payload)
        });
      }

      if (tables.has('gen_metadata')) {
        for (const r of db.prepare('SELECT idx, size, data FROM gen_metadata WHERE idx >= ? ORDER BY idx ASC').all(startGenIdx)) {
          genMetadata.push({
            idx: Number(r.idx || 0),
            size: Number(r.size || 0),
            data: toNullableBuffer(r.data)
          });
        }
      }

      const readSimpleIdx = (tbl, sIdx) => {
        if (!tables.has(tbl)) return [];
        return db.prepare(`SELECT idx, data FROM "${tbl}" WHERE idx >= ? ORDER BY idx ASC`).all(sIdx).map(r => ({
          idx: Number(r.idx || 0),
          data: toNullableBuffer(r.data)
        }));
      };
      executorMetadata = readSimpleIdx('executor_metadata', startExecIdx);
      parentReferences = readSimpleIdx('parent_references', startParentIdx);
      battleModeInfos = readSimpleIdx('battle_mode_infos', startBattleIdx);
    }

    const expectedPrefixHash = computeStepsPrefixHashFromDb(db, startStepIdx);

    const encoded = encodeConversationDeltaPacketV2({
      fromStep,
      startStepIdx,
      truncateFromStep,
      startGenIdx,
      truncateFromGen,
      startExecIdx,
      truncateFromExec,
      startParentIdx,
      truncateFromParent,
      startBattleIdx,
      truncateFromBattle,
      toStep: digest.stepCount,
      expectedPrefixHash,
      toHash: digest.contentHash,
      genCount: digest.genCount,
      execCount: digest.execCount,
      parentCount: digest.parentCount,
      battleCount: digest.battleCount,
      trajectory_meta: trajectoryMeta
    }, steps, genMetadata, executorMetadata, parentReferences, battleModeInfos);

    return {
      gzippedBytes: encoded.gzippedBytes,
      rawJsonSize: encoded.rawBinary.length,
      formatVersion: 2,
      fromStep,
      startStepIdx,
      toStep: digest.stepCount,
      toHash: digest.contentHash,
      genCount: digest.genCount,
      execCount: digest.execCount,
      parentCount: digest.parentCount,
      battleCount: digest.battleCount,
      stepRowsCount: steps.length,
      exactDiff: useExactDiff,
      rowIndex
    };
  } catch {
    return null;
  } finally {
    if (db) { try { db.close(); } catch {} }
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

/**
 * Applies one or more gzipped agydelta-v1 packets onto a base conversation .db byte buffer.
 * Verifies prefix hash before writing and optional expectedFinalHash after applying;
 * returns null on any mismatch so the caller can seamlessly fall back to full base download.
 */
function applyConversationDeltas(baseDbBytes, deltaBytesList, tempRoot, opts = {}) {
  if (!baseDbBytes || !baseDbBytes.length || !Array.isArray(deltaBytesList) || !deltaBytesList.length) {
    return null;
  }
  const sqlite = tryLoadSqlite();
  if (!sqlite || !sqlite.DatabaseSync) return null;

  const verifyPrefix = opts.verifyPrefix !== false;
  const truncateTails = Boolean(opts.truncateTails);
  const expectedFinalHash = opts.expectedFinalHash || '';

  const workDir = path.join(tempRoot, 'dapp-' + crypto.randomBytes(6).toString('hex'));
  fs.mkdirSync(workDir, { recursive: true });
  let db = null;
  try {
    const outPath = path.join(workDir, 'conv.db');
    fs.writeFileSync(outPath, baseDbBytes);
    db = new sqlite.DatabaseSync(outPath);
    const tables = getTableSet(db);
    if (!tables.has('steps')) return null;

    let localMetaBlob = null;
    if (tables.has('trajectory_metadata_blob')) {
      const mb = db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'").get();
      if (mb && mb.data) localMetaBlob = mb.data;
    }

    const upsertMeta = tables.has('trajectory_meta')
      ? db.prepare('INSERT OR REPLACE INTO trajectory_meta (trajectory_id, cascade_id, trajectory_type, source) VALUES (?, ?, ?, ?)')
      : null;
    const upsertStep = db.prepare(
      'INSERT OR REPLACE INTO steps (idx, step_type, status, has_subtrajectory, metadata, error_details, permissions, task_details, render_info, step_payload, step_format) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    );
    const upsertGen = tables.has('gen_metadata')
      ? db.prepare('INSERT OR REPLACE INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)')
      : null;
    const simpleUpserts = {};
    for (const tbl of ['executor_metadata', 'parent_references', 'battle_mode_infos']) {
      if (tables.has(tbl)) {
        simpleUpserts[tbl] = db.prepare(`INSERT OR REPLACE INTO "${tbl}" (idx, data) VALUES (?, ?)`);
      }
    }

    for (let dIdx = 0; dIdx < deltaBytesList.length; dIdx++) {
      const delta = decodeConversationDeltaPacket(deltaBytesList[dIdx]);
      if (!delta || (delta.v !== 1 && delta.v !== 2)) return null;

      if (verifyPrefix && delta.expectedPrefixHash) {
        const actualPrefix = computeStepsPrefixHashFromDb(db, delta.startStepIdx || 0);
        if (actualPrefix !== delta.expectedPrefixHash) {
          return null;
        }
      }

      db.exec('BEGIN');
      try {
        // When reconstructing remote state from a locally diverged DB, drop local tail rows first
        if (truncateTails && dIdx === 0) {
          const truncStep = typeof delta.truncateFromStep === 'number' ? delta.truncateFromStep : Number(delta.startStepIdx || 0);
          db.prepare('DELETE FROM steps WHERE idx >= ?').run(Math.max(0, truncStep));
          const truncGen = typeof delta.truncateFromGen === 'number' ? delta.truncateFromGen : delta.startGenIdx;
          if (tables.has('gen_metadata') && typeof truncGen === 'number') {
            db.prepare('DELETE FROM gen_metadata WHERE idx >= ?').run(Math.max(0, truncGen));
          }
          const truncExec = typeof delta.truncateFromExec === 'number' ? delta.truncateFromExec : delta.startExecIdx;
          if (tables.has('executor_metadata') && typeof truncExec === 'number') {
            db.prepare('DELETE FROM executor_metadata WHERE idx >= ?').run(Math.max(0, truncExec));
          }
          const truncParent = typeof delta.truncateFromParent === 'number' ? delta.truncateFromParent : delta.startParentIdx;
          if (tables.has('parent_references') && typeof truncParent === 'number') {
            db.prepare('DELETE FROM parent_references WHERE idx >= ?').run(Math.max(0, truncParent));
          }
          const truncBattle = typeof delta.truncateFromBattle === 'number' ? delta.truncateFromBattle : delta.startBattleIdx;
          if (tables.has('battle_mode_infos') && typeof truncBattle === 'number') {
            db.prepare('DELETE FROM battle_mode_infos WHERE idx >= ?').run(Math.max(0, truncBattle));
          }
        }

        if (upsertMeta && Array.isArray(delta.trajectory_meta)) {
          for (const tm of delta.trajectory_meta) {
            upsertMeta.run(tm.trajectory_id || '', tm.cascade_id || '', Number(tm.trajectory_type || 0), Number(tm.source || 0));
          }
        }

        if (Array.isArray(delta.steps)) {
          for (const s of delta.steps) {
            upsertStep.run(
              Number(s.idx || 0),
              Number(s.step_type || 0),
              Number(s.status || 0),
              s.has_subtrajectory ? 1 : 0,
              s.metadata,
              s.error_details,
              s.permissions,
              s.task_details,
              s.render_info,
              s.step_payload,
              Number(s.step_format || 0)
            );
          }
        }

        if (upsertGen && Array.isArray(delta.gen_metadata)) {
          for (const g of delta.gen_metadata) {
            const buf = g.data;
            const sz = (g.size !== null && g.size !== undefined) ? Number(g.size) : 0;
            upsertGen.run(Number(g.idx || 0), buf, sz);
          }
        }

        for (const tbl of ['executor_metadata', 'parent_references', 'battle_mode_infos']) {
          const stmt = simpleUpserts[tbl];
          const arr = delta[tbl];
          if (stmt && Array.isArray(arr)) {
            for (const row of arr) {
              stmt.run(Number(row.idx || 0), row.data);
            }
          }
        }

        db.exec('COMMIT');
      } catch (e) {
        try { db.exec('ROLLBACK'); } catch {}
        throw e;
      }
    }

    if (localMetaBlob && tables.has('trajectory_metadata_blob')) {
      db.prepare("INSERT OR REPLACE INTO trajectory_metadata_blob (id, data) VALUES ('main', ?)").run(localMetaBlob);
    }

    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    const finalDigest = computeConversationDigestFromDb(db);
    const finalRowIndex = finalDigest ? computeConversationRowIndexFromDb(db) : null;
    db.close();
    db = null;

    if (!finalDigest) return null;
    if (expectedFinalHash && finalDigest.contentHash !== expectedFinalHash) {
      return null;
    }

    return {
      dbBytes: fs.readFileSync(outPath),
      digest: finalDigest,
      rowIndex: finalRowIndex
    };
  } catch {
    return null;
  } finally {
    if (db) { try { db.close(); } catch {} }
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

/**
 * Computes semantic contentHash + stepCount from standalone conversation .db bytes.
 * Returns null if the bytes are not a valid Antigravity trajectory SQLite database.
 */
function computeConversationDigest(dbBytes, tempRoot) {
  if (!dbBytes || !dbBytes.length) return null;
  const sqlite = tryLoadSqlite();
  if (!sqlite || !sqlite.DatabaseSync) return null;

  const workDir = path.join(tempRoot, 'dig-' + crypto.randomBytes(6).toString('hex'));
  fs.mkdirSync(workDir, { recursive: true });
  let db = null;
  try {
    const tmpDb = path.join(workDir, 'conv.db');
    fs.writeFileSync(tmpDb, dbBytes);
    db = new sqlite.DatabaseSync(tmpDb, { readOnly: true });
    return computeConversationDigestFromDb(db);
  } catch {
    return null;
  } finally {
    if (db) { try { db.close(); } catch {} }
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

// ---- True Message/Step-Level Conversation .db Merger ----

function hashStepRow(r) {
  const h = crypto.createHash('sha256');
  feedStr(h, Number(r.step_type || 0));
  feedStr(h, Number(r.status || 0));
  feedStr(h, r.has_subtrajectory ? 1 : 0);
  feedStr(h, Number(r.step_format || 0));
  feedBlob(h, r.metadata);
  feedBlob(h, r.error_details);
  feedBlob(h, r.permissions);
  feedBlob(h, r.task_details);
  feedBlob(h, r.render_info);
  feedBlob(h, r.step_payload);
  return h.digest('hex');
}

function readStepSignatures(db) {
  const sigs = [];
  for (const r of db.prepare(
    'SELECT idx, step_type, status, has_subtrajectory, step_format, metadata, error_details, permissions, task_details, render_info, step_payload FROM steps ORDER BY idx ASC'
  ).all()) {
    const metaInfo = extractStepMetaInfo(r.metadata);
    const payloadLen = r.step_payload ? r.step_payload.length : 0;
    sigs.push({
      idx: Number(r.idx || 0),
      stepType: Number(r.step_type || 0),
      status: Number(r.status || 0),
      payloadLen,
      timestampMs: metaInfo.timestampMs,
      stepUuid: metaInfo.stepUuid,
      rowHash: hashStepRow(r)
    });
  }
  return sigs;
}

function isBetterStepVersion(candidate, current) {
  // Prefer completed step (status === 3) over running/pending; then larger payload
  if (candidate.status === 3 && current.status !== 3) return true;
  if (current.status === 3 && candidate.status !== 3) return false;
  return candidate.payloadLen > current.payloadLen;
}

function appendSimpleIdxTable(outDb, secondDb, tableName, outTables, secondTables) {
  if (!outTables.has(tableName) || !secondTables.has(tableName)) return;
  const maxRow = outDb.prepare(`SELECT COALESCE(MAX(idx), -1) AS m FROM "${tableName}"`).get();
  let nextIdx = Number(maxRow ? maxRow.m : -1);
  const existingHashes = new Set();
  for (const er of outDb.prepare(`SELECT data FROM "${tableName}"`).all()) {
    existingHashes.add(er.data ? sha256Hex(Buffer.from(er.data)) : '');
  }
  const insert = outDb.prepare(`INSERT OR REPLACE INTO "${tableName}" (idx, data) VALUES (?, ?)`);
  for (const sr of secondDb.prepare(`SELECT idx, data FROM "${tableName}" ORDER BY idx ASC`).all()) {
    const h = sr.data ? sha256Hex(Buffer.from(sr.data)) : '';
    if (existingHashes.has(h)) continue;
    nextIdx++;
    insert.run(nextIdx, sr.data);
    existingHashes.add(h);
  }
}

function hasStepIdxGap(dbBytes, tempRoot) {
  if (!dbBytes || !dbBytes.length) return false;
  const sqlite = tryLoadSqlite();
  if (!sqlite || !sqlite.DatabaseSync) return false;
  const workDir = path.join(tempRoot, 'gap-' + crypto.randomBytes(6).toString('hex'));
  fs.mkdirSync(workDir, { recursive: true });
  let db = null;
  try {
    const tmpDb = path.join(workDir, 'conv.db');
    fs.writeFileSync(tmpDb, dbBytes);
    db = new sqlite.DatabaseSync(tmpDb, { readOnly: true });
    if (!getTableSet(db).has('steps')) return false;
    const r = db.prepare('SELECT COUNT(*) AS c, COALESCE(MAX(idx), -1) AS m FROM steps').get();
    return Number(r.c || 0) < Number(r.m ?? -1) + 1;
  } catch {
    return false;
  } finally {
    if (db) { try { db.close(); } catch {} }
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

function hasMissingStepIdxGap(sigs) {
  for (let i = 0; i < sigs.length; i++) {
    if (sigs[i].idx !== i) return true;
  }
  return false;
}

function isTailContainedIn(subSigs, subStart, supSigs, supStart) {
  const subRemaining = subSigs.length - subStart;
  const supRemaining = supSigs.length - supStart;
  if (subRemaining <= 0 || subRemaining > supRemaining) return false;
  let j = supStart;
  for (let i = subStart; i < subSigs.length; i++) {
    const sub = subSigs[i];
    let found = false;
    while (j < supSigs.length) {
      const sup = supSigs[j++];
      if (sub.rowHash === sup.rowHash) {
        found = true;
        break;
      }
      const sameLogical = sub.stepType === sup.stepType && (
        (sub.stepUuid && sub.stepUuid === sup.stepUuid) ||
        (sub.timestampMs > 0 && sub.timestampMs === sup.timestampMs)
      );
      if (sameLogical && !isBetterStepVersion(sub, sup)) {
        found = true;
        break;
      }
    }
    if (!found) return false;
  }
  return true;
}

function readAuxRowSignatureMap(db, tables) {
  const map = new Map();
  if (tables.has('trajectory_meta')) {
    for (const r of db.prepare('SELECT trajectory_id, cascade_id, trajectory_type, source FROM trajectory_meta ORDER BY trajectory_id ASC').all()) {
      const h = crypto.createHash('sha256');
      feedStr(h, r.trajectory_id);
      feedStr(h, r.cascade_id);
      feedStr(h, Number(r.trajectory_type || 0));
      feedStr(h, Number(r.source || 0));
      map.set(`tm:${String(r.trajectory_id || '')}`, h.digest('hex'));
    }
  }
  if (tables.has('gen_metadata')) {
    for (const r of db.prepare('SELECT idx, size, data FROM gen_metadata ORDER BY idx ASC').all()) {
      const sz = (r.size !== null && r.size !== undefined) ? Number(r.size) : 0;
      const h = crypto.createHash('sha256');
      feedStr(h, sz);
      feedBlob(h, r.data);
      map.set(`gen:${Number(r.idx || 0)}`, h.digest('hex'));
    }
  }
  for (const tbl of ['executor_metadata', 'parent_references', 'battle_mode_infos']) {
    if (!tables.has(tbl)) continue;
    for (const r of db.prepare(`SELECT idx, data FROM "${tbl}" ORDER BY idx ASC`).all()) {
      map.set(`${tbl}:${Number(r.idx || 0)}`, r.data ? sha256Hex(Buffer.from(r.data)) : 'NULL');
    }
  }
  return map;
}

function isAuxMapSuperset(supMap, subMap) {
  for (const [k, v] of subMap.entries()) {
    if (supMap.get(k) !== v) return false;
  }
  return supMap.size > subMap.size;
}

/**
 * Smart message-level merger for Antigravity conversation .db files.
 * - Identical semantic content -> 'unchanged' (no writes, no push!)
 * - Remote strictly ahead -> 'fast_forward_remote' (adds remote's new messages, no push!)
 * - Local strictly ahead -> 'local_ahead' (keeps local untouched, pushes to remote!)
 * - Both added new messages -> 'merged' (combines BOTH devices' messages chronologically,
 *   remaps gen_metadata step indices, writes locally AND pushes merged chat to remote!)
 * Returns null if either file is not a standard trajectory .db (caller falls back to conflict policy).
 */
function mergeConversationDb(localDbBytes, remoteDbBytes, tempRoot) {
  if (!localDbBytes || !localDbBytes.length || !remoteDbBytes || !remoteDbBytes.length) return null;
  const sqlite = tryLoadSqlite();
  if (!sqlite || !sqlite.DatabaseSync) return null;

  const workDir = path.join(tempRoot, 'merge-' + crypto.randomBytes(6).toString('hex'));
  fs.mkdirSync(workDir, { recursive: true });
  let localDb = null;
  let remoteDb = null;
  let outDb = null;

  try {
    const localPath = path.join(workDir, 'local.db');
    const remotePath = path.join(workDir, 'remote.db');
    const outPath = path.join(workDir, 'merged.db');
    fs.writeFileSync(localPath, localDbBytes);
    fs.writeFileSync(remotePath, remoteDbBytes);

    localDb = new sqlite.DatabaseSync(localPath, { readOnly: true });
    remoteDb = new sqlite.DatabaseSync(remotePath, { readOnly: true });

    const localTables = getTableSet(localDb);
    const remoteTables = getTableSet(remoteDb);
    if (!localTables.has('steps') || !remoteTables.has('steps')) return null;

    const localDigest = computeConversationDigestFromDb(localDb);
    const remoteDigest = computeConversationDigestFromDb(remoteDb);
    if (!localDigest || !remoteDigest) return null;

    if (localDigest.contentHash === remoteDigest.contentHash) {
      return {
        status: 'unchanged',
        mergedBytes: null,
        contentHash: localDigest.contentHash,
        localSteps: localDigest.stepCount,
        remoteSteps: remoteDigest.stepCount,
        mergedSteps: localDigest.stepCount,
        commonPrefix: localDigest.stepCount,
        addedFromLocal: 0,
        addedFromRemote: 0
      };
    }

    const localSigs = readStepSignatures(localDb);
    const remoteSigs = readStepSignatures(remoteDb);
    const L = localSigs.length;
    const R = remoteSigs.length;

    let P = 0;
    const remoteBetterPrefixIdxs = [];
    const localBetterPrefixIdxs = [];
    while (P < L && P < R) {
      const ls = localSigs[P];
      const rs = remoteSigs[P];
      if (ls.rowHash === rs.rowHash) {
        P++;
        continue;
      }
      const sameLogical = ls.stepType === rs.stepType && (
        (ls.stepUuid && ls.stepUuid === rs.stepUuid) ||
        (ls.timestampMs > 0 && ls.timestampMs === rs.timestampMs)
      );
      if (sameLogical) {
        if (isBetterStepVersion(rs, ls)) remoteBetterPrefixIdxs.push(P);
        else localBetterPrefixIdxs.push(P);
        P++;
        continue;
      }
      break;
    }

    // When steps[0..L-1] are 100% identical (L === R === P) and only auxiliary tables
    // (gen_metadata / executor_metadata / parent_references / battle_mode_infos) changed,
    // detect clean remote-superset or local-superset instead of falsely claiming divergence.
    if (P === L && L === R && localBetterPrefixIdxs.length === 0 && remoteBetterPrefixIdxs.length === 0) {
      const localAux = readAuxRowSignatureMap(localDb, localTables);
      const remoteAux = readAuxRowSignatureMap(remoteDb, remoteTables);
      const remoteIsSuper = isAuxMapSuperset(remoteAux, localAux);
      const localIsSuper = isAuxMapSuperset(localAux, remoteAux);
      if (remoteIsSuper && !localIsSuper) {
        let localMetaBlob = null;
        if (localTables.has('trajectory_metadata_blob')) {
          const mb = localDb.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'").get();
          if (mb && mb.data) localMetaBlob = mb.data;
        }
        fs.copyFileSync(remotePath, outPath);
        outDb = new sqlite.DatabaseSync(outPath);
        if (localMetaBlob && remoteTables.has('trajectory_metadata_blob')) {
          outDb.prepare("INSERT OR REPLACE INTO trajectory_metadata_blob (id, data) VALUES ('main', ?)").run(localMetaBlob);
        }
        outDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
        const finalDigest = computeConversationDigestFromDb(outDb);
        outDb.close();
        outDb = null;
        return {
          status: 'fast_forward_remote',
          mergedBytes: fs.readFileSync(outPath),
          contentHash: finalDigest ? finalDigest.contentHash : remoteDigest.contentHash,
          localSteps: L,
          remoteSteps: R,
          mergedSteps: R,
          commonPrefix: P,
          addedFromLocal: 0,
          addedFromRemote: 0
        };
      }
      if (localIsSuper && !remoteIsSuper) {
        return {
          status: 'local_ahead',
          mergedBytes: null,
          contentHash: localDigest.contentHash,
          localSteps: L,
          remoteSteps: R,
          mergedSteps: L,
          commonPrefix: P,
          addedFromLocal: 0,
          addedFromRemote: 0
        };
      }
    }

    // Tail containment check: if one side already merged both devices' concurrent edits
    // (e.g. remote = [0..P-1] + other_tail + local_tail), recognize that remote already
    // contains all local steps and fast-forward cleanly instead of merging a second time!
    // Skip when the shorter side has an explicit interior step-idx deletion gap.
    if (P < L && P < R && localBetterPrefixIdxs.length === 0 && remoteBetterPrefixIdxs.length === 0) {
      if (L < R && !hasMissingStepIdxGap(localSigs) && isTailContainedIn(localSigs, P, remoteSigs, P)) {
        let localMetaBlob = null;
        if (localTables.has('trajectory_metadata_blob')) {
          const mb = localDb.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'").get();
          if (mb && mb.data) localMetaBlob = mb.data;
        }
        fs.copyFileSync(remotePath, outPath);
        outDb = new sqlite.DatabaseSync(outPath);
        if (localMetaBlob && remoteTables.has('trajectory_metadata_blob')) {
          outDb.prepare("INSERT OR REPLACE INTO trajectory_metadata_blob (id, data) VALUES ('main', ?)").run(localMetaBlob);
        }
        outDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
        const finalDigest = computeConversationDigestFromDb(outDb);
        outDb.close();
        outDb = null;
        return {
          status: 'fast_forward_remote',
          mergedBytes: fs.readFileSync(outPath),
          contentHash: finalDigest ? finalDigest.contentHash : remoteDigest.contentHash,
          localSteps: L,
          remoteSteps: R,
          mergedSteps: R,
          commonPrefix: L,
          addedFromLocal: 0,
          addedFromRemote: R - L
        };
      }
      if (L > R && !hasMissingStepIdxGap(remoteSigs) && isTailContainedIn(remoteSigs, P, localSigs, P)) {
        return {
          status: 'local_ahead',
          mergedBytes: null,
          contentHash: localDigest.contentHash,
          localSteps: L,
          remoteSteps: R,
          mergedSteps: L,
          commonPrefix: R,
          addedFromLocal: L - R,
          addedFromRemote: 0
        };
      }
    }

    // Pure fast-forward from remote (remote has all local messages + new messages!)
    if (P === L && localBetterPrefixIdxs.length === 0 && (R > L || remoteBetterPrefixIdxs.length > 0)) {
      // Preserve local trajectory_metadata_blob (device-local workspace paths) if present
      let localMetaBlob = null;
      if (localTables.has('trajectory_metadata_blob')) {
        const mb = localDb.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'").get();
        if (mb && mb.data) localMetaBlob = mb.data;
      }
      fs.copyFileSync(remotePath, outPath);
      outDb = new sqlite.DatabaseSync(outPath);
      if (localMetaBlob && remoteTables.has('trajectory_metadata_blob')) {
        outDb.prepare("INSERT OR REPLACE INTO trajectory_metadata_blob (id, data) VALUES ('main', ?)").run(localMetaBlob);
      }
      outDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      const finalDigest = computeConversationDigestFromDb(outDb);
      outDb.close();
      outDb = null;
      return {
        status: 'fast_forward_remote',
        mergedBytes: fs.readFileSync(outPath),
        contentHash: finalDigest ? finalDigest.contentHash : remoteDigest.contentHash,
        localSteps: L,
        remoteSteps: R,
        mergedSteps: R,
        commonPrefix: P,
        addedFromLocal: 0,
        addedFromRemote: R - L
      };
    }

    // Pure local ahead (local already has all remote messages + new local messages!)
    if (P === R && remoteBetterPrefixIdxs.length === 0 && (L > R || localBetterPrefixIdxs.length > 0)) {
      return {
        status: 'local_ahead',
        mergedBytes: null,
        contentHash: localDigest.contentHash,
        localSteps: L,
        remoteSteps: R,
        mergedSteps: L,
        commonPrefix: P,
        addedFromLocal: L - R,
        addedFromRemote: 0
      };
    }

    // True concurrent divergence (both devices added messages to the same chat!)
    // Deterministic chronological ordering so PC and Android converge to the EXACT same result
    let localFirst = false;
    if (P < L && P < R) {
      const tL = localSigs[P].timestampMs;
      const tR = remoteSigs[P].timestampMs;
      if (tL > 0 && tR > 0 && tL !== tR) {
        localFirst = tL < tR;
      } else {
        localFirst = localSigs[P].rowHash < remoteSigs[P].rowHash;
      }
    } else {
      localFirst = L >= R;
    }

    const firstPath = localFirst ? localPath : remotePath;
    const firstDb = localFirst ? localDb : remoteDb;
    const secondDb = localFirst ? remoteDb : localDb;
    const firstTables = localFirst ? localTables : remoteTables;
    const secondTables = localFirst ? remoteTables : localTables;
    const firstLen = localFirst ? L : R;
    const secondLen = localFirst ? R : L;
    const secondBetterIdxs = localFirst ? remoteBetterPrefixIdxs : localBetterPrefixIdxs;
    const shiftOffset = firstLen - P;

    // Preserve local trajectory_metadata_blob (keeps local device's workspace paths intact)
    let localMetaBlob = null;
    if (localTables.has('trajectory_metadata_blob')) {
      const mb = localDb.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'").get();
      if (mb && mb.data) localMetaBlob = mb.data;
    }

    fs.copyFileSync(firstPath, outPath);
    outDb = new sqlite.DatabaseSync(outPath);

    const selectStep = secondDb.prepare(
      'SELECT idx, step_type, status, has_subtrajectory, metadata, error_details, permissions, task_details, render_info, step_payload, step_format FROM steps WHERE idx = ?'
    );
    const upsertStep = outDb.prepare(
      'INSERT OR REPLACE INTO steps (idx, step_type, status, has_subtrajectory, metadata, error_details, permissions, task_details, render_info, step_payload, step_format) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    );

    outDb.exec('BEGIN');
    try {
      // 1. Apply any completed boundary steps from secondDb in the shared prefix
      for (const bIdx of secondBetterIdxs) {
        const sr = selectStep.get(bIdx);
        if (sr) {
          upsertStep.run(
            sr.idx, sr.step_type, sr.status, sr.has_subtrajectory,
            sr.metadata, sr.error_details, sr.permissions, sr.task_details,
            sr.render_info, sr.step_payload, sr.step_format
          );
        }
      }

      // 2. Append all divergent tail steps from secondDb at idx + shiftOffset
      for (const sr of secondDb.prepare(
        'SELECT idx, step_type, status, has_subtrajectory, metadata, error_details, permissions, task_details, render_info, step_payload, step_format FROM steps WHERE idx >= ? ORDER BY idx ASC'
      ).all(P)) {
        upsertStep.run(
          Number(sr.idx) + shiftOffset,
          sr.step_type, sr.status, sr.has_subtrajectory,
          sr.metadata, sr.error_details, sr.permissions, sr.task_details,
          sr.render_info, sr.step_payload, sr.step_format
        );
      }

      // 3. Remap & append gen_metadata rows belonging to secondDb's tail
      if (firstTables.has('gen_metadata') && secondTables.has('gen_metadata')) {
        const maxGenRow = outDb.prepare('SELECT COALESCE(MAX(idx), -1) AS m FROM gen_metadata').get();
        let nextGenIdx = Number(maxGenRow ? maxGenRow.m : -1);
        const firstGenCount = Number(firstDb.prepare('SELECT COUNT(*) AS c FROM gen_metadata').get().c || 0);
        const insGen = outDb.prepare('INSERT OR REPLACE INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)');

        for (const gr of secondDb.prepare('SELECT idx, data, size FROM gen_metadata ORDER BY idx ASC').all()) {
          const shifted = shiftGenMetadataStepIndices(gr.data, P, shiftOffset);
          if (shifted.touchesTail || Number(gr.idx) >= firstGenCount) {
            nextGenIdx++;
            insGen.run(nextGenIdx, shifted.data, shifted.data.length);
          }
        }
      }

      // 4. Append new metadata rows from auxiliary tables
      appendSimpleIdxTable(outDb, secondDb, 'executor_metadata', firstTables, secondTables);
      appendSimpleIdxTable(outDb, secondDb, 'parent_references', firstTables, secondTables);
      appendSimpleIdxTable(outDb, secondDb, 'battle_mode_infos', firstTables, secondTables);

      // 5. Preserve local workspace metadata blob
      if (localMetaBlob && firstTables.has('trajectory_metadata_blob')) {
        outDb.prepare("INSERT OR REPLACE INTO trajectory_metadata_blob (id, data) VALUES ('main', ?)").run(localMetaBlob);
      }

      outDb.exec('COMMIT');
    } catch (e) {
      try { outDb.exec('ROLLBACK'); } catch {}
      throw e;
    }

    outDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    const mergedDigest = computeConversationDigestFromDb(outDb);
    outDb.close();
    outDb = null;

    const mergedSteps = P + (L - P) + (R - P);
    return {
      status: 'merged',
      mergedBytes: fs.readFileSync(outPath),
      contentHash: mergedDigest ? mergedDigest.contentHash : '',
      localSteps: L,
      remoteSteps: R,
      mergedSteps: mergedDigest ? mergedDigest.stepCount : mergedSteps,
      commonPrefix: P,
      addedFromLocal: Math.max(0, L - P),
      addedFromRemote: Math.max(0, R - P)
    };
  } catch {
    return null;
  } finally {
    if (outDb) { try { outDb.close(); } catch {} }
    if (localDb) { try { localDb.close(); } catch {} }
    if (remoteDb) { try { remoteDb.close(); } catch {} }
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

/**
 * Remaps packed step indices in gen_metadata.data protobuf field 2 according to `idxMap`
 * (oldIdx -> newIdx). Indices < commonPrefix are kept as-is; indices >= commonPrefix are
 * remapped if present in `idxMap` or dropped if unselected.
 */
function remapGenMetadataStepIndices(dataBuf, commonPrefix, idxMap) {
  if (!dataBuf || !dataBuf.length) {
    return { touchesTail: false, keptTailCount: 0, data: dataBuf ? Buffer.from(dataBuf) : Buffer.alloc(0) };
  }
  const buf = Buffer.isBuffer(dataBuf) ? dataBuf : Buffer.from(dataBuf);
  const chunks = [];
  let touchesTail = false;
  let keptTailCount = 0;
  let i = 0;

  while (i < buf.length) {
    const fieldStart = i;
    const tagRes = readVarint(buf, i);
    if (!tagRes) return { touchesTail: false, keptTailCount: 0, data: buf };
    i = tagRes.next;
    const tag = Number(tagRes.val);
    const fieldNum = tag >>> 3;
    const wireType = tag & 7;

    if (wireType === 0) {
      const v = readVarint(buf, i);
      if (!v) return { touchesTail: false, keptTailCount: 0, data: buf };
      i = v.next;
      chunks.push(buf.subarray(fieldStart, i));
    } else if (wireType === 1) {
      if (i + 8 > buf.length) return { touchesTail: false, keptTailCount: 0, data: buf };
      i += 8;
      chunks.push(buf.subarray(fieldStart, i));
    } else if (wireType === 2) {
      const lenRes = readVarint(buf, i);
      if (!lenRes) return { touchesTail: false, keptTailCount: 0, data: buf };
      const len = Number(lenRes.val);
      i = lenRes.next;
      if (len < 0 || i + len > buf.length) return { touchesTail: false, keptTailCount: 0, data: buf };
      const payload = buf.subarray(i, i + len);
      i += len;

      if (fieldNum === 2) {
        const mappedParts = [];
        let p = 0;
        let parseOk = true;
        while (p < payload.length) {
          const iv = readVarint(payload, p);
          if (!iv) { parseOk = false; break; }
          p = iv.next;
          const idxVal = Number(iv.val);
          if (idxVal >= commonPrefix) {
            touchesTail = true;
            if (idxMap && idxMap.has(idxVal)) {
              keptTailCount++;
              mappedParts.push(encodeVarint(idxMap.get(idxVal)));
            }
          } else {
            mappedParts.push(encodeVarint(idxVal));
          }
        }
        if (parseOk && touchesTail) {
          const newPayload = Buffer.concat(mappedParts);
          chunks.push(encodeVarint(tag));
          chunks.push(encodeVarint(newPayload.length));
          chunks.push(newPayload);
        } else {
          chunks.push(buf.subarray(fieldStart, i));
        }
      } else {
        chunks.push(buf.subarray(fieldStart, i));
      }
    } else if (wireType === 5) {
      if (i + 4 > buf.length) return { touchesTail: false, keptTailCount: 0, data: buf };
      i += 4;
      chunks.push(buf.subarray(fieldStart, i));
    } else {
      return { touchesTail: false, keptTailCount: 0, data: buf };
    }
  }
  return { touchesTail, keptTailCount, data: Buffer.concat(chunks) };
}

function readProtobufFieldBytes(buf, targetFieldNum) {
  if (!buf || !buf.length) return null;
  let i = 0;
  while (i < buf.length) {
    const tagRes = readVarint(buf, i);
    if (!tagRes) break;
    i = tagRes.next;
    const tag = Number(tagRes.val);
    const fn = tag >>> 3;
    const wt = tag & 7;
    if (wt === 0) {
      const v = readVarint(buf, i);
      if (!v) break;
      i = v.next;
    } else if (wt === 1) {
      i += 8;
    } else if (wt === 2) {
      const lenRes = readVarint(buf, i);
      if (!lenRes) break;
      const len = Number(lenRes.val);
      i = lenRes.next;
      if (len < 0 || i + len > buf.length) break;
      const sub = buf.subarray(i, i + len);
      i += len;
      if (fn === targetFieldNum) return sub;
    } else if (wt === 5) {
      i += 4;
    } else {
      break;
    }
  }
  return null;
}

function cleanPreviewSnippet(rawStr, maxLen = 260) {
  if (!rawStr) return '';
  const cleaned = String(rawStr)
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen - 1) + '…' : cleaned;
}

function isMostlyPrintableUtf8(buf) {
  if (!buf || !buf.length) return false;
  const s = buf.toString('utf8');
  let bad = 0;
  const n = Math.min(s.length, 300);
  for (let i = 0; i < n; i++) {
    const c = s.charCodeAt(i);
    if (c === 0xfffd || (c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d)) bad++;
  }
  return n > 0 && bad / n < 0.05;
}

/**
 * Extracts a clean human-readable preview string & role from an Antigravity step_payload blob.
 * Supports real Antigravity protobuf payloads (User f19.2, Assistant f20.1/f20.8/f20.7.2)
 * as well as plain UTF-8 payloads.
 */
function extractStepDisplayInfo(stepType, payloadBuf) {
  const buf = payloadBuf ? (Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf)) : Buffer.alloc(0);
  const isUser = stepType === 14 || stepType === 101;
  const isAssistant = stepType === 15;

  if (isUser) {
    const f19 = readProtobufFieldBytes(buf, 19);
    const f19_2 = f19 ? readProtobufFieldBytes(f19, 2) : null;
    if (f19_2 && f19_2.length) {
      return { role: 'user', hasVisibleText: true, text: cleanPreviewSnippet(f19_2.toString('utf8')) };
    }
    if (isMostlyPrintableUtf8(buf)) {
      return { role: 'user', hasVisibleText: true, text: cleanPreviewSnippet(buf.toString('utf8')) };
    }
    return { role: 'user', hasVisibleText: true, text: '(User message)' };
  }

  if (isAssistant) {
    const f20 = readProtobufFieldBytes(buf, 20);
    if (f20 && f20.length) {
      const f20_1 = readProtobufFieldBytes(f20, 1) || readProtobufFieldBytes(f20, 8);
      if (f20_1 && f20_1.length && isMostlyPrintableUtf8(f20_1)) {
        return { role: 'assistant', hasVisibleText: true, text: cleanPreviewSnippet(f20_1.toString('utf8')) };
      }
      const f20_7 = readProtobufFieldBytes(f20, 7);
      const toolName = f20_7 ? readProtobufFieldBytes(f20_7, 2) : null;
      if (toolName && toolName.length && isMostlyPrintableUtf8(toolName)) {
        return { role: 'tool', hasVisibleText: false, text: `Tool: ${cleanPreviewSnippet(toolName.toString('utf8'), 60)}` };
      }
      const f20_3 = readProtobufFieldBytes(f20, 3);
      if (f20_3 && f20_3.length && isMostlyPrintableUtf8(f20_3)) {
        return { role: 'assistant', hasVisibleText: false, text: cleanPreviewSnippet(f20_3.toString('utf8')) };
      }
    }
    if (isMostlyPrintableUtf8(buf)) {
      return { role: 'assistant', hasVisibleText: true, text: cleanPreviewSnippet(buf.toString('utf8')) };
    }
    return { role: 'assistant', hasVisibleText: false, text: '(Assistant step)' };
  }

  if (isMostlyPrintableUtf8(buf)) {
    return { role: 'tool', hasVisibleText: false, text: cleanPreviewSnippet(buf.toString('utf8'), 120) };
  }
  return { role: 'tool', hasVisibleText: false, text: `Tool step (type ${stepType})` };
}

function groupDivergingStepsIntoMessages(db, commonPrefix, side) {
  const rows = db.prepare(
    'SELECT idx, step_type, status, metadata, step_payload FROM steps WHERE idx >= ? ORDER BY idx ASC'
  ).all(Math.max(0, Number(commonPrefix || 0)));

  const messages = [];
  let pendingAssistant = null;
  const flushAssistant = () => {
    if (!pendingAssistant) return;
    if (!pendingAssistant.text) {
      pendingAssistant.text = pendingAssistant.toolNames.length
        ? `Used tools: ${[...new Set(pendingAssistant.toolNames)].slice(0, 4).join(', ')}`
        : `(Assistant response — ${pendingAssistant.stepIdxs.length} step${pendingAssistant.stepIdxs.length === 1 ? '' : 's'})`;
    }
    messages.push({
      id: `${side}-${messages.length}`,
      side,
      role: pendingAssistant.hasVisibleText ? 'assistant' : 'tool',
      timestampMs: pendingAssistant.timestampMs,
      text: pendingAssistant.text,
      stepIdxs: pendingAssistant.stepIdxs,
      stepCount: pendingAssistant.stepIdxs.length
    });
    pendingAssistant = null;
  };

  for (const r of rows) {
    const idx = Number(r.idx || 0);
    const stepType = Number(r.step_type || 0);
    const meta = extractStepMetaInfo(r.metadata);
    const info = extractStepDisplayInfo(stepType, r.step_payload);

    if (info.role === 'user') {
      flushAssistant();
      messages.push({
        id: `${side}-${messages.length}`,
        side,
        role: 'user',
        timestampMs: meta.timestampMs || 0,
        text: info.text || '(User message)',
        stepIdxs: [idx],
        stepCount: 1
      });
    } else {
      if (!pendingAssistant) {
        pendingAssistant = {
          timestampMs: meta.timestampMs || 0,
          text: '',
          hasVisibleText: false,
          toolNames: [],
          stepIdxs: []
        };
      }
      if (!pendingAssistant.timestampMs && meta.timestampMs) {
        pendingAssistant.timestampMs = meta.timestampMs;
      }
      pendingAssistant.stepIdxs.push(idx);
      if (info.hasVisibleText && info.text) {
        pendingAssistant.text = info.text;
        pendingAssistant.hasVisibleText = true;
        flushAssistant();
      } else if (info.role === 'tool' && info.text && info.text.startsWith('Tool: ')) {
        pendingAssistant.toolNames.push(info.text.slice(6));
      } else if (!pendingAssistant.text && info.text) {
        pendingAssistant.text = info.text;
      }
    }
  }
  flushAssistant();
  return messages;
}

/**
 * Inspects a divergent conversation conflict and returns human-readable message blocks
 * from both local and remote devices so the user can choose a whole version or pick exact messages.
 */
function inspectConversationConflict(localDbBytes, remoteDbBytes, commonPrefix, tempRoot) {
  if (!localDbBytes || !remoteDbBytes) return null;
  const sqlite = tryLoadSqlite();
  if (!sqlite || !sqlite.DatabaseSync) return null;

  const workDir = path.join(tempRoot, 'cinsp-' + crypto.randomBytes(6).toString('hex'));
  fs.mkdirSync(workDir, { recursive: true });
  let localDb = null;
  let remoteDb = null;
  try {
    const lp = path.join(workDir, 'local.db');
    const rp = path.join(workDir, 'remote.db');
    fs.writeFileSync(lp, localDbBytes);
    fs.writeFileSync(rp, remoteDbBytes);
    localDb = new sqlite.DatabaseSync(lp, { readOnly: true });
    remoteDb = new sqlite.DatabaseSync(rp, { readOnly: true });
    return {
      commonPrefix: Math.max(0, Number(commonPrefix || 0)),
      localMessages: groupDivergingStepsIntoMessages(localDb, commonPrefix, 'local'),
      remoteMessages: groupDivergingStepsIntoMessages(remoteDb, commonPrefix, 'remote')
    };
  } catch {
    return null;
  } finally {
    if (localDb) { try { localDb.close(); } catch {} }
    if (remoteDb) { try { remoteDb.close(); } catch {} }
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

/**
 * Builds a custom merged conversation .db containing shared prefix [0..commonPrefix-1]
 * plus ONLY the user-selected step indices from local and/or remote, ordered chronologically
 * with cleanly renumbered idx and remapped gen_metadata references.
 */
function buildCustomMergedConversationDb(localDbBytes, remoteDbBytes, commonPrefix, selectedLocalStepIdxs, selectedRemoteStepIdxs, tempRoot) {
  if (!localDbBytes || !remoteDbBytes) return null;
  const sqlite = tryLoadSqlite();
  if (!sqlite || !sqlite.DatabaseSync) return null;

  const P = Math.max(0, Number(commonPrefix || 0));
  const localSel = new Set((selectedLocalStepIdxs || []).map(Number).filter(n => Number.isFinite(n) && n >= P));
  const remoteSel = new Set((selectedRemoteStepIdxs || []).map(Number).filter(n => Number.isFinite(n) && n >= P));

  const workDir = path.join(tempRoot, 'cmerge-' + crypto.randomBytes(6).toString('hex'));
  fs.mkdirSync(workDir, { recursive: true });
  let localDb = null;
  let remoteDb = null;
  let outDb = null;
  try {
    const lp = path.join(workDir, 'local.db');
    const rp = path.join(workDir, 'remote.db');
    const op = path.join(workDir, 'custom.db');
    fs.writeFileSync(lp, localDbBytes);
    fs.writeFileSync(rp, remoteDbBytes);

    localDb = new sqlite.DatabaseSync(lp, { readOnly: true });
    remoteDb = new sqlite.DatabaseSync(rp, { readOnly: true });
    const localTables = getTableSet(localDb);
    const remoteTables = getTableSet(remoteDb);
    if (!localTables.has('steps') || !remoteTables.has('steps')) return null;

    // Collect selected steps grouped into message blocks so intra-turn step order stays intact
    const localBlocks = groupDivergingStepsIntoMessages(localDb, P, 'local')
      .map(b => ({ ...b, keptIdxs: b.stepIdxs.filter(i => localSel.has(i)) }))
      .filter(b => b.keptIdxs.length > 0);
    const remoteBlocks = groupDivergingStepsIntoMessages(remoteDb, P, 'remote')
      .map(b => ({ ...b, keptIdxs: b.stepIdxs.filter(i => remoteSel.has(i)) }))
      .filter(b => b.keptIdxs.length > 0);

    const allBlocks = [
      ...localBlocks.map((b, ord) => ({ ...b, ord, sideOrder: 0 })),
      ...remoteBlocks.map((b, ord) => ({ ...b, ord, sideOrder: 1 }))
    ];
    allBlocks.sort((a, b) => {
      const ta = a.timestampMs || 0;
      const tb = b.timestampMs || 0;
      if (ta > 0 && tb > 0 && ta !== tb) return ta - tb;
      if (a.sideOrder !== b.sideOrder) return a.sideOrder - b.sideOrder;
      return a.ord - b.ord;
    });

    fs.copyFileSync(lp, op);
    outDb = new sqlite.DatabaseSync(op);
    const outTables = getTableSet(outDb);

    const selLocalStep = localDb.prepare(
      'SELECT idx, step_type, status, has_subtrajectory, metadata, error_details, permissions, task_details, render_info, step_payload, step_format FROM steps WHERE idx = ?'
    );
    const selRemoteStep = remoteDb.prepare(
      'SELECT idx, step_type, status, has_subtrajectory, metadata, error_details, permissions, task_details, render_info, step_payload, step_format FROM steps WHERE idx = ?'
    );
    const insStep = outDb.prepare(
      'INSERT OR REPLACE INTO steps (idx, step_type, status, has_subtrajectory, metadata, error_details, permissions, task_details, render_info, step_payload, step_format) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    );

    const localIdxMap = new Map();
    const remoteIdxMap = new Map();
    let nextStepIdx = P;

    outDb.exec('BEGIN');
    try {
      outDb.prepare('DELETE FROM steps WHERE idx >= ?').run(P);
      for (const blk of allBlocks) {
        const isLocal = blk.side === 'local';
        const stmt = isLocal ? selLocalStep : selRemoteStep;
        const map = isLocal ? localIdxMap : remoteIdxMap;
        for (const oldIdx of blk.keptIdxs) {
          const row = stmt.get(oldIdx);
          if (!row) continue;
          const newIdx = nextStepIdx++;
          map.set(oldIdx, newIdx);
          insStep.run(
            newIdx, row.step_type, row.status, row.has_subtrajectory,
            row.metadata, row.error_details, row.permissions, row.task_details,
            row.render_info, row.step_payload, row.step_format
          );
        }
      }

      if (outTables.has('gen_metadata')) {
        const prefixGens = [];
        const tailGens = [];
        if (localTables.has('gen_metadata')) {
          for (const gr of localDb.prepare('SELECT idx, data, size FROM gen_metadata ORDER BY idx ASC').all()) {
            const remapped = remapGenMetadataStepIndices(gr.data, P, localIdxMap);
            if (!remapped.touchesTail) {
              prefixGens.push(Buffer.from(gr.data || []));
            } else if (remapped.keptTailCount > 0) {
              tailGens.push(remapped.data);
            }
          }
        }
        if (remoteTables.has('gen_metadata') && remoteIdxMap.size > 0) {
          for (const gr of remoteDb.prepare('SELECT idx, data, size FROM gen_metadata ORDER BY idx ASC').all()) {
            const remapped = remapGenMetadataStepIndices(gr.data, P, remoteIdxMap);
            if (remapped.touchesTail && remapped.keptTailCount > 0) {
              tailGens.push(remapped.data);
            }
          }
        }
        outDb.exec('DELETE FROM gen_metadata');
        const insGen = outDb.prepare('INSERT OR REPLACE INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)');
        let gIdx = 0;
        for (const buf of [...prefixGens, ...tailGens]) {
          insGen.run(gIdx++, buf, buf.length);
        }
      }

      if (remoteIdxMap.size > 0) {
        appendSimpleIdxTable(outDb, remoteDb, 'executor_metadata', outTables, remoteTables);
        appendSimpleIdxTable(outDb, remoteDb, 'parent_references', outTables, remoteTables);
        appendSimpleIdxTable(outDb, remoteDb, 'battle_mode_infos', outTables, remoteTables);
      }

      outDb.exec('COMMIT');
    } catch (e) {
      try { outDb.exec('ROLLBACK'); } catch {}
      throw e;
    }

    outDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    const digest = computeConversationDigestFromDb(outDb);
    const rowIndex = digest ? computeConversationRowIndexFromDb(outDb) : null;
    outDb.close();
    outDb = null;
    if (!digest) return null;

    return {
      mergedBytes: fs.readFileSync(op),
      contentHash: digest.contentHash,
      mergedSteps: digest.stepCount,
      digest,
      rowIndex,
      selectedLocalCount: localIdxMap.size,
      selectedRemoteCount: remoteIdxMap.size
    };
  } catch {
    return null;
  } finally {
    if (outDb) { try { outDb.close(); } catch {} }
    if (localDb) { try { localDb.close(); } catch {} }
    if (remoteDb) { try { remoteDb.close(); } catch {} }
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

/**
 * Copies remoteDbBytes while preserving localDbBytes' device-specific trajectory_metadata_blob.
 */
function adoptRemoteDbPreservingLocalMeta(localDbBytes, remoteDbBytes, tempRoot) {
  if (!remoteDbBytes || !remoteDbBytes.length) return remoteDbBytes;
  if (!localDbBytes || !localDbBytes.length) return remoteDbBytes;
  const sqlite = tryLoadSqlite();
  if (!sqlite || !sqlite.DatabaseSync) return remoteDbBytes;

  const workDir = path.join(tempRoot, 'adopt-' + crypto.randomBytes(6).toString('hex'));
  fs.mkdirSync(workDir, { recursive: true });
  let localDb = null;
  let outDb = null;
  try {
    const lp = path.join(workDir, 'local.db');
    const op = path.join(workDir, 'out.db');
    fs.writeFileSync(lp, localDbBytes);
    fs.writeFileSync(op, remoteDbBytes);
    localDb = new sqlite.DatabaseSync(lp, { readOnly: true });
    const lTables = getTableSet(localDb);
    let localMetaBlob = null;
    if (lTables.has('trajectory_metadata_blob')) {
      const mb = localDb.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'").get();
      if (mb && mb.data) localMetaBlob = mb.data;
    }
    localDb.close();
    localDb = null;
    if (!localMetaBlob) return remoteDbBytes;

    outDb = new sqlite.DatabaseSync(op);
    const oTables = getTableSet(outDb);
    if (oTables.has('trajectory_metadata_blob')) {
      outDb.prepare("INSERT OR REPLACE INTO trajectory_metadata_blob (id, data) VALUES ('main', ?)").run(localMetaBlob);
      outDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    }
    outDb.close();
    outDb = null;
    return fs.readFileSync(op);
  } catch {
    return remoteDbBytes;
  } finally {
    if (localDb) { try { localDb.close(); } catch {} }
    if (outDb) { try { outDb.close(); } catch {} }
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

/** Looks up a human-readable chat title from conversation_summaries.db (empty string if unknown). */
function getConversationTitle(appDataDir, conversationId) {
  if (!appDataDir || !conversationId) return '';
  const dbPath = path.join(appDataDir, SUMMARIES_DB_NAME);
  if (!fs.existsSync(dbPath)) return '';
  const sqlite = tryLoadSqlite();
  if (!sqlite || !sqlite.DatabaseSync) return '';
  let db = null;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const row = db.prepare('SELECT title FROM conversation_summaries WHERE conversation_id = ?').get(conversationId);
    return (row && row.title) ? String(row.title) : '';
  } catch {
    return '';
  } finally {
    if (db) { try { db.close(); } catch {} }
  }
}

// ---- Workspace URI Normalization & Summaries Export/Merge ----

function extractWorkspaceBasenames(workspaceUrisJson) {
  let uris;
  try { uris = JSON.parse(String(workspaceUrisJson || '[]')); } catch { return ''; }
  if (!Array.isArray(uris) || !uris.length) return '';
  const names = new Set();
  for (const u of uris) {
    if (typeof u !== 'string' || !u) continue;
    let s = u.replace(/^file:\/\//i, '');
    try { s = decodeURIComponent(s); } catch {}
    s = s.replace(/\\/g, '/').replace(/\/+$/, '');
    const slash = s.lastIndexOf('/');
    const base = (slash >= 0 ? s.slice(slash + 1) : s).trim().toLowerCase();
    if (base) names.add(base);
  }
  return [...names].sort().join(',');
}

function fileUriForLocalPath(localDir) {
  try {
    return pathToFileURL(path.resolve(localDir)).href;
  } catch {
    const norm = String(localDir).replace(/\\/g, '/');
    return norm.startsWith('/') ? `file://${encodeURI(norm)}` : `file:///${encodeURI(norm)}`;
  }
}

function hasAnyExistingLocalWorkspace(workspaceUrisJson) {
  let uris;
  try { uris = JSON.parse(String(workspaceUrisJson || '[]')); } catch { return false; }
  if (!Array.isArray(uris) || !uris.length) return false;
  for (const u of uris) {
    if (typeof u !== 'string' || !u.startsWith('file://')) continue;
    try {
      let s = u.replace(/^file:\/\//i, '');
      s = decodeURIComponent(s);
      if (/^\/[a-zA-Z]:/.test(s)) s = s.slice(1);
      if (fs.existsSync(s)) return true;
    } catch {}
  }
  return false;
}

/**
 * Remaps foreign device workspace_uris (e.g. Android /data/... -> Windows C:\... or vice-versa)
 * to this device's matching local project folder when the project name matches.
 */
function remapWorkspaceUrisForLocal(incomingUrisJson, existingLocalUrisJson, projectRootsMap) {
  if (existingLocalUrisJson && hasAnyExistingLocalWorkspace(existingLocalUrisJson)) {
    return existingLocalUrisJson;
  }
  if (!incomingUrisJson || !projectRootsMap || !projectRootsMap.size) {
    return incomingUrisJson || '[]';
  }
  let uris;
  try { uris = JSON.parse(String(incomingUrisJson)); } catch { return incomingUrisJson; }
  if (!Array.isArray(uris) || !uris.length) return incomingUrisJson;

  const lowerRoots = new Map();
  for (const [name, dir] of projectRootsMap.entries()) {
    if (name && dir) lowerRoots.set(name.toLowerCase(), dir);
  }

  let changed = false;
  const mapped = uris.map(u => {
    if (typeof u !== 'string' || !u) return u;
    let s = u.replace(/^file:\/\//i, '');
    try { s = decodeURIComponent(s); } catch {}
    s = s.replace(/\\/g, '/').replace(/\/+$/, '');
    const slash = s.lastIndexOf('/');
    const base = (slash >= 0 ? s.slice(slash + 1) : s).trim().toLowerCase();
    if (base && lowerRoots.has(base)) {
      changed = true;
      return fileUriForLocalPath(lowerRoots.get(base));
    }
    return u;
  });
  return changed ? JSON.stringify(mapped) : incomingUrisJson;
}

/**
 * Deterministic cross-platform semantic digest of summaries-export.json.
 * Ignores device-specific path prefixes and volatile runtime flags (not_fully_idle),
 * and produces the EXACT same SHA-256 on Windows/macOS/Linux and Android.
 */
function computeSummariesContentHash(jsonBytes) {
  if (!jsonBytes || !jsonBytes.length) return '';
  let parsed;
  try { parsed = JSON.parse(Buffer.from(jsonBytes).toString('utf8')); } catch { return ''; }
  const rows = Array.isArray(parsed && parsed.rows) ? parsed.rows : [];
  const sorted = [...rows].sort((a, b) => {
    const ka = String(a && a.conversation_id || '');
    const kb = String(b && b.conversation_id || '');
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });

  const hasher = crypto.createHash('sha256');
  hasher.update('agy-sum-v1\n');
  for (const r of sorted) {
    if (!r || !r.conversation_id) continue;
    feedStr(hasher, r.conversation_id);
    feedStr(hasher, r.title || '');
    feedStr(hasher, r.preview || '');
    feedStr(hasher, Number(r.step_count || 0));
    feedStr(hasher, String(r.last_modified_time || ''));
    feedStr(hasher, extractWorkspaceBasenames(r.workspace_uris));
    feedStr(hasher, String(r.status || '') === 'CASCADE_RUN_STATUS_RUNNING' ? 'CASCADE_RUN_STATUS_IDLE' : String(r.status || ''));
    feedStr(hasher, String(r.project_id || ''));
    feedStr(hasher, String(r.group_id || ''));
  }
  return hasher.digest('hex');
}

function exportSummariesJson(appDataDir, tempRoot) {
  const dbPath = path.join(appDataDir, SUMMARIES_DB_NAME);
  if (!fs.existsSync(dbPath)) return null;
  const sqlite = tryLoadSqlite();
  if (!sqlite || !sqlite.DatabaseSync) return null;

  const workDir = path.join(tempRoot, 'sum-' + crypto.randomBytes(6).toString('hex'));
  fs.mkdirSync(workDir, { recursive: true });
  try {
    const tmpDb = path.join(workDir, SUMMARIES_DB_NAME);
    fs.copyFileSync(dbPath, tmpDb);
    for (const suffix of ['-wal', '-shm']) {
      if (fs.existsSync(dbPath + suffix)) fs.copyFileSync(dbPath + suffix, tmpDb + suffix);
    }
    const db = new sqlite.DatabaseSync(tmpDb);
    let rows;
    try {
      rows = db.prepare(`
        SELECT conversation_id, title, preview, step_count, last_modified_time,
               workspace_uris, status, source, project_id, agent_name,
               parent_conversation_id, nesting_depth, battle_id, winning_conversation_id,
               not_fully_idle, killed, last_user_input_time, last_user_input_step_index,
               raw_summary, group_id
        FROM conversation_summaries
        ORDER BY conversation_id ASC
      `).all();
    } finally {
      db.close();
    }

    const mapped = rows.map(r => {
      const out = {
        conversation_id: r.conversation_id || '',
        title: r.title || '',
        preview: r.preview || '',
        step_count: Number(r.step_count || 0),
        last_modified_time: String(r.last_modified_time || ''),
        workspace_uris: String(r.workspace_uris || '[]'),
        status: String(r.status || ''),
        source: String(r.source || ''),
        project_id: String(r.project_id || ''),
        agent_name: String(r.agent_name || ''),
        parent_conversation_id: String(r.parent_conversation_id || ''),
        nesting_depth: Number(r.nesting_depth || 0),
        battle_id: String(r.battle_id || ''),
        winning_conversation_id: String(r.winning_conversation_id || ''),
        not_fully_idle: Number(r.not_fully_idle || 0),
        killed: Number(r.killed || 0),
        last_user_input_time: String(r.last_user_input_time || ''),
        last_user_input_step_index: Number(r.last_user_input_step_index ?? -1),
        group_id: String(r.group_id || '')
      };
      if (r.raw_summary && r.raw_summary.length) {
        out.raw_summary_b64 = Buffer.from(r.raw_summary).toString('base64');
      }
      return out;
    });
    return Buffer.from(JSON.stringify({ schemaVersion: 1, rows: mapped }, null, 2), 'utf8');
  } catch {
    return null;
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

function mergeSummariesJson(appDataDir, jsonBytes, localAppDataDirName, projectRootsMap) {
  if (!jsonBytes || !jsonBytes.length) return 0;
  const dbPath = path.join(appDataDir, SUMMARIES_DB_NAME);
  if (!fs.existsSync(dbPath)) return 0;
  const sqlite = tryLoadSqlite();
  if (!sqlite || !sqlite.DatabaseSync) return 0;

  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(jsonBytes).toString('utf8'));
  } catch {
    return 0;
  }
  const rows = Array.isArray(parsed && parsed.rows) ? parsed.rows : [];
  if (!rows.length) return 0;

  const db = new sqlite.DatabaseSync(dbPath);
  let merged = 0;
  try {
    try { db.exec('PRAGMA busy_timeout = 5000;'); } catch {}
    const selectStmt = db.prepare('SELECT last_modified_time, step_count, workspace_uris FROM conversation_summaries WHERE conversation_id = ?');
    const upsertStmt = db.prepare(`
      INSERT OR REPLACE INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time,
        workspace_uris, status, source, project_id, agent_name,
        parent_conversation_id, nesting_depth, battle_id, winning_conversation_id,
        not_fully_idle, killed, last_user_input_time, last_user_input_step_index,
        app_data_dir, raw_summary, group_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    db.exec('BEGIN');
    try {
      for (const r of rows) {
        if (!r || !r.conversation_id) continue;
        const incomingMod = String(r.last_modified_time || '');
        const incomingSteps = Number(r.step_count || 0);
        const existing = selectStmt.get(r.conversation_id);
        if (existing) {
          const existingMod = String(existing.last_modified_time || '');
          const existingSteps = Number(existing.step_count || 0);
          // Only overwrite if remote has newer timestamp OR strictly more steps
          if (existingMod >= incomingMod && existingSteps >= incomingSteps) {
            continue;
          }
        }
        const effectiveSteps = existing ? Math.max(Number(existing.step_count || 0), incomingSteps) : incomingSteps;
        const effectiveMod = existing && String(existing.last_modified_time || '') > incomingMod
          ? String(existing.last_modified_time)
          : incomingMod;
        const wsUris = remapWorkspaceUrisForLocal(
          String(r.workspace_uris || '[]'),
          existing ? String(existing.workspace_uris || '') : '',
          projectRootsMap
        );
        const blob = r.raw_summary_b64 ? Buffer.from(r.raw_summary_b64, 'base64') : null;
        upsertStmt.run(
          r.conversation_id,
          String(r.title || ''),
          String(r.preview || ''),
          effectiveSteps,
          effectiveMod,
          wsUris,
          String(r.status || ''),
          String(r.source || ''),
          String(r.project_id || ''),
          String(r.agent_name || ''),
          String(r.parent_conversation_id || ''),
          Number(r.nesting_depth || 0),
          String(r.battle_id || ''),
          String(r.winning_conversation_id || ''),
          Number(r.not_fully_idle || 0),
          Number(r.killed || 0),
          String(r.last_user_input_time || effectiveMod),
          Number(r.last_user_input_step_index ?? -1),
          localAppDataDirName || path.basename(appDataDir),
          blob,
          String(r.group_id || '')
        );
        merged++;
      }
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch {}
      throw e;
    }
    try { db.exec('PRAGMA wal_checkpoint(PASSIVE);'); } catch {}
  } catch {
    return merged;
  } finally {
    db.close();
  }
  return merged;
}

/** Updates a conversation's step_count in conversation_summaries.db after merging messages. */
function updateConversationSummaryStepCount(appDataDir, conversationId, stepCount, forceSet = false) {
  if (!appDataDir || !conversationId || stepCount === undefined || stepCount === null) return;
  const dbPath = path.join(appDataDir, SUMMARIES_DB_NAME);
  if (!fs.existsSync(dbPath)) return;
  const sqlite = tryLoadSqlite();
  if (!sqlite || !sqlite.DatabaseSync) return;
  let db = null;
  try {
    db = new sqlite.DatabaseSync(dbPath);
    try { db.exec('PRAGMA busy_timeout = 5000;'); } catch {}
    const sql = forceSet
      ? 'UPDATE conversation_summaries SET step_count = ? WHERE conversation_id = ?'
      : 'UPDATE conversation_summaries SET step_count = MAX(step_count, ?) WHERE conversation_id = ?';
    db.prepare(sql).run(Number(stepCount), conversationId);
    try { db.exec('PRAGMA wal_checkpoint(PASSIVE);'); } catch {}
  } catch {} finally {
    if (db) { try { db.close(); } catch {} }
  }
}

module.exports = {
  SUMMARIES_DB_NAME,
  readStandaloneDbBytes,
  writeDbAtomically,
  computeConversationDigest,
  hasStepIdxGap,
  computeConversationRowIndex,
  loadConversationRowIndex,
  saveConversationRowIndex,
  deleteConversationRowIndex,
  computeStepsPrefixHashFromDb,
  measureGzipSize,
  encodeConversationDeltaPacketV2,
  decodeConversationDeltaPacket,
  extractConversationDelta,
  applyConversationDeltas,
  mergeConversationDb,
  extractStepDisplayInfo,
  inspectConversationConflict,
  buildCustomMergedConversationDb,
  adoptRemoteDbPreservingLocalMeta,
  getConversationTitle,
  computeSummariesContentHash,
  extractWorkspaceBasenames,
  remapWorkspaceUrisForLocal,
  exportSummariesJson,
  mergeSummariesJson,
  updateConversationSummaryStepCount
};
