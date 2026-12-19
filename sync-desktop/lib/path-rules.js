'use strict';

/**
 * Shared key validation, ignore-pattern matching, and chat/file namespace rules.
 * Kept byte-for-byte consistent with Android SyncPathRules.java.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const CHATS_PREFIX = 'chats/';
const FILES_PREFIX = 'files/';
const SUMMARIES_KEY = 'chats/summaries/summaries-export.json';
const PROJECT_REGISTRY_KEY = 'chats/project-registry.json';
const PROJECT_DEFS_PREFIX = 'chats/project-defs/';
const CHAT_DELTAS_PREFIX = 'chats/chat-deltas/';

const ALLOWED_CHAT_DIRS = new Set([
  'conversations',
  'annotations',
  'brain',
  'chapter_titles',
  'implicit',
  'knowledge'
]);

// Excluded: agyhub_summaries_proto.pb (redundant local protobuf cache rewritten in
// random Go map order with OS-specific file URIs; conversation_summaries.db
// already syncs cleanly via chats/summaries/summaries-export.json).
const ALLOWED_CHAT_ROOT_FILES = new Set([]);

const FORBIDDEN_CHAT_NAMES = new Set([
  'jetski-standalone-oauth-token',
  'installation_id',
  'cache',
  'crashes',
  'daemon',
  'builtin',
  'bin',
  'lib',
  'browser_recordings',
  'browser_sandbox',
  'presence',
  'sidecar_data',
  'knowledge.lock',
  'scratch',
  '.tempmediaStorage'
]);

const DEFAULT_IGNORES = [
  '.git', 'node_modules', 'build', 'dist', '.gradle',
  '__pycache__', '.venv', '.DS_Store', 'Thumbs.db',
  '*.apk', '*.tmp', '*.lock', '*-wal', '*-shm', '*-journal'
];

function isValidSyncKey(key) {
  if (typeof key !== 'string' || !key.length || key.length > 1024) return false;
  if (key.startsWith('/') || key.endsWith('/') || key.includes('\\') || key.includes('\0')) return false;
  if (!key.startsWith(CHATS_PREFIX) && !key.startsWith(FILES_PREFIX)) return false;
  const parts = key.split('/');
  if (parts.length < 2) return false;
  if (key.startsWith(FILES_PREFIX) && parts.length < 3) return false;
  for (const seg of parts) {
    if (!seg || seg === '.' || seg === '..') return false;
    for (let i = 0; i < seg.length; i++) {
      const code = seg.charCodeAt(i);
      if (code < 0x20 || code === 0x7f) return false;
    }
  }
  return true;
}

function isAllowedChatRelPath(relPath, skipSystemLogs) {
  if (!relPath) return false;
  let normalized = String(relPath).replace(/\\/g, '/');
  if (normalized.startsWith('/')) normalized = normalized.slice(1);
  const parts = normalized.split('/');
  if (!parts.length) return false;

  for (const seg of parts) {
    if (FORBIDDEN_CHAT_NAMES.has(seg)) return false;
    if (seg.endsWith('.lock') || seg.endsWith('-wal') || seg.endsWith('-shm') || seg.endsWith('-journal')) {
      return false;
    }
  }

  const top = parts[0];
  if (parts.length === 1) {
    return ALLOWED_CHAT_ROOT_FILES.has(top);
  }
  if (top === 'project-defs') {
    return parts.length === 2 && parts[1].endsWith('.json') && parts[1] !== 'outside-of-project.json';
  }
  if (!ALLOWED_CHAT_DIRS.has(top)) return false;
  if (skipSystemLogs && top === 'brain') {
    if (parts.includes('.system_generated') || parts.includes('.user_uploaded')) return false;
    const lowerFile = parts[parts.length - 1].toLowerCase();
    if (/\.resolved(\.\d+)?$/.test(lowerFile) || lowerFile.endsWith('.metadata.json')) {
      return false;
    }
    if (/\.(png|jpg|jpeg|webp|gif|mp4|mov|webm|dll|exe|pyd|so|zip|tar|gz|apk)$/.test(lowerFile)) {
      return false;
    }
  }
  return true;
}

function globMatch(pattern, text) {
  let pi = 0, ti = 0, starIdx = -1, matchIdx = 0;
  while (ti < text.length) {
    if (pi < pattern.length && (pattern[pi] === '?' || pattern[pi] === text[ti])) {
      pi++;
      ti++;
    } else if (pi < pattern.length && pattern[pi] === '*') {
      starIdx = pi++;
      matchIdx = ti;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      ti = ++matchIdx;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === '*') pi++;
  return pi === pattern.length;
}

function matchesIgnorePattern(pat, normalized, segments, fileName) {
  if (!pat) return false;
  if (pat.startsWith('**/')) {
    const sub = pat.slice(3);
    if (sub && matchesIgnorePattern(sub, normalized, segments, fileName)) return true;
  }
  if (pat.includes('/')) {
    if (globMatch(pat, normalized)) return true;
    // Also match directory prefix rules (e.g. "env/dist" ignores "env/dist/a/b")
    let prefix = '';
    for (let i = 0; i < segments.length - 1; i++) {
      prefix = prefix ? `${prefix}/${segments[i]}` : segments[i];
      if (globMatch(pat, prefix)) return true;
    }
    return false;
  }
  if (globMatch(pat, fileName)) return true;
  for (const seg of segments) {
    if (globMatch(pat, seg)) return true;
  }
  return false;
}

function isIgnoredFile(relPath, patterns) {
  if (!relPath) return true;
  const normalized = String(relPath).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!normalized) return true;
  const segments = normalized.split('/');
  const fileName = segments[segments.length - 1];
  // Hard-protected metadata: never un-ignored by any negation pattern
  if (segments[0] === '.sync-trash' || fileName === '.agysync-tmp' || segments.includes('.git')) return true;
  if (!Array.isArray(patterns)) return false;
  let ignored = false;
  for (const raw of patterns) {
    if (!raw) continue;
    let pat = String(raw).trim().replace(/\\/g, '/');
    if (!pat || pat.startsWith('#')) continue;
    let isNeg = false;
    if (pat.startsWith('!')) {
      isNeg = true;
      pat = pat.slice(1).trim();
    }
    if (pat.startsWith('/')) pat = pat.slice(1);
    if (pat.endsWith('/')) pat = pat.slice(0, -1);
    if (!pat) continue;
    if (matchesIgnorePattern(pat, normalized, segments, fileName)) {
      ignored = !isNeg;
    }
  }
  return ignored;
}

function sanitizeProjectName(raw) {
  if (!raw) return '';
  let s = String(raw).trim().replace(/\\/g, '/');
  const slash = s.lastIndexOf('/');
  if (slash >= 0) s = s.slice(slash + 1);
  let out = '';
  for (let i = 0; i < s.length && out.length < 120; i++) {
    const c = s[i];
    if (/[a-zA-Z0-9\-_. ]/.test(c)) out += c;
    else out += '_';
  }
  out = out.trim();
  if (out === '.' || out === '..') return '';
  return out;
}

function inferCategory(key) {
  return key && key.startsWith(FILES_PREFIX) ? 'files' : 'chats';
}

function inferProject(key) {
  if (!key || !key.startsWith(FILES_PREFIX)) return '';
  const rest = key.slice(FILES_PREFIX.length);
  const slash = rest.indexOf('/');
  return slash > 0 ? rest.slice(0, slash) : '';
}

function parseGitIgnoreText(text, basePatterns, subdirPrefix = '') {
  const merged = Array.isArray(basePatterns) ? [...basePatterns] : [];
  if (!text) return merged;
  const cleanPrefix = String(subdirPrefix || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  for (const line of String(text).split(/\r?\n/)) {
    let t = line.trim();
    if (!t || t.startsWith('#')) continue;
    let isNeg = false;
    if (t.startsWith('!')) {
      isNeg = true;
      t = t.slice(1).trim();
    }
    if (t.startsWith('/')) t = t.slice(1);
    if (t.endsWith('/')) t = t.slice(0, -1);
    if (!t) continue;
    if (cleanPrefix) {
      t = `${cleanPrefix}/${t}`;
    }
    merged.push(isNeg ? `!${t}` : t);
  }
  return merged;
}

function mergeGitIgnorePatterns(projectRoot, basePatterns, extraProjectPatterns = null) {
  let merged = Array.isArray(basePatterns) ? [...basePatterns] : [];
  if (projectRoot && fs.existsSync(projectRoot)) {
    const walkGitIgnores = (dir, relDir, depth) => {
      if (depth > 5) return;
      const gi = path.join(dir, '.gitignore');
      if (fs.existsSync(gi)) {
        try {
          merged = parseGitIgnoreText(fs.readFileSync(gi, 'utf8'), merged, relDir);
        } catch {}
      }
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const d of entries) {
        if (!d.isDirectory()) continue;
        if (d.name === '.git' || d.name === 'node_modules' || d.name === 'build' || d.name === 'dist' || d.name === '.gradle' || d.name === '.sync-trash') continue;
        const subRel = relDir ? `${relDir}/${d.name}` : d.name;
        if (isIgnoredFile(subRel, merged)) continue;
        walkGitIgnores(path.join(dir, d.name), subRel, depth + 1);
      }
    };
    walkGitIgnores(projectRoot, '', 0);
  }
  if (Array.isArray(extraProjectPatterns) && extraProjectPatterns.length) {
    for (const raw of extraProjectPatterns) {
      const p = String(raw || '').trim();
      if (p) merged.push(p);
    }
  }
  return merged;
}

function isConversationDbKey(key) {
  return typeof key === 'string' && key.startsWith('chats/conversations/') && key.endsWith('.db');
}

function isConversationPbKey(key) {
  return typeof key === 'string' && key.startsWith('chats/conversations/') && key.endsWith('.pb');
}

function isAnnotationKey(key) {
  return typeof key === 'string' && key.startsWith('chats/annotations/') && key.endsWith('.pbtxt');
}

function conversationIdFromKey(key) {
  if (isConversationDbKey(key) || isConversationPbKey(key)) {
    return key.slice('chats/conversations/'.length, -3);
  }
  return '';
}

/**
 * Extracts the conversation UUID from any per-chat key (conversations, annotations,
 * brain/<id>/..., chapter_titles, implicit). Returns '' for global chat metadata.
 */
function extractChatIdFromKey(key) {
  if (typeof key !== 'string' || !key.startsWith(CHATS_PREFIX)) return '';
  if (isConversationDbKey(key) || isConversationPbKey(key)) {
    return key.slice('chats/conversations/'.length, -3);
  }
  if (isAnnotationKey(key)) {
    return key.slice('chats/annotations/'.length, -'.pbtxt'.length);
  }
  if (key.startsWith('chats/brain/')) {
    const rest = key.slice('chats/brain/'.length);
    const slash = rest.indexOf('/');
    return slash > 0 ? rest.slice(0, slash) : '';
  }
  if (key.startsWith('chats/chapter_titles/') && key.endsWith('.pb')) {
    return key.slice('chats/chapter_titles/'.length, -3);
  }
  if (key.startsWith('chats/implicit/') && key.endsWith('.pb')) {
    return key.slice('chats/implicit/'.length, -3);
  }
  return '';
}

function isChatKeyExcludedByConfig(key, cfg) {
  if (!cfg || typeof key !== 'string' || !key.startsWith(CHATS_PREFIX)) return false;
  if (cfg.skipLegacyPbChats && isConversationPbKey(key)) return true;
  if (Array.isArray(cfg.excludedChatIds) && cfg.excludedChatIds.length > 0) {
    const cid = extractChatIdFromKey(key);
    if (cid && cfg.excludedChatIds.includes(cid)) return true;
  }
  return false;
}

function isChatDeltaKey(key) {
  return typeof key === 'string' && key.startsWith(CHAT_DELTAS_PREFIX) && key.endsWith('.agydelta.gz');
}

function convKeyFromDeltaKey(deltaKey) {
  if (!isChatDeltaKey(deltaKey)) return '';
  const rest = deltaKey.slice(CHAT_DELTAS_PREFIX.length);
  const slash = rest.indexOf('/');
  if (slash <= 0) return '';
  const convId = rest.slice(0, slash);
  return `chats/conversations/${convId}.db`;
}

function makeChatDeltaKey(convKey, seq, fromStep, toStep, toHash) {
  const convId = conversationIdFromKey(convKey) || 'chat';
  const seqStr = String(Math.max(1, Number(seq || 1))).padStart(4, '0');
  const shortHash = String(toHash || '00000000').slice(0, 8);
  return `${CHAT_DELTAS_PREFIX}${convId}/${seqStr}-${Math.max(0, Number(fromStep || 0))}-${Math.max(0, Number(toStep || 0))}-${shortHash}.agydelta.gz`;
}

function isLikelyTextBytes(buf) {
  if (!buf || !buf.length || buf.length > 15 * 1024 * 1024) return false;
  const limit = Math.min(buf.length, 8192);
  for (let i = 0; i < limit; i++) {
    if (buf[i] === 0) return false;
  }
  return true;
}

function normalizeLineEndings(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || '');
  let hasCr = false;
  for (let i = 0; i < b.length; i++) {
    if (b[i] === 0x0d) { hasCr = true; break; }
  }
  if (!hasCr) return b;
  const out = Buffer.allocUnsafe(b.length);
  let j = 0;
  for (let i = 0; i < b.length; i++) {
    if (b[i] === 0x0d && i + 1 < b.length && b[i + 1] === 0x0a) continue;
    out[j++] = b[i];
  }
  return out.subarray(0, j);
}

function computeNormalizedTextHash(buf) {
  const norm = normalizeLineEndings(buf);
  return crypto.createHash('sha256').update(norm).digest('hex');
}

/**
 * Strips ephemeral last_user_view_time:{...} from annotations/*.pbtxt so simply
 * clicking/reading a chat does not trigger false re-syncs across devices.
 */
function computeAnnotationContentHash(buf) {
  const text = Buffer.from(buf || '').toString('utf8')
    .replace(/last_user_view_time\s*:\s*\{[^}]*\}/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\s+/g, ' ')
    .trim();
  return crypto.createHash('sha256').update('agy-ann-v1\n' + text, 'utf8').digest('hex');
}

/**
 * Deterministic cross-platform semantic digest of project-registry.json.
 * Byte-identical with Android SyncPathRules.computeProjectRegistryContentHash().
 */
function computeProjectRegistryContentHash(jsonBytes) {
  if (!jsonBytes || !jsonBytes.length) return '';
  let parsed;
  try { parsed = JSON.parse(Buffer.from(jsonBytes).toString('utf8')); } catch { return ''; }
  const projects = Array.isArray(parsed && parsed.projects) ? parsed.projects : [];
  const sorted = [...projects]
    .filter(p => p && p.name && p.githubRepo)
    .sort((a, b) => {
      const ka = String(a.name || '');
      const kb = String(b.name || '');
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
  const h = crypto.createHash('sha256');
  h.update('agy-reg-v1\n');
  for (const p of sorted) {
    const line = [
      String(p.name || '').trim(),
      p.enabled === false ? '0' : '1',
      String(p.githubRepo || '').trim(),
      String(p.githubBranch || 'main').trim() || 'main',
      String(p.githubBasePath || '').trim()
    ].join('\t') + '\n';
    h.update(line, 'utf8');
  }
  return h.digest('hex');
}

function isProjectDefKey(key) {
  return typeof key === 'string' && key.startsWith(PROJECT_DEFS_PREFIX) && key.endsWith('.json')
    && !key.slice(PROJECT_DEFS_PREFIX.length).includes('/');
}

/**
 * Semantic hash for Antigravity ~/.gemini/config/projects/<uuid>.json definitions.
 * Ignores OS-specific folderUri prefixes so Windows <-> Android never ping-pong.
 */
function computeProjectDefContentHash(jsonBytes) {
  if (!jsonBytes || !jsonBytes.length) return '';
  let parsed;
  try { parsed = JSON.parse(Buffer.from(jsonBytes).toString('utf8')); } catch { return ''; }
  if (!parsed || !parsed.id) return '';
  const line = [
    'agy-pdef-v1',
    String(parsed.id || '').trim(),
    String(parsed.name || '').trim(),
    parsed.isWorkspaceOnly ? '1' : '0'
  ].join('\t') + '\n';
  return crypto.createHash('sha256').update(line, 'utf8').digest('hex');
}

module.exports = {
  CHATS_PREFIX,
  FILES_PREFIX,
  SUMMARIES_KEY,
  PROJECT_REGISTRY_KEY,
  PROJECT_DEFS_PREFIX,
  CHAT_DELTAS_PREFIX,
  ALLOWED_CHAT_DIRS,
  ALLOWED_CHAT_ROOT_FILES,
  DEFAULT_IGNORES,
  isValidSyncKey,
  isAllowedChatRelPath,
  isIgnoredFile,
  sanitizeProjectName,
  globMatch,
  inferCategory,
  inferProject,
  parseGitIgnoreText,
  mergeGitIgnorePatterns,
  isConversationDbKey,
  isConversationPbKey,
  isAnnotationKey,
  isProjectDefKey,
  isChatDeltaKey,
  convKeyFromDeltaKey,
  makeChatDeltaKey,
  conversationIdFromKey,
  extractChatIdFromKey,
  isChatKeyExcludedByConfig,
  isLikelyTextBytes,
  normalizeLineEndings,
  computeNormalizedTextHash,
  computeAnnotationContentHash,
  computeProjectRegistryContentHash,
  computeProjectDefContentHash
};
