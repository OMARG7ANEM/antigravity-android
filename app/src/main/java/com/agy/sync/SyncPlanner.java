package com.agy.sync;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeSet;

/**
 * Pure, deterministic Smart 3-way merge planner shared identically with sync-desktop/lib/planner.js.
 * - Compares canonical semantic contentHash when available (eliminating SQLite/CRLF/view-time ping-pong)
 * - Filters out excluded chat clutter and dedicated-repo projects from remote manifests
 * - Routes conversation .db, summaries-export.json, and project-registry.json conflicts to `toMerge`
 *   so new messages from both PC and Android are merged seamlessly without losing either side.
 */
public final class SyncPlanner {

    public static final String DIR_BIDIRECTIONAL = "bidirectional";
    public static final String DIR_PUSH = "push";
    public static final String DIR_PULL = "pull";
    public static final String DIR_PULL_NEW = "pull_new";

    public static final class Conflict {
        public final String key;
        public final String resolution; // "local_wins", "remote_wins", "keep_both"
        public final long localMtimeMs;
        public final long remoteMtimeMs;

        public Conflict(String key, String resolution, long localMtimeMs, long remoteMtimeMs) {
            this.key = key;
            this.resolution = resolution;
            this.localMtimeMs = localMtimeMs;
            this.remoteMtimeMs = remoteMtimeMs;
        }

        public JSONObject toJson() {
            JSONObject o = new JSONObject();
            try {
                o.put("key", key);
                o.put("resolution", resolution);
                o.put("localMtimeMs", localMtimeMs);
                o.put("remoteMtimeMs", remoteMtimeMs);
            } catch (Exception ignored) {
            }
            return o;
        }
    }

    public static final class Plan {
        public final List<String> toPush = new ArrayList<>();
        public final List<String> toPull = new ArrayList<>();
        public final List<String> toMerge = new ArrayList<>();
        public final List<String> toDeleteLocal = new ArrayList<>();
        public final List<String> toDeleteRemote = new ArrayList<>();
        public final List<Conflict> conflicts = new ArrayList<>();
        /** Keys skipped during pull_new because both local & remote changed (preserve prevBaseEntries!). */
        public final Set<String> deferredKeys = new TreeSet<>();
        public int unchangedCount = 0;

        public boolean hasChanges() {
            return !toPush.isEmpty() || !toPull.isEmpty() || !toMerge.isEmpty()
                    || !toDeleteLocal.isEmpty() || !toDeleteRemote.isEmpty();
        }

        public JSONObject toJson() {
            JSONObject o = new JSONObject();
            try {
                o.put("pushCount", toPush.size());
                o.put("pullCount", toPull.size());
                o.put("mergeCount", toMerge.size());
                o.put("deleteLocalCount", toDeleteLocal.size());
                o.put("deleteRemoteCount", toDeleteRemote.size());
                o.put("conflictCount", conflicts.size());
                o.put("unchangedCount", unchangedCount);
                o.put("toPush", new JSONArray(toPush));
                o.put("toPull", new JSONArray(toPull));
                o.put("toMerge", new JSONArray(toMerge));
                o.put("toDeleteLocal", new JSONArray(toDeleteLocal));
                o.put("toDeleteRemote", new JSONArray(toDeleteRemote));
                JSONArray cArr = new JSONArray();
                for (Conflict c : conflicts) cArr.put(c.toJson());
                o.put("conflicts", cArr);
            } catch (Exception ignored) {
            }
            return o;
        }

        public String summaryText() {
            String m = toMerge.isEmpty() ? "" : (", " + toMerge.size() + " merged");
            return "+" + toPush.size() + " pushed, "
                    + toPull.size() + " pulled" + m + ", "
                    + (toDeleteLocal.size() + toDeleteRemote.size()) + " deleted, "
                    + conflicts.size() + " conflicts";
        }
    }

    private SyncPlanner() {
    }

    public static Plan plan(
            Map<String, SyncManifest.Entry> baseMap,
            Map<String, SyncManifest.Entry> localMap,
            Map<String, SyncManifest.Entry> remoteMap,
            SyncConfig cfg,
            String direction
    ) {
        return plan(baseMap, localMap, remoteMap, cfg, direction, null);
    }

    public static Plan plan(
            Map<String, SyncManifest.Entry> baseMap,
            Map<String, SyncManifest.Entry> localMap,
            Map<String, SyncManifest.Entry> remoteMap,
            SyncConfig cfg,
            String direction,
            Set<String> excludedProjects
    ) {
        return plan(baseMap, localMap, remoteMap, cfg, direction, excludedProjects, null);
    }

    public static Plan plan(
            Map<String, SyncManifest.Entry> baseMap,
            Map<String, SyncManifest.Entry> localMap,
            Map<String, SyncManifest.Entry> remoteMap,
            SyncConfig cfg,
            String direction,
            Set<String> excludedProjects,
            Set<String> protectedLocalKeys
    ) {
        String dir = normalizeDirection(direction);
        Plan plan = new Plan();
        Set<String> allKeys = new TreeSet<>();
        if (baseMap != null) allKeys.addAll(baseMap.keySet());
        if (localMap != null) allKeys.addAll(localMap.keySet());
        if (remoteMap != null) allKeys.addAll(remoteMap.keySet());

        for (String key : allKeys) {
            if (!SyncPathRules.isValidSyncKey(key)) continue;
            // Never overwrite or delete a local file that exists on disk but was skipped due to size limit or lock!
            if (protectedLocalKeys != null && protectedLocalKeys.contains(key)) {
                plan.unchangedCount++;
                continue;
            }
            boolean isChat = key.startsWith(SyncPathRules.CHATS_PREFIX);
            if (isChat) {
                if (!cfg.syncChats && !SyncPathRules.PROJECT_REGISTRY_KEY.equals(key)) continue;
                if (!SyncPathRules.SUMMARIES_KEY.equals(key) && !SyncPathRules.PROJECT_REGISTRY_KEY.equals(key)) {
                    String rel = key.substring(SyncPathRules.CHATS_PREFIX.length());
                    if (!SyncPathRules.isAllowedChatRelPath(rel, cfg.skipSystemLogs)) continue;
                    if (SyncPathRules.isChatKeyExcludedByConfig(key, cfg)) {
                        plan.unchangedCount++;
                        continue;
                    }
                }
            } else {
                if (!cfg.syncFiles) continue;
                if (excludedProjects != null && !excludedProjects.isEmpty()
                        && key.startsWith(SyncPathRules.FILES_PREFIX)) {
                    String proj = SyncManifest.Entry.inferProject(key);
                    if (!proj.isEmpty() && excludedProjects.contains(proj)) continue;
                }
            }

            SyncManifest.Entry base = baseMap != null ? activeEntry(baseMap.get(key)) : null;
            SyncManifest.Entry local = localMap != null ? activeEntry(localMap.get(key)) : null;
            SyncManifest.Entry remote = remoteMap != null ? activeEntry(remoteMap.get(key)) : null;
            boolean remoteTombstone = remoteMap != null
                    && remoteMap.get(key) != null && remoteMap.get(key).deleted;

            // Selective recency filter for conversations: skip chats older than chatMaxAgeDays on BOTH sides
            if (isChat && cfg.chatMaxAgeDays > 0
                    && (SyncPathRules.isConversationDbKey(key) || SyncPathRules.isConversationPbKey(key))) {
                long cutoffMs = System.currentTimeMillis() - (long) cfg.chatMaxAgeDays * 86_400_000L;
                long newestMs = Math.max(local != null ? local.mtimeMs : 0L, remote != null ? remote.mtimeMs : 0L);
                if (newestMs > 0L && newestMs < cutoffMs) {
                    plan.unchangedCount++;
                    continue;
                }
            }

            if (sameContent(local, remote)) {
                plan.unchangedCount++;
                continue;
            }

            if (DIR_PUSH.equals(dir)) {
                if (local != null) {
                    plan.toPush.add(key);
                } else if (base != null && remote != null && allowDelete(isChat, cfg)) {
                    plan.toDeleteRemote.add(key);
                }
                continue;
            }

            if (DIR_PULL_NEW.equals(dir)) {
                // Smart app-open / background pull: pull ONLY genuinely new remote changes;
                // NEVER push and NEVER overwrite unpushed local edits!
                if (remote != null) {
                    if (base != null && sameContent(remote, base)) {
                        plan.unchangedCount++;
                    } else if (local != null && isSmartMergeKey(key)) {
                        plan.toMerge.add(key);
                    } else if (local == null || (base != null && sameContent(local, base))) {
                        plan.toPull.add(key);
                    } else {
                        plan.deferredKeys.add(key);
                        plan.unchangedCount++;
                    }
                } else if (base != null && local != null && remoteTombstone
                        && sameContent(local, base) && allowDelete(isChat, cfg)) {
                    plan.toDeleteLocal.add(key);
                } else {
                    plan.unchangedCount++;
                }
                continue;
            }

            if (DIR_PULL.equals(dir)) {
                if (remote != null) {
                    if (local != null && isSmartMergeKey(key)) {
                        plan.toMerge.add(key);
                    } else {
                        plan.toPull.add(key);
                    }
                } else if (base != null && local != null && remoteTombstone && allowDelete(isChat, cfg)) {
                    plan.toDeleteLocal.add(key);
                }
                continue;
            }

            // Bidirectional 3-way merge
            if (base == null && local != null && remote == null) {
                plan.toPush.add(key);
                continue;
            }
            if (base == null && local == null && remote != null) {
                plan.toPull.add(key);
                continue;
            }
            if (base != null && local == null && remote != null && sameContent(remote, base)) {
                if (allowDelete(isChat, cfg)) plan.toDeleteRemote.add(key);
                else plan.toPull.add(key);
                continue;
            }
            if (base != null && local != null && remote == null && sameContent(local, base)) {
                if (remoteTombstone && allowDelete(isChat, cfg)) plan.toDeleteLocal.add(key);
                else plan.toPush.add(key);
                continue;
            }
            if (base != null && local != null && remote != null && sameContent(remote, base)) {
                plan.toPush.add(key);
                continue;
            }
            if (base != null && local != null && remote != null && sameContent(local, base)) {
                plan.toPull.add(key);
                continue;
            }
            if (local == null && remote != null) {
                plan.toPull.add(key);
                continue;
            }
            if (local != null && remote == null) {
                plan.toPush.add(key);
                continue;
            }

            // Both local and remote exist with differing content
            if (local != null && remote != null) {
                if (isSmartMergeKey(key)) {
                    plan.toMerge.add(key);
                    continue;
                }
                String policy = cfg.conflictPolicy != null ? cfg.conflictPolicy : SyncConfig.CONFLICT_NEWEST;
                String resolution;
                if (SyncConfig.CONFLICT_LOCAL_WINS.equals(policy)) {
                    resolution = "local_wins";
                    plan.toPush.add(key);
                } else if (SyncConfig.CONFLICT_REMOTE_WINS.equals(policy)) {
                    resolution = "remote_wins";
                    plan.toPull.add(key);
                } else if (SyncConfig.CONFLICT_KEEP_BOTH.equals(policy)) {
                    resolution = "keep_both";
                    plan.toPull.add(key);
                } else {
                    if (local.mtimeMs > remote.mtimeMs) {
                        resolution = "local_wins";
                        plan.toPush.add(key);
                    } else {
                        resolution = "remote_wins";
                        plan.toPull.add(key);
                    }
                }
                plan.conflicts.add(new Conflict(key, resolution, local.mtimeMs, remote.mtimeMs));
            }
        }
        return plan;
    }

    public static boolean isSmartMergeKey(String key) {
        return SyncPathRules.SUMMARIES_KEY.equals(key)
                || SyncPathRules.PROJECT_REGISTRY_KEY.equals(key)
                || SyncPathRules.isConversationDbKey(key);
    }

    private static boolean allowDelete(boolean isChat, SyncConfig cfg) {
        return isChat ? cfg.propagateChatDeletes : cfg.propagateDeletes;
    }

    private static SyncManifest.Entry activeEntry(SyncManifest.Entry e) {
        if (e == null || e.deleted) return null;
        return e;
    }

    public static boolean sameContent(SyncManifest.Entry a, SyncManifest.Entry b) {
        if (a == null && b == null) return true;
        if (a == null || b == null) return false;
        if (a.contentHash != null && !a.contentHash.isEmpty()
                && b.contentHash != null && !b.contentHash.isEmpty()) {
            return a.contentHash.equals(b.contentHash);
        }
        return a.sha256 != null && a.sha256.equals(b.sha256);
    }

    public static String normalizeDirection(String d) {
        if (DIR_PUSH.equalsIgnoreCase(d)) return DIR_PUSH;
        if (DIR_PULL_NEW.equalsIgnoreCase(d)) return DIR_PULL_NEW;
        if (DIR_PULL.equalsIgnoreCase(d)) return DIR_PULL;
        return DIR_BIDIRECTIONAL;
    }

    public static boolean isPullOnly(String d) {
        return DIR_PULL.equalsIgnoreCase(d) || DIR_PULL_NEW.equalsIgnoreCase(d);
    }
}
