package sh.tekucode.mobile;

import android.content.Context;
import android.os.Build;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.KeyPair;
import java.security.PrivateKey;

/**
 * The Freecode client: device grant, refresh rotation, the session, the funded
 * catalogue, and the streaming Messages API.
 *
 * Every request carries a DPoP proof over the exact method and URL, plus the
 * machine identity header. An authenticated call binds the access token into the
 * proof's `ath`, so a stolen proof is useless without the key it was minted with.
 */
public final class Freecode {
    public static final String AUTH_ORIGIN = "https://auth.freecode.sh";
    public static final String API_ORIGIN = "https://api.freecode.sh";

    private static final String CLIENT_ID = "freecode-cli";
    private static final String SCOPE = "openid profile email offline_access freecode:inference";
    private static final String DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
    private static final String REFRESH_GRANT = "refresh_token";
    private static final String INFERENCE_PATH = "/api/workspace/inference/v1/messages";
    static final String VERSION = "0.4.0";

    private final Context context;
    private final Store store;

    private String accessToken;
    private long expiresAt;
    private KeyPair keyPair;

    public static class AuthException extends Exception {
        public final String code;
        public final int status;

        AuthException(String code, int status) {
            super(code);
            this.code = code;
            this.status = status;
        }
    }

    public Freecode(Context context, Store store) {
        this.context = context.getApplicationContext();
        this.store = store;
    }

    // ---------------------------------------------------------------- requests

    private HttpURLConnection open(String method, String url, String accessTokenForProof) throws Exception {
        HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
        connection.setRequestMethod(method);
        connection.setConnectTimeout(20000);
        connection.setReadTimeout(0);
        connection.setInstanceFollowRedirects(false);
        connection.setRequestProperty("accept", "application/json");
        connection.setRequestProperty("user-agent", "TekuCode/" + VERSION);
        connection.setRequestProperty("x-freecode-version", VERSION);
        connection.setRequestProperty("x-freecode-platform", "android");
        connection.setRequestProperty("x-freecode-architecture", Build.SUPPORTED_ABIS[0]);
        connection.setRequestProperty("x-freecode-machine-identity", Identity.header(context));

        KeyPair pair = currentKey();
        if (pair != null) {
            connection.setRequestProperty("dpop", Jose.proof(
                    pair.getPrivate(), Jose.x(pair), Jose.y(pair), method, url, accessTokenForProof));
        }
        if (accessTokenForProof != null) {
            connection.setRequestProperty("authorization", "DPoP " + accessTokenForProof);
        }
        return connection;
    }

    private static String readAll(InputStream stream) throws Exception {
        if (stream == null) return "";
        ByteArrayOutputStream buffer = new ByteArrayOutputStream();
        byte[] chunk = new byte[8192];
        int read;
        while ((read = stream.read(chunk)) != -1) buffer.write(chunk, 0, read);
        return new String(buffer.toByteArray(), StandardCharsets.UTF_8);
    }

    private static JSONObject parse(String text) {
        if (text == null || text.isEmpty()) return new JSONObject();
        try {
            return new JSONObject(text);
        } catch (Exception error) {
            return new JSONObject();
        }
    }

    private JSONObject postForm(String origin, String path, String form, String proofToken) throws Exception {
        HttpURLConnection connection = open("POST", origin + path, proofToken);
        connection.setDoOutput(true);
        connection.setRequestProperty("content-type", "application/x-www-form-urlencoded");
        byte[] bytes = form.getBytes(StandardCharsets.UTF_8);
        connection.setFixedLengthStreamingMode(bytes.length);
        try (OutputStream out = connection.getOutputStream()) {
            out.write(bytes);
        }
        int status = connection.getResponseCode();
        String body = readAll(status >= 400 ? connection.getErrorStream() : connection.getInputStream());
        JSONObject json = parse(body);
        if (status >= 400) {
            String code = json.optString("error", "request_failed");
            throw new AuthException(code, status);
        }
        return json;
    }

    private KeyPair currentKey() {
        if (keyPair != null) return keyPair;
        try {
            keyPair = store.keyPair();
        } catch (Exception ignored) {
            keyPair = null;
        }
        return keyPair;
    }

    // ------------------------------------------------------------------- login

    public static class DeviceFlow {
        public String id;
        public String deviceCode;
        public String userCode;
        public String verificationUrl;
        public int intervalSeconds = 5;
        public long expiresAt;
        public KeyPair keyPair;
    }

    public DeviceFlow startLogin() throws Exception {
        KeyPair pair = Jose.generateKey();
        keyPair = pair;
        JSONObject body = new JSONObject();
        body.put("client_id", CLIENT_ID);
        body.put("scope", SCOPE);
        body.put("resource", API_ORIGIN);

        HttpURLConnection connection = open("POST", AUTH_ORIGIN + "/api/auth/device/code", null);
        connection.setDoOutput(true);
        connection.setRequestProperty("content-type", "application/json");
        byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
        connection.setFixedLengthStreamingMode(bytes.length);
        try (OutputStream out = connection.getOutputStream()) {
            out.write(bytes);
        }
        int status = connection.getResponseCode();
        JSONObject json = parse(readAll(status >= 400 ? connection.getErrorStream() : connection.getInputStream()));
        if (status >= 400) throw new AuthException(json.optString("error", "device_code_failed"), status);
        if (!json.has("device_code") || !json.has("user_code")) throw new AuthException("invalid_auth_response", status);

        DeviceFlow flow = new DeviceFlow();
        flow.deviceCode = json.getString("device_code");
        flow.userCode = json.getString("user_code");
        flow.verificationUrl = json.optString("verification_uri_complete", json.optString("verification_uri"));
        flow.intervalSeconds = Math.max(3, json.optInt("interval", 5));
        flow.expiresAt = System.currentTimeMillis() + Math.max(60, json.optInt("expires_in", 600)) * 1000L;
        flow.keyPair = pair;
        return flow;
    }

    /** One poll of the device grant. */
    public JSONObject poll(DeviceFlow flow) throws Exception {
        JSONObject json = postForm(AUTH_ORIGIN, "/api/auth/oauth2/token",
                "grant_type=" + DEVICE_GRANT
                        + "&device_code=" + enc(flow.deviceCode)
                        + "&client_id=" + CLIENT_ID,
                null);
        String access = json.optString("access_token", null);
        String refresh = json.optString("refresh_token", null);
        if (access == null || refresh == null) throw new AuthException("invalid_auth_response", 0);
        JSONObject session = readSession(access, flow.keyPair.getPrivate());
        if (!session.has("id")) throw new AuthException("invalid_session", 401);
        keyPair = flow.keyPair;
        store.saveCredential(refresh, flow.keyPair);
        accessToken = access;
        expiresAt = System.currentTimeMillis() + Math.max(60, json.optInt("expires_in", 3600)) * 1000L;
        return session;
    }

    private JSONObject readSession(String token, PrivateKey key) throws Exception {
        HttpURLConnection connection = open("GET", API_ORIGIN + "/api/auth/get-session", token);
        int status = connection.getResponseCode();
        JSONObject json = parse(readAll(status >= 400 ? connection.getErrorStream() : connection.getInputStream()));
        if (status >= 400) return new JSONObject();
        return json.optJSONObject("user") != null ? json.getJSONObject("user") : json;
    }

    private static String enc(String value) {
        return java.net.URLEncoder.encode(value, StandardCharsets.UTF_8);
    }

    // ----------------------------------------------------------------- refresh

    private synchronized String refresh() throws Exception {
        String stored = store.refreshToken();
        KeyPair pair = currentKey();
        if (stored == null || pair == null) throw new AuthException("authentication_required", 401);
        JSONObject json;
        try {
            json = postForm(AUTH_ORIGIN, "/api/auth/oauth2/token",
                    "grant_type=" + REFRESH_GRANT + "&refresh_token=" + enc(stored) + "&client_id=" + CLIENT_ID,
                    null);
        } catch (AuthException error) {
            if ("invalid_grant".equals(error.code)) throw new AuthException("authentication_required", 401);
            throw new AuthException("refresh_failed", error.status);
        }
        String access = json.optString("access_token", null);
        if (access == null) throw new AuthException("invalid_auth_response", 0);
        String next = json.optString("refresh_token", stored);
        // Persist the rotated chain first: a crash must not leave it dead.
        store.saveRefresh(next);
        accessToken = access;
        expiresAt = System.currentTimeMillis() + Math.max(60, json.optInt("expires_in", 3600)) * 1000L;
        return access;
    }

    private String token() throws Exception {
        if (accessToken != null && expiresAt - System.currentTimeMillis() > 60000) return accessToken;
        return refresh();
    }

    private HttpURLConnection api(String method, String path, String token) throws Exception {
        return open(method, API_ORIGIN + path, token);
    }

    public JSONObject account() {
        try {
            return readSession(token(), currentKey().getPrivate());
        } catch (Exception error) {
            return null;
        }
    }

    public boolean signedIn() {
        return store.signedIn();
    }

    public void signOut() {
        accessToken = null;
        expiresAt = 0;
        keyPair = null;
        store.clear();
    }

    // ------------------------------------------------------------------ models

    public JSONObject fundedModels() throws Exception {
        HttpURLConnection connection = api("GET", "/api/workspace/funded-models", token());
        int status = connection.getResponseCode();
        JSONObject json = parse(readAll(status >= 400 ? connection.getErrorStream() : connection.getInputStream()));
        if (status == 401) throw new AuthException("authentication_required", 401);
        if (status >= 400) throw new AuthException("funded_models_failed", status);
        JSONArray models = json.optJSONArray("models");
        if (models == null || models.length() == 0) throw new AuthException("no_funded_models", status);
        return json;
    }

    /** Today's allowance. Returns the raw response so the caller can shape it. */
    public Http.Result usage() throws Exception {
        HttpURLConnection connection = api("GET", "/api/workspace/usage", token());
        int status = connection.getResponseCode();
        String text = readAll(status >= 400 ? connection.getErrorStream() : connection.getInputStream());
        connection.disconnect();
        return new Http.Result(status, text, "application/json", new java.util.HashMap<>());
    }

    // --------------------------------------------------------------- inference

    /** Open a streaming completion. The caller owns the stream and must close it. */
    public HttpURLConnection stream(JSONObject body, String conversationId) throws Exception {
        String token = token();
        HttpURLConnection connection = api("POST", INFERENCE_PATH, token);
        connection.setDoOutput(true);
        connection.setRequestProperty("content-type", "application/json");
        connection.setRequestProperty("accept", "text/event-stream");
        connection.setRequestProperty("x-freecode-conversation", conversationId);
        connection.setRequestProperty("x-freecode-conversation-created-at", isoNow());
        connection.setRequestProperty("x-freecode-surface", "desktop");
        byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
        connection.setFixedLengthStreamingMode(bytes.length);
        try (OutputStream out = connection.getOutputStream()) {
            out.write(bytes);
        }
        return connection;
    }

    private static String isoNow() {
        java.text.SimpleDateFormat format =
                new java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", java.util.Locale.US);
        format.setTimeZone(java.util.TimeZone.getTimeZone("UTC"));
        return format.format(new java.util.Date());
    }

    /** Split an upstream SSE body into its `data:` payloads. */
    public static final class SseReader implements AutoCloseable {
        private final BufferedReader reader;

        public SseReader(InputStream stream) {
            this.reader = new BufferedReader(new InputStreamReader(stream, StandardCharsets.UTF_8));
        }

        public String next() {
            try {
                StringBuilder data = new StringBuilder();
                String line;
                while ((line = reader.readLine()) != null) {
                    if (line.isEmpty()) {
                        if (data.length() > 0) return data.toString();
                        continue;
                    }
                    if (line.startsWith("data:")) {
                        if (data.length() > 0) data.append('\n');
                        data.append(line.substring(5).trim());
                    }
                }
                return data.length() > 0 ? data.toString() : null;
            } catch (Exception error) {
                return null;
            }
        }

        @Override
        public void close() {
            try {
                reader.close();
            } catch (Exception ignored) {
                // already closed
            }
        }
    }
}
