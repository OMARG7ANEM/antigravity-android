package com.agy.sync;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;

/**
 * Clean 3-way line-level auto-merger for UTF-8 project code/text files.
 * Byte-for-byte compatible with sync-desktop/lib/text-merge.js.
 * Combines non-overlapping edits from PC and Android automatically without
 * injecting conflict markers; returns ok=false on genuine same-line overlaps
 * so the caller falls back safely to conflictPolicy + backup.
 */
public final class TextThreeWayMerge {

    private static final int MAX_MERGE_BYTES = 2 * 1024 * 1024;
    private static final int MAX_MERGE_LINES = 10000;
    private static final int MAX_EDIT_DISTANCE = 2000;

    public static final class MergeResult {
        public final boolean ok;
        public final byte[] mergedBytes;
        public final int localHunks;
        public final int remoteHunks;
        public final String reason;

        MergeResult(boolean ok, byte[] mergedBytes, int localHunks, int remoteHunks, String reason) {
            this.ok = ok;
            this.mergedBytes = mergedBytes;
            this.localHunks = localHunks;
            this.remoteHunks = remoteHunks;
            this.reason = reason != null ? reason : "";
        }
    }

    private static final class SplitText {
        final List<String> lines;
        final String eol;
        final boolean trailingNewline;

        SplitText(List<String> lines, String eol, boolean trailingNewline) {
            this.lines = lines;
            this.eol = eol;
            this.trailingNewline = trailingNewline;
        }
    }

    private static final class Hunk {
        final int aStart;
        int aEnd;
        final List<String> lines = new ArrayList<>();

        Hunk(int aStart, int aEnd) {
            this.aStart = aStart;
            this.aEnd = aEnd;
        }
    }

    private static final class Op {
        final int type; // 0=eq, 1=del, 2=ins
        final int ax;
        final int by;

        Op(int type, int ax, int by) {
            this.type = type;
            this.ax = ax;
            this.by = by;
        }
    }

    private TextThreeWayMerge() {
    }

    private static SplitText splitLinesKeepEol(byte[] buf) {
        String str = new String(buf, StandardCharsets.UTF_8);
        int crlf = 0;
        int lf = 0;
        for (int i = 0; i < str.length(); i++) {
            if (str.charAt(i) == '\n') {
                if (i > 0 && str.charAt(i - 1) == '\r') crlf++;
                else lf++;
            }
        }
        String eol = crlf > lf ? "\r\n" : "\n";
        String norm = str.replace("\r\n", "\n");
        boolean trailing = norm.endsWith("\n");
        String body = trailing ? norm.substring(0, norm.length() - 1) : norm;
        List<String> lines = new ArrayList<>();
        if (!(body.isEmpty() && !trailing)) {
            int start = 0;
            while (true) {
                int nl = body.indexOf('\n', start);
                if (nl < 0) {
                    lines.add(body.substring(start));
                    break;
                }
                lines.add(body.substring(start, nl));
                start = nl + 1;
            }
        }
        return new SplitText(lines, eol, trailing);
    }

    private static List<Hunk> diffLinesToHunks(List<String> a, List<String> b) {
        int n = a.size();
        int m = b.size();

        int prefix = 0;
        while (prefix < n && prefix < m && a.get(prefix).equals(b.get(prefix))) prefix++;
        int suffix = 0;
        while (suffix < (n - prefix) && suffix < (m - prefix)
                && a.get(n - 1 - suffix).equals(b.get(m - 1 - suffix))) {
            suffix++;
        }

        List<String> aMid = a.subList(prefix, n - suffix);
        List<String> bMid = b.subList(prefix, m - suffix);
        int N = aMid.size();
        int M = bMid.size();
        if (N == 0 && M == 0) return Collections.emptyList();
        if (N == 0) {
            Hunk h = new Hunk(prefix, prefix);
            h.lines.addAll(bMid);
            return Collections.singletonList(h);
        }
        if (M == 0) {
            return Collections.singletonList(new Hunk(prefix, prefix + N));
        }

        int maxD = Math.min(N + M, MAX_EDIT_DISTANCE);
        int offset = maxD;
        int[] v = new int[2 * maxD + 1];
        List<int[]> trace = new ArrayList<>();
        int foundD = -1;

        for (int d = 0; d <= maxD; d++) {
            trace.add(Arrays.copyOf(v, v.length));
            for (int k = -d; k <= d; k += 2) {
                int x;
                if (k == -d || (k != d && v[offset + k - 1] < v[offset + k + 1])) {
                    x = v[offset + k + 1];
                } else {
                    x = v[offset + k - 1] + 1;
                }
                int y = x - k;
                while (x < N && y < M && aMid.get(x).equals(bMid.get(y))) {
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

        List<Op> ops = new ArrayList<>();
        int x = N;
        int y = M;
        for (int d = foundD; d > 0; d--) {
            int[] prev = trace.get(d);
            int k = x - y;
            int prevK;
            if (k == -d || (k != d && prev[offset + k - 1] < prev[offset + k + 1])) {
                prevK = k + 1;
            } else {
                prevK = k - 1;
            }
            int prevX = prev[offset + prevK];
            int prevY = prevX - prevK;

            while (x > prevX && y > prevY) {
                ops.add(new Op(0, x - 1, y - 1));
                x--;
                y--;
            }
            if (x == prevX) {
                ops.add(new Op(2, prevX, prevY));
                y--;
            } else {
                ops.add(new Op(1, prevX, prevY));
                x--;
            }
        }
        while (x > 0 && y > 0) {
            ops.add(new Op(0, x - 1, y - 1));
            x--;
            y--;
        }
        Collections.reverse(ops);

        List<Hunk> hunks = new ArrayList<>();
        Hunk cur = null;
        for (Op op : ops) {
            if (op.type == 0) {
                if (cur != null) {
                    hunks.add(cur);
                    cur = null;
                }
                continue;
            }
            if (cur == null) {
                cur = new Hunk(prefix + op.ax, prefix + op.ax + (op.type == 1 ? 1 : 0));
                if (op.type == 2) cur.lines.add(bMid.get(op.by));
            } else {
                if (op.type == 1) {
                    cur.aEnd = prefix + op.ax + 1;
                } else {
                    cur.lines.add(bMid.get(op.by));
                }
            }
        }
        if (cur != null) hunks.add(cur);
        return hunks;
    }

    private static boolean hunksOverlap(Hunk h1, Hunk h2) {
        if (h1.aStart == h1.aEnd && h2.aStart == h2.aEnd) {
            return h1.aStart == h2.aStart;
        }
        if (h1.aStart == h1.aEnd) {
            return h1.aStart >= h2.aStart && h1.aStart <= h2.aEnd;
        }
        if (h2.aStart == h2.aEnd) {
            return h2.aStart >= h1.aStart && h2.aStart <= h1.aEnd;
        }
        return h1.aStart < h2.aEnd && h2.aStart < h1.aEnd;
    }

    public static MergeResult merge(byte[] baseBytes, byte[] localBytes, byte[] remoteBytes) {
        if (baseBytes == null || localBytes == null || remoteBytes == null) {
            return new MergeResult(false, null, 0, 0, "missing_input");
        }
        if (baseBytes.length > MAX_MERGE_BYTES || localBytes.length > MAX_MERGE_BYTES || remoteBytes.length > MAX_MERGE_BYTES) {
            return new MergeResult(false, null, 0, 0, "too_large");
        }
        if (!SyncPathRules.isLikelyTextBytes(baseBytes)
                || !SyncPathRules.isLikelyTextBytes(localBytes)
                || !SyncPathRules.isLikelyTextBytes(remoteBytes)) {
            return new MergeResult(false, null, 0, 0, "binary");
        }

        SplitText base = splitLinesKeepEol(baseBytes);
        SplitText local = splitLinesKeepEol(localBytes);
        SplitText remote = splitLinesKeepEol(remoteBytes);

        if (base.lines.size() > MAX_MERGE_LINES || local.lines.size() > MAX_MERGE_LINES || remote.lines.size() > MAX_MERGE_LINES) {
            return new MergeResult(false, null, 0, 0, "too_many_lines");
        }

        if (local.lines.equals(remote.lines)) {
            return new MergeResult(true, localBytes, 0, 0, "");
        }

        List<Hunk> localHunks = diffLinesToHunks(base.lines, local.lines);
        List<Hunk> remoteHunks = diffLinesToHunks(base.lines, remote.lines);
        if (localHunks == null || remoteHunks == null) {
            return new MergeResult(false, null, 0, 0, "diff_too_large");
        }

        List<String> out = new ArrayList<>(Math.max(local.lines.size(), remote.lines.size()) + 8);
        int cursor = 0;
        int li = 0;
        int ri = 0;

        while (li < localHunks.size() || ri < remoteHunks.size()) {
            Hunk lh = li < localHunks.size() ? localHunks.get(li) : null;
            Hunk rh = ri < remoteHunks.size() ? remoteHunks.get(ri) : null;

            if (lh != null && rh != null && hunksOverlap(lh, rh)) {
                if (lh.aStart == rh.aStart && lh.aEnd == rh.aEnd && lh.lines.equals(rh.lines)) {
                    for (int k = cursor; k < lh.aStart; k++) out.add(base.lines.get(k));
                    out.addAll(lh.lines);
                    cursor = lh.aEnd;
                    li++;
                    ri++;
                    continue;
                }
                return new MergeResult(false, null, 0, 0, "overlapping_conflict");
            }

            boolean pickLocal = lh != null && (rh == null || lh.aStart < rh.aStart
                    || (lh.aStart == rh.aStart && lh.aEnd <= rh.aEnd));
            Hunk h = pickLocal ? lh : rh;
            for (int k = cursor; k < h.aStart; k++) out.add(base.lines.get(k));
            out.addAll(h.lines);
            cursor = h.aEnd;
            if (pickLocal) li++;
            else ri++;
        }

        for (int k = cursor; k < base.lines.size(); k++) out.add(base.lines.get(k));

        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < out.size(); i++) {
            if (i > 0) sb.append(local.eol);
            sb.append(out.get(i));
        }
        if ((local.trailingNewline || remote.trailingNewline) && !out.isEmpty()) {
            sb.append(local.eol);
        }
        return new MergeResult(true, sb.toString().getBytes(StandardCharsets.UTF_8),
                localHunks.size(), remoteHunks.size(), "");
    }
}
