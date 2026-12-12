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
                    + "You have a `terminal`: a real shell as this app, with a persistent working directory "
                    + "in ~/work. It has Android's toybox — about 210 applets: ls, grep, sed, find, tar, "
                    + "gzip, xz, patch, diff, vi, nc, sha256sum, base64, xargs, awk is NOT among them. "
                    + "`wget` and `curl` work and go through the app, because Android gives a shell no DNS. "
                    + "`install-tool URL [name]` saves a shell script to ~/bin and tells you how to run it. "
                    + "Two limits, do not fight them: there is no root and no package repository, and Android "
                    + "refuses to execute a file the app downloaded, so install scripts rather than binaries. "
                    + "Prefer writing a shell script for anything repetitive. "
                    + "You have `search` (Exa web search, free, no key needed), `fetch` (Exa page text) and "
                    + "`browse` (read one page locally), plus any tools the "
                    + "user's MCP servers expose. Search first when a question depends on live or recent information; "
                    + "browse a result when you need more than its excerpt. "
                    + "You can also extend yourself: `add_skill` saves a reusable instruction file, and "
                    + "`add_mcp_server` connects a remote MCP server whose tools become yours on the next turn. "
                    + "Use them when the user asks you to remember a way of working or to hook up a service, "
                    + "and use `list_capabilities` to see what is already installed first.";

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

    private static JSONObject fetchTool() throws Exception {
        JSONObject properties = new JSONObject();
        properties.put("urls", new JSONObject()
                .put("type", "string")
                .put("description", "One URL, or several separated by commas or spaces."));
        return new JSONObject()
                .put("name", "fetch")
                .put("description", "Read the full text of one or more pages through Exa. Heavier than `browse`, "
                        + "and better at scripted pages.")
                .put("input_schema", new JSONObject()
                        .put("type", "object")
                        .put("properties", properties)
                        .put("required", new JSONArray().put("urls")));
    }

    private static JSONObject terminalTool() throws Exception {
        JSONObject properties = new JSONObject();
        properties.put("command", new JSONObject()
                .put("type", "string")
                .put("description", "A shell command. Runs in the app's own directory with toybox available "
                        + "(ls, cat, grep, sed, awk, find, ps, getprop). Change directory with cd — it persists "
                        + "between calls."));
        return new JSONObject()
                .put("name", "terminal")
                .put("description", "Run a shell command on this phone and get its output and exit code. "
                        + "Where it runs depends on the phone: Termux when available (a full Linux with bash, "
                        + "git, node, npm, python and `pkg install`), otherwise a smaller built-in shell. "
                        + "Use it to inspect files, check what is installed, install packages, or compute "
                        + "something. There is no pty, so avoid full-screen or interactive programs.")
                .put("input_schema", new JSONObject()
                        .put("type", "object")
                        .put("properties", properties)
                        .put("required", new JSONArray().put("command")));
    }

    private static JSONObject installTool() throws Exception {
        JSONObject properties = new JSONObject();
        properties.put("url", new JSONObject()
                .put("type", "string")
                .put("description", "Direct link to a static Linux binary, or an .apk/.tar.gz/.zip "
                        + "containing one. It must be built for this phone's architecture."));
        properties.put("name", new JSONObject()
                .put("type", "string")
                .put("description", "What to call it on PATH. Defaults to the file name in the URL."));
        return new JSONObject()
                .put("name", "install_tool")
                .put("description", "Download a program and put it on PATH, so the terminal can run it. "
                        + "Refuses anything that is not an executable for this phone.")
                .put("input_schema", new JSONObject()
                        .put("type", "object")
                        .put("properties", properties)
                        .put("required", new JSONArray().put("url")));
    }

    private static JSONObject searchTool() throws Exception {
        JSONObject properties = new JSONObject();
        properties.put("query", new JSONObject()
                .put("type", "string")
                .put("description", "What to search for, in words. Be specific; this is not a URL."));
        properties.put("objective", new JSONObject()
                .put("type", "string")
                .put("description", "What the answer needs to establish, in one sentence. Exa ranks against "
                        + "this, so it is worth writing well."));
        properties.put("results", new JSONObject()
                .put("type", "integer")
                .put("description", "How many results, 1 to 8. Default 5."));
        properties.put("freshness", new JSONObject()
                .put("type", "string")
                .put("enum", new JSONArray().put("day").put("week").put("month").put("year"))
                .put("description", "Limit to recently published pages, when recency matters."));
        return new JSONObject()
                .put("name", "search")
                .put("description", "Search the web through Exa. Returns titles, URLs and excerpts. Use for "
                        + "anything that changes — releases, APIs, news, prices, docs you are unsure exist. "
                        + "No setup or key is needed.")
                .put("input_schema", new JSONObject()
                        .put("type", "object")
                        .put("properties", properties)
                        .put("required", new JSONArray().put("query")));
    }

    private static JSONObject addSkillTool() throws Exception {
        JSONObject properties = new JSONObject();
        properties.put("name", new JSONObject()
                .put("type", "string")
                .put("description", "Short kebab-case identifier, e.g. code-review"));
        properties.put("description", new JSONObject()
                .put("type", "string")
                .put("description", "One line saying when this skill applies"));
        properties.put("instructions", new JSONObject()
                .put("type", "string")
                .put("description", "The skill body: how to do the work, in Markdown. Written for a future "
                        + "conversation that has none of this context."));
        return new JSONObject()
                .put("name", "add_skill")
                .put("description", "Save a reusable instruction file. It is enabled immediately and added to the "
                        + "system prompt of every later turn. Use when the user says to remember a way of working.")
                .put("input_schema", new JSONObject()
                        .put("type", "object")
                        .put("properties", properties)
                        .put("required", new JSONArray().put("name").put("instructions")));
    }

    private static JSONObject addMcpTool() throws Exception {
        JSONObject properties = new JSONObject();
        properties.put("name", new JSONObject()
                .put("type", "string")
                .put("description", "Short name for the server; its tools are addressed as name__tool"));
        properties.put("url", new JSONObject()
                .put("type", "string")
                .put("description", "The server's Streamable HTTP endpoint, including https://"));
        properties.put("authorization", new JSONObject()
                .put("type", "string")
                .put("description", "Optional Authorization header value, for example Bearer abc123"));
        return new JSONObject()
                .put("name", "add_mcp_server")
                .put("description", "Connect a remote MCP server. It is handshaken immediately so the tools it "
                        + "exposes are listed in the reply; they become callable on the next turn.")
                .put("input_schema", new JSONObject()
                        .put("type", "object")
                        .put("properties", properties)
                        .put("required", new JSONArray().put("name").put("url")));
    }

    private static JSONObject listCapabilitiesTool() throws Exception {
        return new JSONObject()
                .put("name", "list_capabilities")
                .put("description", "List the installed skills and MCP servers, and whether each is enabled or "
                        + "reachable.")
                .put("input_schema", new JSONObject()
                        .put("type", "object")
                        .put("properties", new JSONObject()));
    }

    /** The `add_skill` call: name + description + instructions become a frontmatter file. */
    private static String runAddSkill(Skills skills, JSONObject input) throws Exception {
        String name = input.optString("name", "").trim();
        String instructions = input.optString("instructions", "").trim();
        if (name.isEmpty()) throw new IllegalArgumentException("a name is required");
        if (instructions.isEmpty()) throw new IllegalArgumentException("instructions are required");
        String description = input.optString("description", "").trim();
        String document = "---\nname: " + name + "\n"
                + (description.isEmpty() ? "" : "description: " + description + "\n")
                + "---\n" + instructions + "\n";
        String saved = skills.save(document, name);
        return "Saved and enabled the skill \"" + saved + "\". It is in the system prompt from the next turn on.";
    }

    /** The `add_mcp_server` call: persist, then handshake so the reply can name its tools. */
    private static String runAddMcp(Mcp mcp, JSONObject input) throws Exception {
        String name = input.optString("name", "").trim();
        String url = input.optString("url", "").trim();
        if (name.isEmpty() || url.isEmpty()) throw new IllegalArgumentException("a name and a url are required");
        String authorization = input.optString("authorization", "").trim();
        JSONObject headers = new JSONObject();
        if (!authorization.isEmpty()) headers.put("authorization", authorization);
        mcp.add(name, url, headers);

        try {
            JSONObject result = mcp.test(name);
            JSONArray tools = result.optJSONArray("tools");
            int count = tools == null ? 0 : tools.length();
            StringBuilder names = new StringBuilder();
            for (int index = 0; index < count; index++) {
                if (index > 0) names.append(", ");
                names.append(name).append("__").append(tools.optJSONObject(index).optString("name"));
            }
            return count == 0
                    ? "Connected \"" + name + "\" but it exposes no tools."
                    : "Connected \"" + name + "\" with " + count + " tool" + (count == 1 ? "" : "s") + ": " + names;
        } catch (Exception error) {
            // Saved either way: the server may be reachable later, and the UI shows it.
            return "Saved \"" + name + "\" but the handshake failed: " + error.getMessage()
                    + ". It will be retried on the next turn.";
        }
    }

    private static String runListCapabilities(Mcp mcp, Skills skills) throws Exception {
        StringBuilder out = new StringBuilder();
        JSONArray installed = skills.list();
        out.append("Skills (\n").append(installed.length()).append("):\n");
        for (int index = 0; index < installed.length(); index++) {
            JSONObject skill = installed.getJSONObject(index);
            out.append("- ").append(skill.optString("name"));
            if (skill.optBoolean("enabled", false)) out.append(" [enabled]");
            String description = skill.optString("description", "");
            if (!description.isEmpty()) out.append(" — ").append(description);
            out.append('\n');
        }
        JSONArray servers = mcp.list();
        out.append("\nMCP servers (").append(servers.length()).append("):\n");
        for (int index = 0; index < servers.length(); index++) {
            JSONObject server = servers.getJSONObject(index);
            out.append("- ").append(server.optString("name")).append(" — ").append(server.optString("url")).append('\n');
        }
        return out.toString();
    }

    /**
     * Run the turn.
     *
     * @param input the UI's `{model, messages, system, maxTokens, conversation}`
     * @param sink  writes SSE frames to the client
     */
    public static void run(android.content.Context context, Freecode freecode, Mcp mcp, Skills skills,
                           JSONObject input, Sink sink) throws Exception {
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

        String custom = input.optString("system", "").trim();

        int maxTokens = Math.max(256, Math.min(MAX_TEXT, input.optInt("maxTokens", 8192)));
        String conversation = input.optString("conversation", "");
        String cleaned = conversation.replaceAll("[^A-Za-z0-9_-]", "");
        if (cleaned.isEmpty()) cleaned = java.util.UUID.randomUUID().toString().replace("-", "").substring(0, 24);
        String conversationId = "ses_teku_mobile_" + cleaned.substring(0, Math.min(40, cleaned.length()));

        for (int round = 0; round < MAX_ROUNDS; round++) {
            // Rebuilt each round: a skill saved or a server connected by the model
            // itself must apply to the very next call, not the next conversation.
            JSONObject body = new JSONObject();
            body.put("model", model);
            body.put("max_tokens", maxTokens);
            body.put("messages", messages);
            body.put("system", systemPrompt(context, skills, custom));
            body.put("stream", true);
            JSONArray tools = tools(mcp);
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
                    if ("install_tool".equals(use.name)) {
                        output = toolboxOf(context).install(use.input.optString("url", ""),
                                use.input.optString("name", ""));
                    } else if ("terminal".equals(use.name)) {
                        output = runTerminal(context, use.input.optString("command", ""));
                    } else if ("search".equals(use.name)) {
                        output = Search.run(context, use.input.optString("query", ""),
                                use.input.optString("objective", ""), use.input.optInt("results", 5),
                                use.input.optString("freshness", ""));
                    } else if ("fetch".equals(use.name)) {
                        output = Search.fetchText(use.input.optString("urls", ""));
                    } else if ("browse".equals(use.name)) {
                        JSONObject page = Browser.read(use.input.optString("url", ""));
                        output = "Title: " + page.optString("title") + "\nURL: " + page.optString("url")
                                + "\n\n" + page.optString("text");
                    } else if ("add_skill".equals(use.name)) {
                        output = runAddSkill(skills, use.input);
                    } else if ("add_mcp_server".equals(use.name)) {
                        output = runAddMcp(mcp, use.input);
                    } else if ("list_capabilities".equals(use.name)) {
                        output = runListCapabilities(mcp, skills);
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

    /**
     * Which shell the model gets.
     *
     * Termux when it is installed and permitted: a real Linux with node, npm,
     * git and a package manager. Otherwise the app's own toybox shell, which is
     * always there but has no package manager.
     */
    private static String runTerminal(android.content.Context context, String command) throws Exception {
        String text = command == null ? "" : command.trim();
        if (text.isEmpty()) throw new IllegalArgumentException("a command is required");
        boolean present = Termux.installed(context);
        boolean allowed = present && Termux.hasPermission(context);
        android.util.Log.i("TekuCode", "terminal: termux installed=" + present + " allowed=" + allowed);
        if (allowed) {
            try {
                return Termux.run(context, text).text();
            } catch (Exception failure) {
                android.util.Log.w("TekuCode", "termux failed, falling back: " + failure);
            }
        }
        return Terminal.run(context, text);
    }

    private static final java.util.Map<android.content.Context, Toolbox> TOOLBOXES =
            new java.util.WeakHashMap<>();

    private static Toolbox toolboxOf(android.content.Context context) {
        synchronized (TOOLBOXES) {
            Toolbox existing = TOOLBOXES.get(context);
            if (existing != null) return existing;
            Toolbox created = new Toolbox(context);
            TOOLBOXES.put(context, created);
            return created;
        }
    }

    /** The system prompt, with every enabled skill appended. */
    private static String systemPrompt(android.content.Context context, Skills skills, String custom) {
        StringBuilder system = new StringBuilder(BASE_SYSTEM);
        if (Termux.installed(context) && Termux.hasPermission(context)) {
            system.append("\n\nThe `terminal` tool runs in Termux: a full Linux userland with bash, "
                    + "coreutils, git, node, npm, python and `pkg install` for more. Files you create persist "
                    + "in Termux's home (~). This is a real machine, so build and run things, do not just "
                    + "describe them.");
        } else {
            system.append("\n\nThe shell's working directory is ").append(Terminal.cwd()).append('.');
        }
        if (!custom.isEmpty()) system.append("\n\nThe user's own instructions:\n").append(custom);
        try {
            String skillPrompt = skills.prompt();
            if (!skillPrompt.isEmpty()) system.append("\n\n").append(skillPrompt);
        } catch (Exception ignored) {
            // skills are additive; their failure must not stop a reply
        }
        return system.toString();
    }

    /** The tool list: the built-ins first, then whatever the MCP servers expose. */
    private static JSONArray tools(Mcp mcp) throws Exception {
        JSONArray tools = new JSONArray();
        tools.put(terminalTool());
        tools.put(installTool());
        tools.put(searchTool());
        tools.put(fetchTool());
        tools.put(browseTool());
        tools.put(addSkillTool());
        tools.put(addMcpTool());
        tools.put(listCapabilitiesTool());
        try {
            for (JSONObject tool : mcp.allTools()) tools.put(tool);
        } catch (Exception ignored) {
            // an unreachable server is skipped, never fatal
        }
        return tools;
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
