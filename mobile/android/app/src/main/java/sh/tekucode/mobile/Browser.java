package sh.tekucode.mobile;

import org.json.JSONObject;

import java.net.URI;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * The `browse` tool: fetch a page and hand the model readable text.
 *
 * This is a reader, not a headless browser. It fetches over HTTP with a normal
 * user agent, drops scripts, styles, navigation and boilerplate, keeps the
 * document's structure as headings and paragraphs, and caps what it returns so a
 * long page cannot eat the whole context window. The WebView in the app shows
 * the same URL visually; this is what the model gets.
 */
public final class Browser {
    private static final int MAX_CHARS = 24000;

    private static final Pattern SCRIPT = Pattern.compile("(?is)<(script|style|noscript|template|svg|iframe)[^>]*>.*?</\\1>");
    private static final Pattern COMMENT = Pattern.compile("(?s)<!--.*?-->");
    private static final Pattern HEAD = Pattern.compile("(?is)<head[^>]*>.*?</head>");
    private static final Pattern BLOCK = Pattern.compile(
            "(?i)</?(p|div|section|article|header|footer|main|aside|nav|ul|ol|li|table|tr|td|th|h[1-6]|blockquote|pre|br)\\b[^>]*>");
    private static final Pattern TAG = Pattern.compile("(?s)<[^>]+>");
    private static final Pattern HEADING = Pattern.compile("(?i)<h([1-6])[^>]*>(.*?)</h\\1>");
    private static final Pattern TITLE = Pattern.compile("(?is)<title[^>]*>(.*?)</title>");
    private static final Pattern META_DESCRIPTION = Pattern.compile(
            "(?is)<meta[^>]+name=[\"']description[\"'][^>]+content=[\"']([^\"']*)[\"']");
    private static final Pattern SPACES = Pattern.compile("[ \\t\\u00a0]+");
    private static final Pattern BLANK_LINES = Pattern.compile("\\n{3,}");

    private Browser() {}

    private static String headers() {
        Map<String, String> base = new LinkedHashMap<>();
        return "Mozilla/5.0 (Linux; Android 15; Pixel 8a) AppleWebKit/537.36 (KHTML, like Gecko) "
                + "Chrome/130.0.0.0 Mobile Safari/537.36";
    }

    /** Fetch one page as `{url, title, text, truncated}`. */
    public static JSONObject read(String rawUrl) throws Exception {
        String url = normalize(rawUrl);
        Map<String, String> requestHeaders = new LinkedHashMap<>();
        requestHeaders.put("user-agent", headers());
        requestHeaders.put("accept", "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8");
        requestHeaders.put("accept-language", "en");

        Http.Result result;
        try {
            result = Http.request("GET", url, null, requestHeaders, 25000, 6 * 1024 * 1024);
        } catch (IllegalStateException tooLarge) {
            JSONObject out = new JSONObject();
            out.put("url", url);
            out.put("title", url);
            out.put("text", "(this page is too large to read)");
            out.put("truncated", false);
            return out;
        }

        if (!result.ok()) {
            JSONObject out = new JSONObject();
            out.put("url", url);
            out.put("title", url);
            out.put("text", "(the server answered " + result.status + ")");
            out.put("truncated", false);
            return out;
        }

        String type = result.contentType == null ? "" : result.contentType.toLowerCase(Locale.US);
        String title;
        String text;
        if (type.contains("json")) {
            title = url;
            text = pretty(result.body);
        } else if (type.contains("html") || result.body.trim().startsWith("<")) {
            title = match(TITLE, result.body, "title");
            text = toText(result.body);
        } else {
            title = url;
            text = result.body;
        }

        boolean truncated = text.length() > MAX_CHARS;
        if (truncated) text = text.substring(0, MAX_CHARS) + "\n\n…(truncated)";

        JSONObject out = new JSONObject();
        out.put("url", url);
        out.put("title", title.isEmpty() ? url : title);
        out.put("text", text.trim());
        out.put("truncated", truncated);
        return out;
    }

    private static String normalize(String raw) {
        String value = raw == null ? "" : raw.trim();
        if (value.isEmpty()) throw new IllegalArgumentException("url required");
        if (!value.startsWith("http://") && !value.startsWith("https://")) value = "https://" + value;
        try {
            URI uri = URI.create(value);
            if (uri.getHost() == null) throw new IllegalArgumentException("not a url");
        } catch (Exception error) {
            throw new IllegalArgumentException("not a url: " + raw);
        }
        return value;
    }

    private static String pretty(String body) {
        try {
            return new JSONObject(body).toString(2);
        } catch (Exception error) {
            return body;
        }
    }

    private static String match(Pattern pattern, String html, String group) {
        Matcher matcher = pattern.matcher(html);
        return matcher.find() ? decode(matcher.group(1)).trim() : "";
    }

    /** Structure-preserving HTML → text. */
    public static String toText(String html) {
        String work = SCRIPT.matcher(html).replaceAll(" ");
        work = COMMENT.matcher(work).replaceAll(" ");
        work = HEAD.matcher(work).replaceAll(" ");

        // Headings become Markdown so the model sees the page's outline.
        Matcher heading = HEADING.matcher(work);
        StringBuffer withHeadings = new StringBuffer();
        while (heading.find()) {
            int level = Integer.parseInt(heading.group(1));
            String label = decode(TAG.matcher(heading.group(2)).replaceAll(" ")).trim();
            String replacement = "\n\n" + "#".repeat(level) + " " + SPACES.matcher(label).replaceAll(" ") + "\n\n";
            heading.appendReplacement(withHeadings, Matcher.quoteReplacement(replacement));
        }
        heading.appendTail(withHeadings);
        work = withHeadings.toString();

        work = BLOCK.matcher(work).replaceAll("\n");
        work = TAG.matcher(work).replaceAll(" ");
        work = decode(work);
        work = SPACES.matcher(work).replaceAll(" ");

        StringBuilder cleaned = new StringBuilder(work.length());
        int newlines = 0;
        for (int index = 0; index < work.length(); index++) {
            char character = work.charAt(index);
            if (character == '\n') {
                newlines++;
                if (newlines <= 2) cleaned.append('\n');
            } else {
                newlines = 0;
                cleaned.append(character);
            }
        }

        String result = cleaned.toString();
        result = BLANK_LINES.matcher(result).replaceAll("\n\n");
        // Leading and trailing space on each line.
        StringBuilder tidy = new StringBuilder(result.length());
        for (String line : result.split("\n")) {
            tidy.append(line.trim()).append('\n');
        }
        return tidy.toString().trim();
    }

    private static String decode(String value) {
        return value
                .replace("&nbsp;", " ")
                .replace("&amp;", "&")
                .replace("&lt;", "<")
                .replace("&gt;", ">")
                .replace("&quot;", "\"")
                .replace("&#39;", "'")
                .replace("&apos;", "'")
                .replace("&mdash;", "—")
                .replace("&ndash;", "–")
                .replace("&hellip;", "…")
                .replace("&rsquo;", "’")
                .replace("&lsquo;", "‘")
                .replace("&ldquo;", "“")
                .replace("&rdquo;", "”");
    }
}
