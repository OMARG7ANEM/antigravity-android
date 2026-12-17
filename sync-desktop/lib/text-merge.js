'use strict';

const { isLikelyTextBytes } = require('./path-rules');

const MAX_MERGE_BYTES = 2 * 1024 * 1024;
const MAX_MERGE_LINES = 10000;
const MAX_EDIT_DISTANCE = 2000;

function splitLinesKeepEol(buf) {
  const str = Buffer.from(buf).toString('utf8');
  let crlfCount = 0;
  let lfCount = 0;
  for (let i = 0; i < str.length; i++) {
    if (str.charCodeAt(i) === 10) {
      if (i > 0 && str.charCodeAt(i - 1) === 13) crlfCount++;
      else lfCount++;
    }
  }
  const eol = crlfCount > lfCount ? '\r\n' : '\n';
  const norm = str.replace(/\r\n/g, '\n');
  const trailingNewline = norm.endsWith('\n');
  const body = trailingNewline ? norm.slice(0, -1) : norm;
  const lines = body.length === 0 && !trailingNewline ? [] : body.split('\n');
  return { lines, eol, trailingNewline };
}

/**
 * O(ND) Myers line diff returning ordered edit hunks against `a`:
 *   { aStart, aEnd, lines: [...] }
 * Returns null if the edit distance exceeds MAX_EDIT_DISTANCE.
 */
function diffLinesToHunks(a, b) {
  const n = a.length;
  const m = b.length;

  // Trim common prefix and suffix first so small edits in huge files run in O(1)
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < (n - prefix) && suffix < (m - prefix) && a[n - 1 - suffix] === b[m - 1 - suffix]) {
    suffix++;
  }

  const aMid = a.slice(prefix, n - suffix);
  const bMid = b.slice(prefix, m - suffix);
  const N = aMid.length;
  const M = bMid.length;
  if (N === 0 && M === 0) return [];
  if (N === 0) return [{ aStart: prefix, aEnd: prefix, lines: bMid }];
  if (M === 0) return [{ aStart: prefix, aEnd: prefix + N, lines: [] }];

  const maxD = Math.min(N + M, MAX_EDIT_DISTANCE);
  const offset = maxD;
  const v = new Int32Array(2 * maxD + 1);
  const trace = [];
  let foundD = -1;

  for (let d = 0; d <= maxD; d++) {
    trace.push(Int32Array.from(v));
    for (let k = -d; k <= d; k += 2) {
      let x;
      if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
        x = v[offset + k + 1];
      } else {
        x = v[offset + k - 1] + 1;
      }
      let y = x - k;
      while (x < N && y < M && aMid[x] === bMid[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= N && y >= M) {
        foundD = d;
        break;
      }
    }
    if (foundD >= 0) break;
  }

  if (foundD < 0) return null;

  // Backtrack Myers trace into edit operations on aMid -> bMid
  const ops = [];
  let x = N;
  let y = M;
  for (let d = foundD; d > 0; d--) {
    const prev = trace[d];
    const k = x - y;
    let prevK;
    if (k === -d || (k !== d && prev[offset + k - 1] < prev[offset + k + 1])) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }
    const prevX = prev[offset + prevK];
    const prevY = prevX - prevK;

    while (x > prevX && y > prevY) {
      ops.push({ type: 'eq', ax: x - 1, by: y - 1 });
      x--;
      y--;
    }
    if (x === prevX) {
      ops.push({ type: 'ins', ax: prevX, by: prevY });
      y--;
    } else {
      ops.push({ type: 'del', ax: prevX, by: prevY });
      x--;
    }
  }
  while (x > 0 && y > 0) {
    ops.push({ type: 'eq', ax: x - 1, by: y - 1 });
    x--;
    y--;
  }
  ops.reverse();

  // Coalesce contiguous del/ins ops into canonical hunks anchored on `a`
  const hunks = [];
  let cur = null;
  for (const op of ops) {
    if (op.type === 'eq') {
      if (cur) { hunks.push(cur); cur = null; }
      continue;
    }
    if (!cur) {
      cur = {
        aStart: prefix + op.ax,
        aEnd: prefix + op.ax + (op.type === 'del' ? 1 : 0),
        lines: op.type === 'ins' ? [bMid[op.by]] : []
      };
    } else {
      if (op.type === 'del') {
        cur.aEnd = prefix + op.ax + 1;
      } else {
        cur.lines.push(bMid[op.by]);
      }
    }
  }
  if (cur) hunks.push(cur);
  return hunks;
}

function linesEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function hunksOverlap(h1, h2) {
  // Two zero-length pure insertions at the exact same line overlap;
  // an insertion strictly inside another hunk's [aStart, aEnd] overlaps;
  // two non-empty ranges overlap iff max(start) < min(end)
  if (h1.aStart === h1.aEnd && h2.aStart === h2.aEnd) {
    return h1.aStart === h2.aStart;
  }
  if (h1.aStart === h1.aEnd) {
    return h1.aStart >= h2.aStart && h1.aStart <= h2.aEnd;
  }
  if (h2.aStart === h2.aEnd) {
    return h2.aStart >= h1.aStart && h2.aStart <= h1.aEnd;
  }
  return h1.aStart < h2.aEnd && h2.aStart < h1.aEnd;
}

/**
 * Clean 3-way line-level merge of UTF-8 text/code files.
 * Combines non-overlapping changes from both local and remote cleanly without
 * injecting conflict markers. Returns { ok: false } on any true same-line conflict
 * or binary/oversized file so callers fall back safely to conflictPolicy.
 */
function mergeTextThreeWay(baseBytes, localBytes, remoteBytes) {
  if (!baseBytes || !localBytes || !remoteBytes) return { ok: false, reason: 'missing_input' };
  if (baseBytes.length > MAX_MERGE_BYTES || localBytes.length > MAX_MERGE_BYTES || remoteBytes.length > MAX_MERGE_BYTES) {
    return { ok: false, reason: 'too_large' };
  }
  if (!isLikelyTextBytes(baseBytes) || !isLikelyTextBytes(localBytes) || !isLikelyTextBytes(remoteBytes)) {
    return { ok: false, reason: 'binary' };
  }

  const base = splitLinesKeepEol(baseBytes);
  const local = splitLinesKeepEol(localBytes);
  const remote = splitLinesKeepEol(remoteBytes);

  if (base.lines.length > MAX_MERGE_LINES || local.lines.length > MAX_MERGE_LINES || remote.lines.length > MAX_MERGE_LINES) {
    return { ok: false, reason: 'too_many_lines' };
  }

  // Already identical after line-ending normalization
  if (linesEqual(local.lines, remote.lines)) {
    return { ok: true, mergedBytes: Buffer.from(localBytes), localHunks: 0, remoteHunks: 0 };
  }

  const localHunks = diffLinesToHunks(base.lines, local.lines);
  const remoteHunks = diffLinesToHunks(base.lines, remote.lines);
  if (!localHunks || !remoteHunks) {
    return { ok: false, reason: 'diff_too_large' };
  }

  const out = [];
  let cursor = 0;
  let li = 0;
  let ri = 0;

  while (li < localHunks.length || ri < remoteHunks.length) {
    const lh = li < localHunks.length ? localHunks[li] : null;
    const rh = ri < remoteHunks.length ? remoteHunks[ri] : null;

    if (lh && rh && hunksOverlap(lh, rh)) {
      // Identical edit on both sides -> clean!
      if (lh.aStart === rh.aStart && lh.aEnd === rh.aEnd && linesEqual(lh.lines, rh.lines)) {
        for (let k = cursor; k < lh.aStart; k++) out.push(base.lines[k]);
        for (const line of lh.lines) out.push(line);
        cursor = lh.aEnd;
        li++;
        ri++;
        continue;
      }
      return { ok: false, reason: 'overlapping_conflict' };
    }

    const pickLocal = lh && (!rh || lh.aStart < rh.aStart || (lh.aStart === rh.aStart && lh.aEnd <= rh.aEnd));
    const h = pickLocal ? lh : rh;
    for (let k = cursor; k < h.aStart; k++) out.push(base.lines[k]);
    for (const line of h.lines) out.push(line);
    cursor = h.aEnd;
    if (pickLocal) li++;
    else ri++;
  }

  for (let k = cursor; k < base.lines.length; k++) out.push(base.lines[k]);

  const trailing = local.trailingNewline || remote.trailingNewline;
  const joined = out.join(local.eol) + (trailing && out.length > 0 ? local.eol : '');
  return {
    ok: true,
    mergedBytes: Buffer.from(joined, 'utf8'),
    localHunks: localHunks.length,
    remoteHunks: remoteHunks.length
  };
}

module.exports = { mergeTextThreeWay, diffLinesToHunks };
