package com.agy.sync;

import android.content.ContentValues;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.net.Uri;
import android.util.Base64;
import android.util.Log;

import com.agy.util.IoUtil;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TreeSet;
import java.util.UUID;
import java.util.zip.GZIPInputStream;
import java.util.zip.GZIPOutputStream;

/**
 * Safe SQLite helpers for syncing Antigravity .db conversation files,
 * computing cross-platform semantic digests, merging messages/steps when
 * both devices edit the same conversation, and merging conversation_summaries.db
 * without locking the running language_server process.
 */
public final class SqliteSyncHelper {

    private static final String TAG = "SqliteSyncHelper";
    public static final String SUMMARIES_DB_NAME = "conversation_summaries.db";
    private static final byte[] DELTA_V2_MAGIC = new byte[]{0x41, 0x47, 0x59, 0x44, 0x32, 0x00}; // "AGYD2\0"

    private static final class RawStepRow {
        final int idx;
        final int stepType;
        final int status;
        final int hasSubtrajectory;
        final int stepFormat;
        final byte[] metadata;
        final byte[] errorDetails;
        final byte[] permissions;
        final byte[] taskDetails;
        final byte[] renderInfo;
        final byte[] stepPayload;

        RawStepRow(int idx, int stepType, int status, int hasSubtrajectory, int stepFormat,
                   byte[] metadata, byte[] errorDetails, byte[] permissions,
                   byte[] taskDetails, byte[] renderInfo, byte[] stepPayload) {
            this.idx = idx;
            this.stepType = stepType;
            this.status = status;
            this.hasSubtrajectory = hasSubtrajectory;
            this.stepFormat = stepFormat;
            this.metadata = metadata;
            this.errorDetails = errorDetails;
            this.permissions = permissions;
            this.taskDetails = taskDetails;
            this.renderInfo = renderInfo;
            this.stepPayload = stepPayload;
        }
    }

    private static final class RawGenRow {
        final int idx;
        final int size;
        final byte[] data;

        RawGenRow(int idx, int size, byte[] data) {
            this.idx = idx;
            this.size = size;
            this.data = data;
        }
    }

    private static final class RawSimpleRow {
        final int idx;
        final byte[] data;

        RawSimpleRow(int idx, byte[] data) {
            this.idx = idx;
            this.data = data;
        }
    }

    private static final class CountingOutputStream extends OutputStream {
        long count = 0L;

        @Override
        public void write(int b) {
            count++;
        }

        @Override
        public void write(byte[] b, int off, int len) {
            count += len;
        }
    }

    /** Measures exact gzip-compressed wire size without allocating a full compressed byte[] in RAM. */
    public static long measureGzipSize(byte[] raw) {
        if (raw == null || raw.length == 0) return 0L;
        CountingOutputStream counter = new CountingOutputStream();
        try (GZIPOutputStream gz = new GZIPOutputStream(counter)) {
            gz.write(raw);
            gz.finish();
        } catch (IOException ignored) {
            return raw.length;
        }
        return counter.count;
    }

    public static final class ConversationDigest {
        public final String contentHash;
        public final int stepCount;
        public final int genCount;
        public final int execCount;
        public final int parentCount;
        public final int battleCount;

        public ConversationDigest(String contentHash, int stepCount) {
            this(contentHash, stepCount, 0, 0, 0, 0);
        }

        public ConversationDigest(String contentHash, int stepCount, int genCount,
                                  int execCount, int parentCount, int battleCount) {
            this.contentHash = contentHash != null ? contentHash : "";
            this.stepCount = Math.max(0, stepCount);
            this.genCount = Math.max(0, genCount);
            this.execCount = Math.max(0, execCount);
            this.parentCount = Math.max(0, parentCount);
            this.battleCount = Math.max(0, battleCount);
        }
    }

    public static final class ConversationRowIndex {
        public final String contentHash;
        public final int stepCount;
        public final int nextStepIdx;
        public final int nextGenIdx;
        public final int nextExecIdx;
        public final int nextParentIdx;
        public final int nextBattleIdx;
        public final List<String> trajectoryMetaIds;
        public final Map<String, String> steps;
        public final Map<String, String> genMetadata;
        public final Map<String, String> executorMetadata;
        public final Map<String, String> parentReferences;
        public final Map<String, String> battleModeInfos;

        public ConversationRowIndex(
                String contentHash, int stepCount,
                int nextStepIdx, int nextGenIdx, int nextExecIdx, int nextParentIdx, int nextBattleIdx,
                List<String> trajectoryMetaIds,
                Map<String, String> steps, Map<String, String> genMetadata,
                Map<String, String> executorMetadata, Map<String, String> parentReferences,
                Map<String, String> battleModeInfos
        ) {
            this.contentHash = contentHash != null ? contentHash : "";
            this.stepCount = Math.max(0, stepCount);
            this.nextStepIdx = Math.max(0, nextStepIdx);
            this.nextGenIdx = Math.max(0, nextGenIdx);
            this.nextExecIdx = Math.max(0, nextExecIdx);
            this.nextParentIdx = Math.max(0, nextParentIdx);
            this.nextBattleIdx = Math.max(0, nextBattleIdx);
            this.trajectoryMetaIds = trajectoryMetaIds != null ? trajectoryMetaIds : new ArrayList<String>();
            this.steps = steps != null ? steps : new HashMap<String, String>();
            this.genMetadata = genMetadata != null ? genMetadata : new HashMap<String, String>();
            this.executorMetadata = executorMetadata != null ? executorMetadata : new HashMap<String, String>();
            this.parentReferences = parentReferences != null ? parentReferences : new HashMap<String, String>();
            this.battleModeInfos = battleModeInfos != null ? battleModeInfos : new HashMap<String, String>();
        }

        public JSONObject toJson() {
            JSONObject o = new JSONObject();
            try {
                o.put("v", 1);
                o.put("contentHash", contentHash);
                o.put("stepCount", stepCount);
                o.put("nextStepIdx", nextStepIdx);
                o.put("nextGenIdx", nextGenIdx);
                o.put("nextExecIdx", nextExecIdx);
                o.put("nextParentIdx", nextParentIdx);
                o.put("nextBattleIdx", nextBattleIdx);
                JSONArray tm = new JSONArray();
                for (String id : trajectoryMetaIds) tm.put(id);
                o.put("trajectory_meta_ids", tm);
                o.put("steps", mapToJsonObj(steps));
                o.put("gen_metadata", mapToJsonObj(genMetadata));
                o.put("executor_metadata", mapToJsonObj(executorMetadata));
                o.put("parent_references", mapToJsonObj(parentReferences));
                o.put("battle_mode_infos", mapToJsonObj(battleModeInfos));
            } catch (Exception ignored) {
            }
            return o;
        }

        public static ConversationRowIndex fromJson(JSONObject o) {
            if (o == null || o.optInt("v", 0) != 1) return null;
            String ch = o.optString("contentHash", "");
            JSONObject stObj = o.optJSONObject("steps");
            if (ch.isEmpty() || stObj == null) return null;
            List<String> tids = new ArrayList<>();
            JSONArray tm = o.optJSONArray("trajectory_meta_ids");
            if (tm != null) {
                for (int i = 0; i < tm.length(); i++) tids.add(tm.optString(i, ""));
            }
            return new ConversationRowIndex(
                    ch,
                    o.optInt("stepCount", 0),
                    o.optInt("nextStepIdx", 0),
                    o.optInt("nextGenIdx", 0),
                    o.optInt("nextExecIdx", 0),
                    o.optInt("nextParentIdx", 0),
                    o.optInt("nextBattleIdx", 0),
                    tids,
                    jsonObjToMap(stObj),
                    jsonObjToMap(o.optJSONObject("gen_metadata")),
                    jsonObjToMap(o.optJSONObject("executor_metadata")),
                    jsonObjToMap(o.optJSONObject("parent_references")),
                    jsonObjToMap(o.optJSONObject("battle_mode_infos"))
            );
        }

        private static JSONObject mapToJsonObj(Map<String, String> m) throws Exception {
            JSONObject obj = new JSONObject();
            for (Map.Entry<String, String> e : m.entrySet()) {
                obj.put(e.getKey(), e.getValue());
            }
            return obj;
        }

        private static Map<String, String> jsonObjToMap(JSONObject obj) {
            Map<String, String> m = new HashMap<>();
            if (obj == null) return m;
            Iterator<String> keys = obj.keys();
            while (keys.hasNext()) {
                String k = keys.next();
                m.put(k, obj.optString(k, ""));
            }
            return m;
        }
    }

    public static final class DeltaPacket {
        public final byte[] gzippedBytes;
        public final int rawJsonSize;
        public final int fromStep;
        public final int startStepIdx;
        public final int toStep;
        public final String toHash;
        public final int genCount;
        public final int execCount;
        public final int parentCount;
        public final int battleCount;
        public final int stepRowsCount;
        public final boolean exactDiff;
        public final ConversationRowIndex rowIndex;

        public DeltaPacket(byte[] gzippedBytes, int rawJsonSize, int fromStep, int startStepIdx,
                           int toStep, String toHash, int genCount, int execCount,
                           int parentCount, int battleCount, int stepRowsCount,
                           boolean exactDiff, ConversationRowIndex rowIndex) {
            this.gzippedBytes = gzippedBytes;
            this.rawJsonSize = rawJsonSize;
            this.fromStep = fromStep;
            this.startStepIdx = startStepIdx;
            this.toStep = toStep;
            this.toHash = toHash != null ? toHash : "";
            this.genCount = genCount;
            this.execCount = execCount;
            this.parentCount = parentCount;
            this.battleCount = battleCount;
            this.stepRowsCount = stepRowsCount;
            this.exactDiff = exactDiff;
            this.rowIndex = rowIndex;
        }
    }

    public static final class DeltaApplyResult {
        public final byte[] dbBytes;
        public final ConversationDigest digest;
        public final ConversationRowIndex rowIndex;

        public DeltaApplyResult(byte[] dbBytes, ConversationDigest digest, ConversationRowIndex rowIndex) {
            this.dbBytes = dbBytes;
            this.digest = digest;
            this.rowIndex = rowIndex;
        }
    }

    public static final class CustomMergeResult {
        public final byte[] mergedBytes;
        public final String contentHash;
        public final int mergedSteps;
        public final ConversationDigest digest;
        public final ConversationRowIndex rowIndex;
        public final int selectedLocalCount;
        public final int selectedRemoteCount;

        public CustomMergeResult(byte[] mergedBytes, String contentHash, int mergedSteps,
                                 ConversationDigest digest, ConversationRowIndex rowIndex,
                                 int selectedLocalCount, int selectedRemoteCount) {
            this.mergedBytes = mergedBytes;
            this.contentHash = contentHash != null ? contentHash : "";
            this.mergedSteps = mergedSteps;
            this.digest = digest;
            this.rowIndex = rowIndex;
            this.selectedLocalCount = selectedLocalCount;
            this.selectedRemoteCount = selectedRemoteCount;
        }
    }

    private static final class MessageBlock {
        final String id;
        final String side;
        final String role;
        final long timestampMs;
        final String text;
        final List<Integer> stepIdxs;

        MessageBlock(String id, String side, String role, long timestampMs, String text, List<Integer> stepIdxs) {
            this.id = id;
            this.side = side;
            this.role = role;
            this.timestampMs = timestampMs;
            this.text = text;
            this.stepIdxs = stepIdxs;
        }

        JSONObject toJson() {
            JSONObject o = new JSONObject();
            try {
                o.put("id", id);
                o.put("side", side);
                o.put("role", role);
                o.put("timestampMs", timestampMs);
                o.put("text", text);
                o.put("stepCount", stepIdxs.size());
                JSONArray arr = new JSONArray();
                for (int idx : stepIdxs) arr.put(idx);
                o.put("stepIdxs", arr);
            } catch (Exception ignored) {
            }
            return o;
        }
    }

    private static final class GenRemapResult {
        final boolean touchesTail;
        final int keptTailCount;
        final byte[] data;

        GenRemapResult(boolean touchesTail, int keptTailCount, byte[] data) {
            this.touchesTail = touchesTail;
            this.keptTailCount = keptTailCount;
            this.data = data;
        }
    }

    public static final class MergeResult {
        public final String status; // "unchanged", "fast_forward_remote", "local_ahead", "merged"
        public final byte[] mergedBytes;
        public final String contentHash;
        public final int localSteps;
        public final int remoteSteps;
        public final int mergedSteps;
        public final int commonPrefix;
        public final int addedFromLocal;
        public final int addedFromRemote;

        public MergeResult(String status, byte[] mergedBytes, String contentHash,
                           int localSteps, int remoteSteps, int mergedSteps,
                           int commonPrefix, int addedFromLocal, int addedFromRemote) {
            this.status = status;
            this.mergedBytes = mergedBytes;
            this.contentHash = contentHash != null ? contentHash : "";
            this.localSteps = localSteps;
            this.remoteSteps = remoteSteps;
            this.mergedSteps = mergedSteps;
            this.commonPrefix = commonPrefix;
            this.addedFromLocal = addedFromLocal;
            this.addedFromRemote = addedFromRemote;
        }
    }

    private static final class StepSignature {
        int idx;
        int stepType;
        int status;
        int payloadLen;
        long timestampMs;
        String stepUuid;
        String rowHash;
    }

    private static final class GenShiftResult {
        final boolean touchesTail;
        final byte[] data;

        GenShiftResult(boolean touchesTail, byte[] data) {
            this.touchesTail = touchesTail;
            this.data = data;
        }
    }

    private SqliteSyncHelper() {
    }

    // ---- SHA-256 & Canonical Hash Framing (Byte-Identical with Node sqlite-helper.js) ----

    private static String sha256Hex(byte[] bytes) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] digest = md.digest(bytes != null ? bytes : new byte[0]);
            return toHex(digest);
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

    private static void feedStr(MessageDigest md, String val) {
        if (val == null) {
            md.update("N\n".getBytes(StandardCharsets.UTF_8));
            return;
        }
        byte[] b = val.getBytes(StandardCharsets.UTF_8);
        md.update(("S" + b.length + ":").getBytes(StandardCharsets.UTF_8));
        md.update(b);
        md.update((byte) '\n');
    }

    private static void feedBlob(MessageDigest md, byte[] val) {
        if (val == null) {
            md.update("N\n".getBytes(StandardCharsets.UTF_8));
            return;
        }
        md.update(("B" + sha256Hex(val) + "\n").getBytes(StandardCharsets.UTF_8));
    }

    // ---- Minimal Protobuf Helpers (steps.metadata & gen_metadata.data) ----

    private static long[] readVarint(byte[] buf, int pos) {
        long val = 0L;
        int shift = 0;
        int i = pos;
        while (i < buf.length && (i - pos) < 10) {
            int b = buf[i++] & 0xFF;
            val |= ((long) (b & 0x7F)) << shift;
            if ((b & 0x80) == 0) return new long[]{val, i};
            shift += 7;
        }
        return null;
    }

    private static void writeVarint(ByteArrayOutputStream out, long n) {
        long v = Math.max(0L, n);
        while ((v & ~0x7FL) != 0L) {
            out.write((int) ((v & 0x7FL) | 0x80L));
            v >>>= 7;
        }
        out.write((int) v);
    }

    private static void extractStepMetaInfo(byte[] buf, StepSignature sig) {
        sig.timestampMs = 0L;
        sig.stepUuid = "";
        if (buf == null || buf.length == 0) return;
        int i = 0;
        while (i < buf.length) {
            long[] tagRes = readVarint(buf, i);
            if (tagRes == null) break;
            i = (int) tagRes[1];
            int tag = (int) tagRes[0];
            int fieldNum = tag >>> 3;
            int wireType = tag & 7;
            if (wireType == 0) {
                long[] v = readVarint(buf, i);
                if (v == null) break;
                i = (int) v[1];
            } else if (wireType == 1) {
                i += 8;
            } else if (wireType == 2) {
                long[] lenRes = readVarint(buf, i);
                if (lenRes == null) break;
                int len = (int) lenRes[0];
                i = (int) lenRes[1];
                if (len < 0 || i + len > buf.length) break;
                int subStart = i;
                int subEnd = i + len;
                i = subEnd;
                if (fieldNum == 1 && sig.timestampMs == 0L) {
                    int j = subStart;
                    long sec = 0L;
                    long nanos = 0L;
                    while (j < subEnd) {
                        long[] st = readVarint(buf, j);
                        if (st == null) break;
                        j = (int) st[1];
                        int sf = ((int) st[0]) >>> 3;
                        int sw = ((int) st[0]) & 7;
                        if (sw == 0) {
                            long[] sv = readVarint(buf, j);
                            if (sv == null) break;
                            j = (int) sv[1];
                            if (sf == 1) sec = sv[0];
                            else if (sf == 2) nanos = sv[0];
                        } else {
                            break;
                        }
                    }
                    if (sec > 0L) {
                        sig.timestampMs = sec * 1000L + (nanos / 1_000_000L);
                    }
                } else if (fieldNum == 12 && sig.stepUuid.isEmpty() && len <= 128) {
                    sig.stepUuid = new String(buf, subStart, len, StandardCharsets.UTF_8);
                }
            } else if (wireType == 5) {
                i += 4;
            } else {
                break;
            }
        }
    }

    private static GenShiftResult shiftGenMetadataStepIndices(byte[] buf, int commonPrefix, int shiftOffset) {
        if (buf == null || buf.length == 0) {
            return new GenShiftResult(false, buf != null ? buf : new byte[0]);
        }
        ByteArrayOutputStream out = new ByteArrayOutputStream(buf.length + 16);
        boolean touchesTail = false;
        int i = 0;

        while (i < buf.length) {
            int fieldStart = i;
            long[] tagRes = readVarint(buf, i);
            if (tagRes == null) return new GenShiftResult(false, buf);
            i = (int) tagRes[1];
            int tag = (int) tagRes[0];
            int fieldNum = tag >>> 3;
            int wireType = tag & 7;

            if (wireType == 0) {
                long[] v = readVarint(buf, i);
                if (v == null) return new GenShiftResult(false, buf);
                i = (int) v[1];
                out.write(buf, fieldStart, i - fieldStart);
            } else if (wireType == 1) {
                if (i + 8 > buf.length) return new GenShiftResult(false, buf);
                i += 8;
                out.write(buf, fieldStart, i - fieldStart);
            } else if (wireType == 2) {
                long[] lenRes = readVarint(buf, i);
                if (lenRes == null) return new GenShiftResult(false, buf);
                int len = (int) lenRes[0];
                i = (int) lenRes[1];
                if (len < 0 || i + len > buf.length) return new GenShiftResult(false, buf);
                int payStart = i;
                int payEnd = i + len;
                i = payEnd;

                if (fieldNum == 2) {
                    ByteArrayOutputStream shiftedPayload = new ByteArrayOutputStream(len + 8);
                    int p = payStart;
                    boolean parseOk = true;
                    while (p < payEnd) {
                        long[] iv = readVarint(buf, p);
                        if (iv == null) {
                            parseOk = false;
                            break;
                        }
                        p = (int) iv[1];
                        long idxVal = iv[0];
                        if (idxVal >= commonPrefix) {
                            touchesTail = true;
                            writeVarint(shiftedPayload, idxVal + shiftOffset);
                        } else {
                            writeVarint(shiftedPayload, idxVal);
                        }
                    }
                    if (parseOk && touchesTail && shiftOffset > 0) {
                        byte[] np = shiftedPayload.toByteArray();
                        writeVarint(out, tag);
                        writeVarint(out, np.length);
                        out.write(np, 0, np.length);
                    } else {
                        out.write(buf, fieldStart, i - fieldStart);
                    }
                } else {
                    out.write(buf, fieldStart, i - fieldStart);
                }
            } else if (wireType == 5) {
                if (i + 4 > buf.length) return new GenShiftResult(false, buf);
                i += 4;
                out.write(buf, fieldStart, i - fieldStart);
            } else {
                return new GenShiftResult(false, buf);
            }
        }
        return new GenShiftResult(touchesTail, out.toByteArray());
    }

    // ---- Standalone SQLite Copy & Atomic Write ----

    public static byte[] readStandaloneDbBytes(File sourceDb, File tempRoot) throws IOException {
        File wal = new File(sourceDb.getParentFile(), sourceDb.getName() + "-wal");
        if (!wal.isFile() || wal.length() == 0) {
            return readAllBytes(sourceDb);
        }

        // Never copy -shm (SQLite rebuilds -shm cleanly from -wal in the temp directory).
        // Never silently fall back to raw sourceDb when -wal is non-empty, as that would
        // drop recent uncommitted WAL steps and make sync think this device has an older chat!
        Throwable lastErr = null;
        for (int attempt = 0; attempt < 3; attempt++) {
            if (attempt > 0) {
                try {
                    Thread.sleep(attempt * 100L);
                } catch (InterruptedException ie) {
                    Thread.currentThread().interrupt();
                }
            }
            File workDir = new File(tempRoot, "wal-" + UUID.randomUUID().toString());
            if (!workDir.mkdirs() && !workDir.isDirectory()) {
                lastErr = new IOException("Cannot create temp WAL workDir");
                continue;
            }
            SQLiteDatabase db = null;
            try {
                File tmpDb = new File(workDir, sourceDb.getName());
                copyFile(sourceDb, tmpDb);
                if (wal.isFile() && wal.length() > 0) {
                    copyFile(wal, new File(workDir, wal.getName()));
                }
                db = SQLiteDatabase.openDatabase(tmpDb.getAbsolutePath(), null, SQLiteDatabase.OPEN_READWRITE);
                Cursor c = db.rawQuery("PRAGMA wal_checkpoint(TRUNCATE)", null);
                if (c != null) {
                    try {
                        c.moveToFirst();
                    } finally {
                        c.close();
                    }
                }
                db.close();
                db = null;
                return readAllBytes(tmpDb);
            } catch (Throwable t) {
                lastErr = t;
                Log.w(TAG, "WAL checkpoint attempt " + (attempt + 1) + " failed for " + sourceDb.getName() + ": " + t.getMessage());
                if (db != null) {
                    try {
                        db.close();
                    } catch (Throwable ignored) {
                    }
                }
            } finally {
                deleteRecursive(workDir);
            }
        }
        throw new IOException("Failed to snapshot live WAL database " + sourceDb.getName()
                + ": " + (lastErr != null ? lastErr.getMessage() : "locked"), lastErr);
    }

    public static void writeDbAtomically(File targetDb, byte[] data) throws IOException {
        File parent = targetDb.getParentFile();
        if (parent != null && !parent.exists() && !parent.mkdirs() && !parent.isDirectory()) {
            throw new IOException("Cannot create parent dir: " + parent);
        }
        File wal = new File(parent, targetDb.getName() + "-wal");
        File shm = new File(parent, targetDb.getName() + "-shm");
        File journal = new File(parent, targetDb.getName() + "-journal");
        for (int attempt = 0; attempt < 3; attempt++) {
            if (attempt > 0) {
                try {
                    Thread.sleep(attempt * 80L);
                } catch (InterruptedException ie) {
                    Thread.currentThread().interrupt();
                }
            }
            IoUtil.deleteQuietly(wal);
            IoUtil.deleteQuietly(shm);
            IoUtil.deleteQuietly(journal);
            if (!wal.exists() || wal.length() == 0) break;
        }
        if (wal.exists() && wal.length() > 0) {
            throw new IOException("Cannot overwrite " + targetDb.getName()
                    + " while its -wal file is actively held open");
        }

        File tmp = new File(parent, targetDb.getName() + ".agysync-tmp");
        try (FileOutputStream out = new FileOutputStream(tmp)) {
            out.write(data);
            out.flush();
            out.getFD().sync();
        }
        if (!tmp.renameTo(targetDb)) {
            if (!targetDb.delete() || !tmp.renameTo(targetDb)) {
                IoUtil.deleteQuietly(tmp);
                throw new IOException("Atomic rename failed for " + targetDb);
            }
        }
        IoUtil.deleteQuietly(wal);
        IoUtil.deleteQuietly(shm);
    }

    // ---- Semantic Conversation .db Fingerprinting ----

    private static Set<String> getTableSet(SQLiteDatabase db) {
        Set<String> set = new HashSet<>();
        Cursor c = db.rawQuery("SELECT name FROM sqlite_master WHERE type='table'", null);
        if (c != null) {
            try {
                while (c.moveToNext()) set.add(c.getString(0));
            } finally {
                c.close();
            }
        }
        return set;
    }

    private static ConversationDigest computeConversationDigestFromDb(SQLiteDatabase db) throws Exception {
        Set<String> tables = getTableSet(db);
        if (!tables.contains("steps")) return null;

        MessageDigest md = MessageDigest.getInstance("SHA-256");
        md.update("agy-conv-v1\n".getBytes(StandardCharsets.UTF_8));

        md.update("T:trajectory_meta\n".getBytes(StandardCharsets.UTF_8));
        if (tables.contains("trajectory_meta")) {
            Cursor c = db.rawQuery("SELECT trajectory_id, cascade_id, trajectory_type, source FROM trajectory_meta ORDER BY trajectory_id ASC", null);
            if (c != null) {
                try {
                    while (c.moveToNext()) {
                        feedStr(md, c.isNull(0) ? null : c.getString(0));
                        feedStr(md, c.isNull(1) ? null : c.getString(1));
                        feedStr(md, String.valueOf(c.isNull(2) ? 0 : c.getLong(2)));
                        feedStr(md, String.valueOf(c.isNull(3) ? 0 : c.getLong(3)));
                    }
                } finally {
                    c.close();
                }
            }
        }

        md.update("T:steps\n".getBytes(StandardCharsets.UTF_8));
        int stepCount = 0;
        Cursor sc = db.rawQuery(
                "SELECT idx, step_type, status, has_subtrajectory, step_format, "
                        + "metadata, error_details, permissions, task_details, render_info, step_payload "
                        + "FROM steps ORDER BY idx ASC", null);
        if (sc != null) {
            try {
                while (sc.moveToNext()) {
                    stepCount++;
                    feedStr(md, String.valueOf(sc.isNull(0) ? 0 : sc.getLong(0)));
                    feedStr(md, String.valueOf(sc.isNull(1) ? 0 : sc.getLong(1)));
                    feedStr(md, String.valueOf(sc.isNull(2) ? 0 : sc.getLong(2)));
                    feedStr(md, (!sc.isNull(3) && sc.getInt(3) != 0) ? "1" : "0");
                    feedStr(md, String.valueOf(sc.isNull(4) ? 0 : sc.getLong(4)));
                    feedBlob(md, sc.isNull(5) ? null : sc.getBlob(5));
                    feedBlob(md, sc.isNull(6) ? null : sc.getBlob(6));
                    feedBlob(md, sc.isNull(7) ? null : sc.getBlob(7));
                    feedBlob(md, sc.isNull(8) ? null : sc.getBlob(8));
                    feedBlob(md, sc.isNull(9) ? null : sc.getBlob(9));
                    feedBlob(md, sc.isNull(10) ? null : sc.getBlob(10));
                }
            } finally {
                sc.close();
            }
        }

        md.update("T:gen_metadata\n".getBytes(StandardCharsets.UTF_8));
        int genCount = 0;
        if (tables.contains("gen_metadata")) {
            Cursor c = db.rawQuery("SELECT idx, size, data FROM gen_metadata ORDER BY idx ASC", null);
            if (c != null) {
                try {
                    while (c.moveToNext()) {
                        genCount++;
                        feedStr(md, String.valueOf(c.isNull(0) ? 0 : c.getLong(0)));
                        feedStr(md, String.valueOf(c.isNull(1) ? 0 : c.getLong(1)));
                        feedBlob(md, c.isNull(2) ? null : c.getBlob(2));
                    }
                } finally {
                    c.close();
                }
            }
        }

        md.update("T:executor_metadata\n".getBytes(StandardCharsets.UTF_8));
        int execCount = tables.contains("executor_metadata")
                ? feedSimpleIdxTableDigest(db, "executor_metadata", md) : 0;

        md.update("T:parent_references\n".getBytes(StandardCharsets.UTF_8));
        int parentCount = tables.contains("parent_references")
                ? feedSimpleIdxTableDigest(db, "parent_references", md) : 0;

        md.update("T:battle_mode_infos\n".getBytes(StandardCharsets.UTF_8));
        int battleCount = tables.contains("battle_mode_infos")
                ? feedSimpleIdxTableDigest(db, "battle_mode_infos", md) : 0;

        return new ConversationDigest(toHex(md.digest()), stepCount, genCount, execCount, parentCount, battleCount);
    }

    private static int feedSimpleIdxTableDigest(SQLiteDatabase db, String tableName, MessageDigest md) {
        int count = 0;
        Cursor c = db.rawQuery("SELECT idx, data FROM \"" + tableName + "\" ORDER BY idx ASC", null);
        if (c != null) {
            try {
                while (c.moveToNext()) {
                    count++;
                    feedStr(md, String.valueOf(c.isNull(0) ? 0 : c.getLong(0)));
                    feedBlob(md, c.isNull(1) ? null : c.getBlob(1));
                }
            } finally {
                c.close();
            }
        }
        return count;
    }

    /**
     * Deterministic prefix hash over steps[0 .. upToIdx-1], byte-identical with Node sqlite-helper.js.
     */
    private static String computeStepsPrefixHashFromDb(SQLiteDatabase db, int upToIdx) throws Exception {
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        md.update("agy-prefix-v1\n".getBytes(StandardCharsets.UTF_8));
        int limit = Math.max(0, upToIdx);
        if (limit > 0) {
            Cursor sc = db.rawQuery(
                    "SELECT idx, step_type, status, has_subtrajectory, step_format, "
                            + "metadata, error_details, permissions, task_details, render_info, step_payload "
                            + "FROM steps WHERE idx < ? ORDER BY idx ASC",
                    new String[]{String.valueOf(limit)});
            if (sc != null) {
                try {
                    while (sc.moveToNext()) {
                        feedStr(md, String.valueOf(sc.isNull(0) ? 0 : sc.getLong(0)));
                        feedStr(md, String.valueOf(sc.isNull(1) ? 0 : sc.getLong(1)));
                        feedStr(md, String.valueOf(sc.isNull(2) ? 0 : sc.getLong(2)));
                        feedStr(md, (!sc.isNull(3) && sc.getInt(3) != 0) ? "1" : "0");
                        feedStr(md, String.valueOf(sc.isNull(4) ? 0 : sc.getLong(4)));
                        feedBlob(md, sc.isNull(5) ? null : sc.getBlob(5));
                        feedBlob(md, sc.isNull(6) ? null : sc.getBlob(6));
                        feedBlob(md, sc.isNull(7) ? null : sc.getBlob(7));
                        feedBlob(md, sc.isNull(8) ? null : sc.getBlob(8));
                        feedBlob(md, sc.isNull(9) ? null : sc.getBlob(9));
                        feedBlob(md, sc.isNull(10) ? null : sc.getBlob(10));
                    }
                } finally {
                    sc.close();
                }
            }
        }
        return toHex(md.digest());
    }

    private static void putNullableB64(JSONObject o, String field, byte[] blob) throws Exception {
        if (blob == null) o.put(field, JSONObject.NULL);
        else o.put(field, Base64.encodeToString(blob, Base64.NO_WRAP));
    }

    private static byte[] optNullableB64(JSONObject o, String field) {
        if (o == null || o.isNull(field)) return null;
        String s = o.optString(field, "");
        if (s.isEmpty()) return new byte[0];
        return Base64.decode(s, Base64.DEFAULT);
    }

    private static int findMinGenIdxForStep(SQLiteDatabase db, int startStepIdx, int totalGenCount) {
        int minIdx = -1;
        Cursor c = db.rawQuery("SELECT idx, data FROM gen_metadata ORDER BY idx ASC", null);
        if (c != null) {
            try {
                while (c.moveToNext()) {
                    byte[] data = c.isNull(1) ? null : c.getBlob(1);
                    if (shiftGenMetadataStepIndices(data, startStepIdx, 0).touchesTail) {
                        minIdx = c.isNull(0) ? 0 : c.getInt(0);
                        break;
                    }
                }
            } finally {
                c.close();
            }
        }
        if (minIdx >= 0) return Math.max(0, minIdx - 2);
        return Math.max(0, totalGenCount - 5);
    }

    private static List<RawSimpleRow> readSimpleIdxRowsRaw(SQLiteDatabase db, Set<String> tables, String tbl, int startIdx) {
        List<RawSimpleRow> list = new ArrayList<>();
        if (!tables.contains(tbl)) return list;
        Cursor c = db.rawQuery("SELECT idx, data FROM \"" + tbl + "\" WHERE idx >= ? ORDER BY idx ASC",
                new String[]{String.valueOf(startIdx)});
        if (c != null) {
            try {
                while (c.moveToNext()) {
                    list.add(new RawSimpleRow(c.isNull(0) ? 0 : c.getInt(0), c.isNull(1) ? null : c.getBlob(1)));
                }
            } finally {
                c.close();
            }
        }
        return list;
    }

    private static List<RawSimpleRow> diffSimpleIdxRowsRaw(SQLiteDatabase db, Set<String> tables, String tbl,
                                                           Map<String, String> prevMap, Map<String, String> curMap) {
        List<RawSimpleRow> list = new ArrayList<>();
        if (!tables.contains(tbl)) return list;
        Set<Integer> changed = new HashSet<>();
        for (Map.Entry<String, String> e : curMap.entrySet()) {
            String prev = prevMap != null ? prevMap.get(e.getKey()) : null;
            if (prev == null || !prev.equals(e.getValue())) {
                try { changed.add(Integer.parseInt(e.getKey())); } catch (Exception ignored) {}
            }
        }
        if (changed.isEmpty()) return list;
        Cursor c = db.rawQuery("SELECT idx, data FROM \"" + tbl + "\" ORDER BY idx ASC", null);
        if (c != null) {
            try {
                while (c.moveToNext()) {
                    int idx = c.isNull(0) ? 0 : c.getInt(0);
                    if (!changed.contains(idx)) continue;
                    list.add(new RawSimpleRow(idx, c.isNull(1) ? null : c.getBlob(1)));
                }
            } finally {
                c.close();
            }
        }
        return list;
    }

    private static int appendRawBlob(ByteArrayOutputStream blobStream, byte[] val) throws IOException {
        if (val == null) return -1;
        if (val.length == 0) return 0;
        blobStream.write(val, 0, val.length);
        return val.length;
    }

    private static boolean hasDeltaV2Magic(byte[] raw) {
        if (raw == null || raw.length < 10) return false;
        for (int i = 0; i < DELTA_V2_MAGIC.length; i++) {
            if (raw[i] != DELTA_V2_MAGIC[i]) return false;
        }
        return true;
    }

    private static byte[] sliceV2Blob(byte[] raw, int[] pos, int len) {
        if (len < -1) return null;
        if (len == -1) return null;
        if (len == 0) return new byte[0];
        if (pos[0] + len > raw.length) {
            pos[0] = -1;
            return null;
        }
        byte[] out = Arrays.copyOfRange(raw, pos[0], pos[0] + len);
        pos[0] += len;
        return out;
    }

    private static JSONArray readSimpleIdxRowsJson(SQLiteDatabase db, Set<String> tables, String tbl, int startIdx) throws Exception {
        JSONArray arr = new JSONArray();
        if (!tables.contains(tbl)) return arr;
        Cursor c = db.rawQuery("SELECT idx, data FROM \"" + tbl + "\" WHERE idx >= ? ORDER BY idx ASC",
                new String[]{String.valueOf(startIdx)});
        if (c != null) {
            try {
                while (c.moveToNext()) {
                    JSONObject row = new JSONObject();
                    row.put("idx", c.isNull(0) ? 0 : c.getInt(0));
                    putNullableB64(row, "data", c.isNull(1) ? null : c.getBlob(1));
                    arr.put(row);
                }
            } finally {
                c.close();
            }
        }
        return arr;
    }

    private static byte[] gzipBytes(byte[] raw) throws IOException {
        ByteArrayOutputStream baos = new ByteArrayOutputStream(Math.max(256, raw.length / 2));
        try (GZIPOutputStream gz = new GZIPOutputStream(baos)) {
            gz.write(raw);
        }
        return baos.toByteArray();
    }

    private static byte[] gunzipIfNeeded(byte[] raw) throws IOException {
        if (raw.length >= 2 && (raw[0] & 0xFF) == 0x1F && (raw[1] & 0xFF) == 0x8B) {
            try (GZIPInputStream gis = new GZIPInputStream(new ByteArrayInputStream(raw))) {
                ByteArrayOutputStream baos = new ByteArrayOutputStream(raw.length * 2);
                byte[] buf = new byte[16 * 1024];
                int n;
                while ((n = gis.read(buf)) > 0) baos.write(buf, 0, n);
                return baos.toByteArray();
            }
        }
        return raw;
    }

    private static String hashStepRow16(int stepType, int status, int hasSub, int stepFmt,
                                        byte[] meta, byte[] err, byte[] perm, byte[] task,
                                        byte[] render, byte[] payload) throws Exception {
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        feedStr(md, String.valueOf(stepType));
        feedStr(md, String.valueOf(status));
        feedStr(md, String.valueOf(hasSub));
        feedStr(md, String.valueOf(stepFmt));
        feedBlob(md, meta);
        feedBlob(md, err);
        feedBlob(md, perm);
        feedBlob(md, task);
        feedBlob(md, render);
        feedBlob(md, payload);
        return toHex(md.digest()).substring(0, 16);
    }

    private static String hashGenRow16(int size, byte[] data) throws Exception {
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        feedStr(md, String.valueOf(size));
        feedBlob(md, data);
        return toHex(md.digest()).substring(0, 16);
    }

    private static String hashSimpleRow16(byte[] data) throws Exception {
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        feedBlob(md, data);
        return toHex(md.digest()).substring(0, 16);
    }

    private static ConversationRowIndex computeConversationRowIndexFromDb(SQLiteDatabase db) throws Exception {
        Set<String> tables = getTableSet(db);
        if (!tables.contains("steps")) return null;
        ConversationDigest digest = computeConversationDigestFromDb(db);
        if (digest == null) return null;

        Map<String, String> steps = new HashMap<>();
        int maxStepIdx = -1;
        Cursor sc = db.rawQuery(
                "SELECT idx, step_type, status, has_subtrajectory, step_format, "
                        + "metadata, error_details, permissions, task_details, render_info, step_payload "
                        + "FROM steps ORDER BY idx ASC", null);
        if (sc != null) {
            try {
                while (sc.moveToNext()) {
                    int idx = sc.isNull(0) ? 0 : sc.getInt(0);
                    if (idx > maxStepIdx) maxStepIdx = idx;
                    String h = hashStepRow16(
                            sc.isNull(1) ? 0 : sc.getInt(1),
                            sc.isNull(2) ? 0 : sc.getInt(2),
                            (!sc.isNull(3) && sc.getInt(3) != 0) ? 1 : 0,
                            sc.isNull(4) ? 0 : sc.getInt(4),
                            sc.isNull(5) ? null : sc.getBlob(5),
                            sc.isNull(6) ? null : sc.getBlob(6),
                            sc.isNull(7) ? null : sc.getBlob(7),
                            sc.isNull(8) ? null : sc.getBlob(8),
                            sc.isNull(9) ? null : sc.getBlob(9),
                            sc.isNull(10) ? null : sc.getBlob(10));
                    steps.put(String.valueOf(idx), h);
                }
            } finally {
                sc.close();
            }
        }

        Map<String, String> genMap = new HashMap<>();
        int maxGenIdx = -1;
        if (tables.contains("gen_metadata")) {
            Cursor gc = db.rawQuery("SELECT idx, size, data FROM gen_metadata ORDER BY idx ASC", null);
            if (gc != null) {
                try {
                    while (gc.moveToNext()) {
                        int idx = gc.isNull(0) ? 0 : gc.getInt(0);
                        if (idx > maxGenIdx) maxGenIdx = idx;
                        int sz = gc.isNull(1) ? 0 : gc.getInt(1);
                        byte[] data = gc.isNull(2) ? null : gc.getBlob(2);
                        genMap.put(String.valueOf(idx), hashGenRow16(sz, data));
                    }
                } finally {
                    gc.close();
                }
            }
        }

        Map<String, String> execMap = new HashMap<>();
        int nextExecIdx = readSimpleRowHashMap(db, tables, "executor_metadata", execMap);
        Map<String, String> parentMap = new HashMap<>();
        int nextParentIdx = readSimpleRowHashMap(db, tables, "parent_references", parentMap);
        Map<String, String> battleMap = new HashMap<>();
        int nextBattleIdx = readSimpleRowHashMap(db, tables, "battle_mode_infos", battleMap);

        List<String> metaIds = new ArrayList<>();
        if (tables.contains("trajectory_meta")) {
            Cursor mc = db.rawQuery("SELECT trajectory_id FROM trajectory_meta ORDER BY trajectory_id ASC", null);
            if (mc != null) {
                try {
                    while (mc.moveToNext()) metaIds.add(mc.isNull(0) ? "" : mc.getString(0));
                } finally {
                    mc.close();
                }
            }
        }

        return new ConversationRowIndex(
                digest.contentHash, digest.stepCount,
                maxStepIdx + 1, maxGenIdx + 1, nextExecIdx, nextParentIdx, nextBattleIdx,
                metaIds, steps, genMap, execMap, parentMap, battleMap);
    }

    private static int readSimpleRowHashMap(SQLiteDatabase db, Set<String> tables, String tbl,
                                            Map<String, String> out) throws Exception {
        int maxIdx = -1;
        if (!tables.contains(tbl)) return 0;
        Cursor c = db.rawQuery("SELECT idx, data FROM \"" + tbl + "\" ORDER BY idx ASC", null);
        if (c != null) {
            try {
                while (c.moveToNext()) {
                    int idx = c.isNull(0) ? 0 : c.getInt(0);
                    if (idx > maxIdx) maxIdx = idx;
                    byte[] data = c.isNull(1) ? null : c.getBlob(1);
                    out.put(String.valueOf(idx), hashSimpleRow16(data));
                }
            } finally {
                c.close();
            }
        }
        return maxIdx + 1;
    }

    public static ConversationRowIndex computeConversationRowIndex(byte[] dbBytes, File tempRoot) {
        if (dbBytes == null || dbBytes.length == 0) return null;
        File workDir = new File(tempRoot, "ridx-" + UUID.randomUUID().toString());
        if (!workDir.mkdirs() && !workDir.isDirectory()) return null;
        SQLiteDatabase db = null;
        try {
            File tmpDb = new File(workDir, "conv.db");
            writeBytes(tmpDb, dbBytes);
            db = SQLiteDatabase.openDatabase(tmpDb.getAbsolutePath(), null, SQLiteDatabase.OPEN_READONLY);
            return computeConversationRowIndexFromDb(db);
        } catch (Throwable t) {
            return null;
        } finally {
            if (db != null) {
                try { db.close(); } catch (Throwable ignored) {}
            }
            deleteRecursive(workDir);
        }
    }

    private static File rowIndexFile(File syncWorkDir, String convId) {
        if (syncWorkDir == null || convId == null || convId.isEmpty()) return null;
        String safeId = convId.replaceAll("[^A-Za-z0-9._-]", "_");
        return new File(new File(syncWorkDir, "delta-index"), safeId + ".json");
    }

    public static ConversationRowIndex loadConversationRowIndex(File syncWorkDir, String convId) {
        File f = rowIndexFile(syncWorkDir, convId);
        if (f == null || !f.isFile()) return null;
        try {
            byte[] data = readAllBytes(f);
            return ConversationRowIndex.fromJson(new JSONObject(new String(data, StandardCharsets.UTF_8)));
        } catch (Throwable ignored) {
            return null;
        }
    }

    public static void saveConversationRowIndex(File syncWorkDir, String convId, ConversationRowIndex idx) {
        if (syncWorkDir == null || convId == null || convId.isEmpty() || idx == null) return;
        File f = rowIndexFile(syncWorkDir, convId);
        if (f == null) return;
        try {
            File parent = f.getParentFile();
            if (parent != null && !parent.exists()) parent.mkdirs();
            File tmp = new File(parent, f.getName() + ".tmp");
            writeBytes(tmp, idx.toJson().toString().getBytes(StandardCharsets.UTF_8));
            if (!tmp.renameTo(f)) {
                if (f.delete()) tmp.renameTo(f);
                else IoUtil.deleteQuietly(tmp);
            }
        } catch (Throwable ignored) {
        }
    }

    public static void deleteConversationRowIndex(File syncWorkDir, String convId) {
        File f = rowIndexFile(syncWorkDir, convId);
        if (f != null) IoUtil.deleteQuietly(f);
    }

    private static boolean checkNoDeletes(Map<String, String> prevMap, Map<String, String> curMap) {
        if (prevMap == null) return true;
        for (String k : prevMap.keySet()) {
            if (!curMap.containsKey(k)) return false;
        }
        return true;
    }

    private static JSONArray diffSimpleIdxRowsJson(SQLiteDatabase db, Set<String> tables, String tbl,
                                                   Map<String, String> prevMap, Map<String, String> curMap) throws Exception {
        JSONArray arr = new JSONArray();
        if (!tables.contains(tbl)) return arr;
        Set<Integer> changed = new HashSet<>();
        for (Map.Entry<String, String> e : curMap.entrySet()) {
            String prev = prevMap != null ? prevMap.get(e.getKey()) : null;
            if (prev == null || !prev.equals(e.getValue())) {
                try { changed.add(Integer.parseInt(e.getKey())); } catch (Exception ignored) {}
            }
        }
        if (changed.isEmpty()) return arr;
        Cursor c = db.rawQuery("SELECT idx, data FROM \"" + tbl + "\" ORDER BY idx ASC", null);
        if (c != null) {
            try {
                while (c.moveToNext()) {
                    int idx = c.isNull(0) ? 0 : c.getInt(0);
                    if (!changed.contains(idx)) continue;
                    JSONObject row = new JSONObject();
                    row.put("idx", idx);
                    putNullableB64(row, "data", c.isNull(1) ? null : c.getBlob(1));
                    arr.put(row);
                }
            } finally {
                c.close();
            }
        }
        return arr;
    }

    public static DeltaPacket extractConversationDelta(
            byte[] dbBytes,
            int fromStep,
            int prevGenCount,
            int prevExecCount,
            int prevParentCount,
            int prevBattleCount,
            int startStepOverride,
            File tempRoot
    ) {
        return extractConversationDelta(dbBytes, fromStep, prevGenCount, prevExecCount,
                prevParentCount, prevBattleCount, startStepOverride, null, "", tempRoot);
    }

    /**
     * Extracts a compact gzipped agydelta-v1 packet containing ONLY steps & auxiliary rows
     * added/updated since the last synced state. When `prevRowIndex` matches `expectedFromHash`,
     * performs 100% exact per-row diffing across all 5 tables. Wire-identical to Node sqlite-helper.js.
     */
    public static DeltaPacket extractConversationDelta(
            byte[] dbBytes,
            int fromStep,
            int prevGenCount,
            int prevExecCount,
            int prevParentCount,
            int prevBattleCount,
            int startStepOverride,
            ConversationRowIndex prevRowIndex,
            String expectedFromHash,
            File tempRoot
    ) {
        if (dbBytes == null || dbBytes.length == 0) return null;
        File workDir = new File(tempRoot, "dext-" + UUID.randomUUID().toString());
        if (!workDir.mkdirs() && !workDir.isDirectory()) return null;
        SQLiteDatabase db = null;
        try {
            File tmpDb = new File(workDir, "conv.db");
            writeBytes(tmpDb, dbBytes);
            db = SQLiteDatabase.openDatabase(tmpDb.getAbsolutePath(), null, SQLiteDatabase.OPEN_READONLY);
            Set<String> tables = getTableSet(db);
            if (!tables.contains("steps")) return null;

            ConversationDigest digest = computeConversationDigestFromDb(db);
            if (digest == null || digest.stepCount < fromStep) return null;

            ConversationRowIndex curRowIndex = computeConversationRowIndexFromDb(db);
            boolean useExactDiff = prevRowIndex != null && curRowIndex != null
                    && (expectedFromHash == null || expectedFromHash.isEmpty()
                    || expectedFromHash.equals(prevRowIndex.contentHash));

            int safeFrom = Math.max(0, fromStep);
            JSONArray metaArr = new JSONArray();
            Set<String> curMetaIds = new HashSet<>();
            if (tables.contains("trajectory_meta")) {
                Cursor mc = db.rawQuery("SELECT trajectory_id, cascade_id, trajectory_type, source FROM trajectory_meta ORDER BY trajectory_id ASC", null);
                if (mc != null) {
                    try {
                        while (mc.moveToNext()) {
                            String tid = mc.isNull(0) ? "" : mc.getString(0);
                            curMetaIds.add(tid);
                            JSONObject tm = new JSONObject();
                            tm.put("trajectory_id", tid);
                            tm.put("cascade_id", mc.isNull(1) ? "" : mc.getString(1));
                            tm.put("trajectory_type", mc.isNull(2) ? 0 : mc.getInt(2));
                            tm.put("source", mc.isNull(3) ? 0 : mc.getInt(3));
                            metaArr.put(tm);
                        }
                    } finally {
                        mc.close();
                    }
                }
            }

            int startStepIdx;
            int truncateFromStep;
            int startGenIdx;
            int truncateFromGen;
            int startExecIdx;
            int truncateFromExec;
            int startParentIdx;
            int truncateFromParent;
            int startBattleIdx;
            int truncateFromBattle;
            List<RawStepRow> stepRows = new ArrayList<>();
            List<RawGenRow> genRows = new ArrayList<>();
            List<RawSimpleRow> execRows;
            List<RawSimpleRow> parentRows;
            List<RawSimpleRow> battleRows;

            if (useExactDiff) {
                for (String oldTid : prevRowIndex.trajectoryMetaIds) {
                    if (!curMetaIds.contains(oldTid)) return null;
                }
                if (!checkNoDeletes(prevRowIndex.steps, curRowIndex.steps)
                        || !checkNoDeletes(prevRowIndex.genMetadata, curRowIndex.genMetadata)
                        || !checkNoDeletes(prevRowIndex.executorMetadata, curRowIndex.executorMetadata)
                        || !checkNoDeletes(prevRowIndex.parentReferences, curRowIndex.parentReferences)
                        || !checkNoDeletes(prevRowIndex.battleModeInfos, curRowIndex.battleModeInfos)) {
                    return null;
                }

                Set<Integer> changedSteps = new HashSet<>();
                for (Map.Entry<String, String> e : curRowIndex.steps.entrySet()) {
                    String prev = prevRowIndex.steps.get(e.getKey());
                    if (prev == null || !prev.equals(e.getValue())) {
                        try { changedSteps.add(Integer.parseInt(e.getKey())); } catch (Exception ignored) {}
                    }
                }
                int minChangedStep = -1;
                if (!changedSteps.isEmpty()) {
                    Cursor sc = db.rawQuery(
                            "SELECT idx, step_type, status, has_subtrajectory, step_format, "
                                    + "metadata, error_details, permissions, task_details, render_info, step_payload "
                                    + "FROM steps ORDER BY idx ASC", null);
                    if (sc != null) {
                        try {
                            while (sc.moveToNext()) {
                                int idx = sc.isNull(0) ? 0 : sc.getInt(0);
                                if (!changedSteps.contains(idx)) continue;
                                if (minChangedStep < 0) minChangedStep = idx;
                                stepRows.add(new RawStepRow(
                                        idx,
                                        sc.isNull(1) ? 0 : sc.getInt(1),
                                        sc.isNull(2) ? 0 : sc.getInt(2),
                                        (!sc.isNull(3) && sc.getInt(3) != 0) ? 1 : 0,
                                        sc.isNull(4) ? 0 : sc.getInt(4),
                                        sc.isNull(5) ? null : sc.getBlob(5),
                                        sc.isNull(6) ? null : sc.getBlob(6),
                                        sc.isNull(7) ? null : sc.getBlob(7),
                                        sc.isNull(8) ? null : sc.getBlob(8),
                                        sc.isNull(9) ? null : sc.getBlob(9),
                                        sc.isNull(10) ? null : sc.getBlob(10)
                                ));
                            }
                        } finally {
                            sc.close();
                        }
                    }
                }

                int prevNextStep = prevRowIndex.nextStepIdx > 0 ? prevRowIndex.nextStepIdx : safeFrom;
                startStepIdx = minChangedStep >= 0 ? Math.min(minChangedStep, prevNextStep) : prevNextStep;
                truncateFromStep = prevNextStep;

                Set<Integer> changedGens = new HashSet<>();
                for (Map.Entry<String, String> e : curRowIndex.genMetadata.entrySet()) {
                    String prev = prevRowIndex.genMetadata.get(e.getKey());
                    if (prev == null || !prev.equals(e.getValue())) {
                        try { changedGens.add(Integer.parseInt(e.getKey())); } catch (Exception ignored) {}
                    }
                }
                if (tables.contains("gen_metadata") && !changedGens.isEmpty()) {
                    Cursor gc = db.rawQuery("SELECT idx, size, data FROM gen_metadata ORDER BY idx ASC", null);
                    if (gc != null) {
                        try {
                            while (gc.moveToNext()) {
                                int idx = gc.isNull(0) ? 0 : gc.getInt(0);
                                if (!changedGens.contains(idx)) continue;
                                byte[] data = gc.isNull(2) ? null : gc.getBlob(2);
                                int sz = gc.isNull(1) ? 0 : gc.getInt(1);
                                genRows.add(new RawGenRow(idx, sz, data));
                            }
                        } finally {
                            gc.close();
                        }
                    }
                }
                truncateFromGen = prevRowIndex.nextGenIdx;
                startGenIdx = truncateFromGen;

                execRows = diffSimpleIdxRowsRaw(db, tables, "executor_metadata", prevRowIndex.executorMetadata, curRowIndex.executorMetadata);
                parentRows = diffSimpleIdxRowsRaw(db, tables, "parent_references", prevRowIndex.parentReferences, curRowIndex.parentReferences);
                battleRows = diffSimpleIdxRowsRaw(db, tables, "battle_mode_infos", prevRowIndex.battleModeInfos, curRowIndex.battleModeInfos);
                truncateFromExec = prevRowIndex.nextExecIdx;
                truncateFromParent = prevRowIndex.nextParentIdx;
                truncateFromBattle = prevRowIndex.nextBattleIdx;
                startExecIdx = truncateFromExec;
                startParentIdx = truncateFromParent;
                startBattleIdx = truncateFromBattle;
            } else {
                startStepIdx = Math.max(0, safeFrom - 2);
                if (startStepOverride >= 0 && startStepOverride < startStepIdx) {
                    startStepIdx = startStepOverride;
                }
                truncateFromStep = startStepIdx;

                startGenIdx = tables.contains("gen_metadata")
                        ? (prevGenCount > 0 ? Math.max(0, prevGenCount - 2) : findMinGenIdxForStep(db, startStepIdx, digest.genCount))
                        : 0;
                startExecIdx = tables.contains("executor_metadata")
                        ? (prevExecCount > 0 ? Math.max(0, prevExecCount - 1) : Math.max(0, digest.execCount - 3))
                        : 0;
                startParentIdx = tables.contains("parent_references")
                        ? (prevParentCount > 0 ? Math.max(0, prevParentCount - 1) : 0)
                        : 0;
                startBattleIdx = tables.contains("battle_mode_infos")
                        ? (prevBattleCount > 0 ? Math.max(0, prevBattleCount - 1) : 0)
                        : 0;
                truncateFromGen = startGenIdx;
                truncateFromExec = startExecIdx;
                truncateFromParent = startParentIdx;
                truncateFromBattle = startBattleIdx;

                Cursor sc = db.rawQuery(
                        "SELECT idx, step_type, status, has_subtrajectory, step_format, "
                                + "metadata, error_details, permissions, task_details, render_info, step_payload "
                                + "FROM steps WHERE idx >= ? ORDER BY idx ASC",
                        new String[]{String.valueOf(startStepIdx)});
                if (sc != null) {
                    try {
                        while (sc.moveToNext()) {
                            stepRows.add(new RawStepRow(
                                    sc.isNull(0) ? 0 : sc.getInt(0),
                                    sc.isNull(1) ? 0 : sc.getInt(1),
                                    sc.isNull(2) ? 0 : sc.getInt(2),
                                    (!sc.isNull(3) && sc.getInt(3) != 0) ? 1 : 0,
                                    sc.isNull(4) ? 0 : sc.getInt(4),
                                    sc.isNull(5) ? null : sc.getBlob(5),
                                    sc.isNull(6) ? null : sc.getBlob(6),
                                    sc.isNull(7) ? null : sc.getBlob(7),
                                    sc.isNull(8) ? null : sc.getBlob(8),
                                    sc.isNull(9) ? null : sc.getBlob(9),
                                    sc.isNull(10) ? null : sc.getBlob(10)
                            ));
                        }
                    } finally {
                        sc.close();
                    }
                }

                if (tables.contains("gen_metadata")) {
                    Cursor gc = db.rawQuery("SELECT idx, size, data FROM gen_metadata WHERE idx >= ? ORDER BY idx ASC",
                            new String[]{String.valueOf(startGenIdx)});
                    if (gc != null) {
                        try {
                            while (gc.moveToNext()) {
                                byte[] data = gc.isNull(2) ? null : gc.getBlob(2);
                                int sz = gc.isNull(1) ? 0 : gc.getInt(1);
                                genRows.add(new RawGenRow(gc.isNull(0) ? 0 : gc.getInt(0), sz, data));
                            }
                        } finally {
                            gc.close();
                        }
                    }
                }
                execRows = readSimpleIdxRowsRaw(db, tables, "executor_metadata", startExecIdx);
                parentRows = readSimpleIdxRowsRaw(db, tables, "parent_references", startParentIdx);
                battleRows = readSimpleIdxRowsRaw(db, tables, "battle_mode_infos", startBattleIdx);
            }

            String expectedPrefixHash = computeStepsPrefixHashFromDb(db, startStepIdx);

            // Encode compact binary-packed AGYD2 envelope (zero base64 bloat, ~40% smaller after gzip)
            ByteArrayOutputStream blobStream = new ByteArrayOutputStream(Math.max(1024, stepRows.size() * 256));
            JSONArray stepsTuples = new JSONArray();
            for (RawStepRow s : stepRows) {
                JSONArray t = new JSONArray();
                t.put(s.idx);
                t.put(s.stepType);
                t.put(s.status);
                t.put(s.hasSubtrajectory);
                t.put(s.stepFormat);
                t.put(appendRawBlob(blobStream, s.metadata));
                t.put(appendRawBlob(blobStream, s.errorDetails));
                t.put(appendRawBlob(blobStream, s.permissions));
                t.put(appendRawBlob(blobStream, s.taskDetails));
                t.put(appendRawBlob(blobStream, s.renderInfo));
                t.put(appendRawBlob(blobStream, s.stepPayload));
                stepsTuples.put(t);
            }
            JSONArray genTuples = new JSONArray();
            for (RawGenRow g : genRows) {
                JSONArray t = new JSONArray();
                t.put(g.idx);
                t.put(g.size);
                t.put(appendRawBlob(blobStream, g.data));
                genTuples.put(t);
            }
            JSONArray execTuples = new JSONArray();
            for (RawSimpleRow r : execRows) {
                JSONArray t = new JSONArray();
                t.put(r.idx);
                t.put(appendRawBlob(blobStream, r.data));
                execTuples.put(t);
            }
            JSONArray parentTuples = new JSONArray();
            for (RawSimpleRow r : parentRows) {
                JSONArray t = new JSONArray();
                t.put(r.idx);
                t.put(appendRawBlob(blobStream, r.data));
                parentTuples.put(t);
            }
            JSONArray battleTuples = new JSONArray();
            for (RawSimpleRow r : battleRows) {
                JSONArray t = new JSONArray();
                t.put(r.idx);
                t.put(appendRawBlob(blobStream, r.data));
                battleTuples.put(t);
            }

            JSONObject pkt = new JSONObject();
            pkt.put("v", 2);
            pkt.put("fromStep", safeFrom);
            pkt.put("startStepIdx", startStepIdx);
            pkt.put("truncateFromStep", truncateFromStep);
            pkt.put("startGenIdx", startGenIdx);
            pkt.put("truncateFromGen", truncateFromGen);
            pkt.put("startExecIdx", startExecIdx);
            pkt.put("truncateFromExec", truncateFromExec);
            pkt.put("startParentIdx", startParentIdx);
            pkt.put("truncateFromParent", truncateFromParent);
            pkt.put("startBattleIdx", startBattleIdx);
            pkt.put("truncateFromBattle", truncateFromBattle);
            pkt.put("toStep", digest.stepCount);
            pkt.put("expectedPrefixHash", expectedPrefixHash);
            pkt.put("toHash", digest.contentHash);
            pkt.put("genCount", digest.genCount);
            pkt.put("execCount", digest.execCount);
            pkt.put("parentCount", digest.parentCount);
            pkt.put("battleCount", digest.battleCount);
            pkt.put("trajectory_meta", metaArr);
            pkt.put("steps", stepsTuples);
            pkt.put("gen_metadata", genTuples);
            pkt.put("executor_metadata", execTuples);
            pkt.put("parent_references", parentTuples);
            pkt.put("battle_mode_infos", battleTuples);

            byte[] metaBytes = pkt.toString().getBytes(StandardCharsets.UTF_8);
            byte[] blobBytes = blobStream.toByteArray();
            int rawTotalLen = 10 + metaBytes.length + blobBytes.length;

            ByteArrayOutputStream gzBaos = new ByteArrayOutputStream(Math.max(256, rawTotalLen / 3));
            try (GZIPOutputStream gzOut = new GZIPOutputStream(gzBaos)) {
                gzOut.write(DELTA_V2_MAGIC, 0, DELTA_V2_MAGIC.length);
                int mLen = metaBytes.length;
                gzOut.write((mLen >>> 24) & 0xFF);
                gzOut.write((mLen >>> 16) & 0xFF);
                gzOut.write((mLen >>> 8) & 0xFF);
                gzOut.write(mLen & 0xFF);
                gzOut.write(metaBytes, 0, metaBytes.length);
                if (blobBytes.length > 0) {
                    gzOut.write(blobBytes, 0, blobBytes.length);
                }
                gzOut.finish();
            }
            byte[] gz = gzBaos.toByteArray();
            return new DeltaPacket(gz, rawTotalLen, safeFrom, startStepIdx, digest.stepCount,
                    digest.contentHash, digest.genCount, digest.execCount, digest.parentCount,
                    digest.battleCount, stepRows.size(), useExactDiff, curRowIndex);
        } catch (Throwable t) {
            Log.w(TAG, "extractConversationDelta failed: " + t.getMessage());
            return null;
        } finally {
            if (db != null) {
                try { db.close(); } catch (Throwable ignored) {}
            }
            deleteRecursive(workDir);
        }
    }

    /**
     * Applies one or more gzipped agydelta-v1 packets onto a base conversation .db byte array.
     * Verifies prefix hash before writing and optional expectedFinalHash after applying;
     * returns null on any mismatch so the caller can seamlessly fall back to full base download.
     */
    public static DeltaApplyResult applyConversationDeltas(
            byte[] baseDbBytes,
            List<byte[]> deltaBytesList,
            File tempRoot,
            boolean verifyPrefix,
            boolean truncateTails,
            String expectedFinalHash
    ) {
        if (baseDbBytes == null || baseDbBytes.length == 0
                || deltaBytesList == null || deltaBytesList.isEmpty()) {
            return null;
        }
        File workDir = new File(tempRoot, "dapp-" + UUID.randomUUID().toString());
        if (!workDir.mkdirs() && !workDir.isDirectory()) return null;
        SQLiteDatabase db = null;
        try {
            File outFile = new File(workDir, "conv.db");
            writeBytes(outFile, baseDbBytes);
            db = SQLiteDatabase.openDatabase(outFile.getAbsolutePath(), null, SQLiteDatabase.OPEN_READWRITE);
            Set<String> tables = getTableSet(db);
            if (!tables.contains("steps")) return null;

            byte[] localMetaBlob = readMainMetaBlob(db, tables);

            for (int dIdx = 0; dIdx < deltaBytesList.size(); dIdx++) {
                byte[] raw = gunzipIfNeeded(deltaBytesList.get(dIdx));
                boolean isV2 = hasDeltaV2Magic(raw);
                JSONObject delta;
                int[] blobPos = new int[]{0};
                if (isV2) {
                    int metaLen = ((raw[6] & 0xFF) << 24)
                            | ((raw[7] & 0xFF) << 16)
                            | ((raw[8] & 0xFF) << 8)
                            | (raw[9] & 0xFF);
                    if (metaLen <= 0 || 10L + (long) metaLen > (long) raw.length) return null;
                    delta = new JSONObject(new String(raw, 10, metaLen, StandardCharsets.UTF_8));
                    if (delta.optInt("v", 0) != 2) return null;
                    blobPos[0] = 10 + metaLen;
                } else {
                    delta = new JSONObject(new String(raw, StandardCharsets.UTF_8));
                    if (delta.optInt("v", 0) != 1) return null;
                }

                int startStepIdx = Math.max(0, delta.optInt("startStepIdx", 0));
                String expectedPrefix = delta.optString("expectedPrefixHash", "");
                if (verifyPrefix && !expectedPrefix.isEmpty()) {
                    String actualPrefix = computeStepsPrefixHashFromDb(db, startStepIdx);
                    if (!expectedPrefix.equals(actualPrefix)) {
                        return null;
                    }
                }

                db.beginTransaction();
                try {
                    if (truncateTails && dIdx == 0) {
                        int truncStep = delta.has("truncateFromStep")
                                ? Math.max(0, delta.optInt("truncateFromStep", startStepIdx)) : startStepIdx;
                        db.execSQL("DELETE FROM steps WHERE idx >= ?", new Object[]{truncStep});
                        if (tables.contains("gen_metadata") && (delta.has("truncateFromGen") || delta.has("startGenIdx"))) {
                            int tg = delta.has("truncateFromGen")
                                    ? delta.optInt("truncateFromGen", 0) : delta.optInt("startGenIdx", 0);
                            db.execSQL("DELETE FROM gen_metadata WHERE idx >= ?", new Object[]{Math.max(0, tg)});
                        }
                        if (tables.contains("executor_metadata") && (delta.has("truncateFromExec") || delta.has("startExecIdx"))) {
                            int te = delta.has("truncateFromExec")
                                    ? delta.optInt("truncateFromExec", 0) : delta.optInt("startExecIdx", 0);
                            db.execSQL("DELETE FROM executor_metadata WHERE idx >= ?", new Object[]{Math.max(0, te)});
                        }
                        if (tables.contains("parent_references") && (delta.has("truncateFromParent") || delta.has("startParentIdx"))) {
                            int tp = delta.has("truncateFromParent")
                                    ? delta.optInt("truncateFromParent", 0) : delta.optInt("startParentIdx", 0);
                            db.execSQL("DELETE FROM parent_references WHERE idx >= ?", new Object[]{Math.max(0, tp)});
                        }
                        if (tables.contains("battle_mode_infos") && (delta.has("truncateFromBattle") || delta.has("startBattleIdx"))) {
                            int tb = delta.has("truncateFromBattle")
                                    ? delta.optInt("truncateFromBattle", 0) : delta.optInt("startBattleIdx", 0);
                            db.execSQL("DELETE FROM battle_mode_infos WHERE idx >= ?", new Object[]{Math.max(0, tb)});
                        }
                    }

                    if (tables.contains("trajectory_meta")) {
                        JSONArray metaArr = delta.optJSONArray("trajectory_meta");
                        if (metaArr != null) {
                            for (int i = 0; i < metaArr.length(); i++) {
                                JSONObject tm = metaArr.optJSONObject(i);
                                if (tm == null) continue;
                                ContentValues cv = new ContentValues();
                                cv.put("trajectory_id", tm.optString("trajectory_id", ""));
                                cv.put("cascade_id", tm.optString("cascade_id", ""));
                                cv.put("trajectory_type", tm.optInt("trajectory_type", 0));
                                cv.put("source", tm.optInt("source", 0));
                                db.insertWithOnConflict("trajectory_meta", null, cv, SQLiteDatabase.CONFLICT_REPLACE);
                            }
                        }
                    }

                    if (isV2) {
                        JSONArray stepsArr = delta.optJSONArray("steps");
                        if (stepsArr != null) {
                            for (int i = 0; i < stepsArr.length(); i++) {
                                JSONArray t = stepsArr.optJSONArray(i);
                                if (t == null || t.length() < 11) return null;
                                byte[] bMeta = sliceV2Blob(raw, blobPos, t.optInt(5, -1));
                                byte[] bErr = sliceV2Blob(raw, blobPos, t.optInt(6, -1));
                                byte[] bPerm = sliceV2Blob(raw, blobPos, t.optInt(7, -1));
                                byte[] bTask = sliceV2Blob(raw, blobPos, t.optInt(8, -1));
                                byte[] bRend = sliceV2Blob(raw, blobPos, t.optInt(9, -1));
                                byte[] bPay = sliceV2Blob(raw, blobPos, t.optInt(10, -1));
                                if (blobPos[0] < 0) return null;
                                ContentValues cv = new ContentValues();
                                cv.put("idx", t.optInt(0, 0));
                                cv.put("step_type", t.optInt(1, 0));
                                cv.put("status", t.optInt(2, 0));
                                cv.put("has_subtrajectory", t.optInt(3, 0) != 0 ? 1 : 0);
                                cv.put("step_format", t.optInt(4, 0));
                                putBytesOrNull(cv, "metadata", bMeta);
                                putBytesOrNull(cv, "error_details", bErr);
                                putBytesOrNull(cv, "permissions", bPerm);
                                putBytesOrNull(cv, "task_details", bTask);
                                putBytesOrNull(cv, "render_info", bRend);
                                putBytesOrNull(cv, "step_payload", bPay);
                                db.insertWithOnConflict("steps", null, cv, SQLiteDatabase.CONFLICT_REPLACE);
                            }
                        }

                        JSONArray genArr = delta.optJSONArray("gen_metadata");
                        if (genArr != null) {
                            for (int i = 0; i < genArr.length(); i++) {
                                JSONArray t = genArr.optJSONArray(i);
                                if (t == null || t.length() < 3) return null;
                                byte[] data = sliceV2Blob(raw, blobPos, t.optInt(2, -1));
                                if (blobPos[0] < 0) return null;
                                if (tables.contains("gen_metadata")) {
                                    ContentValues cv = new ContentValues();
                                    cv.put("idx", t.optInt(0, 0));
                                    cv.put("size", t.isNull(1) ? 0 : t.optInt(1, 0));
                                    putBytesOrNull(cv, "data", data);
                                    db.insertWithOnConflict("gen_metadata", null, cv, SQLiteDatabase.CONFLICT_REPLACE);
                                }
                            }
                        }

                        String[] simpleTables = new String[]{"executor_metadata", "parent_references", "battle_mode_infos"};
                        for (String tbl : simpleTables) {
                            JSONArray arr = delta.optJSONArray(tbl);
                            if (arr == null) continue;
                            boolean hasTbl = tables.contains(tbl);
                            for (int i = 0; i < arr.length(); i++) {
                                JSONArray t = arr.optJSONArray(i);
                                if (t == null || t.length() < 2) return null;
                                byte[] data = sliceV2Blob(raw, blobPos, t.optInt(1, -1));
                                if (blobPos[0] < 0) return null;
                                if (hasTbl) {
                                    ContentValues cv = new ContentValues();
                                    cv.put("idx", t.optInt(0, 0));
                                    putBytesOrNull(cv, "data", data);
                                    db.insertWithOnConflict(tbl, null, cv, SQLiteDatabase.CONFLICT_REPLACE);
                                }
                            }
                        }
                        if (blobPos[0] != raw.length) return null;
                    } else {
                        JSONArray stepsArr = delta.optJSONArray("steps");
                        if (stepsArr != null) {
                            for (int i = 0; i < stepsArr.length(); i++) {
                                JSONObject s = stepsArr.optJSONObject(i);
                                if (s == null) continue;
                                ContentValues cv = new ContentValues();
                                cv.put("idx", s.optInt("idx", 0));
                                cv.put("step_type", s.optInt("step_type", 0));
                                cv.put("status", s.optInt("status", 0));
                                cv.put("has_subtrajectory", s.optInt("has_subtrajectory", 0) != 0 ? 1 : 0);
                                cv.put("step_format", s.optInt("step_format", 0));
                                putBytesOrNull(cv, "metadata", optNullableB64(s, "metadata"));
                                putBytesOrNull(cv, "error_details", optNullableB64(s, "error_details"));
                                putBytesOrNull(cv, "permissions", optNullableB64(s, "permissions"));
                                putBytesOrNull(cv, "task_details", optNullableB64(s, "task_details"));
                                putBytesOrNull(cv, "render_info", optNullableB64(s, "render_info"));
                                putBytesOrNull(cv, "step_payload", optNullableB64(s, "step_payload"));
                                db.insertWithOnConflict("steps", null, cv, SQLiteDatabase.CONFLICT_REPLACE);
                            }
                        }

                        if (tables.contains("gen_metadata")) {
                            JSONArray genArr = delta.optJSONArray("gen_metadata");
                            if (genArr != null) {
                                for (int i = 0; i < genArr.length(); i++) {
                                    JSONObject g = genArr.optJSONObject(i);
                                    if (g == null) continue;
                                    byte[] data = optNullableB64(g, "data");
                                    ContentValues cv = new ContentValues();
                                    cv.put("idx", g.optInt("idx", 0));
                                    cv.put("size", (g.has("size") && !g.isNull("size")) ? g.optInt("size", 0) : 0);
                                    putBytesOrNull(cv, "data", data);
                                    db.insertWithOnConflict("gen_metadata", null, cv, SQLiteDatabase.CONFLICT_REPLACE);
                                }
                            }
                        }

                        String[] simpleTables = new String[]{"executor_metadata", "parent_references", "battle_mode_infos"};
                        for (String tbl : simpleTables) {
                            if (!tables.contains(tbl)) continue;
                            JSONArray arr = delta.optJSONArray(tbl);
                            if (arr == null) continue;
                            for (int i = 0; i < arr.length(); i++) {
                                JSONObject row = arr.optJSONObject(i);
                                if (row == null) continue;
                                ContentValues cv = new ContentValues();
                                cv.put("idx", row.optInt("idx", 0));
                                putBytesOrNull(cv, "data", optNullableB64(row, "data"));
                                db.insertWithOnConflict(tbl, null, cv, SQLiteDatabase.CONFLICT_REPLACE);
                            }
                        }
                    }

                    db.setTransactionSuccessful();
                } finally {
                    db.endTransaction();
                }
            }

            if (localMetaBlob != null && tables.contains("trajectory_metadata_blob")) {
                ContentValues cv = new ContentValues();
                cv.put("id", "main");
                cv.put("data", localMetaBlob);
                db.insertWithOnConflict("trajectory_metadata_blob", null, cv, SQLiteDatabase.CONFLICT_REPLACE);
            }

            checkpointTruncate(db);
            ConversationDigest finalDigest = computeConversationDigestFromDb(db);
            ConversationRowIndex finalRowIndex = finalDigest != null ? computeConversationRowIndexFromDb(db) : null;
            db.close();
            db = null;

            if (finalDigest == null) return null;
            if (expectedFinalHash != null && !expectedFinalHash.isEmpty()
                    && !expectedFinalHash.equals(finalDigest.contentHash)) {
                return null;
            }
            return new DeltaApplyResult(readAllBytes(outFile), finalDigest, finalRowIndex);
        } catch (Throwable t) {
            Log.w(TAG, "applyConversationDeltas failed: " + t.getMessage());
            return null;
        } finally {
            if (db != null) {
                try { db.close(); } catch (Throwable ignored) {}
            }
            deleteRecursive(workDir);
        }
    }

    private static void putBytesOrNull(ContentValues cv, String col, byte[] val) {
        if (val == null) cv.putNull(col);
        else cv.put(col, val);
    }

    public static ConversationDigest computeConversationDigest(byte[] dbBytes, File tempRoot) {
        if (dbBytes == null || dbBytes.length == 0) return null;
        File workDir = new File(tempRoot, "dig-" + UUID.randomUUID().toString());
        if (!workDir.mkdirs() && !workDir.isDirectory()) return null;
        SQLiteDatabase db = null;
        try {
            File tmpDb = new File(workDir, "conv.db");
            writeBytes(tmpDb, dbBytes);
            db = SQLiteDatabase.openDatabase(tmpDb.getAbsolutePath(), null, SQLiteDatabase.OPEN_READONLY);
            return computeConversationDigestFromDb(db);
        } catch (Throwable t) {
            return null;
        } finally {
            if (db != null) {
                try {
                    db.close();
                } catch (Throwable ignored) {
                }
            }
            deleteRecursive(workDir);
        }
    }

    // ---- Message/Step-Level Conversation .db Merger ----

    private static List<StepSignature> readStepSignatures(SQLiteDatabase db) throws Exception {
        List<StepSignature> list = new ArrayList<>();
        Cursor c = db.rawQuery(
                "SELECT idx, step_type, status, has_subtrajectory, step_format, "
                        + "metadata, error_details, permissions, task_details, render_info, step_payload "
                        + "FROM steps ORDER BY idx ASC", null);
        if (c != null) {
            try {
                while (c.moveToNext()) {
                    StepSignature sig = new StepSignature();
                    sig.idx = c.isNull(0) ? 0 : c.getInt(0);
                    sig.stepType = c.isNull(1) ? 0 : c.getInt(1);
                    sig.status = c.isNull(2) ? 0 : c.getInt(2);
                    int hasSub = (!c.isNull(3) && c.getInt(3) != 0) ? 1 : 0;
                    int stepFmt = c.isNull(4) ? 0 : c.getInt(4);
                    byte[] meta = c.isNull(5) ? null : c.getBlob(5);
                    byte[] err = c.isNull(6) ? null : c.getBlob(6);
                    byte[] perm = c.isNull(7) ? null : c.getBlob(7);
                    byte[] task = c.isNull(8) ? null : c.getBlob(8);
                    byte[] render = c.isNull(9) ? null : c.getBlob(9);
                    byte[] payload = c.isNull(10) ? null : c.getBlob(10);

                    sig.payloadLen = payload != null ? payload.length : 0;
                    extractStepMetaInfo(meta, sig);

                    MessageDigest md = MessageDigest.getInstance("SHA-256");
                    feedStr(md, String.valueOf(sig.stepType));
                    feedStr(md, String.valueOf(sig.status));
                    feedStr(md, String.valueOf(hasSub));
                    feedStr(md, String.valueOf(stepFmt));
                    feedBlob(md, meta);
                    feedBlob(md, err);
                    feedBlob(md, perm);
                    feedBlob(md, task);
                    feedBlob(md, render);
                    feedBlob(md, payload);
                    sig.rowHash = toHex(md.digest());
                    list.add(sig);
                }
            } finally {
                c.close();
            }
        }
        return list;
    }

    private static boolean isBetterStepVersion(StepSignature candidate, StepSignature current) {
        if (candidate.status == 3 && current.status != 3) return true;
        if (current.status == 3 && candidate.status != 3) return false;
        return candidate.payloadLen > current.payloadLen;
    }

    private static byte[] readMainMetaBlob(SQLiteDatabase db, Set<String> tables) {
        if (!tables.contains("trajectory_metadata_blob")) return null;
        Cursor c = db.rawQuery("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'", null);
        if (c != null) {
            try {
                if (c.moveToFirst() && !c.isNull(0)) return c.getBlob(0);
            } finally {
                c.close();
            }
        }
        return null;
    }

    private static void appendSimpleIdxTable(SQLiteDatabase outDb, SQLiteDatabase secondDb,
                                             String tableName, Set<String> outTables, Set<String> secondTables) {
        if (!outTables.contains(tableName) || !secondTables.contains(tableName)) return;
        int nextIdx = -1;
        Cursor mc = outDb.rawQuery("SELECT COALESCE(MAX(idx), -1) FROM \"" + tableName + "\"", null);
        if (mc != null) {
            try {
                if (mc.moveToFirst()) nextIdx = mc.getInt(0);
            } finally {
                mc.close();
            }
        }
        Set<String> existingHashes = new HashSet<>();
        Cursor ec = outDb.rawQuery("SELECT data FROM \"" + tableName + "\"", null);
        if (ec != null) {
            try {
                while (ec.moveToNext()) {
                    byte[] d = ec.isNull(0) ? null : ec.getBlob(0);
                    existingHashes.add(d != null ? sha256Hex(d) : "");
                }
            } finally {
                ec.close();
            }
        }
        Cursor sc = secondDb.rawQuery("SELECT idx, data FROM \"" + tableName + "\" ORDER BY idx ASC", null);
        if (sc != null) {
            try {
                while (sc.moveToNext()) {
                    byte[] d = sc.isNull(1) ? null : sc.getBlob(1);
                    String h = d != null ? sha256Hex(d) : "";
                    if (existingHashes.contains(h)) continue;
                    nextIdx++;
                    ContentValues cv = new ContentValues();
                    cv.put("idx", nextIdx);
                    if (d != null) cv.put("data", d);
                    else cv.putNull("data");
                    outDb.insertWithOnConflict(tableName, null, cv, SQLiteDatabase.CONFLICT_REPLACE);
                    existingHashes.add(h);
                }
            } finally {
                sc.close();
            }
        }
    }

    private static void copyStepRow(Cursor sc, SQLiteDatabase outDb, int targetIdx) {
        ContentValues cv = new ContentValues();
        cv.put("idx", targetIdx);
        cv.put("step_type", sc.isNull(1) ? 0 : sc.getInt(1));
        cv.put("status", sc.isNull(2) ? 0 : sc.getInt(2));
        cv.put("has_subtrajectory", sc.isNull(3) ? 0 : sc.getInt(3));
        putNullableBlob(cv, "metadata", sc, 4);
        putNullableBlob(cv, "error_details", sc, 5);
        putNullableBlob(cv, "permissions", sc, 6);
        putNullableBlob(cv, "task_details", sc, 7);
        putNullableBlob(cv, "render_info", sc, 8);
        putNullableBlob(cv, "step_payload", sc, 9);
        cv.put("step_format", sc.isNull(10) ? 0 : sc.getInt(10));
        outDb.insertWithOnConflict("steps", null, cv, SQLiteDatabase.CONFLICT_REPLACE);
    }

    private static void putNullableBlob(ContentValues cv, String col, Cursor c, int idx) {
        if (c.isNull(idx)) cv.putNull(col);
        else cv.put(col, c.getBlob(idx));
    }

    public static boolean hasStepIdxGap(byte[] dbBytes, File tempRoot) {
        if (dbBytes == null || dbBytes.length == 0) return false;
        File workDir = new File(tempRoot, "gap-" + UUID.randomUUID().toString());
        if (!workDir.mkdirs() && !workDir.isDirectory()) return false;
        SQLiteDatabase db = null;
        try {
            File tmpDb = new File(workDir, "conv.db");
            writeBytes(tmpDb, dbBytes);
            db = SQLiteDatabase.openDatabase(tmpDb.getAbsolutePath(), null, SQLiteDatabase.OPEN_READONLY);
            if (!getTableSet(db).contains("steps")) return false;
            Cursor c = db.rawQuery("SELECT COUNT(*), COALESCE(MAX(idx), -1) FROM steps", null);
            if (c != null) {
                try {
                    if (c.moveToFirst()) {
                        return c.getInt(0) < (c.getInt(1) + 1);
                    }
                } finally {
                    c.close();
                }
            }
            return false;
        } catch (Throwable ignored) {
            return false;
        } finally {
            if (db != null) { try { db.close(); } catch (Throwable ignored) {} }
            deleteRecursive(workDir);
        }
    }

    private static boolean hasMissingStepIdxGap(List<StepSignature> sigs) {
        for (int i = 0; i < sigs.size(); i++) {
            if (sigs.get(i).idx != i) return true;
        }
        return false;
    }

    private static boolean isTailContainedIn(List<StepSignature> subSigs, int subStart,
                                           List<StepSignature> supSigs, int supStart) {
        int subRemaining = subSigs.size() - subStart;
        int supRemaining = supSigs.size() - supStart;
        if (subRemaining <= 0 || subRemaining > supRemaining) return false;
        int j = supStart;
        for (int i = subStart; i < subSigs.size(); i++) {
            StepSignature sub = subSigs.get(i);
            boolean found = false;
            while (j < supSigs.size()) {
                StepSignature sup = supSigs.get(j++);
                if (sub.rowHash.equals(sup.rowHash)) {
                    found = true;
                    break;
                }
                boolean sameLogical = sub.stepType == sup.stepType && (
                        (!sub.stepUuid.isEmpty() && sub.stepUuid.equals(sup.stepUuid))
                                || (sub.timestampMs > 0L && sub.timestampMs == sup.timestampMs)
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

    private static Map<String, String> readAuxRowSignatureMap(SQLiteDatabase db, Set<String> tables) throws Exception {
        Map<String, String> map = new HashMap<>();
        if (tables.contains("trajectory_meta")) {
            Cursor c = db.rawQuery("SELECT trajectory_id, cascade_id, trajectory_type, source FROM trajectory_meta ORDER BY trajectory_id ASC", null);
            if (c != null) {
                try {
                    while (c.moveToNext()) {
                        MessageDigest md = MessageDigest.getInstance("SHA-256");
                        String tid = c.isNull(0) ? null : c.getString(0);
                        feedStr(md, tid);
                        feedStr(md, c.isNull(1) ? null : c.getString(1));
                        feedStr(md, String.valueOf(c.isNull(2) ? 0 : c.getLong(2)));
                        feedStr(md, String.valueOf(c.isNull(3) ? 0 : c.getLong(3)));
                        map.put("tm:" + nonNull(tid), toHex(md.digest()));
                    }
                } finally {
                    c.close();
                }
            }
        }
        if (tables.contains("gen_metadata")) {
            Cursor c = db.rawQuery("SELECT idx, size, data FROM gen_metadata ORDER BY idx ASC", null);
            if (c != null) {
                try {
                    while (c.moveToNext()) {
                        int idx = c.isNull(0) ? 0 : c.getInt(0);
                        int sz = c.isNull(1) ? 0 : c.getInt(1);
                        byte[] data = c.isNull(2) ? null : c.getBlob(2);
                        MessageDigest md = MessageDigest.getInstance("SHA-256");
                        feedStr(md, String.valueOf(sz));
                        feedBlob(md, data);
                        map.put("gen:" + idx, toHex(md.digest()));
                    }
                } finally {
                    c.close();
                }
            }
        }
        for (String tbl : new String[]{"executor_metadata", "parent_references", "battle_mode_infos"}) {
            if (!tables.contains(tbl)) continue;
            Cursor c = db.rawQuery("SELECT idx, data FROM \"" + tbl + "\" ORDER BY idx ASC", null);
            if (c != null) {
                try {
                    while (c.moveToNext()) {
                        int idx = c.isNull(0) ? 0 : c.getInt(0);
                        byte[] d = c.isNull(1) ? null : c.getBlob(1);
                        map.put(tbl + ":" + idx, d != null ? sha256Hex(d) : "NULL");
                    }
                } finally {
                    c.close();
                }
            }
        }
        return map;
    }

    private static boolean isAuxMapSuperset(Map<String, String> supMap, Map<String, String> subMap) {
        for (Map.Entry<String, String> e : subMap.entrySet()) {
            String v = supMap.get(e.getKey());
            if (v == null || !v.equals(e.getValue())) return false;
        }
        return supMap.size() > subMap.size();
    }

    /**
     * Smart message-level merger for Antigravity conversation .db files.
     * Combines new messages from both PC and Android seamlessly without losing either side.
     */
    public static MergeResult mergeConversationDb(byte[] localDbBytes, byte[] remoteDbBytes, File tempRoot) {
        if (localDbBytes == null || localDbBytes.length == 0 || remoteDbBytes == null || remoteDbBytes.length == 0) {
            return null;
        }
        File workDir = new File(tempRoot, "merge-" + UUID.randomUUID().toString());
        if (!workDir.mkdirs() && !workDir.isDirectory()) return null;

        SQLiteDatabase localDb = null;
        SQLiteDatabase remoteDb = null;
        SQLiteDatabase outDb = null;

        try {
            File localFile = new File(workDir, "local.db");
            File remoteFile = new File(workDir, "remote.db");
            File outFile = new File(workDir, "merged.db");
            writeBytes(localFile, localDbBytes);
            writeBytes(remoteFile, remoteDbBytes);

            localDb = SQLiteDatabase.openDatabase(localFile.getAbsolutePath(), null, SQLiteDatabase.OPEN_READONLY);
            remoteDb = SQLiteDatabase.openDatabase(remoteFile.getAbsolutePath(), null, SQLiteDatabase.OPEN_READONLY);

            Set<String> localTables = getTableSet(localDb);
            Set<String> remoteTables = getTableSet(remoteDb);
            if (!localTables.contains("steps") || !remoteTables.contains("steps")) return null;

            ConversationDigest localDigest = computeConversationDigestFromDb(localDb);
            ConversationDigest remoteDigest = computeConversationDigestFromDb(remoteDb);
            if (localDigest == null || remoteDigest == null) return null;

            if (localDigest.contentHash.equals(remoteDigest.contentHash)) {
                return new MergeResult("unchanged", null, localDigest.contentHash,
                        localDigest.stepCount, remoteDigest.stepCount, localDigest.stepCount,
                        localDigest.stepCount, 0, 0);
            }

            List<StepSignature> localSigs = readStepSignatures(localDb);
            List<StepSignature> remoteSigs = readStepSignatures(remoteDb);
            int L = localSigs.size();
            int R = remoteSigs.size();

            int P = 0;
            List<Integer> remoteBetterPrefixIdxs = new ArrayList<>();
            List<Integer> localBetterPrefixIdxs = new ArrayList<>();
            while (P < L && P < R) {
                StepSignature ls = localSigs.get(P);
                StepSignature rs = remoteSigs.get(P);
                if (ls.rowHash.equals(rs.rowHash)) {
                    P++;
                    continue;
                }
                boolean sameLogical = ls.stepType == rs.stepType && (
                        (!ls.stepUuid.isEmpty() && ls.stepUuid.equals(rs.stepUuid))
                                || (ls.timestampMs > 0L && ls.timestampMs == rs.timestampMs)
                );
                if (sameLogical) {
                    if (isBetterStepVersion(rs, ls)) remoteBetterPrefixIdxs.add(P);
                    else localBetterPrefixIdxs.add(P);
                    P++;
                    continue;
                }
                break;
            }

            byte[] localMetaBlob = readMainMetaBlob(localDb, localTables);

            // When steps[0..L-1] are 100% identical (L == R == P) and only auxiliary tables changed,
            // detect clean remote-superset or local-superset instead of falsely flagging divergence.
            if (P == L && L == R && localBetterPrefixIdxs.isEmpty() && remoteBetterPrefixIdxs.isEmpty()) {
                Map<String, String> localAux = readAuxRowSignatureMap(localDb, localTables);
                Map<String, String> remoteAux = readAuxRowSignatureMap(remoteDb, remoteTables);
                boolean remoteIsSuper = isAuxMapSuperset(remoteAux, localAux);
                boolean localIsSuper = isAuxMapSuperset(localAux, remoteAux);
                if (remoteIsSuper && !localIsSuper) {
                    copyFile(remoteFile, outFile);
                    outDb = SQLiteDatabase.openDatabase(outFile.getAbsolutePath(), null, SQLiteDatabase.OPEN_READWRITE);
                    if (localMetaBlob != null && remoteTables.contains("trajectory_metadata_blob")) {
                        ContentValues cv = new ContentValues();
                        cv.put("id", "main");
                        cv.put("data", localMetaBlob);
                        outDb.insertWithOnConflict("trajectory_metadata_blob", null, cv, SQLiteDatabase.CONFLICT_REPLACE);
                    }
                    checkpointTruncate(outDb);
                    ConversationDigest finalDigest = computeConversationDigestFromDb(outDb);
                    outDb.close();
                    outDb = null;
                    return new MergeResult("fast_forward_remote", readAllBytes(outFile),
                            finalDigest != null ? finalDigest.contentHash : remoteDigest.contentHash,
                            L, R, R, P, 0, 0);
                }
                if (localIsSuper && !remoteIsSuper) {
                    return new MergeResult("local_ahead", null, localDigest.contentHash,
                            L, R, L, P, 0, 0);
                }
            }

            // Tail containment check: if one side already merged both devices' concurrent edits,
            // recognize that remote already contains all local steps and fast-forward cleanly!
            // Skip when the shorter side has an explicit interior step-idx deletion gap.
            if (P < L && P < R && localBetterPrefixIdxs.isEmpty() && remoteBetterPrefixIdxs.isEmpty()) {
                if (L < R && !hasMissingStepIdxGap(localSigs) && isTailContainedIn(localSigs, P, remoteSigs, P)) {
                    copyFile(remoteFile, outFile);
                    outDb = SQLiteDatabase.openDatabase(outFile.getAbsolutePath(), null, SQLiteDatabase.OPEN_READWRITE);
                    if (localMetaBlob != null && remoteTables.contains("trajectory_metadata_blob")) {
                        ContentValues cv = new ContentValues();
                        cv.put("id", "main");
                        cv.put("data", localMetaBlob);
                        outDb.insertWithOnConflict("trajectory_metadata_blob", null, cv, SQLiteDatabase.CONFLICT_REPLACE);
                    }
                    checkpointTruncate(outDb);
                    ConversationDigest finalDigest = computeConversationDigestFromDb(outDb);
                    outDb.close();
                    outDb = null;
                    return new MergeResult("fast_forward_remote", readAllBytes(outFile),
                            finalDigest != null ? finalDigest.contentHash : remoteDigest.contentHash,
                            L, R, R, L, 0, R - L);
                }
                if (L > R && !hasMissingStepIdxGap(remoteSigs) && isTailContainedIn(remoteSigs, P, localSigs, P)) {
                    return new MergeResult("local_ahead", null, localDigest.contentHash,
                            L, R, L, R, L - R, 0);
                }
            }

            // Pure fast-forward from remote
            if (P == L && localBetterPrefixIdxs.isEmpty() && (R > L || !remoteBetterPrefixIdxs.isEmpty())) {
                copyFile(remoteFile, outFile);
                outDb = SQLiteDatabase.openDatabase(outFile.getAbsolutePath(), null, SQLiteDatabase.OPEN_READWRITE);
                if (localMetaBlob != null && remoteTables.contains("trajectory_metadata_blob")) {
                    ContentValues cv = new ContentValues();
                    cv.put("id", "main");
                    cv.put("data", localMetaBlob);
                    outDb.insertWithOnConflict("trajectory_metadata_blob", null, cv, SQLiteDatabase.CONFLICT_REPLACE);
                }
                checkpointTruncate(outDb);
                ConversationDigest finalDigest = computeConversationDigestFromDb(outDb);
                outDb.close();
                outDb = null;
                return new MergeResult("fast_forward_remote", readAllBytes(outFile),
                        finalDigest != null ? finalDigest.contentHash : remoteDigest.contentHash,
                        L, R, R, P, 0, R - L);
            }

            // Pure local ahead
            if (P == R && remoteBetterPrefixIdxs.isEmpty() && (L > R || !localBetterPrefixIdxs.isEmpty())) {
                return new MergeResult("local_ahead", null, localDigest.contentHash,
                        L, R, L, P, L - R, 0);
            }

            // True concurrent divergence — merge both tails chronologically (deterministic across PC & Android)
            boolean localFirst;
            if (P < L && P < R) {
                long tL = localSigs.get(P).timestampMs;
                long tR = remoteSigs.get(P).timestampMs;
                if (tL > 0L && tR > 0L && tL != tR) {
                    localFirst = tL < tR;
                } else {
                    localFirst = localSigs.get(P).rowHash.compareTo(remoteSigs.get(P).rowHash) < 0;
                }
            } else {
                localFirst = L >= R;
            }

            File firstFile = localFirst ? localFile : remoteFile;
            SQLiteDatabase firstDb = localFirst ? localDb : remoteDb;
            SQLiteDatabase secondDb = localFirst ? remoteDb : localDb;
            Set<String> firstTables = localFirst ? localTables : remoteTables;
            Set<String> secondTables = localFirst ? remoteTables : localTables;
            int firstLen = localFirst ? L : R;
            List<Integer> secondBetterIdxs = localFirst ? remoteBetterPrefixIdxs : localBetterPrefixIdxs;
            int shiftOffset = firstLen - P;

            copyFile(firstFile, outFile);
            outDb = SQLiteDatabase.openDatabase(outFile.getAbsolutePath(), null, SQLiteDatabase.OPEN_READWRITE);

            outDb.beginTransaction();
            try {
                // 1. Apply completed prefix boundary updates
                for (int bIdx : secondBetterIdxs) {
                    Cursor bc = secondDb.rawQuery(
                            "SELECT idx, step_type, status, has_subtrajectory, metadata, error_details, permissions, task_details, render_info, step_payload, step_format FROM steps WHERE idx = ?",
                            new String[]{String.valueOf(bIdx)});
                    if (bc != null) {
                        try {
                            if (bc.moveToFirst()) copyStepRow(bc, outDb, bIdx);
                        } finally {
                            bc.close();
                        }
                    }
                }

                // 2. Append divergent tail steps from secondDb shifted by +shiftOffset
                Cursor tc = secondDb.rawQuery(
                        "SELECT idx, step_type, status, has_subtrajectory, metadata, error_details, permissions, task_details, render_info, step_payload, step_format FROM steps WHERE idx >= ? ORDER BY idx ASC",
                        new String[]{String.valueOf(P)});
                if (tc != null) {
                    try {
                        while (tc.moveToNext()) {
                            int srcIdx = tc.getInt(0);
                            copyStepRow(tc, outDb, srcIdx + shiftOffset);
                        }
                    } finally {
                        tc.close();
                    }
                }

                // 3. Remap & append gen_metadata rows belonging to secondDb's tail
                if (firstTables.contains("gen_metadata") && secondTables.contains("gen_metadata")) {
                    int nextGenIdx = -1;
                    Cursor mg = outDb.rawQuery("SELECT COALESCE(MAX(idx), -1) FROM gen_metadata", null);
                    if (mg != null) {
                        try {
                            if (mg.moveToFirst()) nextGenIdx = mg.getInt(0);
                        } finally {
                            mg.close();
                        }
                    }
                    int firstGenCount = 0;
                    Cursor fg = firstDb.rawQuery("SELECT COUNT(*) FROM gen_metadata", null);
                    if (fg != null) {
                        try {
                            if (fg.moveToFirst()) firstGenCount = fg.getInt(0);
                        } finally {
                            fg.close();
                        }
                    }
                    Cursor gc = secondDb.rawQuery("SELECT idx, data, size FROM gen_metadata ORDER BY idx ASC", null);
                    if (gc != null) {
                        try {
                            while (gc.moveToNext()) {
                                int gIdx = gc.getInt(0);
                                byte[] gData = gc.isNull(1) ? new byte[0] : gc.getBlob(1);
                                GenShiftResult shifted = shiftGenMetadataStepIndices(gData, P, shiftOffset);
                                if (shifted.touchesTail || gIdx >= firstGenCount) {
                                    nextGenIdx++;
                                    ContentValues cv = new ContentValues();
                                    cv.put("idx", nextGenIdx);
                                    cv.put("data", shifted.data);
                                    cv.put("size", shifted.data.length);
                                    outDb.insertWithOnConflict("gen_metadata", null, cv, SQLiteDatabase.CONFLICT_REPLACE);
                                }
                            }
                        } finally {
                            gc.close();
                        }
                    }
                }

                // 4. Append new auxiliary metadata rows
                appendSimpleIdxTable(outDb, secondDb, "executor_metadata", firstTables, secondTables);
                appendSimpleIdxTable(outDb, secondDb, "parent_references", firstTables, secondTables);
                appendSimpleIdxTable(outDb, secondDb, "battle_mode_infos", firstTables, secondTables);

                // 5. Preserve local workspace metadata blob
                if (localMetaBlob != null && firstTables.contains("trajectory_metadata_blob")) {
                    ContentValues cv = new ContentValues();
                    cv.put("id", "main");
                    cv.put("data", localMetaBlob);
                    outDb.insertWithOnConflict("trajectory_metadata_blob", null, cv, SQLiteDatabase.CONFLICT_REPLACE);
                }

                outDb.setTransactionSuccessful();
            } finally {
                outDb.endTransaction();
            }

            checkpointTruncate(outDb);
            ConversationDigest mergedDigest = computeConversationDigestFromDb(outDb);
            outDb.close();
            outDb = null;

            int mergedSteps = mergedDigest != null ? mergedDigest.stepCount : (P + (L - P) + (R - P));
            return new MergeResult("merged", readAllBytes(outFile),
                    mergedDigest != null ? mergedDigest.contentHash : "",
                    L, R, mergedSteps, P, Math.max(0, L - P), Math.max(0, R - P));
        } catch (Throwable t) {
            Log.w(TAG, "mergeConversationDb fallback: " + t.getMessage());
            return null;
        } finally {
            if (outDb != null) { try { outDb.close(); } catch (Throwable ignored) {} }
            if (localDb != null) { try { localDb.close(); } catch (Throwable ignored) {} }
            if (remoteDb != null) { try { remoteDb.close(); } catch (Throwable ignored) {} }
            deleteRecursive(workDir);
        }
    }

    private static void checkpointTruncate(SQLiteDatabase db) {
        try {
            Cursor c = db.rawQuery("PRAGMA wal_checkpoint(TRUNCATE)", null);
            if (c != null) c.close();
        } catch (Throwable ignored) {
        }
    }

    // ---- Workspace URI Normalization & Summaries Export/Merge ----

    public static String extractWorkspaceBasenames(String workspaceUrisJson) {
        if (workspaceUrisJson == null || workspaceUrisJson.trim().isEmpty()) return "";
        try {
            JSONArray arr = new JSONArray(workspaceUrisJson);
            if (arr.length() == 0) return "";
            TreeSet<String> names = new TreeSet<>();
            for (int i = 0; i < arr.length(); i++) {
                String u = arr.optString(i, "");
                if (u.isEmpty()) continue;
                String s = u;
                if (s.toLowerCase(Locale.US).startsWith("file://")) {
                    s = s.substring(7);
                }
                try {
                    s = URLDecoder.decode(s, "UTF-8");
                } catch (Exception ignored) {
                }
                s = s.replace('\\', '/');
                while (s.endsWith("/")) s = s.substring(0, s.length() - 1);
                int slash = s.lastIndexOf('/');
                String base = (slash >= 0 ? s.substring(slash + 1) : s).trim().toLowerCase(Locale.US);
                if (!base.isEmpty()) names.add(base);
            }
            StringBuilder sb = new StringBuilder();
            for (String n : names) {
                if (sb.length() > 0) sb.append(',');
                sb.append(n);
            }
            return sb.toString();
        } catch (Exception ignored) {
            return "";
        }
    }

    private static boolean hasAnyExistingLocalWorkspace(String workspaceUrisJson) {
        if (workspaceUrisJson == null || workspaceUrisJson.trim().isEmpty()) return false;
        try {
            JSONArray arr = new JSONArray(workspaceUrisJson);
            for (int i = 0; i < arr.length(); i++) {
                String u = arr.optString(i, "");
                if (!u.startsWith("file://")) continue;
                String s = u.substring(7);
                try {
                    s = URLDecoder.decode(s, "UTF-8");
                } catch (Exception ignored) {
                }
                if (new File(s).exists()) return true;
            }
        } catch (Exception ignored) {
        }
        return false;
    }

    public static String remapWorkspaceUrisForLocal(String incomingUrisJson, String existingLocalUrisJson,
                                                    Map<String, File> projectRoots) {
        if (existingLocalUrisJson != null && !existingLocalUrisJson.isEmpty()
                && hasAnyExistingLocalWorkspace(existingLocalUrisJson)) {
            return existingLocalUrisJson;
        }
        if (incomingUrisJson == null || projectRoots == null || projectRoots.isEmpty()) {
            return incomingUrisJson != null ? incomingUrisJson : "[]";
        }
        try {
            JSONArray arr = new JSONArray(incomingUrisJson);
            if (arr.length() == 0) return incomingUrisJson;
            Map<String, File> lowerRoots = new HashMap<>();
            for (Map.Entry<String, File> e : projectRoots.entrySet()) {
                if (e.getKey() != null && e.getValue() != null) {
                    lowerRoots.put(e.getKey().toLowerCase(Locale.US), e.getValue());
                }
            }
            boolean changed = false;
            JSONArray out = new JSONArray();
            for (int i = 0; i < arr.length(); i++) {
                String u = arr.optString(i, "");
                String s = u;
                if (s.toLowerCase(Locale.US).startsWith("file://")) s = s.substring(7);
                try {
                    s = URLDecoder.decode(s, "UTF-8");
                } catch (Exception ignored) {
                }
                s = s.replace('\\', '/');
                while (s.endsWith("/")) s = s.substring(0, s.length() - 1);
                int slash = s.lastIndexOf('/');
                String base = (slash >= 0 ? s.substring(slash + 1) : s).trim().toLowerCase(Locale.US);
                File matched = lowerRoots.get(base);
                if (matched != null) {
                    out.put(Uri.fromFile(matched).toString());
                    changed = true;
                } else {
                    out.put(u);
                }
            }
            return changed ? out.toString().replace("\\/", "/") : incomingUrisJson;
        } catch (Exception ignored) {
            return incomingUrisJson;
        }
    }

    /**
     * Deterministic cross-platform semantic digest of summaries-export.json.
     * Byte-identical with Node sqlite-helper.js computeSummariesContentHash().
     */
    public static String computeSummariesContentHash(byte[] jsonBytes) {
        if (jsonBytes == null || jsonBytes.length == 0) return "";
        try {
            JSONObject root = new JSONObject(new String(jsonBytes, StandardCharsets.UTF_8));
            JSONArray rowsArr = root.optJSONArray("rows");
            List<JSONObject> rows = new ArrayList<>();
            if (rowsArr != null) {
                for (int i = 0; i < rowsArr.length(); i++) {
                    JSONObject o = rowsArr.optJSONObject(i);
                    if (o != null && !o.optString("conversation_id", "").isEmpty()) {
                        rows.add(o);
                    }
                }
            }
            Collections.sort(rows, new Comparator<JSONObject>() {
                @Override
                public int compare(JSONObject a, JSONObject b) {
                    return a.optString("conversation_id", "").compareTo(b.optString("conversation_id", ""));
                }
            });

            MessageDigest md = MessageDigest.getInstance("SHA-256");
            md.update("agy-sum-v1\n".getBytes(StandardCharsets.UTF_8));
            for (JSONObject r : rows) {
                feedStr(md, r.optString("conversation_id", ""));
                feedStr(md, r.optString("title", ""));
                feedStr(md, r.optString("preview", ""));
                feedStr(md, String.valueOf(r.optInt("step_count", 0)));
                feedStr(md, r.optString("last_modified_time", ""));
                feedStr(md, extractWorkspaceBasenames(r.optString("workspace_uris", "[]")));
                String st = r.optString("status", "");
                feedStr(md, "CASCADE_RUN_STATUS_RUNNING".equals(st) ? "CASCADE_RUN_STATUS_IDLE" : st);
                feedStr(md, r.optString("project_id", ""));
                feedStr(md, r.optString("group_id", ""));
            }
            return toHex(md.digest());
        } catch (Exception ignored) {
            return "";
        }
    }

    public static byte[] exportSummariesJson(File appDataDir, File tempRoot) {
        File dbFile = new File(appDataDir, SUMMARIES_DB_NAME);
        if (!dbFile.isFile()) return null;

        File workDir = new File(tempRoot, "sum-" + UUID.randomUUID().toString());
        if (!workDir.mkdirs() && !workDir.isDirectory()) return null;
        SQLiteDatabase db = null;
        try {
            File tmpDb = new File(workDir, SUMMARIES_DB_NAME);
            copyFile(dbFile, tmpDb);
            File wal = new File(appDataDir, SUMMARIES_DB_NAME + "-wal");
            if (wal.isFile()) copyFile(wal, new File(workDir, wal.getName()));
            File shm = new File(appDataDir, SUMMARIES_DB_NAME + "-shm");
            if (shm.isFile()) copyFile(shm, new File(workDir, shm.getName()));

            db = SQLiteDatabase.openDatabase(tmpDb.getAbsolutePath(), null, SQLiteDatabase.OPEN_READWRITE);
            Cursor c = db.rawQuery(
                    "SELECT conversation_id, title, preview, step_count, last_modified_time, "
                            + "workspace_uris, status, source, project_id, agent_name, "
                            + "parent_conversation_id, nesting_depth, battle_id, winning_conversation_id, "
                            + "not_fully_idle, killed, last_user_input_time, last_user_input_step_index, "
                            + "raw_summary, group_id FROM conversation_summaries ORDER BY conversation_id ASC",
                    null);
            JSONArray rows = new JSONArray();
            if (c != null) {
                try {
                    while (c.moveToNext()) {
                        JSONObject r = new JSONObject();
                        r.put("conversation_id", nonNull(c.getString(0)));
                        r.put("title", nonNull(c.getString(1)));
                        r.put("preview", nonNull(c.getString(2)));
                        r.put("step_count", c.getInt(3));
                        r.put("last_modified_time", nonNull(c.getString(4)));
                        r.put("workspace_uris", nonNull(c.getString(5)));
                        r.put("status", nonNull(c.getString(6)));
                        r.put("source", nonNull(c.getString(7)));
                        r.put("project_id", nonNull(c.getString(8)));
                        r.put("agent_name", nonNull(c.getString(9)));
                        r.put("parent_conversation_id", nonNull(c.getString(10)));
                        r.put("nesting_depth", c.getInt(11));
                        r.put("battle_id", nonNull(c.getString(12)));
                        r.put("winning_conversation_id", nonNull(c.getString(13)));
                        r.put("not_fully_idle", c.getInt(14));
                        r.put("killed", c.getInt(15));
                        r.put("last_user_input_time", nonNull(c.getString(16)));
                        r.put("last_user_input_step_index", c.getInt(17));
                        byte[] rawBlob = c.isNull(18) ? null : c.getBlob(18);
                        if (rawBlob != null && rawBlob.length > 0) {
                            r.put("raw_summary_b64", Base64.encodeToString(rawBlob, Base64.NO_WRAP));
                        }
                        r.put("group_id", nonNull(c.getString(19)));
                        rows.put(r);
                    }
                } finally {
                    c.close();
                }
            }
            JSONObject root = new JSONObject();
            root.put("schemaVersion", 1);
            root.put("rows", rows);
            return root.toString(2).replace("\\/", "/").getBytes(StandardCharsets.UTF_8);
        } catch (Throwable t) {
            Log.w(TAG, "exportSummariesJson skipped: " + t.getMessage());
            return null;
        } finally {
            if (db != null) {
                try {
                    db.close();
                } catch (Throwable ignored) {
                }
            }
            deleteRecursive(workDir);
        }
    }

    public static int mergeSummariesJson(File appDataDir, byte[] jsonBytes, String localAppDataDirName) {
        return mergeSummariesJson(appDataDir, jsonBytes, localAppDataDirName, null);
    }

    public static int mergeSummariesJson(File appDataDir, byte[] jsonBytes, String localAppDataDirName,
                                         Map<String, File> projectRoots) {
        if (jsonBytes == null || jsonBytes.length == 0) return 0;
        File dbFile = new File(appDataDir, SUMMARIES_DB_NAME);
        if (!dbFile.isFile()) return 0;

        SQLiteDatabase db = null;
        int merged = 0;
        try {
            JSONObject root = new JSONObject(new String(jsonBytes, StandardCharsets.UTF_8));
            JSONArray rows = root.optJSONArray("rows");
            if (rows == null || rows.length() == 0) return 0;

            db = SQLiteDatabase.openDatabase(dbFile.getAbsolutePath(), null, SQLiteDatabase.OPEN_READWRITE);
            try {
                Cursor bt = db.rawQuery("PRAGMA busy_timeout = 5000", null);
                if (bt != null) bt.close();
            } catch (Throwable ignored) {
            }
            db.beginTransaction();
            try {
                for (int i = 0; i < rows.length(); i++) {
                    JSONObject r = rows.optJSONObject(i);
                    if (r == null) continue;
                    String cid = r.optString("conversation_id", "");
                    if (cid.isEmpty()) continue;
                    String incomingMod = r.optString("last_modified_time", "");
                    int incomingSteps = r.optInt("step_count", 0);

                    String existingMod = null;
                    int existingSteps = 0;
                    String existingWs = "";
                    Cursor cur = db.rawQuery(
                            "SELECT last_modified_time, step_count, workspace_uris FROM conversation_summaries WHERE conversation_id = ?",
                            new String[]{cid});
                    if (cur != null) {
                        try {
                            if (cur.moveToFirst()) {
                                existingMod = cur.getString(0);
                                existingSteps = cur.getInt(1);
                                existingWs = nonNull(cur.getString(2));
                            }
                        } finally {
                            cur.close();
                        }
                    }

                    if (existingMod != null && existingMod.compareTo(incomingMod) >= 0 && existingSteps >= incomingSteps) {
                        continue;
                    }

                    int effectiveSteps = existingMod != null ? Math.max(existingSteps, incomingSteps) : incomingSteps;
                    String effectiveMod = (existingMod != null && existingMod.compareTo(incomingMod) > 0)
                            ? existingMod : incomingMod;
                    String wsUris = remapWorkspaceUrisForLocal(
                            r.optString("workspace_uris", "[]"), existingWs, projectRoots);

                    ContentValues cv = new ContentValues();
                    cv.put("conversation_id", cid);
                    cv.put("title", r.optString("title", ""));
                    cv.put("preview", r.optString("preview", ""));
                    cv.put("step_count", effectiveSteps);
                    cv.put("last_modified_time", effectiveMod);
                    cv.put("workspace_uris", wsUris);
                    cv.put("status", r.optString("status", ""));
                    cv.put("source", r.optString("source", ""));
                    cv.put("project_id", r.optString("project_id", ""));
                    cv.put("agent_name", r.optString("agent_name", ""));
                    cv.put("parent_conversation_id", r.optString("parent_conversation_id", ""));
                    cv.put("nesting_depth", r.optInt("nesting_depth", 0));
                    cv.put("battle_id", r.optString("battle_id", ""));
                    cv.put("winning_conversation_id", r.optString("winning_conversation_id", ""));
                    cv.put("not_fully_idle", r.optInt("not_fully_idle", 0));
                    cv.put("killed", r.optInt("killed", 0));
                    cv.put("last_user_input_time", r.optString("last_user_input_time", effectiveMod));
                    cv.put("last_user_input_step_index", r.optInt("last_user_input_step_index", -1));
                    cv.put("app_data_dir", localAppDataDirName != null ? localAppDataDirName : "antigravity-app");
                    String b64 = r.optString("raw_summary_b64", "");
                    if (!b64.isEmpty()) {
                        cv.put("raw_summary", Base64.decode(b64, Base64.DEFAULT));
                    }
                    cv.put("group_id", r.optString("group_id", ""));

                    db.insertWithOnConflict("conversation_summaries", null, cv, SQLiteDatabase.CONFLICT_REPLACE);
                    merged++;
                }
                db.setTransactionSuccessful();
            } finally {
                db.endTransaction();
            }
            try {
                Cursor ck = db.rawQuery("PRAGMA wal_checkpoint(PASSIVE)", null);
                if (ck != null) ck.close();
            } catch (Throwable ignored) {
            }
        } catch (Throwable t) {
            Log.w(TAG, "mergeSummariesJson warning: " + t.getMessage());
        } finally {
            if (db != null) {
                try {
                    db.close();
                } catch (Throwable ignored) {
                }
            }
        }
        return merged;
    }

    private static GenRemapResult remapGenMetadataStepIndices(byte[] buf, int commonPrefix, Map<Integer, Integer> idxMap) {
        if (buf == null || buf.length == 0) {
            return new GenRemapResult(false, 0, buf != null ? buf : new byte[0]);
        }
        ByteArrayOutputStream out = new ByteArrayOutputStream(buf.length + 16);
        boolean touchesTail = false;
        int keptTailCount = 0;
        int i = 0;

        while (i < buf.length) {
            int fieldStart = i;
            long[] tagRes = readVarint(buf, i);
            if (tagRes == null) return new GenRemapResult(false, 0, buf);
            i = (int) tagRes[1];
            int tag = (int) tagRes[0];
            int fieldNum = tag >>> 3;
            int wireType = tag & 7;

            if (wireType == 0) {
                long[] v = readVarint(buf, i);
                if (v == null) return new GenRemapResult(false, 0, buf);
                i = (int) v[1];
                out.write(buf, fieldStart, i - fieldStart);
            } else if (wireType == 1) {
                if (i + 8 > buf.length) return new GenRemapResult(false, 0, buf);
                i += 8;
                out.write(buf, fieldStart, i - fieldStart);
            } else if (wireType == 2) {
                long[] lenRes = readVarint(buf, i);
                if (lenRes == null) return new GenRemapResult(false, 0, buf);
                int len = (int) lenRes[0];
                i = (int) lenRes[1];
                if (len < 0 || i + len > buf.length) return new GenRemapResult(false, 0, buf);
                int payStart = i;
                int payEnd = i + len;
                i = payEnd;

                if (fieldNum == 2) {
                    ByteArrayOutputStream mappedPayload = new ByteArrayOutputStream(len + 8);
                    int p = payStart;
                    boolean parseOk = true;
                    while (p < payEnd) {
                        long[] iv = readVarint(buf, p);
                        if (iv == null) {
                            parseOk = false;
                            break;
                        }
                        p = (int) iv[1];
                        int idxVal = (int) iv[0];
                        if (idxVal >= commonPrefix) {
                            touchesTail = true;
                            Integer mapped = idxMap != null ? idxMap.get(idxVal) : null;
                            if (mapped != null) {
                                keptTailCount++;
                                writeVarint(mappedPayload, mapped);
                            }
                        } else {
                            writeVarint(mappedPayload, idxVal);
                        }
                    }
                    if (parseOk && touchesTail) {
                        byte[] np = mappedPayload.toByteArray();
                        writeVarint(out, tag);
                        writeVarint(out, np.length);
                        out.write(np, 0, np.length);
                    } else {
                        out.write(buf, fieldStart, i - fieldStart);
                    }
                } else {
                    out.write(buf, fieldStart, i - fieldStart);
                }
            } else if (wireType == 5) {
                if (i + 4 > buf.length) return new GenRemapResult(false, 0, buf);
                i += 4;
                out.write(buf, fieldStart, i - fieldStart);
            } else {
                return new GenRemapResult(false, 0, buf);
            }
        }
        return new GenRemapResult(touchesTail, keptTailCount, out.toByteArray());
    }

    private static byte[] readProtobufFieldBytes(byte[] buf, int targetFieldNum) {
        if (buf == null || buf.length == 0) return null;
        int i = 0;
        while (i < buf.length) {
            long[] tagRes = readVarint(buf, i);
            if (tagRes == null) break;
            i = (int) tagRes[1];
            int tag = (int) tagRes[0];
            int fn = tag >>> 3;
            int wt = tag & 7;
            if (wt == 0) {
                long[] v = readVarint(buf, i);
                if (v == null) break;
                i = (int) v[1];
            } else if (wt == 1) {
                i += 8;
            } else if (wt == 2) {
                long[] lenRes = readVarint(buf, i);
                if (lenRes == null) break;
                int len = (int) lenRes[0];
                i = (int) lenRes[1];
                if (len < 0 || i + len > buf.length) break;
                if (fn == targetFieldNum) {
                    byte[] sub = new byte[len];
                    System.arraycopy(buf, i, sub, 0, len);
                    return sub;
                }
                i += len;
            } else if (wt == 5) {
                i += 4;
            } else {
                break;
            }
        }
        return null;
    }

    private static String cleanPreviewSnippet(String rawStr, int maxLen) {
        if (rawStr == null || rawStr.isEmpty()) return "";
        StringBuilder sb = new StringBuilder(Math.min(rawStr.length(), maxLen + 4));
        boolean prevSpace = true;
        for (int i = 0; i < rawStr.length() && sb.length() < maxLen + 2; i++) {
            char c = rawStr.charAt(i);
            boolean ws = (c <= 0x20 || c == 0x7F);
            if (ws) {
                if (!prevSpace) {
                    sb.append(' ');
                    prevSpace = true;
                }
            } else {
                sb.append(c);
                prevSpace = false;
            }
        }
        String res = sb.toString().trim();
        if (res.length() > maxLen) {
            return res.substring(0, maxLen - 1) + "…";
        }
        return res;
    }

    private static boolean isMostlyPrintableUtf8(byte[] buf) {
        if (buf == null || buf.length == 0) return false;
        String s = new String(buf, StandardCharsets.UTF_8);
        int n = Math.min(s.length(), 300);
        if (n == 0) return false;
        int bad = 0;
        for (int i = 0; i < n; i++) {
            char c = s.charAt(i);
            if (c == '\uFFFD' || (c < 0x20 && c != '\t' && c != '\n' && c != '\r')) bad++;
        }
        return ((double) bad / (double) n) < 0.05;
    }

    private static final class StepDisplayInfo {
        final String role;
        final boolean hasVisibleText;
        final String text;

        StepDisplayInfo(String role, boolean hasVisibleText, String text) {
            this.role = role;
            this.hasVisibleText = hasVisibleText;
            this.text = text != null ? text : "";
        }
    }

    private static StepDisplayInfo extractStepDisplayInfo(int stepType, byte[] payloadBuf) {
        byte[] buf = payloadBuf != null ? payloadBuf : new byte[0];
        boolean isUser = (stepType == 14 || stepType == 101);
        boolean isAssistant = (stepType == 15);

        if (isUser) {
            byte[] f19 = readProtobufFieldBytes(buf, 19);
            byte[] f19_2 = f19 != null ? readProtobufFieldBytes(f19, 2) : null;
            if (f19_2 != null && f19_2.length > 0) {
                return new StepDisplayInfo("user", true, cleanPreviewSnippet(new String(f19_2, StandardCharsets.UTF_8), 260));
            }
            if (isMostlyPrintableUtf8(buf)) {
                return new StepDisplayInfo("user", true, cleanPreviewSnippet(new String(buf, StandardCharsets.UTF_8), 260));
            }
            return new StepDisplayInfo("user", true, "(User message)");
        }

        if (isAssistant) {
            byte[] f20 = readProtobufFieldBytes(buf, 20);
            if (f20 != null && f20.length > 0) {
                byte[] f20_1 = readProtobufFieldBytes(f20, 1);
                if (f20_1 == null) f20_1 = readProtobufFieldBytes(f20, 8);
                if (f20_1 != null && f20_1.length > 0 && isMostlyPrintableUtf8(f20_1)) {
                    return new StepDisplayInfo("assistant", true, cleanPreviewSnippet(new String(f20_1, StandardCharsets.UTF_8), 260));
                }
                byte[] f20_7 = readProtobufFieldBytes(f20, 7);
                byte[] toolName = f20_7 != null ? readProtobufFieldBytes(f20_7, 2) : null;
                if (toolName != null && toolName.length > 0 && isMostlyPrintableUtf8(toolName)) {
                    return new StepDisplayInfo("tool", false, "Tool: " + cleanPreviewSnippet(new String(toolName, StandardCharsets.UTF_8), 60));
                }
                byte[] f20_3 = readProtobufFieldBytes(f20, 3);
                if (f20_3 != null && f20_3.length > 0 && isMostlyPrintableUtf8(f20_3)) {
                    return new StepDisplayInfo("assistant", false, cleanPreviewSnippet(new String(f20_3, StandardCharsets.UTF_8), 260));
                }
            }
            if (isMostlyPrintableUtf8(buf)) {
                return new StepDisplayInfo("assistant", true, cleanPreviewSnippet(new String(buf, StandardCharsets.UTF_8), 260));
            }
            return new StepDisplayInfo("assistant", false, "(Assistant step)");
        }

        if (isMostlyPrintableUtf8(buf)) {
            return new StepDisplayInfo("tool", false, cleanPreviewSnippet(new String(buf, StandardCharsets.UTF_8), 120));
        }
        return new StepDisplayInfo("tool", false, "Tool step (type " + stepType + ")");
    }

    private static List<MessageBlock> groupDivergingStepsIntoMessages(SQLiteDatabase db, int commonPrefix, String side) {
        List<MessageBlock> messages = new ArrayList<>();
        int P = Math.max(0, commonPrefix);
        Cursor c = db.rawQuery(
                "SELECT idx, step_type, status, metadata, step_payload FROM steps WHERE idx >= ? ORDER BY idx ASC",
                new String[]{String.valueOf(P)});
        long pendingTs = 0L;
        String pendingText = "";
        boolean pendingVisible = false;
        Set<String> pendingTools = new LinkedHashSet<>();
        List<Integer> pendingIdxs = new ArrayList<>();

        if (c != null) {
            try {
                while (c.moveToNext()) {
                    int idx = c.isNull(0) ? 0 : c.getInt(0);
                    int stepType = c.isNull(1) ? 0 : c.getInt(1);
                    byte[] meta = c.isNull(3) ? null : c.getBlob(3);
                    byte[] payload = c.isNull(4) ? null : c.getBlob(4);
                    StepSignature sig = new StepSignature();
                    extractStepMetaInfo(meta, sig);
                    StepDisplayInfo info = extractStepDisplayInfo(stepType, payload);

                    if ("user".equals(info.role)) {
                        if (!pendingIdxs.isEmpty()) {
                            String txt = pendingText;
                            if (txt.isEmpty()) {
                                txt = !pendingTools.isEmpty()
                                        ? ("Used tools: " + joinSet(pendingTools, 4))
                                        : ("(Assistant response — " + pendingIdxs.size() + " step" + (pendingIdxs.size() == 1 ? "" : "s") + ")");
                            }
                            messages.add(new MessageBlock(side + "-" + messages.size(), side,
                                    pendingVisible ? "assistant" : "tool", pendingTs, txt, new ArrayList<>(pendingIdxs)));
                            pendingTs = 0L;
                            pendingText = "";
                            pendingVisible = false;
                            pendingTools.clear();
                            pendingIdxs.clear();
                        }
                        List<Integer> one = new ArrayList<>(1);
                        one.add(idx);
                        messages.add(new MessageBlock(side + "-" + messages.size(), side, "user",
                                sig.timestampMs, info.text.isEmpty() ? "(User message)" : info.text, one));
                    } else {
                        if (pendingTs == 0L && sig.timestampMs > 0L) pendingTs = sig.timestampMs;
                        pendingIdxs.add(idx);
                        if (info.hasVisibleText && !info.text.isEmpty()) {
                            messages.add(new MessageBlock(side + "-" + messages.size(), side, "assistant",
                                    pendingTs, info.text, new ArrayList<>(pendingIdxs)));
                            pendingTs = 0L;
                            pendingText = "";
                            pendingVisible = false;
                            pendingTools.clear();
                            pendingIdxs.clear();
                        } else if ("tool".equals(info.role) && info.text.startsWith("Tool: ")) {
                            pendingTools.add(info.text.substring(6));
                        } else if (pendingText.isEmpty() && !info.text.isEmpty()) {
                            pendingText = info.text;
                        }
                    }
                }
            } finally {
                c.close();
            }
        }
        if (!pendingIdxs.isEmpty()) {
            String txt = pendingText;
            if (txt.isEmpty()) {
                txt = !pendingTools.isEmpty()
                        ? ("Used tools: " + joinSet(pendingTools, 4))
                        : ("(Assistant response — " + pendingIdxs.size() + " step" + (pendingIdxs.size() == 1 ? "" : "s") + ")");
            }
            messages.add(new MessageBlock(side + "-" + messages.size(), side,
                    pendingVisible ? "assistant" : "tool", pendingTs, txt, new ArrayList<>(pendingIdxs)));
        }
        return messages;
    }

    private static String joinSet(Set<String> set, int limit) {
        StringBuilder sb = new StringBuilder();
        int n = 0;
        for (String s : set) {
            if (n >= limit) break;
            if (n > 0) sb.append(", ");
            sb.append(s);
            n++;
        }
        return sb.toString();
    }

    public static JSONObject inspectConversationConflict(byte[] localDbBytes, byte[] remoteDbBytes,
                                                         int commonPrefix, File tempRoot) {
        if (localDbBytes == null || remoteDbBytes == null) return null;
        File workDir = new File(tempRoot, "cinsp-" + UUID.randomUUID().toString());
        if (!workDir.mkdirs() && !workDir.isDirectory()) return null;
        SQLiteDatabase localDb = null;
        SQLiteDatabase remoteDb = null;
        try {
            File lp = new File(workDir, "local.db");
            File rp = new File(workDir, "remote.db");
            writeBytes(lp, localDbBytes);
            writeBytes(rp, remoteDbBytes);
            localDb = SQLiteDatabase.openDatabase(lp.getAbsolutePath(), null, SQLiteDatabase.OPEN_READONLY);
            remoteDb = SQLiteDatabase.openDatabase(rp.getAbsolutePath(), null, SQLiteDatabase.OPEN_READONLY);

            JSONArray localArr = new JSONArray();
            for (MessageBlock b : groupDivergingStepsIntoMessages(localDb, commonPrefix, "local")) {
                localArr.put(b.toJson());
            }
            JSONArray remoteArr = new JSONArray();
            for (MessageBlock b : groupDivergingStepsIntoMessages(remoteDb, commonPrefix, "remote")) {
                remoteArr.put(b.toJson());
            }
            JSONObject res = new JSONObject();
            res.put("commonPrefix", Math.max(0, commonPrefix));
            res.put("localMessages", localArr);
            res.put("remoteMessages", remoteArr);
            return res;
        } catch (Throwable t) {
            Log.w(TAG, "inspectConversationConflict failed: " + t.getMessage());
            return null;
        } finally {
            if (localDb != null) { try { localDb.close(); } catch (Throwable ignored) {} }
            if (remoteDb != null) { try { remoteDb.close(); } catch (Throwable ignored) {} }
            deleteRecursive(workDir);
        }
    }

    private static final class SelectedBlockEntry {
        final String side;
        final int sideOrder;
        final int ord;
        final long timestampMs;
        final List<Integer> keptIdxs;

        SelectedBlockEntry(String side, int sideOrder, int ord, long timestampMs, List<Integer> keptIdxs) {
            this.side = side;
            this.sideOrder = sideOrder;
            this.ord = ord;
            this.timestampMs = timestampMs;
            this.keptIdxs = keptIdxs;
        }
    }

    public static CustomMergeResult buildCustomMergedConversationDb(
            byte[] localDbBytes,
            byte[] remoteDbBytes,
            int commonPrefix,
            Set<Integer> selectedLocalStepIdxs,
            Set<Integer> selectedRemoteStepIdxs,
            File tempRoot
    ) {
        if (localDbBytes == null || remoteDbBytes == null) return null;
        int P = Math.max(0, commonPrefix);
        File workDir = new File(tempRoot, "cmerge-" + UUID.randomUUID().toString());
        if (!workDir.mkdirs() && !workDir.isDirectory()) return null;
        SQLiteDatabase localDb = null;
        SQLiteDatabase remoteDb = null;
        SQLiteDatabase outDb = null;
        try {
            File lp = new File(workDir, "local.db");
            File rp = new File(workDir, "remote.db");
            File op = new File(workDir, "custom.db");
            writeBytes(lp, localDbBytes);
            writeBytes(rp, remoteDbBytes);

            localDb = SQLiteDatabase.openDatabase(lp.getAbsolutePath(), null, SQLiteDatabase.OPEN_READONLY);
            remoteDb = SQLiteDatabase.openDatabase(rp.getAbsolutePath(), null, SQLiteDatabase.OPEN_READONLY);
            Set<String> localTables = getTableSet(localDb);
            Set<String> remoteTables = getTableSet(remoteDb);
            if (!localTables.contains("steps") || !remoteTables.contains("steps")) return null;

            List<SelectedBlockEntry> allBlocks = new ArrayList<>();
            List<MessageBlock> lBlocks = groupDivergingStepsIntoMessages(localDb, P, "local");
            for (int i = 0; i < lBlocks.size(); i++) {
                MessageBlock b = lBlocks.get(i);
                List<Integer> kept = new ArrayList<>();
                for (int idx : b.stepIdxs) {
                    if (idx >= P && selectedLocalStepIdxs != null && selectedLocalStepIdxs.contains(idx)) {
                        kept.add(idx);
                    }
                }
                if (!kept.isEmpty()) allBlocks.add(new SelectedBlockEntry("local", 0, i, b.timestampMs, kept));
            }
            List<MessageBlock> rBlocks = groupDivergingStepsIntoMessages(remoteDb, P, "remote");
            for (int i = 0; i < rBlocks.size(); i++) {
                MessageBlock b = rBlocks.get(i);
                List<Integer> kept = new ArrayList<>();
                for (int idx : b.stepIdxs) {
                    if (idx >= P && selectedRemoteStepIdxs != null && selectedRemoteStepIdxs.contains(idx)) {
                        kept.add(idx);
                    }
                }
                if (!kept.isEmpty()) allBlocks.add(new SelectedBlockEntry("remote", 1, i, b.timestampMs, kept));
            }

            Collections.sort(allBlocks, new Comparator<SelectedBlockEntry>() {
                @Override
                public int compare(SelectedBlockEntry a, SelectedBlockEntry b) {
                    if (a.timestampMs > 0L && b.timestampMs > 0L && a.timestampMs != b.timestampMs) {
                        return Long.compare(a.timestampMs, b.timestampMs);
                    }
                    if (a.sideOrder != b.sideOrder) return Integer.compare(a.sideOrder, b.sideOrder);
                    return Integer.compare(a.ord, b.ord);
                }
            });

            copyFile(lp, op);
            outDb = SQLiteDatabase.openDatabase(op.getAbsolutePath(), null, SQLiteDatabase.OPEN_READWRITE);
            Set<String> outTables = getTableSet(outDb);

            Map<Integer, Integer> localIdxMap = new HashMap<>();
            Map<Integer, Integer> remoteIdxMap = new HashMap<>();
            int nextStepIdx = P;

            outDb.beginTransaction();
            try {
                outDb.execSQL("DELETE FROM steps WHERE idx >= ?", new Object[]{P});
                for (SelectedBlockEntry blk : allBlocks) {
                    boolean isLocal = "local".equals(blk.side);
                    SQLiteDatabase srcDb = isLocal ? localDb : remoteDb;
                    Map<Integer, Integer> map = isLocal ? localIdxMap : remoteIdxMap;
                    for (int oldIdx : blk.keptIdxs) {
                        Cursor rc = srcDb.rawQuery(
                                "SELECT idx, step_type, status, has_subtrajectory, metadata, error_details, permissions, task_details, render_info, step_payload, step_format FROM steps WHERE idx = ?",
                                new String[]{String.valueOf(oldIdx)});
                        if (rc != null) {
                            try {
                                if (rc.moveToFirst()) {
                                    int newIdx = nextStepIdx++;
                                    map.put(oldIdx, newIdx);
                                    copyStepRow(rc, outDb, newIdx);
                                }
                            } finally {
                                rc.close();
                            }
                        }
                    }
                }

                if (outTables.contains("gen_metadata")) {
                    List<byte[]> prefixGens = new ArrayList<>();
                    List<byte[]> tailGens = new ArrayList<>();
                    if (localTables.contains("gen_metadata")) {
                        Cursor gc = localDb.rawQuery("SELECT idx, data, size FROM gen_metadata ORDER BY idx ASC", null);
                        if (gc != null) {
                            try {
                                while (gc.moveToNext()) {
                                    byte[] data = gc.isNull(1) ? new byte[0] : gc.getBlob(1);
                                    GenRemapResult rm = remapGenMetadataStepIndices(data, P, localIdxMap);
                                    if (!rm.touchesTail) prefixGens.add(data);
                                    else if (rm.keptTailCount > 0) tailGens.add(rm.data);
                                }
                            } finally {
                                gc.close();
                            }
                        }
                    }
                    if (remoteTables.contains("gen_metadata") && !remoteIdxMap.isEmpty()) {
                        Cursor gc = remoteDb.rawQuery("SELECT idx, data, size FROM gen_metadata ORDER BY idx ASC", null);
                        if (gc != null) {
                            try {
                                while (gc.moveToNext()) {
                                    byte[] data = gc.isNull(1) ? new byte[0] : gc.getBlob(1);
                                    GenRemapResult rm = remapGenMetadataStepIndices(data, P, remoteIdxMap);
                                    if (rm.touchesTail && rm.keptTailCount > 0) tailGens.add(rm.data);
                                }
                            } finally {
                                gc.close();
                            }
                        }
                    }
                    outDb.execSQL("DELETE FROM gen_metadata");
                    int gIdx = 0;
                    for (byte[] buf : prefixGens) {
                        ContentValues cv = new ContentValues();
                        cv.put("idx", gIdx++);
                        cv.put("data", buf);
                        cv.put("size", buf.length);
                        outDb.insertWithOnConflict("gen_metadata", null, cv, SQLiteDatabase.CONFLICT_REPLACE);
                    }
                    for (byte[] buf : tailGens) {
                        ContentValues cv = new ContentValues();
                        cv.put("idx", gIdx++);
                        cv.put("data", buf);
                        cv.put("size", buf.length);
                        outDb.insertWithOnConflict("gen_metadata", null, cv, SQLiteDatabase.CONFLICT_REPLACE);
                    }
                }

                if (!remoteIdxMap.isEmpty()) {
                    appendSimpleIdxTable(outDb, remoteDb, "executor_metadata", outTables, remoteTables);
                    appendSimpleIdxTable(outDb, remoteDb, "parent_references", outTables, remoteTables);
                    appendSimpleIdxTable(outDb, remoteDb, "battle_mode_infos", outTables, remoteTables);
                }

                outDb.setTransactionSuccessful();
            } finally {
                outDb.endTransaction();
            }

            checkpointTruncate(outDb);
            ConversationDigest digest = computeConversationDigestFromDb(outDb);
            ConversationRowIndex rowIndex = digest != null ? computeConversationRowIndexFromDb(outDb) : null;
            outDb.close();
            outDb = null;
            if (digest == null) return null;

            return new CustomMergeResult(readAllBytes(op), digest.contentHash, digest.stepCount,
                    digest, rowIndex, localIdxMap.size(), remoteIdxMap.size());
        } catch (Throwable t) {
            Log.w(TAG, "buildCustomMergedConversationDb failed: " + t.getMessage());
            return null;
        } finally {
            if (outDb != null) { try { outDb.close(); } catch (Throwable ignored) {} }
            if (localDb != null) { try { localDb.close(); } catch (Throwable ignored) {} }
            if (remoteDb != null) { try { remoteDb.close(); } catch (Throwable ignored) {} }
            deleteRecursive(workDir);
        }
    }

    public static byte[] adoptRemoteDbPreservingLocalMeta(byte[] localDbBytes, byte[] remoteDbBytes, File tempRoot) {
        if (remoteDbBytes == null || remoteDbBytes.length == 0) return remoteDbBytes;
        if (localDbBytes == null || localDbBytes.length == 0) return remoteDbBytes;
        File workDir = new File(tempRoot, "adopt-" + UUID.randomUUID().toString());
        if (!workDir.mkdirs() && !workDir.isDirectory()) return remoteDbBytes;
        SQLiteDatabase localDb = null;
        SQLiteDatabase outDb = null;
        try {
            File lp = new File(workDir, "local.db");
            File op = new File(workDir, "out.db");
            writeBytes(lp, localDbBytes);
            writeBytes(op, remoteDbBytes);
            localDb = SQLiteDatabase.openDatabase(lp.getAbsolutePath(), null, SQLiteDatabase.OPEN_READONLY);
            byte[] localMeta = readMainMetaBlob(localDb, getTableSet(localDb));
            localDb.close();
            localDb = null;
            if (localMeta == null) return remoteDbBytes;

            outDb = SQLiteDatabase.openDatabase(op.getAbsolutePath(), null, SQLiteDatabase.OPEN_READWRITE);
            if (getTableSet(outDb).contains("trajectory_metadata_blob")) {
                ContentValues cv = new ContentValues();
                cv.put("id", "main");
                cv.put("data", localMeta);
                outDb.insertWithOnConflict("trajectory_metadata_blob", null, cv, SQLiteDatabase.CONFLICT_REPLACE);
                checkpointTruncate(outDb);
            }
            outDb.close();
            outDb = null;
            return readAllBytes(op);
        } catch (Throwable t) {
            return remoteDbBytes;
        } finally {
            if (localDb != null) { try { localDb.close(); } catch (Throwable ignored) {} }
            if (outDb != null) { try { outDb.close(); } catch (Throwable ignored) {} }
            deleteRecursive(workDir);
        }
    }

    public static String getConversationTitle(File appDataDir, String conversationId) {
        if (appDataDir == null || conversationId == null || conversationId.isEmpty()) return "";
        File dbFile = new File(appDataDir, SUMMARIES_DB_NAME);
        if (!dbFile.isFile()) return "";
        SQLiteDatabase db = null;
        try {
            db = SQLiteDatabase.openDatabase(dbFile.getAbsolutePath(), null, SQLiteDatabase.OPEN_READONLY);
            Cursor c = db.rawQuery("SELECT title FROM conversation_summaries WHERE conversation_id = ?",
                    new String[]{conversationId});
            if (c != null) {
                try {
                    if (c.moveToFirst() && !c.isNull(0)) {
                        return nonNull(c.getString(0));
                    }
                } finally {
                    c.close();
                }
            }
        } catch (Throwable ignored) {
        } finally {
            if (db != null) { try { db.close(); } catch (Throwable ignored) {} }
        }
        return "";
    }

    /** Updates step_count in conversation_summaries.db after merging new messages into a chat .db. */
    public static void updateConversationSummaryStepCount(File appDataDir, String conversationId, int stepCount) {
        updateConversationSummaryStepCount(appDataDir, conversationId, stepCount, false);
    }

    public static void updateConversationSummaryStepCount(File appDataDir, String conversationId,
                                                          int stepCount, boolean forceSet) {
        if (appDataDir == null || conversationId == null || conversationId.isEmpty() || stepCount < 0) return;
        File dbFile = new File(appDataDir, SUMMARIES_DB_NAME);
        if (!dbFile.isFile()) return;
        SQLiteDatabase db = null;
        try {
            db = SQLiteDatabase.openDatabase(dbFile.getAbsolutePath(), null, SQLiteDatabase.OPEN_READWRITE);
            try {
                Cursor bt = db.rawQuery("PRAGMA busy_timeout = 5000", null);
                if (bt != null) bt.close();
            } catch (Throwable ignored) {
            }
            String sql = forceSet
                    ? "UPDATE conversation_summaries SET step_count = ? WHERE conversation_id = ?"
                    : "UPDATE conversation_summaries SET step_count = MAX(step_count, ?) WHERE conversation_id = ?";
            db.execSQL(sql, new Object[]{stepCount, conversationId});
            try {
                Cursor ck = db.rawQuery("PRAGMA wal_checkpoint(PASSIVE)", null);
                if (ck != null) ck.close();
            } catch (Throwable ignored) {
            }
        } catch (Throwable ignored) {
        } finally {
            if (db != null) {
                try {
                    db.close();
                } catch (Throwable ignored) {
                }
            }
        }
    }

    /**
     * Safety net: ensures every project_id UUID referenced in conversation_summaries.db
     * has a valid <project_id>.json definition under projectsDir so Antigravity's
     * Project Store displays ALL synced chats in the Projects sidebar!
     */
    public static int ensureProjectDefsForSummaries(File appDataDir, File projectsDefsDir, Map<String, File> projectRoots) {
        return ensureProjectDefsForSummaries(appDataDir, projectsDefsDir, projectsDefsDir, projectRoots);
    }

    public static int ensureProjectDefsForSummaries(File appDataDir, File projectsDefsDir,
                                                    File projectsCodeBaseDir, Map<String, File> projectRoots) {
        if (appDataDir == null || projectsDefsDir == null) return 0;
        File dbFile = new File(appDataDir, SUMMARIES_DB_NAME);
        if (!dbFile.isFile()) return 0;
        if (!projectsDefsDir.exists()) projectsDefsDir.mkdirs();
        File codeBase = projectsCodeBaseDir != null ? projectsCodeBaseDir : projectsDefsDir;

        Map<String, File> lowerRoots = new HashMap<>();
        if (projectRoots != null) {
            for (Map.Entry<String, File> e : projectRoots.entrySet()) {
                if (e.getKey() != null && e.getValue() != null) {
                    lowerRoots.put(e.getKey().toLowerCase(Locale.US), e.getValue());
                }
            }
        }

        SQLiteDatabase db = null;
        int created = 0;
        try {
            db = SQLiteDatabase.openDatabase(dbFile.getAbsolutePath(), null, SQLiteDatabase.OPEN_READONLY);
            Cursor c = db.rawQuery(
                    "SELECT DISTINCT project_id, workspace_uris FROM conversation_summaries "
                            + "WHERE project_id IS NOT NULL AND project_id != '' AND project_id != 'outside-of-project'",
                    null);
            if (c != null) {
                try {
                    Set<String> seen = new HashSet<>();
                    while (c.moveToNext()) {
                        String pid = nonNull(c.getString(0)).trim();
                        if (pid.isEmpty() || seen.contains(pid)) continue;
                        if (pid.contains("/") || pid.contains("\\") || pid.contains("..")) continue;
                        seen.add(pid);

                        File defFile = new File(projectsDefsDir, pid + ".json");
                        if (defFile.isFile() && defFile.length() > 10) continue;

                        String wsJson = nonNull(c.getString(1));
                        String baseName = extractFirstWorkspaceName(wsJson);
                        String projName = !baseName.isEmpty() ? baseName : ("Project " + pid.substring(0, Math.min(8, pid.length())));
                        File localDir = lowerRoots.get(projName.toLowerCase(Locale.US));
                        if (localDir == null) {
                            String safe = SyncPathRules.sanitizeProjectName(projName);
                            if (safe.isEmpty()) safe = pid;
                            localDir = new File(codeBase, safe);
                            if (!localDir.exists()) localDir.mkdirs();
                        }

                        JSONObject def = new JSONObject();
                        def.put("id", pid);
                        def.put("name", projName);
                        JSONObject pr = new JSONObject();
                        JSONArray resArr = new JSONArray();
                        JSONObject resItem = new JSONObject();
                        resItem.put("folderUri", Uri.fromFile(localDir).toString());
                        resArr.put(resItem);
                        pr.put("resources", resArr);
                        def.put("projectResources", pr);
                        def.put("settings", new JSONObject());
                        def.put("isWorkspaceOnly", false);

                        writeBytes(defFile, def.toString(2).replace("\\/", "/").getBytes(StandardCharsets.UTF_8));
                        created++;
                    }
                } finally {
                    c.close();
                }
            }
        } catch (Throwable t) {
            Log.w(TAG, "ensureProjectDefsForSummaries warning: " + t.getMessage());
        } finally {
            if (db != null) {
                try { db.close(); } catch (Throwable ignored) {}
            }
        }
        return created;
    }

    private static String extractFirstWorkspaceName(String workspaceUrisJson) {
        if (workspaceUrisJson == null || workspaceUrisJson.trim().isEmpty()) return "";
        try {
            JSONArray arr = new JSONArray(workspaceUrisJson);
            for (int i = 0; i < arr.length(); i++) {
                String u = arr.optString(i, "");
                if (u.isEmpty()) continue;
                String s = u.toLowerCase(Locale.US).startsWith("file://") ? u.substring(7) : u;
                try { s = URLDecoder.decode(s, "UTF-8"); } catch (Exception ignored) {}
                s = s.replace('\\', '/');
                while (s.endsWith("/")) s = s.substring(0, s.length() - 1);
                int slash = s.lastIndexOf('/');
                String base = (slash >= 0 ? s.substring(slash + 1) : s).trim();
                if (!base.isEmpty()) return base;
            }
        } catch (Exception ignored) {
        }
        return "";
    }

    /** Updates folderUri inside existing <uuid>.json project definitions when Projects Save Folder changes. */
    public static int rebaseProjectDefUris(File projectsDefsDir, File newCodeBaseDir, Map<String, File> projectRoots) {
        if (projectsDefsDir == null || !projectsDefsDir.isDirectory() || newCodeBaseDir == null) return 0;
        File[] files = projectsDefsDir.listFiles();
        if (files == null) return 0;

        Map<String, File> lowerRoots = new HashMap<>();
        if (projectRoots != null) {
            for (Map.Entry<String, File> e : projectRoots.entrySet()) {
                if (e.getKey() != null && e.getValue() != null) {
                    lowerRoots.put(e.getKey().toLowerCase(Locale.US), e.getValue());
                }
            }
        }

        int updated = 0;
        for (File f : files) {
            if (!f.isFile() || !f.getName().endsWith(".json") || "outside-of-project.json".equals(f.getName())) continue;
            try {
                JSONObject obj = new JSONObject(new String(readAllBytes(f), StandardCharsets.UTF_8));
                if (obj.optString("id", "").trim().isEmpty() || obj.has("sidecar")) continue;
                String name = obj.optString("name", "").trim();
                if (name.isEmpty()) continue;

                File targetDir = lowerRoots.get(name.toLowerCase(Locale.US));
                if (targetDir == null) {
                    String safe = SyncPathRules.sanitizeProjectName(name);
                    if (safe.isEmpty()) continue;
                    targetDir = new File(newCodeBaseDir, safe);
                }
                if (!targetDir.exists()) targetDir.mkdirs();
                String newUri = Uri.fromFile(targetDir).toString();

                JSONObject pr = obj.optJSONObject("projectResources");
                JSONArray resArr = pr != null ? pr.optJSONArray("resources") : null;
                boolean changed = false;
                if (resArr != null && resArr.length() > 0) {
                    for (int i = 0; i < resArr.length(); i++) {
                        JSONObject r = resArr.optJSONObject(i);
                        if (r == null) continue;
                        JSONObject gf = r.optJSONObject("gitFolder");
                        if (gf != null && gf.has("folderUri") && !newUri.equals(gf.optString("folderUri", ""))) {
                            gf.put("folderUri", newUri);
                            changed = true;
                        } else if (r.has("folderUri") && !newUri.equals(r.optString("folderUri", ""))) {
                            r.put("folderUri", newUri);
                            changed = true;
                        }
                    }
                }
                if (changed) {
                    writeBytes(f, obj.toString(2).replace("\\/", "/").getBytes(StandardCharsets.UTF_8));
                    updated++;
                }
            } catch (Exception ignored) {
            }
        }
        return updated;
    }

    public static byte[] readAllBytes(File file) throws IOException {
        try (FileInputStream in = new FileInputStream(file)) {
            ByteArrayOutputStream baos = new ByteArrayOutputStream((int) Math.min(file.length(), 4 * 1024 * 1024));
            byte[] buf = new byte[32 * 1024];
            int n;
            while ((n = in.read(buf)) > 0) {
                baos.write(buf, 0, n);
            }
            return baos.toByteArray();
        }
    }

    private static void writeBytes(File file, byte[] bytes) throws IOException {
        try (FileOutputStream out = new FileOutputStream(file)) {
            out.write(bytes);
        }
    }

    private static void copyFile(File src, File dst) throws IOException {
        try (FileInputStream in = new FileInputStream(src);
             FileOutputStream out = new FileOutputStream(dst)) {
            byte[] buf = new byte[32 * 1024];
            int n;
            while ((n = in.read(buf)) > 0) {
                out.write(buf, 0, n);
            }
        }
    }

    private static void deleteRecursive(File f) {
        if (f == null || !f.exists()) return;
        if (f.isDirectory()) {
            File[] kids = f.listFiles();
            if (kids != null) {
                for (File k : kids) deleteRecursive(k);
            }
        }
        IoUtil.deleteQuietly(f);
    }

    private static String nonNull(String s) {
        return s == null ? "" : s;
    }
}
