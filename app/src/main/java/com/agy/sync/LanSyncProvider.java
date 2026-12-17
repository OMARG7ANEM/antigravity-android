package com.agy.sync;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.zip.GZIPInputStream;
import java.util.zip.GZIPOutputStream;

/**
 * Direct Home Wi-Fi (LAN) Fast-Sync provider for Android.
 * Connects directly to the laptop's token-authenticated LanSyncServer over private RFC-1918 Wi-Fi
 * (millisecond transfers, zero GitHub API limits) while keeping Android's global
 * cleartextTrafficPermitted=false policy intact for all public traffic.
 */
public final class LanSyncProvider implements SyncProvider {

    public static final int LAN_DISCOVERY_PORT = 45172;
    private static final String LAN_DISCOVER_MAGIC = "AGY_LAN_DISCOVER";
    private static final int GZIP_MIN_BYTES = 16 * 1024;

    public static final class PingResult {
        public final boolean ok;
        public final String deviceName;
        public final long latencyMs;
        public final String message;

        public PingResult(boolean ok, String deviceName, long latencyMs, String message) {
            this.ok = ok;
            this.deviceName = deviceName;
            this.latencyMs = latencyMs;
            this.message = message;
        }
    }

    private static final class RawHttpResp {
        final int status;
        final Map<String, String> headers;
        final byte[] body;

        RawHttpResp(int status, Map<String, String> headers, byte[] body) {
            this.status = status;
            this.headers = headers;
            this.body = body;
        }
    }

    private final String baseUrl;
    private final String secret;
    private final String deviceName;

    public LanSyncProvider(SyncConfig cfg) {
        this.baseUrl = cleanUrl(cfg != null ? cfg.lanPeerUrl : "");
        this.secret = cfg != null && cfg.lanSyncSecret != null ? cfg.lanSyncSecret.trim() : "";
        this.deviceName = cfg != null && cfg.deviceName != null && !cfg.deviceName.isEmpty()
                ? cfg.deviceName : "Android";
    }

    public LanSyncProvider(String baseUrl, String secret, String deviceName) {
        this.baseUrl = cleanUrl(baseUrl);
        this.secret = secret != null ? secret.trim() : "";
        this.deviceName = deviceName != null && !deviceName.isEmpty() ? deviceName : "Android";
    }

    @Override
    public String id() {
        return "lan";
    }

    public boolean isConfigured() {
        return !baseUrl.isEmpty() && !secret.isEmpty();
    }

    public PingResult pingFast(int timeoutMs) {
        if (!isConfigured()) {
            return new PingResult(false, "", 0L, "LAN peer URL or pairing secret is not set");
        }
        long start = System.currentTimeMillis();
        try {
            RawHttpResp resp = sendLanRequest("GET", "/lan/ping", null, null, timeoutMs, timeoutMs, null);
            long elapsed = Math.max(1L, System.currentTimeMillis() - start);
            String body = new String(resp.body, StandardCharsets.UTF_8);
            if (resp.status == 401) {
                return new PingResult(false, "", elapsed, "LAN pairing secret rejected (401) — check secret on PC");
            }
            if (resp.status < 200 || resp.status >= 300) {
                return new PingResult(false, "", elapsed, "LAN server returned HTTP " + resp.status);
            }
            JSONObject obj = new JSONObject(body);
            String peer = obj.optString("deviceName", "Laptop");
            return new PingResult(true, peer, elapsed, "Connected to " + peer + " over Wi-Fi LAN (" + elapsed + " ms)");
        } catch (Exception e) {
            return new PingResult(false, "", System.currentTimeMillis() - start,
                    "LAN unreachable: " + (e.getMessage() != null ? e.getMessage() : e.getClass().getSimpleName()));
        }
    }

    @Override
    public TestResult testConnection() {
        PingResult pr = pingFast(3000);
        return new TestResult(pr.ok, pr.message);
    }

    @Override
    public SyncManifest fetchRemoteManifest() throws IOException {
        RawHttpResp resp = sendLanRequest("GET", "/lan/manifest", null, null, 4000, 30000, null);
        String body = new String(resp.body, StandardCharsets.UTF_8);
        if (resp.status < 200 || resp.status >= 300) {
            throw new IOException("LAN manifest fetch failed (" + resp.status + "): " + body);
        }
        return SyncManifest.fromJsonString(body);
    }

    @Override
    public byte[] downloadFile(String key, SyncManifest.Entry entry) throws IOException {
        return downloadFile(key, entry, null);
    }

    public byte[] downloadFile(String key, SyncManifest.Entry entry, SyncHttp.TransferListener listener) throws IOException {
        try {
            JSONObject reqBody = new JSONObject();
            reqBody.put("key", key);
            Map<String, String> headers = new LinkedHashMap<>();
            headers.put("Content-Type", "application/json; charset=utf-8");
            headers.put("Accept-Encoding", "gzip");
            RawHttpResp resp = sendLanRequest(
                    "POST", "/lan/download", headers,
                    reqBody.toString().getBytes(StandardCharsets.UTF_8),
                    4000, 60000, listener);
            if (resp.status < 200 || resp.status >= 300) {
                String err = new String(resp.body, StandardCharsets.UTF_8);
                throw new IOException("LAN download failed (" + resp.status + ") for " + key + ": " + err);
            }
            String ce = resp.headers.get("content-encoding");
            if ("gzip".equalsIgnoreCase(ce)) {
                return gunzip(resp.body);
            }
            return resp.body;
        } catch (IOException io) {
            throw io;
        } catch (Exception e) {
            throw new IOException("LAN download error: " + e.getMessage(), e);
        }
    }

    /** Optional on-the-fly delta download directly from PC for large .db chats over LAN. */
    public byte[] tryDownloadDelta(String key, int fromStep, String fromHash) {
        try {
            JSONObject reqBody = new JSONObject();
            reqBody.put("key", key);
            reqBody.put("fromStep", fromStep);
            reqBody.put("fromHash", fromHash != null ? fromHash : "");
            Map<String, String> headers = new LinkedHashMap<>();
            headers.put("Content-Type", "application/json; charset=utf-8");
            RawHttpResp resp = sendLanRequest(
                    "POST", "/lan/delta-download", headers,
                    reqBody.toString().getBytes(StandardCharsets.UTF_8),
                    3000, 20000, null);
            if (resp.status != 200 || resp.body.length == 0) return null;
            return resp.body;
        } catch (Exception ignored) {
            return null;
        }
    }

    @Override
    public void applyBatch(
            SyncManifest newManifest,
            Map<String, byte[]> uploads,
            List<String> deletes,
            String summaryMessage,
            ProgressCallback progress
    ) throws IOException {
        RichProgressCallback rich = (progress instanceof RichProgressCallback) ? (RichProgressCallback) progress : null;
        int total = (uploads != null ? uploads.size() : 0) + (deletes != null ? deletes.size() : 0);
        int cur = 0;

        if (uploads != null) {
            for (Map.Entry<String, byte[]> e : uploads.entrySet()) {
                cur++;
                String key = e.getKey();
                byte[] raw = e.getValue();
                if (raw == null) continue;
                SyncManifest.Entry me = (newManifest != null && newManifest.entries != null)
                        ? newManifest.entries.get(key) : null;
                long mtime = (me != null && me.mtimeMs > 0) ? me.mtimeMs : System.currentTimeMillis();

                boolean isDelta = SyncPathRules.isChatDeltaKey(key);
                byte[] wire = raw;
                String enc = "";
                if (!isDelta && raw.length >= GZIP_MIN_BYTES) {
                    byte[] gz = tryGzip(raw);
                    if (gz != null && gz.length < (raw.length * 9) / 10) {
                        wire = gz;
                        enc = "gzip";
                    }
                }
                if (rich != null) {
                    rich.onFileProgress("LAN upload " + key, cur, total, "push", key, 0L, wire.length, 0);
                } else if (progress != null) {
                    progress.onProgress("LAN upload " + key, cur, total);
                }
                uploadSingle(key, wire, enc, mtime);
                if (rich != null) {
                    rich.onFileProgress("LAN uploaded " + key, cur, total, "push", key, wire.length, wire.length, 100);
                }
            }
        }

        if (deletes != null) {
            for (String delKey : deletes) {
                cur++;
                if (SyncPathRules.isChatDeltaKey(delKey)) continue;
                if (progress != null) progress.onProgress("LAN delete " + delKey, cur, total);
                deleteSingle(delKey);
            }
        }
    }

    private void uploadSingle(String key, byte[] wire, String encoding, long mtimeMs) throws IOException {
        Map<String, String> headers = new LinkedHashMap<>();
        headers.put("Content-Type", "application/octet-stream");
        headers.put("X-Agy-Key", URLEncoder.encode(key, "UTF-8").replace("+", "%20"));
        headers.put("X-Agy-Mtime", String.valueOf(mtimeMs));
        headers.put("X-Agy-Device-Name", deviceName);
        if (encoding != null && !encoding.isEmpty()) {
            headers.put("X-Agy-Encoding", encoding);
        }
        RawHttpResp resp = sendLanRequest("POST", "/lan/upload", headers, wire, 4000, 60000, null);
        if (resp.status < 200 || resp.status >= 300) {
            String err = new String(resp.body, StandardCharsets.UTF_8);
            throw new IOException("LAN upload failed (" + resp.status + ") for " + key + ": " + err);
        }
    }

    private void deleteSingle(String key) throws IOException {
        try {
            JSONObject obj = new JSONObject();
            obj.put("key", key);
            Map<String, String> headers = new LinkedHashMap<>();
            headers.put("Content-Type", "application/json; charset=utf-8");
            RawHttpResp resp = sendLanRequest(
                    "POST", "/lan/delete", headers,
                    obj.toString().getBytes(StandardCharsets.UTF_8),
                    4000, 15000, null);
            if (resp.status < 200 || resp.status >= 300) {
                String err = new String(resp.body, StandardCharsets.UTF_8);
                throw new IOException("LAN delete failed (" + resp.status + "): " + err);
            }
        } catch (IOException io) {
            throw io;
        } catch (Exception e) {
            throw new IOException("LAN delete error: " + e.getMessage(), e);
        }
    }

    /**
     * Broadcasts a UDP discovery ping on local Wi-Fi to automatically find the PC's
     * LAN Fast-Sync URL (zero secrets transmitted).
     */
    public static JSONObject discoverLanPeers(int timeoutMs) {
        JSONObject out = new JSONObject();
        Map<String, JSONObject> peers = new LinkedHashMap<>();
        DatagramSocket sock = null;
        try {
            sock = new DatagramSocket();
            sock.setBroadcast(true);
            sock.setSoTimeout(Math.max(300, Math.min(3000, timeoutMs)));
            byte[] req = LAN_DISCOVER_MAGIC.getBytes(StandardCharsets.UTF_8);
            DatagramPacket pkt = new DatagramPacket(
                    req, req.length, InetAddress.getByName("255.255.255.255"), LAN_DISCOVERY_PORT);
            sock.send(pkt);

            long deadline = System.currentTimeMillis() + Math.max(400, timeoutMs);
            byte[] buf = new byte[4096];
            while (System.currentTimeMillis() < deadline) {
                int remain = (int) Math.max(100, deadline - System.currentTimeMillis());
                sock.setSoTimeout(remain);
                DatagramPacket resp = new DatagramPacket(buf, buf.length);
                try {
                    sock.receive(resp);
                    String txt = new String(resp.getData(), 0, resp.getLength(), StandardCharsets.UTF_8);
                    JSONObject obj = new JSONObject(txt);
                    if (!obj.optBoolean("ok", false)) continue;
                    String senderIp = resp.getAddress().getHostAddress();
                    int port = obj.optInt("port", 45171);
                    String primaryUrl = "http://" + senderIp + ":" + port;
                    JSONObject peer = new JSONObject();
                    peer.put("url", primaryUrl);
                    peer.put("deviceName", obj.optString("deviceName", "Laptop"));
                    peer.put("platform", obj.optString("platform", "windows"));
                    peer.put("port", port);
                    peers.put(primaryUrl, peer);
                } catch (SocketTimeoutException ste) {
                    break;
                }
            }
            JSONArray arr = new JSONArray();
            for (JSONObject p : peers.values()) arr.put(p);
            out.put("ok", true);
            out.put("peers", arr);
            out.put("message", arr.length() > 0
                    ? ("Found " + arr.length() + " laptop(s) on local Wi-Fi")
                    : "No Antigravity PC LAN sync server found on Wi-Fi (enable LAN Fast-Sync on your PC first)");
        } catch (Exception e) {
            try {
                out.put("ok", false);
                out.put("peers", new JSONArray());
                out.put("error", "LAN discovery failed: " + e.getMessage());
            } catch (Exception ignored) {
            }
        } finally {
            if (sock != null) {
                try { sock.close(); } catch (Exception ignored) {}
            }
        }
        return out;
    }

    /** Only permits private LAN / loopback addresses so pairing tokens never leave the local network. */
    private static boolean isPrivateLanAddress(InetAddress addr) {
        if (addr == null) return false;
        return addr.isLoopbackAddress() || addr.isSiteLocalAddress() || addr.isLinkLocalAddress();
    }

    private RawHttpResp sendLanRequest(
            String method,
            String path,
            Map<String, String> extraHeaders,
            byte[] reqBody,
            int connectMs,
            int readMs,
            SyncHttp.TransferListener downloadListener
    ) throws IOException {
        URL u = new URL(baseUrl + path);
        String host = u.getHost();
        int port = u.getPort() > 0 ? u.getPort() : ("https".equalsIgnoreCase(u.getProtocol()) ? 443 : 80);
        InetAddress resolved = InetAddress.getByName(host);
        if (!isPrivateLanAddress(resolved)) {
            throw new IOException("LAN Fast-Sync only allows local Wi-Fi / private IP addresses (refused " + host + ")");
        }

        Socket sock = new Socket();
        try {
            sock.connect(new InetSocketAddress(resolved, port), connectMs);
            sock.setSoTimeout(readMs);
            sock.setTcpNoDelay(true);

            StringBuilder head = new StringBuilder();
            head.append(method).append(' ').append(u.getFile()).append(" HTTP/1.1\r\n");
            head.append("Host: ").append(host).append(':').append(port).append("\r\n");
            head.append("Connection: close\r\n");
            head.append("X-Agy-Lan-Token: ").append(secret).append("\r\n");
            head.append("User-Agent: Antigravity-Android-LAN/1.0\r\n");
            if (extraHeaders != null) {
                for (Map.Entry<String, String> h : extraHeaders.entrySet()) {
                    head.append(h.getKey()).append(": ").append(h.getValue()).append("\r\n");
                }
            }
            if (reqBody != null) {
                head.append("Content-Length: ").append(reqBody.length).append("\r\n");
            }
            head.append("\r\n");

            OutputStream os = sock.getOutputStream();
            os.write(head.toString().getBytes(StandardCharsets.US_ASCII));
            if (reqBody != null && reqBody.length > 0) {
                os.write(reqBody);
            }
            os.flush();

            BufferedInputStream in = new BufferedInputStream(sock.getInputStream(), 32 * 1024);
            String statusLine = readAsciiLine(in);
            if (statusLine == null || !statusLine.startsWith("HTTP/")) {
                throw new IOException("Invalid HTTP response from LAN peer");
            }
            String[] statusParts = statusLine.split(" ");
            int statusCode = statusParts.length >= 2 ? Integer.parseInt(statusParts[1]) : 500;

            Map<String, String> respHeaders = new HashMap<>();
            String line;
            while ((line = readAsciiLine(in)) != null && !line.isEmpty()) {
                int colon = line.indexOf(':');
                if (colon > 0) {
                    respHeaders.put(line.substring(0, colon).trim().toLowerCase(Locale.US),
                            line.substring(colon + 1).trim());
                }
            }

            byte[] bodyBytes;
            if (statusCode == 204 || statusCode == 304) {
                bodyBytes = new byte[0];
            } else if ("chunked".equalsIgnoreCase(respHeaders.get("transfer-encoding"))) {
                bodyBytes = readChunkedBody(in, downloadListener);
            } else {
                long contentLen = -1L;
                String clStr = respHeaders.get("content-length");
                if (clStr != null) {
                    try { contentLen = Long.parseLong(clStr.trim()); } catch (Exception ignored) {}
                }
                bodyBytes = readFixedOrEofBody(in, contentLen, downloadListener);
            }
            return new RawHttpResp(statusCode, respHeaders, bodyBytes);
        } finally {
            try { sock.close(); } catch (Exception ignored) {}
        }
    }

    private static String readAsciiLine(InputStream in) throws IOException {
        ByteArrayOutputStream baos = new ByteArrayOutputStream(128);
        int b;
        while ((b = in.read()) != -1) {
            if (b == '\n') break;
            if (b != '\r') baos.write(b);
        }
        if (b == -1 && baos.size() == 0) return null;
        return baos.toString("ISO-8859-1");
    }

    private static byte[] readFixedOrEofBody(InputStream in, long expectedLen, SyncHttp.TransferListener listener) throws IOException {
        ByteArrayOutputStream baos = new ByteArrayOutputStream(expectedLen > 0 && expectedLen < 8_000_000 ? (int) expectedLen : 16384);
        byte[] buf = new byte[32 * 1024];
        long loaded = 0L;
        long lastEmit = 0L;
        while (expectedLen < 0 || loaded < expectedLen) {
            int maxRead = expectedLen > 0 ? (int) Math.min(buf.length, expectedLen - loaded) : buf.length;
            int n = in.read(buf, 0, maxRead);
            if (n < 0) break;
            baos.write(buf, 0, n);
            loaded += n;
            if (listener != null) {
                long now = System.currentTimeMillis();
                if (now - lastEmit >= 120) {
                    lastEmit = now;
                    listener.onBytes(loaded, expectedLen > 0 ? expectedLen : loaded);
                }
            }
        }
        if (listener != null) listener.onBytes(loaded, expectedLen > 0 ? expectedLen : loaded);
        return baos.toByteArray();
    }

    private static byte[] readChunkedBody(InputStream in, SyncHttp.TransferListener listener) throws IOException {
        ByteArrayOutputStream baos = new ByteArrayOutputStream(16384);
        long loaded = 0L;
        while (true) {
            String sizeLine = readAsciiLine(in);
            if (sizeLine == null) break;
            int semi = sizeLine.indexOf(';');
            if (semi >= 0) sizeLine = sizeLine.substring(0, semi);
            int chunkLen = Integer.parseInt(sizeLine.trim(), 16);
            if (chunkLen <= 0) {
                readAsciiLine(in);
                break;
            }
            byte[] buf = new byte[Math.min(chunkLen, 32 * 1024)];
            int rem = chunkLen;
            while (rem > 0) {
                int n = in.read(buf, 0, Math.min(buf.length, rem));
                if (n < 0) throw new IOException("Unexpected EOF in chunked LAN response");
                baos.write(buf, 0, n);
                rem -= n;
                loaded += n;
            }
            readAsciiLine(in); // trailing CRLF
            if (listener != null) listener.onBytes(loaded, loaded);
        }
        return baos.toByteArray();
    }

    private static String cleanUrl(String url) {
        if (url == null) return "";
        String s = url.trim();
        while (s.endsWith("/")) s = s.substring(0, s.length() - 1);
        return s;
    }

    private static byte[] tryGzip(byte[] raw) {
        try {
            ByteArrayOutputStream baos = new ByteArrayOutputStream(raw.length / 2);
            try (GZIPOutputStream gz = new GZIPOutputStream(baos)) {
                gz.write(raw);
            }
            return baos.toByteArray();
        } catch (Exception e) {
            return null;
        }
    }

    private static byte[] gunzip(byte[] gz) throws IOException {
        try (GZIPInputStream gis = new GZIPInputStream(new ByteArrayInputStream(gz))) {
            ByteArrayOutputStream baos = new ByteArrayOutputStream(gz.length * 2);
            byte[] buf = new byte[16 * 1024];
            int n;
            while ((n = gis.read(buf)) > 0) baos.write(buf, 0, n);
            return baos.toByteArray();
        }
    }
}
