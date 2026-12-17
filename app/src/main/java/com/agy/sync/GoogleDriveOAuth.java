package com.agy.sync;

import android.content.Context;
import android.util.Base64;
import android.util.Log;

import com.agy.oauth.OAuthManager;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.HashMap;
import java.util.Map;

/**
 * Loopback PKCE OAuth 2.0 flow for Google Drive API (drive.file scope).
 * Opens Chrome Custom Tab via OAuthManager and captures the redirect on
 * http://127.0.0.1:<ephemeralPort>/oauth/callback — compatible with Google
 * Cloud Desktop/Installed OAuth Client IDs without custom URI schemes.
 */
public final class GoogleDriveOAuth {

    private static final String TAG = "GoogleDriveOAuth";
    private static final String AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
    private static final String TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
    private static final String DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file";

    public interface Callback {
        void onComplete(boolean ok, String message);
    }

    private static volatile ServerSocket activeSocket;

    private GoogleDriveOAuth() {
    }

    public static void cancelPending() {
        ServerSocket s = activeSocket;
        activeSocket = null;
        if (s != null) {
            try {
                s.close();
            } catch (Exception ignored) {
            }
        }
    }

    /** Starts loopback OAuth 2.0 + PKCE in a background thread and opens the browser. */
    public static void startAuthFlow(final Context context, final SyncConfig cfg, final Callback callback) {
        if (cfg.gdriveClientId == null || cfg.gdriveClientId.trim().isEmpty()) {
            if (callback != null) {
                callback.onComplete(false, "Enter your Google OAuth Client ID first (Desktop App type in Google Cloud Console)");
            }
            return;
        }
        cancelPending();

        new Thread(new Runnable() {
            @Override
            public void run() {
                ServerSocket server = null;
                try {
                    server = new ServerSocket(0, 4, InetAddress.getByName("127.0.0.1"));
                    server.setSoTimeout(180_000); // 3 minutes for user to finish sign-in
                    activeSocket = server;

                    int port = server.getLocalPort();
                    String redirectUri = "http://127.0.0.1:" + port + "/oauth/callback";
                    String codeVerifier = randomBase64Url(48);
                    String codeChallenge = sha256Base64Url(codeVerifier);
                    String state = randomBase64Url(24);

                    String authUrl = AUTH_ENDPOINT
                            + "?client_id=" + SyncHttp.urlEncode(cfg.gdriveClientId.trim())
                            + "&redirect_uri=" + SyncHttp.urlEncode(redirectUri)
                            + "&response_type=code"
                            + "&scope=" + SyncHttp.urlEncode(DRIVE_SCOPE)
                            + "&access_type=offline"
                            + "&prompt=consent"
                            + "&code_challenge=" + SyncHttp.urlEncode(codeChallenge)
                            + "&code_challenge_method=S256"
                            + "&state=" + SyncHttp.urlEncode(state);

                    OAuthManager oauth = new OAuthManager();
                    if (!oauth.openInBrowser(context, authUrl)) {
                        throw new IOException("Could not open browser for Google Sign-In");
                    }

                    // Wait for loopback callback (ignore favicon requests)
                    String authCode = null;
                    String authError = null;
                    long deadline = System.currentTimeMillis() + 180_000L;
                    while (System.currentTimeMillis() < deadline && authCode == null && authError == null) {
                        Socket client = server.accept();
                        try {
                            client.setSoTimeout(5000);
                            BufferedReader br = new BufferedReader(
                                    new InputStreamReader(client.getInputStream(), StandardCharsets.UTF_8));
                            String reqLine = br.readLine();
                            if (reqLine == null) continue;
                            String[] parts = reqLine.split(" ");
                            String pathAndQuery = parts.length >= 2 ? parts[1] : "/";
                            if (!pathAndQuery.startsWith("/oauth/callback")) {
                                sendHtml(client, 404, "Not Found", "Ignored.");
                                continue;
                            }
                            Map<String, String> params = parseQuery(pathAndQuery);
                            String gotState = params.get("state");
                            if (!state.equals(gotState)) {
                                authError = "OAuth state mismatch";
                                sendHtml(client, 400, "Sign-In Failed", "Security state mismatch. Please retry from Antigravity.");
                            } else if (params.containsKey("error")) {
                                authError = "Google OAuth error: " + params.get("error");
                                sendHtml(client, 400, "Sign-In Cancelled", "Google Sign-In was cancelled (" + params.get("error") + ").");
                            } else if (params.containsKey("code")) {
                                authCode = params.get("code");
                                sendHtml(client, 200, "Google Drive Connected",
                                        "Authorization received! You can close this tab and return to Antigravity.");
                            } else {
                                authError = "Missing authorization code";
                                sendHtml(client, 400, "Sign-In Failed", "No authorization code returned.");
                            }
                        } finally {
                            try {
                                client.close();
                            } catch (Exception ignored) {
                            }
                        }
                    }

                    if (authError != null) {
                        throw new IOException(authError);
                    }
                    if (authCode == null) {
                        throw new IOException("Google Sign-In timed out");
                    }

                    exchangeCodeForTokens(context, cfg, authCode, codeVerifier, redirectUri);
                    if (callback != null) {
                        callback.onComplete(true, "Google Drive connected successfully!");
                    }
                } catch (Exception e) {
                    Log.w(TAG, "OAuth flow failed: " + e.getMessage());
                    if (callback != null) {
                        callback.onComplete(false, e.getMessage() != null ? e.getMessage() : "OAuth failed");
                    }
                } finally {
                    if (server != null) {
                        try {
                            server.close();
                        } catch (Exception ignored) {
                        }
                    }
                    if (activeSocket == server) {
                        activeSocket = null;
                    }
                }
            }
        }, "GDriveOAuthLoopback").start();
    }

    private static void exchangeCodeForTokens(Context context, SyncConfig cfg,
                                              String code, String codeVerifier, String redirectUri) throws IOException {
        StringBuilder form = new StringBuilder();
        form.append("client_id=").append(SyncHttp.urlEncode(cfg.gdriveClientId.trim()));
        if (cfg.gdriveClientSecret != null && !cfg.gdriveClientSecret.trim().isEmpty()) {
            form.append("&client_secret=").append(SyncHttp.urlEncode(cfg.gdriveClientSecret.trim()));
        }
        form.append("&code=").append(SyncHttp.urlEncode(code));
        form.append("&code_verifier=").append(SyncHttp.urlEncode(codeVerifier));
        form.append("&redirect_uri=").append(SyncHttp.urlEncode(redirectUri));
        form.append("&grant_type=authorization_code");

        SyncHttp.Response r = SyncHttp.request(
                "POST", TOKEN_ENDPOINT, null,
                form.toString().getBytes(StandardCharsets.UTF_8),
                "application/x-www-form-urlencoded");
        if (!r.is2xx()) {
            throw new IOException("Token exchange failed (" + r.code + "): " + r.text());
        }
        try {
            JSONObject obj = new JSONObject(r.text());
            String access = obj.optString("access_token", "");
            String refresh = obj.optString("refresh_token", "");
            long expiresIn = obj.optLong("expires_in", 3600L);
            if (access.isEmpty()) {
                throw new IOException("Google did not return an access_token");
            }
            cfg.gdriveAccessToken = access;
            if (!refresh.isEmpty()) {
                cfg.gdriveRefreshToken = refresh;
            }
            cfg.gdriveTokenExpiresAt = System.currentTimeMillis() + Math.max(60L, expiresIn - 60L) * 1000L;
            cfg.save(context);
        } catch (IOException io) {
            throw io;
        } catch (Exception e) {
            throw new IOException("Invalid Google token response: " + e.getMessage(), e);
        }
    }

    /** Returns a valid Bearer access token, auto-refreshing via refresh_token if expired. */
    public static String ensureAccessToken(Context context, SyncConfig cfg) throws IOException {
        long now = System.currentTimeMillis();
        if (cfg.gdriveAccessToken != null && !cfg.gdriveAccessToken.isEmpty()
                && (cfg.gdriveTokenExpiresAt == 0L || cfg.gdriveTokenExpiresAt > now + 30_000L)) {
            return cfg.gdriveAccessToken;
        }
        if (cfg.gdriveRefreshToken == null || cfg.gdriveRefreshToken.isEmpty()) {
            if (cfg.gdriveAccessToken != null && !cfg.gdriveAccessToken.isEmpty()) {
                return cfg.gdriveAccessToken;
            }
            throw new IOException("Google Drive is not signed in. Connect Google Drive in Sync Settings.");
        }
        if (cfg.gdriveClientId == null || cfg.gdriveClientId.trim().isEmpty()) {
            throw new IOException("Google OAuth Client ID is required to refresh the access token");
        }

        StringBuilder form = new StringBuilder();
        form.append("client_id=").append(SyncHttp.urlEncode(cfg.gdriveClientId.trim()));
        if (cfg.gdriveClientSecret != null && !cfg.gdriveClientSecret.trim().isEmpty()) {
            form.append("&client_secret=").append(SyncHttp.urlEncode(cfg.gdriveClientSecret.trim()));
        }
        form.append("&refresh_token=").append(SyncHttp.urlEncode(cfg.gdriveRefreshToken.trim()));
        form.append("&grant_type=refresh_token");

        SyncHttp.Response r = SyncHttp.request(
                "POST", TOKEN_ENDPOINT, null,
                form.toString().getBytes(StandardCharsets.UTF_8),
                "application/x-www-form-urlencoded");
        if (!r.is2xx()) {
            throw new IOException("Google token refresh failed (" + r.code + "): " + r.text());
        }
        try {
            JSONObject obj = new JSONObject(r.text());
            String access = obj.optString("access_token", "");
            long expiresIn = obj.optLong("expires_in", 3600L);
            if (access.isEmpty()) {
                throw new IOException("Token refresh returned no access_token");
            }
            cfg.gdriveAccessToken = access;
            cfg.gdriveTokenExpiresAt = System.currentTimeMillis() + Math.max(60L, expiresIn - 60L) * 1000L;
            if (context != null) {
                cfg.save(context);
            }
            return access;
        } catch (IOException io) {
            throw io;
        } catch (Exception e) {
            throw new IOException("Malformed refresh response: " + e.getMessage(), e);
        }
    }

    private static void sendHtml(Socket client, int status, String title, String message) throws IOException {
        String html = "<!doctype html><html><head><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'>"
                + "<title>" + title + "</title>"
                + "<style>body{font-family:system-ui,sans-serif;background:#0b0e17;color:#f1f5f9;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:24px;text-align:center}"
                + ".card{max-width:420px;background:#161b2c;border:1px solid rgba(255,255,255,0.1);border-radius:16px;padding:28px}"
                + "h2{margin:0 0 12px;color:#38bdf8}p{margin:0;color:#cbd5e1;line-height:1.5}</style></head>"
                + "<body><div class='card'><h2>" + title + "</h2><p>" + message + "</p></div></body></html>";
        byte[] body = html.getBytes(StandardCharsets.UTF_8);
        String header = "HTTP/1.1 " + status + " OK\r\n"
                + "Content-Type: text/html; charset=utf-8\r\n"
                + "Content-Length: " + body.length + "\r\n"
                + "Connection: close\r\n\r\n";
        OutputStream out = client.getOutputStream();
        out.write(header.getBytes(StandardCharsets.UTF_8));
        out.write(body);
        out.flush();
    }

    private static Map<String, String> parseQuery(String pathAndQuery) {
        Map<String, String> map = new HashMap<>();
        int q = pathAndQuery.indexOf('?');
        if (q < 0) return map;
        String qs = pathAndQuery.substring(q + 1);
        for (String pair : qs.split("&")) {
            int eq = pair.indexOf('=');
            if (eq > 0) {
                try {
                    String k = URLDecoder.decode(pair.substring(0, eq), "UTF-8");
                    String v = URLDecoder.decode(pair.substring(eq + 1), "UTF-8");
                    map.put(k, v);
                } catch (Exception ignored) {
                }
            }
        }
        return map;
    }

    private static String randomBase64Url(int byteLen) {
        byte[] b = new byte[byteLen];
        new SecureRandom().nextBytes(b);
        return Base64.encodeToString(b, Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING);
    }

    private static String sha256Base64Url(String input) throws Exception {
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        byte[] hash = md.digest(input.getBytes(StandardCharsets.US_ASCII));
        return Base64.encodeToString(hash, Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING);
    }
}
