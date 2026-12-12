package sh.tekucode.mobile;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.IOException;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * One conversation turn, including tool use.
 *
 * The phone has no agent engine, so the loop lives here: stream a completion,
 * collect any `tool_use` blocks, run them (a page fetch, or an MCP server's own
 * tool), append the results, and stream again. Six rounds is the ceiling — enough
 * for a search-then-read-then-answer, small enough that a looping model cannot
 * spend the account's allowance unattended.
 *
 * Every frame written to the client is ours, not Anthropic's: text, thinking,
 * tool, usage, stop, error, done.
 */
public final class Chat {
    private static final int MAX_ROUNDS = 6;
    private static final int MAX_TEXT = 32000;

    public interface Sink {
        void frame(JSONObject frame) throws IOException;
    }

    private static final String BASE_SYSTEM =
            "You are TekuCode, running inside the user's phone. Answer in Markdown, and fence code with its language. "
                    + "Be direct and concrete; a tablet-sized screen means short paragraphs and tight lists. "
                    + "You have a `browse` tool that reads a web page as text, and any tools the user's MCP servers expose; "
                    + "call one when the answer depends on live information rather than memory.";

    private Chat() {}

    private static JSONObject browseTool() throws Exception {
        JSONObject properties = new JSONObject();
        properties.put("url", new JSONObject()
                .put("type", "string")
                .put("description", "The absolute URL to read, including https://"));
        JSONArray required = new JSONArray().put("url");
        return new JSONObject()
                .put("name", "browse")
                .put("description", "Fetch a web page and return its readable text. Use for documentation, "
                        + "release notes, issues and anything that changes over time.")
                .put("input_schema", new JSONObject()
                        .put("type", "object")
                        .put("properties", properties)
                        .put("required", required));
    }

    /**
     * Run the turn.
     *
     * @param input the UI's `{model, messages, system, maxTokens, conversation}`
     * @param sink  writes SSE frames to the client
     */
    public static void run(Freecode freecode, Mcp mcp, Skills skills, JSONObject input, Sink sink) throws Exception {
        String model = input.optString("model", "").trim();
        if (model.contains("/")) model = model.substring(model.lastIndexOf('/') + 1);

        JSONArray messages = new JSONArray();
        JSONArray supplied = input.optJSONArray("messages");
        if (supplied == null || supplied.length() == 0) {
            sink.frame(new JSONObject().put("type", "error").put("message", "Nothing to send"));
            sink.frame(new JSONObject().put("type", "done"));
            return;
        }
        for (int index = 0; index < supplied.length(); index++) {
            JSONObject entry = supplied.optJSONObject(index);
            if (entry == null) continue;
            String role = entry.optString("role", "");
            if (!role.equals("user") && !role.equals("assistant")) continue;
            String content = entry.optString("content", "");
            if (content.trim().isEmpty()) continue;
            messages.put(new JSONObject().put("role", role).put("content", content));
        }

        StringBuilder system = new StringBuilder(BASE_SYSTEM);
        String custom = input.optString("system", "").trim();
        if (!custom.isEmpty()) system.append("\n\nThe user's own instructions:\n").append(custom);
        try {
            String skillPrompt = skills.prompt();
            if (!skillPrompt.isEmpty()) system.append("\n\n").append(skillPrompt);
        } catch (Exception ignored) {
            // skills are additive; their failure must not stop a reply
        }

        JSONArray tools = new JSONArray();
        tools.put(browseTool());
        try {
            for (JSONObject tool : mcp.allTools()) tools.put(tool);
        } catch (Exception ignored) {
            // an unreachable server is skipped
        }

        int maxTokens = Math.max(256, Math.min(MAX_TEXT, input.optInt("maxTokens", 8192)));
        String conversation = input.optString("conversation", "");
        String cleaned = conversation.replaceAll("[^A-Za-z0-9_-]", "");
        if (cleaned.isEmpty()) cleaned = java.util.UUID.randomUUID().toString().replace("-", "").substring(0, 24);
        String conversationId = "ses_teku_mobile_" + cleaned.substring(0, Math.min(40, cleaned.length()));

        for (int round = 0; round < MAX_ROUNDS; round++) {
            JSONObject body = new JSONObject();
            body.put("model", model);
            body.put("max_tokens", maxTokens);
            body.put("messages", messages);
            body.put("system", system.toString());
            body.put("stream", true);
            if (tools.length() > 0) body.put("tools", tools);

            Round result = stream(freecode, body, conversationId, sink);

            if (!"tool_use".equals(result.stopReason) || result.toolUses.isEmpty()) {
                if (result.stopReason != null) {
                    sink.frame(new JSONObject().put("type", "stop").put("reason", result.stopReason));
                }
                sink.frame(new JSONObject().put("type", "done"));
                return;
            }

            JSONArray blocks = new JSONArray();
            if (!result.text.isEmpty()) blocks.put(new JSONObject().put("type", "text").put("text", result.text));
            for (ToolUse use : result.toolUses) {
                blocks.put(new JSONObject()
                        .put("type", "tool_use")
                        .put("id", use.id)
                        .put("name", use.name)
                        .put("input", use.input));
            }
            messages.put(new JSONObject().put("role", "assistant").put("content", blocks));

            JSONArray toolResults = new JSONArray();
            for (ToolUse use : result.toolUses) {
                String label = use.name.startsWith("browse") ? "browse" : use.name;
                sink.frame(new JSONObject()
                        .put("type", "tool")
                        .put("name", label)
                        .put("status", "running")
                        .put("input", use.input));
                String output;
                boolean failed = false;
                try {
                    if ("browse".equals(use.name)) {
                        JSONObject page = Browser.read(use.input.optString("url", ""));
                        output = "Title: " + page.optString("title") + "\nURL: " + page.optString("url")
                                + "\n\n" + page.optString("text");
                    } else {
                        output = mcp.call(use.name, use.input);
                    }
                } catch (Exception error) {
                    failed = true;
                    output = "The tool failed: " + error.getMessage();
                }
                toolResults.put(new JSONObject()
                        .put("type", "tool_result")
                        .put("tool_use_id", use.id)
                        .put("content", output)
                        .put("is_error", failed));
                sink.frame(new JSONObject()
                        .put("type", "tool")
                        .put("name", label)
                        .put("status", failed ? "failed" : "done")
                        .put("detail", failed ? output : ""));
            }
            messages.put(new JSONObject().put("role", "user").put("content", toolResults));
        }

        sink.frame(new JSONObject().put("type", "error")
                .put("message", "Stopped after " + MAX_ROUNDS + " tool rounds"));
        sink.frame(new JSONObject().put("type", "done"));
    }

    // ------------------------------------------------------------------ round

    private static final class ToolUse {
        String id = "";
        String name = "";
        JSONObject input = new JSONObject();
        StringBuilder partial = new StringBuilder();
    }

    private static final class Round {
        final StringBuilder text = new StringBuilder();
        final StringBuilder thinking = new StringBuilder();
        final List<ToolUse> toolUses = new ArrayList<>();
        String stopReason;
    }

    private static final class Block {
        String type = "";
        ToolUse toolUse;
        JSONObject inputTemplate;
    }

    /** Stream one completion, forwarding frames and collecting what the model said. */
    private static Round stream(Freecode freecode, JSONObject body, String conversationId, Sink sink)
            throws Exception {
        java.net.HttpURLConnection upstream = freecode.stream(body, conversationId);
        Round round = new Round();

        int status = upstream.getResponseCode();
        if (status >= 400) {
            String text = readError(upstream);
            String message = text;
            try {
                JSONObject parsed = new JSONObject(text);
                JSONObject detail = parsed.optJSONObject("error");
                if (detail != null) message = detail.optString("message", text);
            } catch (Exception ignored) {
                // keep the raw text
            }
            upstream.disconnect();
            if (status == 401) throw new Freecode.AuthException("authentication_required", 401);
            sink.frame(new JSONObject().put("type", "error").put("message", message));
            sink.frame(new JSONObject().put("type", "done"));
            round.stopReason = "error";
            return round;
        }

        Map<Integer, Block> blocks = new LinkedHashMap<>();
        try (Freecode.SseReader reader = new Freecode.SseReader(upstream.getInputStream())) {
            String payload;
            while ((payload = reader.next()) != null) {
                JSONObject event;
                try {
                    event = new JSONObject(payload);
                } catch (Exception malformed) {
                    continue;
                }
                String type = event.optString("type");
                switch (type) {
                    case "content_block_start": {
                        int index = event.optInt("index", 0);
                        JSONObject block = event.optJSONObject("content_block");
                        Block entry = new Block();
                        if (block != null) {
                            entry.type = block.optString("type", "text");
                            if ("tool_use".equals(entry.type)) {
                                ToolUse use = new ToolUse();
                                use.id = block.optString("id");
                                use.name = block.optString("name");
                                entry.toolUse = use;
                                sink.frame(new JSONObject()
                                        .put("type", "tool")
                                        .put("name", use.name)
                                        .put("status", "requested")
                                        .put("input", new JSONObject()));
                            }
                        }
                        blocks.put(index, entry);
                        break;
                    }
                    case "content_block_delta": {
                        int index = event.optInt("index", 0);
                        JSONObject delta = event.optJSONObject("delta");
                        if (delta == null) break;
                        Block entry = blocks.get(index);
                        String kind = delta.optString("type");
                        if ("text_delta".equals(kind)) {
                            String text = delta.optString("text", "");
                            round.text.append(text);
                            sink.frame(new JSONObject().put("type", "text").put("text", text));
                        } else if ("thinking_delta".equals(kind)) {
                            String text = delta.optString("thinking", "");
                            round.thinking.append(text);
                            sink.frame(new JSONObject().put("type", "thinking").put("text", text));
                        } else if ("input_json_delta".equals(kind) && entry != null && entry.toolUse != null) {
                            entry.toolUse.partial.append(delta.optString("partial_json", ""));
                        }
                        break;
                    }
                    case "message_delta": {
                        JSONObject delta = event.optJSONObject("delta");
                        if (delta != null && delta.has("stop_reason")) {
                            round.stopReason = delta.optString("stop_reason");
                        }
                        JSONObject usage = event.optJSONObject("usage");
                        if (usage != null) {
                            sink.frame(new JSONObject().put("type", "usage").put("usage", usage));
                        }
                        break;
                    }
                    case "error": {
                        JSONObject detail = event.optJSONObject("error");
                        String message = detail == null
                                ? "upstream error"
                                : detail.optString("message", "upstream error");
                        sink.frame(new JSONObject().put("type", "error").put("message", message));
                        round.stopReason = "error";
                        break;
                    }
                    default:
                        break;
                }
            }
        } finally {
            upstream.disconnect();
        }

        for (Block entry : blocks.values()) {
            if (entry.toolUse == null) continue;
            String json = entry.toolUse.partial.toString();
            if (!json.trim().isEmpty()) {
                try {
                    entry.toolUse.input = new JSONObject(json);
                } catch (Exception malformed) {
                    entry.toolUse.input = new JSONObject();
                }
            }
            round.toolUses.add(entry.toolUse);
        }
        return round;
    }

    private static String readError(java.net.HttpURLConnection connection) {
        try {
            java.io.InputStream stream = connection.getErrorStream();
            if (stream == null) return "";
            java.io.ByteArrayOutputStream buffer = new java.io.ByteArrayOutputStream();
            byte[] chunk = new byte[4096];
            int read;
            while ((read = stream.read(chunk)) != -1) buffer.write(chunk, 0, read);
            return new String(buffer.toByteArray(), java.nio.charset.StandardCharsets.UTF_8);
        } catch (Exception error) {
            return "";
        }
    }
}
