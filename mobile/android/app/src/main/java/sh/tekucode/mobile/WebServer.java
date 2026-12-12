package sh.tekucode.mobile;

import android.content.Context;
import android.content.res.AssetManager;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.security.KeyPair;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;

/**
 * The on-device server: the same loopback app the CLI serves, ported to the
 * phone so nothing needs a PC or a Node runtime.
 *
 * It serves the shell out of the APK's assets and the JSON API beside it, so the
 * WebView talks to one origin. The listener is loopback only, and every API call
 * needs the per-run cookie the launch URL installs.
 */
public final class WebServer {
    private static final String TAG = "TekuCode";
    private static final int PREFERRED_PORT = 8787;

    private final Context context;
    private final Store store;
    private final Freecode freecode;
    private final Mcp mcp;
    private final Skills skills;
    private final Toolbox toolbox;
    private final String key = UUID.randomUUID().toString();
    private final Map<String, Flow> flows = new LinkedHashMap<>();
    private final long startedAt = System.currentTimeMillis();

    private ServerSocket server;
    private Thread thread;
    private volatile boolean running;
    private int port;

    private static final class Flow {
        String status = "waiting";
        JSONObject user;
        String error;
        Freecode.DeviceFlow device;
        long startedAt = System.currentTimeMillis();
        long lastPoll;
    }

    public WebServer(Context context, Store store, Freecode freecode) {
        this.context = context.getApplicationContext();
        this.store = store;
        this.freecode = freecode;
        this.mcp = new Mcp(this.context, freecode);
        this.skills = new Skills(this.context);
        this.toolbox = new Toolbox(this.context);
    }

    public int port() {
        return port;
    }

    public String launchUrl() {
        return "http://127.0.0.1:" + port + "/?k=" + key;
    }

    /**
     * Bind a stable port.
     *
     * The WebView's localStorage, cache and cookies are keyed by origin, so the
     * port must not move between launches or every restart looks like a fresh
     * install and the chat history is gone. The preferred port is tried first;
     * a busy one falls through to the next, and only then to any free port.
     */
    public void start() throws IOException {
        InetAddress loopback = InetAddress.getByName("127.0.0.1");
        IOException last = null;
        for (int candidate = PREFERRED_PORT; candidate < PREFERRED_PORT + 8 && server == null; candidate++) {
            try {
                server = new ServerSocket(candidate, 16, loopback);
            } catch (IOException busy) {
                last = busy;
            }
        }
        if (server == null) {
            try {
                server = new ServerSocket(0, 16, loopback);
            } catch (IOException fatal) {
                throw last != null ? last : fatal;
            }
        }
        port = server.getLocalPort();
        // The shell shims need the key, and the applet symlinks have to exist
        // before the first command runs.
        toolbox.install();
        toolbox.writeKey(key);
        running = true;
        thread = new Thread(() -> {
            while (running) {
                try {
                    Socket socket = server.accept();
                    new Thread(() -> handle(socket), "teku-conn").start();
                } catch (IOException error) {
                    if (running) Log.w(TAG, "accept failed: " + error.getMessage());
                }
            }
        }, "teku-server");
        thread.setDaemon(true);
        thread.start();
    }

    public void stop() {
        running = false;
        try {
            if (server != null) server.close();
        } catch (IOException ignored) {
            // shutting down
        }
    }

    // ------------------------------------------------------------------ request

    private static final class Request {
        String method = "GET";
        String path = "/";
        String query = "";
        final Map<String, String> headers = new HashMap<>();
        final Map<String, String> cookies = new HashMap<>();
        byte[] body = new byte[0];
    }

    private void handle(Socket socket) {
        try (Socket open = socket) {
            open.setSoTimeout(120000);
            InputStream input = new BufferedInputStream(open.getInputStream());
            OutputStream output = open.getOutputStream();

            Request request = readRequest(input);
            if (request == null) return;

            String remote = open.getInetAddress().getHostAddress();
            if (!isLoopback(remote)) {
                sendJson(output, 403, error("loopback_only", "This server only answers on the phone"), false);
                return;
            }

            if (request.path.startsWith("/api/")) {
                handleApi(request, output);
            } else {
                serveStatic(request, output);
            }
        } catch (Exception error) {
            Log.w(TAG, "connection failed: " + error);
        }
    }

    private static boolean isLoopback(String address) {
        return "127.0.0.1".equals(address) || "::1".equals(address) || "0:0:0:0:0:0:0:1".equals(address);
    }

    private Request readRequest(InputStream input) throws IOException {
        ByteArrayOutputStream head = new ByteArrayOutputStream();
        int previous = -1;
        int current;
        while ((current = input.read()) != -1) {
            head.write(current);
            if (previous == '\n' && current == '\n') break;
            if (previous == '\r' && current == '\n' && head.size() >= 2) {
                // CRLFCRLF
                byte[] bytes = head.toByteArray();
                int length = bytes.length;
                if (length >= 4 && bytes[length - 4] == '\r' && bytes[length - 3] == '\n') break;
            }
            previous = current;
            if (head.size() > 65536) return null;
        }

        String[] lines = head.toString(StandardCharsets.UTF_8.name()).split("\r?\n");
        if (lines.length == 0 || lines[0].isEmpty()) return null;
        String[] start = lines[0].split(" ");
        if (start.length < 2) return null;

        Request request = new Request();
        request.method = start[0];
        String target = start[1];
        int query = target.indexOf('?');
        request.path = query == -1 ? target : target.substring(0, query);
        request.query = query == -1 ? "" : target.substring(query + 1);

        for (int index = 1; index < lines.length; index++) {
            int colon = lines[index].indexOf(':');
            if (colon <= 0) continue;
            String name = lines[index].substring(0, colon).trim().toLowerCase(Locale.US);
            String value = lines[index].substring(colon + 1).trim();
            request.headers.put(name, value);
            if ("cookie".equals(name)) {
                for (String part : value.split(";")) {
                    int equals = part.indexOf('=');
                    if (equals > 0) {
                        request.cookies.put(part.substring(0, equals).trim(), part.substring(equals + 1).trim());
                    }
                }
            }
        }

        int length = 0;
        try {
            length = Integer.parseInt(request.headers.getOrDefault("content-length", "0"));
        } catch (NumberFormatException ignored) {
            length = 0;
        }
        if (length > 32 * 1024 * 1024) return null;
        if (length > 0) {
            byte[] body = new byte[length];
            int read = 0;
            while (read < length) {
                int got = input.read(body, read, length - read);
                if (got == -1) break;
                read += got;
            }
            request.body = body;
        }
        return request;
    }

    // ------------------------------------------------------------------- static

    private void serveStatic(Request request, OutputStream output) throws Exception {
        String path = request.path;
        if (path.equals("/") || path.isEmpty()) path = "/index.html";
        if (path.endsWith("/")) path += "index.html";

        String assetName = "web" + path;
        AssetManager assets = context.getAssets();
        InputStream stream;
        try {
            stream = assets.open(assetName);
        } catch (IOException missing) {
            sendJson(output, 404, error("not_found", "Not found"), false);
            return;
        }

        ByteArrayOutputStream buffer = new ByteArrayOutputStream();
        byte[] chunk = new byte[8192];
        int read;
        while ((read = stream.read(chunk)) != -1) buffer.write(chunk, 0, read);
        stream.close();
        byte[] body = buffer.toByteArray();

        boolean html = path.endsWith(".html");
        StringBuilder head = new StringBuilder("HTTP/1.1 200 OK\r\n");
        head.append("content-type: ").append(contentType(path)).append("\r\n");
        head.append("content-length: ").append(body.length).append("\r\n");
        // The assets ship inside this APK and the server is on this device, so a
        // cache buys nothing and actively hurts: a stale app.js outlives an
        // update. Everything is no-store.
        head.append("cache-control: no-store\r\n");
        head.append("x-content-type-options: nosniff\r\n");
        head.append("referrer-policy: no-referrer\r\n");
        if (html) {
            head.append("set-cookie: teku=").append(key).append("; Path=/; HttpOnly; SameSite=Lax\r\n");
        }
        head.append("connection: close\r\n\r\n");
        output.write(head.toString().getBytes(StandardCharsets.UTF_8));
        if (!"HEAD".equals(request.method)) output.write(body);
        output.flush();
    }

    private static String contentType(String path) {
        String lower = path.toLowerCase(Locale.US);
        if (lower.endsWith(".html")) return "text/html; charset=utf-8";
        if (lower.endsWith(".js") || lower.endsWith(".mjs")) return "text/javascript; charset=utf-8";
        if (lower.endsWith(".css")) return "text/css; charset=utf-8";
        if (lower.endsWith(".json")) return "application/json; charset=utf-8";
        if (lower.endsWith(".webmanifest")) return "application/manifest+json; charset=utf-8";
        if (lower.endsWith(".svg")) return "image/svg+xml";
        if (lower.endsWith(".png")) return "image/png";
        if (lower.endsWith(".ico")) return "image/x-icon";
        if (lower.endsWith(".woff2")) return "font/woff2";
        if (lower.endsWith(".ttf")) return "font/ttf";
        return "application/octet-stream";
    }

    // ---------------------------------------------------------------------- api

    private void handleApi(Request request, OutputStream output) throws Exception {
        if (BuildConfig.DEBUG) Log.i(TAG, "api " + request.method + " " + request.path);
        if (!authorized(request)) {
            sendJson(output, 401, error("unauthorized", "Open the app through its launch URL"), false);
            return;
        }

        String path = request.path;
        String method = request.method;

        if (path.equals("/api/status") && method.equals("GET")) {
            JSONObject body = new JSONObject();
            JSONObject user = freecode.signedIn() ? freecode.account() : null;
            body.put("version", Freecode.VERSION);
            body.put("signedIn", user != null);
            body.put("user", user == null ? JSONObject.NULL : user);
            body.put("node", "android");
            body.put("platform", "android");
            body.put("arch", android.os.Build.SUPPORTED_ABIS[0]);
            body.put("startedAt", startedAt);
            JSONObject remembered = Device.remembered(context);
            body.put("device", remembered);
            body.put("profile", Device.profile(remembered));
            sendJson(output, 200, body, false);
            return;
        }

        if (path.equals("/api/login/start") && method.equals("POST")) {
            Flow flow = new Flow();
            flow.device = freecode.startLogin();
            String id = UUID.randomUUID().toString();
            flow.lastPoll = System.currentTimeMillis();
            flows.put(id, flow);

            JSONObject body = new JSONObject();
            body.put("id", id);
            body.put("userCode", flow.device.userCode);
            body.put("url", flow.device.verificationUrl);
            body.put("verificationUri", flow.device.verificationUrl);
            body.put("expiresAt", flow.device.expiresAt);
            body.put("intervalSeconds", flow.device.intervalSeconds);
            sendJson(output, 200, body, false);
            return;
        }

        if (path.startsWith("/api/login/") && method.equals("GET")) {
            String id = path.substring("/api/login/".length());
            Flow flow = flows.get(id);
            JSONObject body = new JSONObject();
            if (flow == null) {
                body.put("status", "unknown");
            } else {
                pump(flow);
                body.put("status", flow.status);
                body.put("user", flow.user == null ? JSONObject.NULL : flow.user);
                if (flow.error != null) body.put("error", flow.error);
            }
            sendJson(output, 200, body, false);
            return;
        }

        if (path.startsWith("/api/login/") && method.equals("DELETE")) {
            flows.remove(path.substring("/api/login/".length()));
            sendJson(output, 200, new JSONObject().put("ok", true), false);
            return;
        }

        if (path.equals("/api/logout") && method.equals("POST")) {
            freecode.signOut();
            sendJson(output, 200, new JSONObject().put("ok", true), false);
            return;
        }

        if (path.equals("/api/models") && method.equals("GET")) {
            try {
                sendJson(output, 200, freecode.fundedModels(), false);
            } catch (Freecode.AuthException auth) {
                if ("authentication_required".equals(auth.code)) {
                    sendJson(output, 401, error("authentication_required", "Sign in on this phone"), false);
                } else {
                    sendJson(output, 502, error("models_failed", auth.code), false);
                }
            }
            return;
        }

        if (path.equals("/api/search-key") && method.equals("GET")) {
            JSONObject body = new JSONObject();
            body.put("configured", Search.configured(context));
            body.put("keyed", Search.hasKey(context));
            body.put("hint", Search.hasKey(context) ? masked(Search.key(context)) : "");
            sendJson(output, 200, body, false);
            return;
        }

        if (path.equals("/api/search-key") && method.equals("POST")) {
            JSONObject body = new JSONObject(new String(request.body, StandardCharsets.UTF_8));
            Search.setKey(context, body.optString("key", ""));
            sendJson(output, 200, new JSONObject().put("ok", true)
                    .put("configured", Search.configured(context)), false);
            return;
        }

        if (path.equals("/api/search") && method.equals("POST")) {
            JSONObject body = new JSONObject(new String(request.body, StandardCharsets.UTF_8));
            try {
                String text = Search.run(context, body.optString("query", ""),
                        body.optString("objective", ""), body.optInt("results", 5),
                        body.optString("freshness", ""));
                sendJson(output, 200, new JSONObject().put("ok", true).put("text", text), false);
            } catch (Exception failure) {
                sendJson(output, 400, error("search_failed", String.valueOf(failure.getMessage())), false);
            }
            return;
        }

        if (path.equals("/api/termux") && method.equals("GET")) {
            sendJson(output, 200, Termux.status(context), false);
            return;
        }

        if (path.equals("/api/termux/open") && method.equals("POST")) {
            JSONObject body = new JSONObject(new String(request.body, StandardCharsets.UTF_8));
            String what = body.optString("what", "");
            if ("install".equals(what)) Termux.openInstallPage(context);
            else if ("permissions".equals(what)) Termux.openPermissionSettings(context);
            else Termux.openTermux(context);
            sendJson(output, 200, new JSONObject().put("ok", true), false);
            return;
        }

        if (path.equals("/api/termux/setup") && method.equals("POST")) {
            try {
                Termux.Result result = Termux.run(context, Termux.SETUP_SCRIPT, 300_000);
                sendJson(output, 200, new JSONObject()
                        .put("ok", result.ok())
                        .put("text", result.text()), false);
            } catch (Exception failure) {
                sendJson(output, 400, error("termux_setup_failed", String.valueOf(failure.getMessage())), false);
            }
            return;
        }

        if (path.equals("/api/tool") && method.equals("POST")) {
            handleTool(request, output);
            return;
        }

        if (path.equals("/api/device") && method.equals("GET")) {
            sendJson(output, 200, Device.remembered(context), false);
            return;
        }

        if (path.equals("/api/usage") && method.equals("GET")) {
            try {
                sendJson(output, 200, Usage.fetch(freecode), false);
            } catch (Freecode.AuthException auth) {
                sendJson(output, auth.status == 401 ? 401 : 502,
                        error(auth.code, auth.status == 401 ? "Sign in on this phone" : "Usage is unavailable"), false);
            }
            return;
        }

        if (path.equals("/api/mcp") && method.equals("GET")) {
            sendJson(output, 200, new JSONObject().put("servers", mcp.list()), false);
            return;
        }

        if (path.equals("/api/mcp") && method.equals("POST")) {
            JSONObject body = new JSONObject(new String(request.body, StandardCharsets.UTF_8));
            try {
                mcp.add(body.optString("name"), body.optString("url"), body.optJSONObject("headers"));
                sendJson(output, 200, new JSONObject().put("ok", true), false);
            } catch (IllegalArgumentException invalid) {
                sendJson(output, 400, error("invalid_server", invalid.getMessage()), false);
            }
            return;
        }

        if (path.equals("/api/mcp/test") && method.equals("POST")) {
            JSONObject body = new JSONObject(new String(request.body, StandardCharsets.UTF_8));
            try {
                sendJson(output, 200, mcp.test(body.optString("name")), false);
            } catch (Exception failure) {
                sendJson(output, 502, error("mcp_unreachable", String.valueOf(failure.getMessage())), false);
            }
            return;
        }

        if (path.startsWith("/api/mcp/") && method.equals("DELETE")) {
            mcp.remove(path.substring("/api/mcp/".length()));
            sendJson(output, 200, new JSONObject().put("ok", true), false);
            return;
        }

        if (path.equals("/api/skills") && method.equals("GET")) {
            sendJson(output, 200, new JSONObject().put("skills", skills.list()), false);
            return;
        }

        if (path.equals("/api/skills") && method.equals("POST")) {
            JSONObject body = new JSONObject(new String(request.body, StandardCharsets.UTF_8));
            try {
                String url = body.optString("url", "").trim();
                String name = url.isEmpty()
                        ? skills.save(body.optString("text", ""), body.optString("name", ""))
                        : skills.importUrl(url);
                sendJson(output, 200, new JSONObject().put("ok", true).put("name", name), false);
            } catch (Exception failure) {
                sendJson(output, 400, error("skill_failed", String.valueOf(failure.getMessage())), false);
            }
            return;
        }

        if (path.equals("/api/skills/toggle") && method.equals("POST")) {
            JSONObject body = new JSONObject(new String(request.body, StandardCharsets.UTF_8));
            skills.toggle(body.optString("name"), body.optBoolean("enabled", true));
            sendJson(output, 200, new JSONObject().put("ok", true), false);
            return;
        }

        if (path.startsWith("/api/skills/") && method.equals("DELETE")) {
            skills.remove(path.substring("/api/skills/".length()));
            sendJson(output, 200, new JSONObject().put("ok", true), false);
            return;
        }

        if (path.equals("/api/browse") && method.equals("POST")) {
            JSONObject body = new JSONObject(new String(request.body, StandardCharsets.UTF_8));
            try {
                sendJson(output, 200, Browser.read(body.optString("url", "")), false);
            } catch (Exception failure) {
                sendJson(output, 400, error("browse_failed", String.valueOf(failure.getMessage())), false);
            }
            return;
        }

        if (path.equals("/api/chat") && method.equals("POST")) {
            handleChat(request, output);
            return;
        }

        if (path.equals("/api/doctor") && method.equals("GET")) {
            handleDoctor(request, output);
            return;
        }

        sendJson(output, 404, error("not_found", "Unknown API route"), false);
    }

    private boolean authorized(Request request) {
        if (key.equals(request.headers.get("x-teku-key"))) return true;
        return key.equals(request.cookies.get("teku"));
    }

    /** Poll one device grant at most once per advertised interval. */
    private void pump(Flow flow) {
        if (!"waiting".equals(flow.status)) return;
        long now = System.currentTimeMillis();
        if (now > flow.device.expiresAt) {
            flow.status = "expired";
            return;
        }
        if (now - flow.lastPoll < flow.device.intervalSeconds * 1000L) return;
        flow.lastPoll = now;
        try {
            JSONObject user = freecode.poll(flow.device);
            flow.user = user;
            flow.status = "authenticated";
        } catch (Freecode.AuthException auth) {
            switch (auth.code) {
                case "authorization_pending":
                    break;
                case "slow_down":
                    flow.device.intervalSeconds += 5;
                    break;
                case "access_denied":
                    flow.status = "denied";
                    break;
                case "expired_token":
                case "invalid_grant":
                    flow.status = "expired";
                    break;
                default:
                    flow.status = "failed";
                    flow.error = auth.code;
            }
        } catch (Exception error) {
            flow.status = "failed";
            flow.error = error.getMessage();
        }
    }

    /**
     * A whole turn, streamed. The tool loop lives in {@link Chat}; this only
     * opens the event stream and forwards frames as they are produced.
     */
    private void handleChat(Request request, OutputStream output) throws Exception {
        JSONObject input = new JSONObject(new String(request.body, StandardCharsets.UTF_8));

        StringBuilder head = new StringBuilder("HTTP/1.1 200 OK\r\n");
        head.append("content-type: text/event-stream; charset=utf-8\r\n");
        head.append("cache-control: no-store, no-transform\r\n");
        head.append("x-accel-buffering: no\r\n");
        head.append("connection: close\r\n\r\n");
        output.write(head.toString().getBytes(StandardCharsets.UTF_8));
        output.flush();

        try {
            Chat.run(context, freecode, mcp, skills, input, frame -> {
                output.write(("data: " + frame + "\n\n").getBytes(StandardCharsets.UTF_8));
                output.flush();
            });
        } catch (Freecode.AuthException auth) {
            writeFrame(output, error("error", "Sign in on this phone"));
            writeFrame(output, new JSONObject().put("type", "done"));
        } catch (Exception failure) {
            writeFrame(output, error("error", String.valueOf(failure.getMessage())));
            writeFrame(output, new JSONObject().put("type", "done"));
        }
    }

    /** Map one upstream Anthropic event to the UI's small frames. */
    private static java.util.List<JSONObject> translate(JSONObject event) {
        java.util.List<JSONObject> frames = new java.util.ArrayList<>();
        String type = event.optString("type", "");
        try {
            if ("content_block_delta".equals(type)) {
                JSONObject delta = event.optJSONObject("delta");
                if (delta == null) return frames;
                String kind = delta.optString("type", "");
                if ("text_delta".equals(kind)) {
                    frames.add(new JSONObject().put("type", "text").put("text", delta.optString("text", "")));
                } else if ("thinking_delta".equals(kind)) {
                    frames.add(new JSONObject().put("type", "thinking").put("text", delta.optString("thinking", "")));
                }
            } else if ("message_delta".equals(type)) {
                JSONObject usage = event.optJSONObject("usage");
                if (usage != null) frames.add(new JSONObject().put("type", "usage").put("usage", usage));
                JSONObject delta = event.optJSONObject("delta");
                if (delta != null && delta.has("stop_reason")) {
                    frames.add(new JSONObject().put("type", "stop").put("reason", delta.optString("stop_reason")));
                }
            } else if ("error".equals(type)) {
                JSONObject detail = event.optJSONObject("error");
                String message = detail == null ? "upstream_error" : detail.optString("message", "upstream_error");
                frames.add(new JSONObject().put("type", "error").put("message", message));
            }
        } catch (Exception ignored) {
            // a frame that cannot be built is dropped
        }
        return frames;
    }

    private static void writeFrame(OutputStream output, JSONObject frame) throws IOException {
        output.write(("data: " + frame + "\n\n").getBytes(StandardCharsets.UTF_8));
        output.flush();
    }

    /**
     * The shell's network and package manager.
     *
     * The body is three plain lines — action, url, target — because a shell with
     * no helper libraries should not have to build JSON. The reply is plain text
     * for the same reason.
     */
    private void handleTool(Request request, OutputStream output) throws Exception {
        String body = new String(request.body, StandardCharsets.UTF_8);
        String[] lines = body.split("\n", 4);
        String action = lines.length > 0 ? lines[0].trim() : "";
        String url = lines.length > 1 ? lines[1].trim() : "";
        String target = lines.length > 2 ? lines[2].trim() : "";

        try {
            String text;
            switch (action) {
                case "fetch":
                    text = toolbox.fetch(url, target);
                    break;
                case "install":
                    text = toolbox.install(url, target);
                    break;
                default:
                    sendText(output, 400, "unknown action: " + action);
                    return;
            }
            sendText(output, 200, text);
        } catch (Exception failure) {
            sendText(output, 400, String.valueOf(failure.getMessage()));
        }
    }

    private static void sendText(OutputStream output, int status, String text) throws IOException {
        byte[] bytes = (text == null ? "" : text).getBytes(StandardCharsets.UTF_8);
        String reason = status == 200 ? "OK" : "Bad Request";
        String head = "HTTP/1.1 " + status + " " + reason + "\r\n"
                + "content-type: text/plain; charset=utf-8\r\n"
                + "content-length: " + bytes.length + "\r\n"
                + "connection: close\r\n\r\n";
        output.write(head.getBytes(StandardCharsets.UTF_8));
        output.write(bytes);
        output.flush();
    }

    private void handleDoctor(Request request, OutputStream output) throws Exception {
        JSONArray checks = new JSONArray();
        boolean ok = true;

        JSONObject server = new JSONObject();
        server.put("name", "server");
        server.put("ok", true);
        server.put("detail", Freecode.VERSION + " on Android " + android.os.Build.VERSION.RELEASE);
        checks.put(server);

        JSONObject user = freecode.signedIn() ? freecode.account() : null;
        JSONObject account = new JSONObject();
        account.put("name", "account");
        account.put("ok", user != null);
        account.put("detail", user != null ? user.optString("email", user.optString("id")) : "not signed in");
        checks.put(account);
        if (user == null) ok = false;

        String model = null;
        if (user != null) {
            try {
                JSONObject catalogue = freecode.fundedModels();
                JSONArray models = catalogue.optJSONArray("models");
                StringBuilder names = new StringBuilder();
                for (int index = 0; index < models.length(); index++) {
                    if (index > 0) names.append(", ");
                    names.append(models.getJSONObject(index).optString("id"));
                }
                JSONObject modelsCheck = new JSONObject();
                modelsCheck.put("name", "funded models");
                modelsCheck.put("ok", true);
                modelsCheck.put("detail", names.toString());
                checks.put(modelsCheck);
                model = catalogue.optString("defaultModel",
                        models.getJSONObject(0).optString("id"));
            } catch (Exception failure) {
                JSONObject modelsCheck = new JSONObject();
                modelsCheck.put("name", "funded models");
                modelsCheck.put("ok", false);
                modelsCheck.put("detail", String.valueOf(failure.getMessage()));
                checks.put(modelsCheck);
                ok = false;
            }
        }

        if (model != null && request.query.contains("live=1")) {
            long started = System.currentTimeMillis();
            JSONObject body = new JSONObject();
            body.put("model", model);
            body.put("max_tokens", 8);
            body.put("stream", true);
            JSONArray messages = new JSONArray();
            messages.put(new JSONObject().put("role", "user").put("content", "reply with the single word: ok"));
            body.put("messages", messages);
            java.net.HttpURLConnection upstream = freecode.stream(body, "ses_teku_mobile_doctor");
            StringBuilder text = new StringBuilder();
            try (Freecode.SseReader reader = new Freecode.SseReader(upstream.getInputStream())) {
                String payload;
                while ((payload = reader.next()) != null) {
                    try {
                        for (JSONObject frame : translate(new JSONObject(payload))) {
                            if ("text".equals(frame.optString("type"))) text.append(frame.optString("text"));
                        }
                    } catch (Exception ignored) {
                        // skip
                    }
                }
            } finally {
                upstream.disconnect();
            }
            JSONObject inference = new JSONObject();
            inference.put("name", "inference");
            inference.put("ok", true);
            inference.put("detail", (System.currentTimeMillis() - started) + "ms — " + text.toString().trim());
            checks.put(inference);
        }

        JSONObject result = new JSONObject();
        result.put("ok", ok);
        result.put("checks", checks);
        sendJson(output, ok ? 200 : 503, result, false);
    }

    private static String readStream(InputStream stream) {
        if (stream == null) return "";
        try {
            ByteArrayOutputStream buffer = new ByteArrayOutputStream();
            byte[] chunk = new byte[8192];
            int read;
            while ((read = stream.read(chunk)) != -1) buffer.write(chunk, 0, read);
            return new String(buffer.toByteArray(), StandardCharsets.UTF_8);
        } catch (Exception error) {
            return "";
        }
    }

    // ------------------------------------------------------------------ replies

    /** Last four characters only, so the sheet can show which key is set. */
    private static String masked(String value) {
        if (value == null || value.length() < 8) return "";
        return "…" + value.substring(value.length() - 4);
    }

    private static JSONObject error(String code, String message) {
        try {
            return new JSONObject().put("error", new JSONObject().put("code", code).put("message", message));
        } catch (Exception impossible) {
            return new JSONObject();
        }
    }

    private static void sendJson(OutputStream output, int status, JSONObject body, boolean head) throws IOException {
        byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
        String reason = status == 200 ? "OK" : status == 401 ? "Unauthorized" : status == 404 ? "Not Found" : "Error";
        StringBuilder head2 = new StringBuilder("HTTP/1.1 ").append(status).append(' ').append(reason).append("\r\n");
        head2.append("content-type: application/json; charset=utf-8\r\n");
        head2.append("content-length: ").append(bytes.length).append("\r\n");
        head2.append("cache-control: no-store\r\n");
        head2.append("connection: close\r\n\r\n");
        output.write(head2.toString().getBytes(StandardCharsets.UTF_8));
        output.write(bytes);
        output.flush();
    }
}
