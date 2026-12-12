package sh.tekucode.mobile;

import android.content.Context;
import android.content.SharedPreferences;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

/**
 * Remote MCP servers, spoken to directly from the phone.
 *
 * The desktop app runs MCP over stdio, spawning a process per server. An APK
 * cannot carry a Node or Python runtime for that, so this client speaks the
 * Streamable HTTP transport instead: JSON-RPC 2.0 POSTs, answered either as JSON
 * or as a Server-Sent Events stream, with an `Mcp-Session-Id` carried across
 * calls. That covers every hosted server, and the tools it exposes are handed to
 * the model exactly like a local one's would be.
 *
 *   initialize → notifications/initialized → tools/list → tools/call
 *
 * Servers live in this app's preferences: `{name, url, headers}`.
 */
public final class Mcp {
    private static final String FILE = "mcp";
    private static final String KEY_SERVERS = "servers";
    private static final String PROTOCOL = "2025-06-18";

    private final Context context;
    private final Freecode freecode;
    private final Map<String, Session> sessions = new HashMap<>();

    private static final class Session {
        String id;
        JSONObject serverInfo;
    }

    /** One server's tools, resolved lazily and cached for the process. */
    private final Map<String, JSONArray> toolCache = new HashMap<>();

    public Mcp(Context context, Freecode freecode) {
        this.context = context.getApplicationContext();
        this.freecode = freecode;
    }

    private SharedPreferences prefs() {
        return context.getSharedPreferences(FILE, Context.MODE_PRIVATE);
    }

    public JSONArray list() {
        String raw = prefs().getString(KEY_SERVERS, "[]");
        try {
            return new JSONArray(raw);
        } catch (Exception error) {
            return new JSONArray();
        }
    }

    private void write(JSONArray servers) {
        prefs().edit().putString(KEY_SERVERS, servers.toString()).apply();
    }

    public void add(String name, String url, JSONObject headers) throws Exception {
        String clean = name == null ? "" : name.trim().replaceAll("[^A-Za-z0-9._-]", "-");
        if (clean.isEmpty()) throw new IllegalArgumentException("a name is required");
        String target = url == null ? "" : url.trim();
        if (!target.startsWith("http://") && !target.startsWith("https://")) {
            throw new IllegalArgumentException("the url must start with https://");
        }

        JSONArray servers = list();
        JSONArray next = new JSONArray();
        boolean replaced = false;
        for (int index = 0; index < servers.length(); index++) {
            JSONObject entry = servers.optJSONObject(index);
            if (entry == null) continue;
            if (clean.equals(entry.optString("name"))) {
                next.put(entry(clean, target, headers));
                replaced = true;
            } else {
                next.put(entry);
            }
        }
        if (!replaced) next.put(entry(clean, target, headers));
        write(next);
        sessions.remove(clean);
        toolCache.remove(clean);
    }

    private static JSONObject entry(String name, String url, JSONObject headers) throws Exception {
        JSONObject value = new JSONObject();
        value.put("name", name);
        value.put("url", url);
        value.put("headers", headers == null ? new JSONObject() : headers);
        return value;
    }

    public void remove(String name) {
        JSONArray servers = list();
        JSONArray next = new JSONArray();
        for (int index = 0; index < servers.length(); index++) {
            JSONObject entry = servers.optJSONObject(index);
            if (entry != null && !name.equals(entry.optString("name"))) next.put(entry);
        }
        write(next);
        sessions.remove(name);
        toolCache.remove(name);
    }

    private JSONObject find(String name) {
        JSONArray servers = list();
        for (int index = 0; index < servers.length(); index++) {
            JSONObject entry = servers.optJSONObject(index);
            if (entry != null && name.equals(entry.optString("name"))) return entry;
        }
        return null;
    }

    // ------------------------------------------------------------------ wire

    private Map<String, String> headers(JSONObject server, boolean json) {
        Map<String, String> headers = new LinkedHashMap<>();
        headers.put("accept", "application/json, text/event-stream");
        if (json) headers.put("content-type", "application/json");
        headers.put("mcp-protocol-version", PROTOCOL);
        Session session = sessions.get(server.optString("name"));
        if (session != null && session.id != null) headers.put("mcp-session-id", session.id);
        JSONObject extra = server.optJSONObject("headers");
        if (extra != null) {
            for (java.util.Iterator<String> it = extra.keys(); it.hasNext(); ) {
                String key = it.next();
                headers.put(key, extra.optString(key));
            }
        }
        return headers;
    }

    /**
     * One JSON-RPC call. Notifications (no id) are fire-and-forget.
     * Returns the `result` object, or throws with the server's own message.
     */
    private JSONObject rpc(JSONObject server, String method, JSONObject params, boolean notify) throws Exception {
        JSONObject request = new JSONObject();
        request.put("jsonrpc", "2.0");
        request.put("method", method);
        if (params != null) request.put("params", params);
        int id = 0;
        if (!notify) {
            id = Math.abs(UUID.randomUUID().hashCode());
            request.put("id", id);
        }

        String url = server.optString("url");
        Http.Result response = Http.request("POST", url, request.toString(),
                headers(server, true), 45000, 4 * 1024 * 1024);

        String sessionId = response.headers.get("mcp-session-id");
        if (sessionId != null && !sessionId.isEmpty()) {
            Session session = sessions.get(server.optString("name"));
            if (session == null) {
                session = new Session();
                sessions.put(server.optString("name"), session);
            }
            session.id = sessionId;
        }

        if (notify) return new JSONObject();
        if (response.status >= 400) {
            throw new IllegalStateException("HTTP " + response.status
                    + (response.body.isEmpty() ? "" : ": " + response.body.substring(0, Math.min(240, response.body.length()))));
        }

        JSONObject payload = payload(response.body, id);
        if (payload == null) throw new IllegalStateException("the server sent no JSON-RPC reply");
        JSONObject error = payload.optJSONObject("error");
        if (error != null) throw new IllegalStateException(error.optString("message", "server error"));
        JSONObject result = payload.optJSONObject("result");
        if (result == null) throw new IllegalStateException("the server sent no result");
        return result;
    }

    /** A reply is either one JSON document or an SSE stream whose first message is the answer. */
    private static JSONObject payload(String body, int id) {
        String trimmed = body == null ? "" : body.trim();
        if (trimmed.startsWith("{")) {
            try {
                return new JSONObject(trimmed);
            } catch (Exception error) {
                return null;
            }
        }
        JSONObject fallback = null;
        for (String line : trimmed.split("\n")) {
            if (!line.startsWith("data:")) continue;
            String data = line.substring(5).trim();
            if (data.isEmpty() || "[DONE]".equals(data)) continue;
            try {
                JSONObject candidate = new JSONObject(data);
                if (candidate.optInt("id", -1) == id) return candidate;
                if (fallback == null) fallback = candidate;
            } catch (Exception ignored) {
                // keep scanning
            }
        }
        return fallback;
    }

    // ---------------------------------------------------------------- handshake

    private Session open(JSONObject server) throws Exception {
        String name = server.optString("name");
        Session existing = sessions.get(name);
        if (existing != null) return existing;

        JSONObject params = new JSONObject();
        params.put("protocolVersion", PROTOCOL);
        params.put("capabilities", new JSONObject());
        JSONObject client = new JSONObject();
        client.put("name", "TekuCode Mobile");
        client.put("version", Freecode.VERSION);
        params.put("clientInfo", client);

        JSONObject result = rpc(server, "initialize", params, false);
        Session session = sessions.get(name);
        if (session == null) {
            session = new Session();
            sessions.put(name, session);
        }
        session.serverInfo = result.optJSONObject("serverInfo") != null
                ? result.getJSONObject("serverInfo")
                : new JSONObject().put("name", name);

        rpc(server, "notifications/initialized", null, true);
        return session;
    }

    /** `{name, url, reachable, server, tools[]}` for one configured server. */
    public JSONObject test(String name) throws Exception {
        JSONObject server = find(name);
        if (server == null) throw new IllegalArgumentException("no such server: " + name);
        sessions.remove(name);
        toolCache.remove(name);
        Session session = open(server);
        JSONArray tools = tools(name);
        JSONObject out = new JSONObject();
        out.put("name", name);
        out.put("url", server.optString("url"));
        out.put("reachable", true);
        out.put("server", session.serverInfo);
        out.put("tools", tools);
        return out;
    }

    public JSONArray tools(String name) throws Exception {
        JSONArray cached = toolCache.get(name);
        if (cached != null) return cached;
        JSONObject server = find(name);
        if (server == null) return new JSONArray();
        open(server);
        JSONObject result = rpc(server, "tools/list", new JSONObject(), false);
        JSONArray tools = result.optJSONArray("tools");
        toolCache.put(name, tools == null ? new JSONArray() : tools);
        return tools == null ? new JSONArray() : tools;
    }

    /** Every tool from every configured server, as Messages-API tools plus a routing map. */
    public List<JSONObject> allTools() {
        List<JSONObject> tools = new ArrayList<>();
        JSONArray servers = list();
        for (int index = 0; index < servers.length(); index++) {
            JSONObject server = servers.optJSONObject(index);
            if (server == null) continue;
            String name = server.optString("name");
            try {
                JSONArray list = tools(name);
                for (int position = 0; position < list.length(); position++) {
                    JSONObject tool = list.optJSONObject(position);
                    if (tool == null) continue;
                    String toolName = tool.optString("name");
                    if (toolName.isEmpty()) continue;
                    JSONObject shaped = new JSONObject();
                    shaped.put("name", name + "__" + toolName);
                    shaped.put("description", tool.optString("description", name + " " + toolName));
                    JSONObject schema = tool.optJSONObject("inputSchema");
                    shaped.put("input_schema", schema == null ? new JSONObject().put("type", "object") : schema);
                    tools.add(shaped);
                }
            } catch (Exception ignored) {
                // an unreachable server is skipped, not fatal
            }
        }
        return tools;
    }

    /** Run one tool call, addressed as `server__tool`. */
    public String call(String qualified, JSONObject arguments) throws Exception {
        int split = qualified.indexOf("__");
        if (split <= 0) throw new IllegalArgumentException("unknown tool " + qualified);
        String name = qualified.substring(0, split);
        String tool = qualified.substring(split + 2);
        JSONObject server = find(name);
        if (server == null) throw new IllegalArgumentException("no such server: " + name);
        open(server);

        JSONObject params = new JSONObject();
        params.put("name", tool);
        params.put("arguments", arguments == null ? new JSONObject() : arguments);
        JSONObject result = rpc(server, "tools/call", params, false);

        JSONArray content = result.optJSONArray("content");
        StringBuilder text = new StringBuilder();
        if (content != null) {
            for (int index = 0; index < content.length(); index++) {
                JSONObject part = content.optJSONObject(index);
                if (part == null) continue;
                String type = part.optString("type");
                if ("text".equals(type)) {
                    if (text.length() > 0) text.append('\n');
                    text.append(part.optString("text"));
                } else if ("resource".equals(type)) {
                    JSONObject resource = part.optJSONObject("resource");
                    if (resource != null) text.append(resource.optString("text", resource.optString("uri")));
                } else {
                    text.append('[').append(type).append(']');
                }
            }
        }
        if (text.length() == 0 && result.has("structuredContent")) {
            text.append(result.getJSONObject("structuredContent"));
        }
        String value = text.toString();
        if (result.optBoolean("isError", false)) value = "error: " + value;
        return value.length() > 20000 ? value.substring(0, 20000) + "\n…(truncated)" : value;
    }
}
