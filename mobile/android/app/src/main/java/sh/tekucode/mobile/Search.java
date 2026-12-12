package sh.tekucode.mobile;

import android.content.Context;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Exa web search, free.
 *
 * Exa hosts a public MCP server at `mcp.exa.ai/mcp` that needs no account and no
 * API key. It is spoken to directly — the same JSON-RPC the Mcp client uses —
 * rather than being installed as a user-visible server, so search is always
 * there and never has to be set up:
 *
 *   initialize → notifications/initialized → tools/call
 *
 * It exposes `web_search_exa` (query plus an objective, which is what makes the
 * ranking useful) and `web_fetch_exa` (full text for URLs). Both are used here.
 *
 * If the user does set an Exa API key, the REST endpoint is used instead: it is
 * the same index with a larger result budget and no shared quota.
 */
public final class Search {
    private static final String MCP_URL = "https://mcp.exa.ai/mcp";
    private static final String REST_URL = "https://api.exa.ai/search";
    private static final String PROTOCOL = "2025-06-18";

    private static final int MAX_RESULTS = 8;
    private static final int MAX_CHARS = 8000;

    private static final String KEY = "exaKey";

    private static String sessionId;
    private static long sessionAt;

    private Search() {}

    // ------------------------------------------------------------------- config

    public static String key(Context context) {
        return context.getSharedPreferences("settings", Context.MODE_PRIVATE).getString(KEY, null);
    }

    public static void setKey(Context context, String value) {
        String clean = value == null ? "" : value.trim();
        android.content.SharedPreferences.Editor editor =
                context.getSharedPreferences("settings", Context.MODE_PRIVATE).edit();
        if (clean.isEmpty()) {
            editor.remove(KEY);
        } else {
            editor.putString(KEY, clean);
        }
        editor.apply();
    }

    /** Search works with or without a key; the key only raises the result budget. */
    public static boolean configured(Context context) {
        return true;
    }

    public static boolean hasKey(Context context) {
        String value = key(context);
        return value != null && !value.trim().isEmpty();
    }

    // ------------------------------------------------------------------- search

    /**
     * @param query     what to search for
     * @param objective what the answer is for; Exa ranks against it
     * @param results   how many results (clamped)
     * @param freshness optional day/week/month/year
     */
    public static String run(Context context, String query, String objective, int results, String freshness)
            throws Exception {
        String cleaned = query == null ? "" : query.trim();
        if (cleaned.isEmpty()) throw new IllegalArgumentException("a query is required");
        int count = Math.max(1, Math.min(MAX_RESULTS, results <= 0 ? 5 : results));
        String goal = objective == null || objective.trim().isEmpty() ? cleaned : objective.trim();

        return hasKey(context)
                ? rest(context, cleaned, count, freshness)
                : hosted(cleaned, goal, count);
    }

    /** Read one or more URLs as full text through Exa's fetch tool. */
    public static String fetchText(String urls) throws Exception {
        JSONObject arguments = new JSONObject();
        JSONArray list = new JSONArray();
        for (String part : urls.split("[,\\s]+")) {
            String trimmed = part.trim();
            if (!trimmed.isEmpty()) list.put(trimmed);
        }
        if (list.length() == 0) throw new IllegalArgumentException("a url is required");
        arguments.put("urls", list);
        return call("web_fetch_exa", arguments);
    }

    /** The free hosted server: JSON-RPC over Streamable HTTP, no credentials. */
    private static String hosted(String query, String objective, int results) throws Exception {
        JSONObject arguments = new JSONObject();
        arguments.put("query", query);
        arguments.put("objective", objective);
        arguments.put("numResults", results);
        return call("web_search_exa", arguments);
    }

    private static Map<String, String> headers(boolean json) {
        Map<String, String> headers = new LinkedHashMap<>();
        headers.put("accept", "application/json, text/event-stream");
        if (json) headers.put("content-type", "application/json");
        headers.put("mcp-protocol-version", PROTOCOL);
        if (sessionId != null) headers.put("mcp-session-id", sessionId);
        return headers;
    }

    private static void absorbSession(Http.Result response) {
        String id = response.headers.get("mcp-session-id");
        if (id != null && !id.isEmpty()) {
            sessionId = id;
            sessionAt = System.currentTimeMillis();
        }
    }

    /** initialize once per process, then reuse the session. */
    private static void handshake() throws Exception {
        if (sessionId != null && System.currentTimeMillis() - sessionAt < 20 * 60_000L) return;
        sessionId = null;

        JSONObject params = new JSONObject();
        params.put("protocolVersion", PROTOCOL);
        params.put("capabilities", new JSONObject());
        JSONObject client = new JSONObject();
        client.put("name", "TekuCode Mobile");
        client.put("version", Freecode.VERSION);
        params.put("clientInfo", client);

        JSONObject request = new JSONObject();
        request.put("jsonrpc", "2.0");
        request.put("id", 1);
        request.put("method", "initialize");
        request.put("params", params);

        Http.Result response = Http.request("POST", MCP_URL, request.toString(), headers(true), 20000, 1024 * 1024);
        absorbSession(response);
        if (!response.ok()) {
            throw new IllegalStateException("Exa search is unavailable (HTTP " + response.status + ")");
        }

        JSONObject ready = new JSONObject();
        ready.put("jsonrpc", "2.0");
        ready.put("method", "notifications/initialized");
        Http.request("POST", MCP_URL, ready.toString(), headers(true), 15000, 64 * 1024);
    }

    /** One `tools/call`, with its result flattened to text. */
    private static String call(String tool, JSONObject arguments) throws Exception {
        handshake();

        JSONObject params = new JSONObject();
        params.put("name", tool);
        params.put("arguments", arguments);
        JSONObject request = new JSONObject();
        request.put("jsonrpc", "2.0");
        request.put("id", 2);
        request.put("method", "tools/call");
        request.put("params", params);

        Http.Result response = Http.request("POST", MCP_URL, request.toString(), headers(true), 45000, 4 * 1024 * 1024);
        absorbSession(response);
        if (!response.ok()) {
            throw new IllegalStateException("Exa answered " + response.status);
        }

        JSONObject payload = firstMessage(response.body, 2);
        if (payload == null) throw new IllegalStateException("Exa sent no reply");
        JSONObject error = payload.optJSONObject("error");
        if (error != null) throw new IllegalStateException(error.optString("message", "search failed"));
        JSONObject result = payload.optJSONObject("result");
        if (result == null) throw new IllegalStateException("Exa sent no result");

        StringBuilder text = new StringBuilder();
        JSONArray content = result.optJSONArray("content");
        if (content != null) {
            for (int index = 0; index < content.length(); index++) {
                JSONObject part = content.optJSONObject(index);
                if (part != null && "text".equals(part.optString("type"))) {
                    if (text.length() > 0) text.append('\n');
                    text.append(part.optString("text", ""));
                }
            }
        }
        String value = text.toString().trim();
        if (value.isEmpty()) value = result.toString();
        if (result.optBoolean("isError", false)) throw new IllegalStateException(value);
        return value.length() > MAX_CHARS ? value.substring(0, MAX_CHARS) + "\n…(truncated)" : value;
    }

    /** A reply is one JSON document or an SSE stream carrying it. */
    private static JSONObject firstMessage(String body, int id) {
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

    /** The paid REST path, used only when the user supplies a key. */
    private static String rest(Context context, String query, int results, String freshness) throws Exception {
        JSONObject body = new JSONObject();
        body.put("query", query);
        body.put("numResults", results);
        body.put("type", "auto");
        JSONObject text = new JSONObject();
        text.put("maxCharacters", 1200);
        JSONObject contents = new JSONObject();
        contents.put("text", text);
        body.put("contents", contents);
        long hours = hoursFor(freshness);
        if (hours > 0) body.put("startPublishedDate", isoFromNow(hours));

        Map<String, String> headers = new LinkedHashMap<>();
        headers.put("x-api-key", key(context).trim());
        headers.put("content-type", "application/json");

        Http.Result response = Http.request("POST", REST_URL, body.toString(), headers, 30000, 8 * 1024 * 1024);
        if (response.status == 401 || response.status == 403) {
            // The key is bad; the hosted server still works, so fall back quietly.
            return hosted(query, query, results);
        }
        if (!response.ok()) throw new IllegalStateException("Exa answered " + response.status);

        JSONArray list = response.json().optJSONArray("results");
        if (list == null || list.length() == 0) return "No results for \"" + query + "\".";

        StringBuilder out = new StringBuilder();
        out.append("Search results for \"").append(query).append("\":\n\n");
        for (int index = 0; index < list.length(); index++) {
            JSONObject result = list.optJSONObject(index);
            if (result == null) continue;
            if (out.length() > MAX_CHARS) {
                out.append("\n…(more results omitted)\n");
                break;
            }
            String excerpt = result.optString("text", "").replaceAll("\\s+", " ").trim();
            if (excerpt.length() > 1200) excerpt = excerpt.substring(0, 1200) + "…";
            out.append(index + 1).append(". ").append(result.optString("title", "(untitled)")).append('\n');
            out.append("   ").append(result.optString("url", "")).append('\n');
            if (!excerpt.isEmpty()) out.append("   ").append(excerpt).append('\n');
            out.append('\n');
        }
        return out.append("Cite the URLs you used.").toString();
    }

    private static long hoursFor(String freshness) {
        switch (freshness == null ? "" : freshness.trim().toLowerCase(java.util.Locale.US)) {
            case "day":
                return 24;
            case "week":
                return 24 * 7;
            case "month":
                return 24 * 30;
            case "year":
                return 24 * 365;
            default:
                return 0;
        }
    }

    private static String isoFromNow(long hours) {
        java.text.SimpleDateFormat format =
                new java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", java.util.Locale.US);
        format.setTimeZone(java.util.TimeZone.getTimeZone("UTC"));
        return format.format(new java.util.Date(System.currentTimeMillis() - hours * 3600_000L));
    }
}
