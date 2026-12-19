'use strict';

const {
  CHATS_PREFIX,
  FILES_PREFIX,
  SUMMARIES_KEY,
  PROJECT_REGISTRY_KEY,
  isValidSyncKey,
  isAllowedChatRelPath,
  isConversationDbKey,
  isConversationPbKey,
  isChatKeyExcludedByConfig,
  inferProject
} = require('./path-rules');

/**
 * Pure, deterministic Smart 3-way merge planner identical to Android SyncPlanner.java.
 * - Uses canonical semantic contentHash when available (prevents SQLite/CRLF/view-time ping-pong)
 * - Filters out disallowed chat clutter and excluded/dedicated projects from remote manifests
 * - Routes conversation .db, summaries-export.json, and project-registry.json conflicts to `toMerge`
 *   so new messages from PC and Android are merged seamlessly instead of overwriting each other.
 */

function activeEntry(e) {
  if (!e || e.deleted) return null;
  return e;
}

function sameContent(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (a.contentHash && b.contentHash) {
    return a.contentHash === b.contentHash;
  }
  return Boolean(a.sha256) && a.sha256 === b.sha256;
}

function normalizeDirection(d) {
  if (d === 'push' || d === 'pull' || d === 'pull_new') return d;
  return 'bidirectional';
}

function isPullOnly(d) {
  return d === 'pull' || d === 'pull_new';
}

function allowDelete(isChat, cfg) {
  return isChat ? Boolean(cfg.propagateChatDeletes) : Boolean(cfg.propagateDeletes);
}

function isSmartMergeKey(key) {
  return key === SUMMARIES_KEY || key === PROJECT_REGISTRY_KEY || isConversationDbKey(key);
}

function planSync(baseMap, localMap, remoteMap, cfg, direction, excludedProjects = null, protectedLocalKeys = null) {
  const dir = normalizeDirection(direction);
  const toPush = [];
  const toPull = [];
  const toMerge = [];
  const toDeleteLocal = [];
  const toDeleteRemote = [];
  const conflicts = [];
  const deferredKeys = new Set();
  let unchangedCount = 0;

  const skipLogs = cfg && cfg.skipSystemLogs !== undefined ? Boolean(cfg.skipSystemLogs) : true;
  const allKeys = new Set([
    ...Object.keys(baseMap || {}),
    ...Object.keys(localMap || {}),
    ...Object.keys(remoteMap || {})
  ]);

  for (const key of [...allKeys].sort()) {
    if (!isValidSyncKey(key)) continue;
    // Never overwrite or delete a local file that exists on disk but was skipped due to size limit or lock!
    if (protectedLocalKeys && protectedLocalKeys.has(key)) {
      unchangedCount++;
      continue;
    }
    const isChat = key.startsWith(CHATS_PREFIX);
    if (isChat) {
      if (!cfg.syncChats && key !== PROJECT_REGISTRY_KEY) continue;
      if (key !== SUMMARIES_KEY && key !== PROJECT_REGISTRY_KEY) {
        const rel = key.slice(CHATS_PREFIX.length);
        if (!isAllowedChatRelPath(rel, skipLogs)) continue;
        if (isChatKeyExcludedByConfig(key, cfg)) {
          unchangedCount++;
          continue;
        }
      }
    } else {
      if (!cfg.syncFiles) continue;
      if (excludedProjects && excludedProjects.size > 0 && key.startsWith(FILES_PREFIX)) {
        const proj = inferProject(key);
        if (proj && excludedProjects.has(proj)) continue;
      }
    }

    const base = activeEntry(baseMap && baseMap[key]);
    const local = activeEntry(localMap && localMap[key]);
    const remote = activeEntry(remoteMap && remoteMap[key]);
    const remoteTombstone = Boolean(remoteMap && remoteMap[key] && remoteMap[key].deleted);

    // Selective recency filter for conversations: skip chats older than chatMaxAgeDays on BOTH sides
    if (isChat && cfg && Number(cfg.chatMaxAgeDays || 0) > 0
        && (isConversationDbKey(key) || isConversationPbKey(key))) {
      const cutoffMs = Date.now() - Number(cfg.chatMaxAgeDays) * 86_400_000;
      const newestMs = Math.max(Number((local && local.mtimeMs) || 0), Number((remote && remote.mtimeMs) || 0));
      if (newestMs > 0 && newestMs < cutoffMs) {
        unchangedCount++;
        continue;
      }
    }

    if (sameContent(local, remote)) {
      unchangedCount++;
      continue;
    }

    if (dir === 'push') {
      if (local) toPush.push(key);
      else if (base && remote && allowDelete(isChat, cfg)) toDeleteRemote.push(key);
      continue;
    }

    if (dir === 'pull_new') {
      // Smart app-open / background pull: pull ONLY genuinely new remote changes;
      // NEVER push and NEVER overwrite unpushed local edits!
      if (remote) {
        if (base && sameContent(remote, base)) {
          unchangedCount++;
        } else if (local && isSmartMergeKey(key)) {
          toMerge.push(key);
        } else if (!local || (base && sameContent(local, base))) {
          toPull.push(key);
        } else {
          deferredKeys.add(key);
          unchangedCount++;
        }
      } else if (base && local && remoteTombstone && sameContent(local, base) && allowDelete(isChat, cfg)) {
        toDeleteLocal.push(key);
      } else {
        unchangedCount++;
      }
      continue;
    }

    if (dir === 'pull') {
      if (remote) {
        if (local && isSmartMergeKey(key)) toMerge.push(key);
        else toPull.push(key);
      } else if (base && local && remoteTombstone && allowDelete(isChat, cfg)) {
        toDeleteLocal.push(key);
      }
      continue;
    }

    // Bidirectional 3-way merge
    if (!base && local && !remote) {
      toPush.push(key);
      continue;
    }
    if (!base && !local && remote) {
      toPull.push(key);
      continue;
    }
    if (base && !local && remote && sameContent(remote, base)) {
      if (allowDelete(isChat, cfg)) toDeleteRemote.push(key);
      else toPull.push(key);
      continue;
    }
    if (base && local && !remote && sameContent(local, base)) {
      if (remoteTombstone && allowDelete(isChat, cfg)) toDeleteLocal.push(key);
      else toPush.push(key);
      continue;
    }
    if (base && local && remote && sameContent(remote, base)) {
      toPush.push(key);
      continue;
    }
    if (base && local && remote && sameContent(local, base)) {
      toPull.push(key);
      continue;
    }
    if (!local && remote) {
      toPull.push(key);
      continue;
    }
    if (local && !remote) {
      toPush.push(key);
      continue;
    }

    // Both local and remote exist with different hashes (either concurrent edit or missing base)
    if (local && remote) {
      if (isSmartMergeKey(key)) {
        toMerge.push(key);
        continue;
      }
      const policy = cfg.conflictPolicy || 'newest';
      let resolution;
      if (policy === 'local_wins') {
        resolution = 'local_wins';
        toPush.push(key);
      } else if (policy === 'remote_wins') {
        resolution = 'remote_wins';
        toPull.push(key);
      } else if (policy === 'keep_both') {
        resolution = 'keep_both';
        toPull.push(key);
      } else {
        if ((local.mtimeMs || 0) > (remote.mtimeMs || 0)) {
          resolution = 'local_wins';
          toPush.push(key);
        } else {
          resolution = 'remote_wins';
          toPull.push(key);
        }
      }
      conflicts.push({
        key,
        resolution,
        localMtimeMs: local.mtimeMs || 0,
        remoteMtimeMs: remote.mtimeMs || 0
      });
    }
  }

  return {
    toPush,
    toPull,
    toMerge,
    toDeleteLocal,
    toDeleteRemote,
    conflicts,
    deferredKeys,
    unchangedCount,
    pushCount: toPush.length,
    pullCount: toPull.length,
    mergeCount: toMerge.length,
    deleteLocalCount: toDeleteLocal.length,
    deleteRemoteCount: toDeleteRemote.length,
    conflictCount: conflicts.length,
    hasChanges() {
      return Boolean(toPush.length || toPull.length || toMerge.length || toDeleteLocal.length || toDeleteRemote.length);
    },
    summaryText() {
      const m = toMerge.length ? `, ${toMerge.length} merged` : '';
      return `+${toPush.length} pushed, ${toPull.length} pulled${m}, ${toDeleteLocal.length + toDeleteRemote.length} deleted, ${conflicts.length} conflicts`;
    }
  };
}

module.exports = { planSync, normalizeDirection, isPullOnly, sameContent, isSmartMergeKey };
