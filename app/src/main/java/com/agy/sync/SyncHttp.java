package com.agy.sync;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.Map;

/** Minimal zero-dependency HTTP helper over HttpURLConnection with chunked streaming progress. */
final class SyncHttp {

    static final int CONNECT_TIMEOUT_MS = 25_000;
    static final int READ_TIMEOUT_MS = 120_000;
    private static final int UPLOAD_CHUNK_BYTES = 64 * 1024;
    private static final int DOWNLOAD_CHUNK_BYTES = 32 * 1024;
    private static final long PROGRESS_THROTTLE_MS = 160L;
    private static final java.util.Set<HttpURLConnection> ACTIVE_CONNS =
            java.util.Collections.newSetFromMap(new java.util.concurrent.ConcurrentHashMap<HttpURLConnection, Boolean>());

    /** Immediately disconnects all in-flight HTTP sockets when the user clicks Stop. */
    static void abortActiveRequests() {
        for (HttpURLConnection conn : ACTIVE_CONNS) {
            try {
                conn.disconnect();
            } catch (Exception ignored) {
            }
        }
        ACTIVE_CONNS.clear();
    }

    interface TransferListener {
        void onBytes(long transferred, long total);
    }

    static final class Response {
        final int code;
        final byte[] body;
        final String contentType;

        Response(int code, byte[] body) {
            this(code, body, "");
        }

        Response(int code, byte[] body, String contentType) {
            this.code = code;
            this.body = body != null ? body : new byte[0];
            this.contentType = contentType != null ? contentType : "";
        }

        String text() {
            return new String(body, StandardCharsets.UTF_8);
        }

        boolean is2xx() {
            return code >= 200 && code < 300;
        }
    }

    private SyncHttp() {
    }

    static Response request(String method, String urlStr, Map<String, String> headers,
                            byte[] body, String contentType) throws IOException {
        return request(method, urlStr, headers, body, contentType, null, null);
    }

    static Response request(String method, String urlStr, Map<String, String> headers,
                            byte[] body, String contentType,
                            TransferListener uploadListener,
                            TransferListener downloadListener) throws IOException {
        HttpURLConnection conn = null;
        try {
            URL url = new URL(urlStr);
            conn = (HttpURLConnection) url.openConnection();
            ACTIVE_CONNS.add(conn);
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setInstanceFollowRedirects(true);

            if ("PATCH".equalsIgnoreCase(method)) {
                try {
                    conn.setRequestMethod("PATCH");
                } catch (Exception e) {
                    conn.setRequestMethod("POST");
                    conn.setRequestProperty("X-HTTP-Method-Override", "PATCH");
                }
            } else {
                conn.setRequestMethod(method);
            }

            conn.setRequestProperty("User-Agent", "Antigravity-Android-Sync/1.0");
            // Always use a fresh TLS socket for write requests (POST/PUT/PATCH) so stale keep-alive
            // connections never cause GitHub edge 401/503/Broken pipe failures.
            if (body != null || "POST".equalsIgnoreCase(method) || "PUT".equalsIgnoreCase(method) || "PATCH".equalsIgnoreCase(method)) {
                conn.setRequestProperty("Connection", "close");
            }
            if (headers != null) {
                for (Map.Entry<String, String> h : headers.entrySet()) {
                    conn.setRequestProperty(h.getKey(), h.getValue());
                }
            }
            if (contentType != null) {
                conn.setRequestProperty("Content-Type", contentType);
            }

            if (body != null) {
                conn.setDoOutput(true);
                conn.setFixedLengthStreamingMode(body.length);
                try (OutputStream out = conn.getOutputStream()) {
                    int offset = 0;
                    long lastEmit = 0L;
                    while (offset < body.length) {
                        int len = Math.min(UPLOAD_CHUNK_BYTES, body.length - offset);
                        out.write(body, offset, len);
                        offset += len;
                        if (uploadListener != null) {
                            long now = System.currentTimeMillis();
                            if (now - lastEmit >= PROGRESS_THROTTLE_MS || offset >= body.length) {
                                lastEmit = now;
                                uploadListener.onBytes(offset, body.length);
                            }
                        }
                    }
                    out.flush();
                }
            }

            int code = conn.getResponseCode();
            long contentLen = conn.getContentLengthLong();
            String respContentType = conn.getContentType();
            InputStream stream = (code >= 200 && code < 400) ? conn.getInputStream() : conn.getErrorStream();
            byte[] respBytes = readAll(stream, contentLen, downloadListener);
            return new Response(code, respBytes, respContentType);
        } finally {
            if (conn != null) {
                ACTIVE_CONNS.remove(conn);
                conn.disconnect();
            }
        }
    }

    static byte[] readAll(InputStream in) throws IOException {
        return readAll(in, -1L, null);
    }

    static byte[] readAll(InputStream in, long contentLength, TransferListener listener) throws IOException {
        if (in == null) return new byte[0];
        try (InputStream s = in) {
            ByteArrayOutputStream baos = new ByteArrayOutputStream();
            byte[] buf = new byte[DOWNLOAD_CHUNK_BYTES];
            long totalRead = 0L;
            long lastEmit = 0L;
            int n;
            while ((n = s.read(buf)) > 0) {
                baos.write(buf, 0, n);
                totalRead += n;
                if (listener != null) {
                    long now = System.currentTimeMillis();
                    if (now - lastEmit >= PROGRESS_THROTTLE_MS || (contentLength > 0 && totalRead >= contentLength)) {
                        lastEmit = now;
                        listener.onBytes(totalRead, contentLength > 0 ? contentLength : totalRead);
                    }
                }
            }
            if (listener != null) {
                listener.onBytes(totalRead, contentLength > 0 ? contentLength : totalRead);
            }
            return baos.toByteArray();
        }
    }

    static String encodePath(String path) {
        if (path == null || path.isEmpty()) return "";
        String[] parts = path.split("/");
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < parts.length; i++) {
            if (i > 0) sb.append('/');
            sb.append(urlEncode(parts[i]).replace("+", "%20"));
        }
        return sb.toString();
    }

    static String urlEncode(String s) {
        try {
            return URLEncoder.encode(s == null ? "" : s, "UTF-8");
        } catch (Exception e) {
            return s == null ? "" : s;
        }
    }

    static String formatBytes(long bytes) {
        if (bytes >= 1024L * 1024L) {
            return String.format(java.util.Locale.US, "%.2f MB", bytes / (1024.0 * 1024.0));
        }
        if (bytes >= 1024L) {
            return String.format(java.util.Locale.US, "%.1f KB", bytes / 1024.0);
        }
        return bytes + " B";
    }
}
