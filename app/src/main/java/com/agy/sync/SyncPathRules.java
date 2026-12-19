package com.agy.sync;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * Shared key validation, ignore-pattern matching, and chat/file namespace rules.
 * Kept byte-for-byte consistent with sync-desktop/lib/path-rules.js.
 */
public final class SyncPathRules {

    public static final String CHATS_PREFIX = "chats/";
    public static final String FILES_PREFIX = "files/";
    public static final String SUMMARIES_KEY = "chats/summaries/summaries-export.json";
    public static final String PROJECT_REGISTRY_KEY = "chats/project-registry.json";
    public static final String PROJECT_DEFS_PREFIX = "chats/project-defs/";
    public static final String CHAT_DELTAS_PREFIX = "chats/chat-deltas/";

    /** Allowed top-level subdirectories under appDataDir for chat synchronization. */
    public static final Set<String> ALLOWED_CHAT_DIRS = new HashSet<>(Arrays.asList(
            "conversations",
            "annotations",
            "brain",
            "chapter_titles",
            "implicit",
            "knowledge"
    ));

    /**
     * Allowed single root files directly under appDataDir.
     * Excludes agyhub_summaries_proto.pb (volatile Go-map-randomized protobuf cache;
     * conversation_summaries.db already syncs cleanly via summaries-export.json).
     */
    public static final Set<String> ALLOWED_CHAT_ROOT_FILES = new HashSet<>();

    /** Machine-local or secret files/dirs that must NEVER be synced. */
    private static final Set<String> FORBIDDEN_CHAT_NAMES = new HashSet<>(Arrays.asList(
            "jetski-standalone-oauth-token",
            "installation_id",
            "cache",
            "crashes",
            "daemon",
            "builtin",
            "bin",
            "lib",
            "browser_recordings",
            "browser_sandbox",
            "presence",
            "sidecar_data",
            "knowledge.lock",
            "scratch",
            ".tempmediaStorage"
    ));

    private SyncPathRules() {
    }

    /** Validates a canonical sync key against traversal, null bytes, and invalid prefixes. */
    public static boolean isValidSyncKey(String key) {
        if (key == null || key.isEmpty() || key.length() > 1024) return false;
        if (key.startsWith("/") || key.endsWith("/") || key.contains("\\") || key.indexOf('\0') >= 0) {
            return false;
        }
        if (!key.startsWith(CHATS_PREFIX) && !key.startsWith(FILES_PREFIX)) {
            return false;
        }
        String[] parts = key.split("/");
        if (parts.length < 2) return false;
        if (key.startsWith(FILES_PREFIX) && parts.length < 3) return false;
        for (String seg : parts) {
            if (seg.isEmpty() || ".".equals(seg) || "..".equals(seg)) return false;
            for (int i = 0; i < seg.length(); i++) {
                char c = seg.charAt(i);
                if (c < 0x20 || c == 0x7f) return false;
            }
        }
        return true;
    }

    public static boolean isAllowedChatRelPath(String relPath, boolean skipSystemLogs) {
        if (relPath == null || relPath.isEmpty()) return false;
        String normalized = relPath.replace('\\', '/');
        if (normalized.startsWith("/")) normalized = normalized.substring(1);
        String[] parts = normalized.split("/");
        if (parts.length == 0) return false;

        for (String seg : parts) {
            if (FORBIDDEN_CHAT_NAMES.contains(seg)) return false;
            if (seg.endsWith(".lock") || seg.endsWith("-wal") || seg.endsWith("-shm") || seg.endsWith("-journal")) {
                return false;
            }
        }

        String top = parts[0];
        if (parts.length == 1) {
            return ALLOWED_CHAT_ROOT_FILES.contains(top);
        }
        if ("project-defs".equals(top)) {
            return parts.length == 2 && parts[1].endsWith(".json") && !"outside-of-project.json".equals(parts[1]);
        }
        if (!ALLOWED_CHAT_DIRS.contains(top)) {
            return false;
        }
        if (skipSystemLogs && "brain".equals(top)) {
            for (String seg : parts) {
                if (".system_generated".equals(seg) || ".user_uploaded".equals(seg)) return false;
            }
            String lower = parts[parts.length - 1].toLowerCase();
            if (lower.contains(".resolved") || lower.endsWith(".metadata.json")) {
                return false;
            }
            if (lower.endsWith(".png") || lower.endsWith(".jpg") || lower.endsWith(".jpeg")
                    || lower.endsWith(".webp") || lower.endsWith(".gif") || lower.endsWith(".mp4")
                    || lower.endsWith(".mov") || lower.endsWith(".webm") || lower.endsWith(".dll")
                    || lower.endsWith(".exe") || lower.endsWith(".pyd") || lower.endsWith(".so")
                    || lower.endsWith(".zip") || lower.endsWith(".tar") || lower.endsWith(".gz")
                    || lower.endsWith(".apk")) {
                return false;
            }
        }
        return true;
    }

    private static boolean matchesIgnorePattern(String pat, String normalized, String[] segments, String fileName) {
        if (pat == null || pat.isEmpty()) return false;
        if (pat.startsWith("**/")) {
            String sub = pat.substring(3);
            if (!sub.isEmpty() && matchesIgnorePattern(sub, normalized, segments, fileName)) return true;
        }
        if (pat.contains("/")) {
            if (globMatch(pat, normalized)) return true;
            StringBuilder prefix = new StringBuilder();
            for (int i = 0; i < segments.length - 1; i++) {
                if (i > 0) prefix.append('/');
                prefix.append(segments[i]);
                if (globMatch(pat, prefix.toString())) return true;
            }
            return false;
        }
        if (globMatch(pat, fileName)) return true;
        for (String seg : segments) {
            if (globMatch(pat, seg)) return true;
        }
        return false;
    }

    public static boolean isIgnoredFile(String relPath, List<String> patterns) {
        if (relPath == null || relPath.isEmpty()) return true;
        String normalized = relPath.replace('\\', '/');
        while (normalized.startsWith("/")) normalized = normalized.substring(1);
        while (normalized.endsWith("/")) normalized = normalized.substring(0, normalized.length() - 1);
        if (normalized.isEmpty()) return true;
        String[] segments = normalized.split("/");
        String fileName = segments[segments.length - 1];

        // Never sync sync metadata, git internals, or temp/trash artifacts (cannot be un-ignored)
        if (".sync-trash".equals(segments[0]) || ".agysync-tmp".equals(fileName)) return true;
        for (String seg : segments) {
            if (".git".equals(seg)) return true;
        }

        if (patterns == null) return false;
        boolean ignored = false;
        for (String rawPattern : patterns) {
            if (rawPattern == null) continue;
            String pat = rawPattern.trim().replace('\\', '/');
            if (pat.isEmpty() || pat.startsWith("#")) continue;
            boolean isNeg = false;
            if (pat.startsWith("!")) {
                isNeg = true;
                pat = pat.substring(1).trim();
            }
            if (pat.startsWith("/")) pat = pat.substring(1);
            if (pat.endsWith("/")) pat = pat.substring(0, pat.length() - 1);
            if (pat.isEmpty()) continue;

            if (matchesIgnorePattern(pat, normalized, segments, fileName)) {
                ignored = !isNeg;
            }
        }
        return ignored;
    }

    public static String sanitizeProjectName(String raw) {
        if (raw == null) return "";
        String s = raw.trim().replace('\\', '/');
        int slash = s.lastIndexOf('/');
        if (slash >= 0) s = s.substring(slash + 1);
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < s.length() && sb.length() < 120; i++) {
            char c = s.charAt(i);
            if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
                    || (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.' || c == ' ') {
                sb.append(c);
            } else {
                sb.append('_');
            }
        }
        String res = sb.toString().trim();
        if (".".equals(res) || "..".equals(res)) return "";
        return res;
    }

    /** Simple wildcard glob matcher supporting '*' and '?'. */
    public static boolean globMatch(String pattern, String text) {
        int pi = 0, ti = 0, starIdx = -1, matchIdx = 0;
        while (ti < text.length()) {
            if (pi < pattern.length() && (pattern.charAt(pi) == '?' || pattern.charAt(pi) == text.charAt(ti))) {
                pi++;
                ti++;
            } else if (pi < pattern.length() && pattern.charAt(pi) == '*') {
                starIdx = pi++;
                matchIdx = ti;
            } else if (starIdx != -1) {
                pi = starIdx + 1;
                ti = ++matchIdx;
            } else {
                return false;
            }
        }
        while (pi < pattern.length() && pattern.charAt(pi) == '*') {
            pi++;
        }
        return pi == pattern.length();
    }

    /** Parses .gitignore text preserving !negation rules and optional nested directory prefix. */
    public static List<String> parseGitIgnoreText(String text, List<String> basePatterns, String subdirPrefix) {
        List<String> merged = new ArrayList<>();
        if (basePatterns != null) merged.addAll(basePatterns);
        if (text == null || text.isEmpty()) return merged;
        String cleanPrefix = subdirPrefix != null ? subdirPrefix.trim().replace('\\', '/') : "";
        while (cleanPrefix.startsWith("/")) cleanPrefix = cleanPrefix.substring(1);
        while (cleanPrefix.endsWith("/")) cleanPrefix = cleanPrefix.substring(0, cleanPrefix.length() - 1);

        for (String line : text.split("\\r?\\n")) {
            String trimmed = line.trim();
            if (trimmed.isEmpty() || trimmed.startsWith("#")) continue;
            boolean isNeg = false;
            if (trimmed.startsWith("!")) {
                isNeg = true;
                trimmed = trimmed.substring(1).trim();
            }
            if (trimmed.startsWith("/")) trimmed = trimmed.substring(1);
            if (trimmed.endsWith("/")) trimmed = trimmed.substring(0, trimmed.length() - 1);
            if (trimmed.isEmpty()) continue;
            if (!cleanPrefix.isEmpty()) {
                trimmed = cleanPrefix + "/" + trimmed;
            }
            merged.add(isNeg ? ("!" + trimmed) : trimmed);
        }
        return merged;
    }

    /** Merges root + nested .gitignore rules with base ignore patterns for safe repo sync. */
    public static List<String> mergeGitIgnorePatterns(File projectRoot, List<String> basePatterns) {
        return mergeGitIgnorePatterns(projectRoot, basePatterns, null);
    }

    public static List<String> mergeGitIgnorePatterns(File projectRoot, List<String> basePatterns,
                                                      List<String> extraProjectPatterns) {
        List<String> merged = new ArrayList<>();
        if (basePatterns != null) merged.addAll(basePatterns);
        if (projectRoot != null && projectRoot.isDirectory()) {
            walkGitIgnores(projectRoot, "", 0, merged);
        }
        if (extraProjectPatterns != null) {
            for (String raw : extraProjectPatterns) {
                if (raw != null && !raw.trim().isEmpty()) {
                    merged.add(raw.trim());
                }
            }
        }
        return merged;
    }

    private static void walkGitIgnores(File dir, String relDir, int depth, List<String> merged) {
        if (depth > 5) return;
        File gitIgnore = new File(dir, ".gitignore");
        if (gitIgnore.isFile()) {
            StringBuilder sb = new StringBuilder();
            try (BufferedReader br = new BufferedReader(
                    new InputStreamReader(new FileInputStream(gitIgnore), StandardCharsets.UTF_8))) {
                String line;
                while ((line = br.readLine()) != null) {
                    sb.append(line).append('\n');
                }
                List<String> parsed = parseGitIgnoreText(sb.toString(), null, relDir);
                merged.addAll(parsed);
            } catch (Exception ignored) {
            }
        }
        File[] children = dir.listFiles();
        if (children == null) return;
        for (File child : children) {
            if (!child.isDirectory()) continue;
            String n = child.getName();
            if (".git".equals(n) || "node_modules".equals(n) || "build".equals(n)
                    || "dist".equals(n) || ".gradle".equals(n) || ".sync-trash".equals(n)) {
                continue;
            }
            String subRel = relDir.isEmpty() ? n : (relDir + "/" + n);
            if (isIgnoredFile(subRel, merged)) continue;
            walkGitIgnores(child, subRel, depth + 1, merged);
        }
    }

    private static final Pattern VIEW_TIME_PATTERN = Pattern.compile("last_user_view_time\\s*:\\s*\\{[^}]*\\}");
    private static final Pattern WHITESPACE_PATTERN = Pattern.compile("\\s+");

    public static boolean isConversationDbKey(String key) {
        return key != null && key.startsWith("chats/conversations/") && key.endsWith(".db");
    }

    public static boolean isConversationPbKey(String key) {
        return key != null && key.startsWith("chats/conversations/") && key.endsWith(".pb");
    }

    public static boolean isAnnotationKey(String key) {
        return key != null && key.startsWith("chats/annotations/") && key.endsWith(".pbtxt");
    }

    public static boolean isProjectDefKey(String key) {
        if (key == null || !key.startsWith(PROJECT_DEFS_PREFIX) || !key.endsWith(".json")) return false;
        return key.indexOf('/', PROJECT_DEFS_PREFIX.length()) < 0;
    }

    public static String computeProjectDefContentHash(byte[] jsonBytes) {
        if (jsonBytes == null || jsonBytes.length == 0) return "";
        try {
            JSONObject obj = new JSONObject(new String(jsonBytes, StandardCharsets.UTF_8));
            String id = obj.optString("id", "").trim();
            if (id.isEmpty()) return "";
            String line = "agy-pdef-v1\t" + id
                    + "\t" + obj.optString("name", "").trim()
                    + "\t" + (obj.optBoolean("isWorkspaceOnly", false) ? "1" : "0") + "\n";
            return sha256Hex(line.getBytes(StandardCharsets.UTF_8));
        } catch (Exception ignored) {
            return "";
        }
    }

    public static String conversationIdFromKey(String key) {
        if (isConversationDbKey(key) || isConversationPbKey(key)) {
            return key.substring("chats/conversations/".length(), key.length() - 3);
        }
        return "";
    }

    public static String extractChatIdFromKey(String key) {
        if (key == null || !key.startsWith(CHATS_PREFIX)) return "";
        if (isConversationDbKey(key) || isConversationPbKey(key)) {
            return key.substring("chats/conversations/".length(), key.length() - 3);
        }
        if (isAnnotationKey(key)) {
            return key.substring("chats/annotations/".length(), key.length() - ".pbtxt".length());
        }
        if (key.startsWith("chats/brain/")) {
            String rest = key.substring("chats/brain/".length());
            int slash = rest.indexOf('/');
            return slash > 0 ? rest.substring(0, slash) : "";
        }
        if (key.startsWith("chats/chapter_titles/") && key.endsWith(".pb")) {
            return key.substring("chats/chapter_titles/".length(), key.length() - 3);
        }
        if (key.startsWith("chats/implicit/") && key.endsWith(".pb")) {
            return key.substring("chats/implicit/".length(), key.length() - 3);
        }
        return "";
    }

    public static boolean isChatKeyExcludedByConfig(String key, SyncConfig cfg) {
        if (cfg == null || key == null || !key.startsWith(CHATS_PREFIX)) return false;
        if (cfg.skipLegacyPbChats && isConversationPbKey(key)) return true;
        if (cfg.excludedChatIds != null && !cfg.excludedChatIds.isEmpty()) {
            String cid = extractChatIdFromKey(key);
            if (!cid.isEmpty() && cfg.excludedChatIds.contains(cid)) return true;
        }
        return false;
    }

    public static boolean isLikelyTextBytes(byte[] buf) {
        if (buf == null || buf.length == 0 || buf.length > 15 * 1024 * 1024) return false;
        int limit = Math.min(buf.length, 8192);
        for (int i = 0; i < limit; i++) {
            if (buf[i] == 0) return false;
        }
        return true;
    }

    public static byte[] normalizeLineEndings(byte[] buf) {
        if (buf == null) return new byte[0];
        boolean hasCr = false;
        for (int i = 0; i < buf.length; i++) {
            if (buf[i] == '\r') {
                hasCr = true;
                break;
            }
        }
        if (!hasCr) return buf;
        ByteArrayOutputStream out = new ByteArrayOutputStream(buf.length);
        for (int i = 0; i < buf.length; i++) {
            if (buf[i] == '\r' && i + 1 < buf.length && buf[i + 1] == '\n') continue;
            out.write(buf[i]);
        }
        return out.toByteArray();
    }

    public static String computeNormalizedTextHash(byte[] buf) {
        return sha256Hex(normalizeLineEndings(buf));
    }

    public static String computeAnnotationContentHash(byte[] buf) {
        String text = new String(buf != null ? buf : new byte[0], StandardCharsets.UTF_8);
        text = VIEW_TIME_PATTERN.matcher(text).replaceAll("");
        text = text.replace("\r\n", "\n");
        text = WHITESPACE_PATTERN.matcher(text).replaceAll(" ").trim();
        return sha256Hex(("agy-ann-v1\n" + text).getBytes(StandardCharsets.UTF_8));
    }

    public static String computeProjectRegistryContentHash(byte[] jsonBytes) {
        if (jsonBytes == null || jsonBytes.length == 0) return "";
        try {
            JSONObject root = new JSONObject(new String(jsonBytes, StandardCharsets.UTF_8));
            JSONArray arr = root.optJSONArray("projects");
            List<JSONObject> list = new ArrayList<>();
            if (arr != null) {
                for (int i = 0; i < arr.length(); i++) {
                    JSONObject p = arr.optJSONObject(i);
                    if (p != null && !p.optString("name", "").trim().isEmpty()
                            && !p.optString("githubRepo", "").trim().isEmpty()) {
                        list.add(p);
                    }
                }
            }
            Collections.sort(list, new Comparator<JSONObject>() {
                @Override
                public int compare(JSONObject a, JSONObject b) {
                    return a.optString("name", "").compareTo(b.optString("name", ""));
                }
            });
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            md.update("agy-reg-v1\n".getBytes(StandardCharsets.UTF_8));
            for (JSONObject p : list) {
                String branch = p.optString("githubBranch", "main").trim();
                if (branch.isEmpty()) branch = "main";
                String line = p.optString("name", "").trim()
                        + "\t" + (p.optBoolean("enabled", true) ? "1" : "0")
                        + "\t" + p.optString("githubRepo", "").trim()
                        + "\t" + branch
                        + "\t" + p.optString("githubBasePath", "").trim()
                        + "\n";
                md.update(line.getBytes(StandardCharsets.UTF_8));
            }
            return toHex(md.digest());
        } catch (Exception ignored) {
            return "";
        }
    }

    public static boolean isChatDeltaKey(String key) {
        return key != null && key.startsWith(CHAT_DELTAS_PREFIX) && key.endsWith(".agydelta.gz");
    }

    public static String convKeyFromDeltaKey(String deltaKey) {
        if (!isChatDeltaKey(deltaKey)) return "";
        String rest = deltaKey.substring(CHAT_DELTAS_PREFIX.length());
        int slash = rest.indexOf('/');
        if (slash <= 0) return "";
        String convId = rest.substring(0, slash);
        return "chats/conversations/" + convId + ".db";
    }

    public static String makeChatDeltaKey(String convKey, int seq, int fromStep, int toStep, String toHash) {
        String convId = conversationIdFromKey(convKey);
        if (convId == null || convId.isEmpty()) convId = "chat";
        String seqStr = String.format(java.util.Locale.US, "%04d", Math.max(1, seq));
        String h = (toHash != null && toHash.length() >= 8) ? toHash.substring(0, 8) : "00000000";
        return CHAT_DELTAS_PREFIX + convId + "/" + seqStr + "-" + Math.max(0, fromStep) + "-" + Math.max(0, toStep) + "-" + h + ".agydelta.gz";
    }

    private static String sha256Hex(byte[] bytes) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            return toHex(md.digest(bytes != null ? bytes : new byte[0]));
        } catch (Exception e) {
            return "";
        }
    }

    private static String toHex(byte[] digest) {
        StringBuilder sb = new StringBuilder(digest.length * 2);
        for (byte b : digest) {
            sb.append(Character.forDigit((b >> 4) & 0xF, 16));
            sb.append(Character.forDigit(b & 0xF, 16));
        }
        return sb.toString();
    }
}
