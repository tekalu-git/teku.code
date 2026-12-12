package sh.tekucode.mobile;

import android.content.Context;
import android.content.SharedPreferences;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/**
 * Skills: small instruction documents the model is told about up front.
 *
 * A skill is one Markdown file with YAML frontmatter, the same shape opencode
 * uses:
 *
 *   ---
 *   name: code-review
 *   description: Review a diff for correctness, security and cost.
 *   ---
 *   <the instructions>
 *
 * Enabled skills are appended to the system prompt as named sections, with a
 * ceiling so a long skill cannot crowd out the conversation. They live in the
 * app's private storage; the bundled ones are copied out of the APK on first run
 * so they can be edited or deleted like any other.
 */
public final class Skills {
    private static final String FILE = "skills";
    private static final String KEY_ENABLED = "enabled";
    private static final int MAX_PROMPT_CHARS = 9000;

    private final Context context;

    public Skills(Context context) {
        this.context = context.getApplicationContext();
    }

    private File dir() {
        File directory = new File(context.getFilesDir(), "skills");
        if (!directory.exists()) directory.mkdirs();
        return directory;
    }

    private SharedPreferences prefs() {
        return context.getSharedPreferences(FILE, Context.MODE_PRIVATE);
    }

    private List<String> enabled() {
        List<String> values = new ArrayList<>();
        try {
            JSONArray array = new JSONArray(prefs().getString(KEY_ENABLED, "[]"));
            for (int index = 0; index < array.length(); index++) values.add(array.optString(index));
        } catch (Exception ignored) {
            // an unreadable list behaves as empty
        }
        return values;
    }

    private void writeEnabled(List<String> names) {
        prefs().edit().putString(KEY_ENABLED, new JSONArray(names).toString()).apply();
    }

    /** Copy the bundled skills out of the APK, once. */
    public void seed() {
        File marker = new File(dir(), ".seeded");
        if (marker.exists()) return;
        try {
            String[] bundled = context.getAssets().list("skills");
            if (bundled != null) {
                for (String name : bundled) {
                    if (!name.endsWith(".md")) continue;
                    File target = new File(dir(), name);
                    if (target.exists()) continue;
                    try (InputStream input = context.getAssets().open("skills/" + name);
                         FileOutputStream output = new FileOutputStream(target)) {
                        byte[] buffer = new byte[8192];
                        int read;
                        while ((read = input.read(buffer)) != -1) output.write(buffer, 0, read);
                    }
                }
            }
            List<String> on = enabled();
            if (on.isEmpty()) {
                for (File file : files()) on.add(baseName(file));
                writeEnabled(on);
            }
            marker.createNewFile();
        } catch (Exception ignored) {
            // seeding is best-effort; the app works with no skills at all
        }
    }

    private List<File> files() {
        List<File> out = new ArrayList<>();
        File[] list = dir().listFiles();
        if (list == null) return out;
        for (File file : list) {
            if (file.isFile() && file.getName().endsWith(".md")) out.add(file);
        }
        out.sort((left, right) -> left.getName().compareToIgnoreCase(right.getName()));
        return out;
    }

    private static String baseName(File file) {
        String name = file.getName();
        return name.endsWith(".md") ? name.substring(0, name.length() - 3) : name;
    }

    public JSONArray list() {
        seed();
        List<String> on = enabled();
        JSONArray out = new JSONArray();
        for (File file : files()) {
            try {
                String text = new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8);
                JSONObject meta = frontmatter(text);
                JSONObject value = new JSONObject();
                String name = meta.optString("name", baseName(file)).trim();
                value.put("name", name);
                value.put("file", file.getName());
                value.put("description", meta.optString("description", ""));
                value.put("enabled", on.contains(name));
                value.put("chars", body(text).length());
                out.put(value);
            } catch (Exception ignored) {
                // an unreadable file is skipped
            }
        }
        return out;
    }

    public void toggle(String name, boolean on) {
        List<String> current = enabled();
        current.remove(name);
        if (on) current.add(name);
        writeEnabled(current);
    }

    public void remove(String name) {
        for (File file : files()) {
            try {
                String text = new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8);
                JSONObject meta = frontmatter(text);
                String candidate = meta.optString("name", baseName(file)).trim();
                if (candidate.equals(name) || baseName(file).equals(name)) {
                    //noinspection ResultOfMethodCallIgnored
                    file.delete();
                }
            } catch (Exception ignored) {
                // leave it
            }
        }
        List<String> current = enabled();
        current.remove(name);
        writeEnabled(current);
    }

    /** Save a skill from its Markdown text; returns the name it ended up with. */
    public String save(String text, String fallbackName) throws Exception {
        if (text == null || text.trim().isEmpty()) throw new IllegalArgumentException("the skill is empty");
        JSONObject meta = frontmatter(text);
        String name = meta.optString("name", fallbackName).trim();
        if (name.isEmpty()) name = "skill-" + System.currentTimeMillis();
        String slug = name.toLowerCase(Locale.US).replaceAll("[^a-z0-9._-]+", "-");
        if (slug.isEmpty()) slug = "skill";
        File target = new File(dir(), slug + ".md");
        try (FileOutputStream output = new FileOutputStream(target)) {
            output.write(text.getBytes(StandardCharsets.UTF_8));
        }
        List<String> current = enabled();
        if (!current.contains(name)) {
            current.add(name);
            writeEnabled(current);
        }
        return name;
    }

    public String importUrl(String url) throws Exception {
        Http.Result result = Http.request("GET", url, null, null, 20000, 512 * 1024);
        if (!result.ok()) throw new IllegalStateException("the server answered " + result.status);
        return save(result.body, "imported");
    }

    /** The system-prompt section for every enabled skill. */
    public String prompt() {
        List<String> on = enabled();
        if (on.isEmpty()) return "";
        StringBuilder builder = new StringBuilder();
        int used = 0;
        for (File file : files()) {
            try {
                String text = new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8);
                JSONObject meta = frontmatter(text);
                String name = meta.optString("name", baseName(file)).trim();
                if (!on.contains(name)) continue;
                String instructions = body(text).trim();
                if (instructions.isEmpty()) continue;
                int remaining = MAX_PROMPT_CHARS - used;
                if (remaining <= 0) break;
                if (instructions.length() > remaining) {
                    instructions = instructions.substring(0, remaining) + "\n…(truncated)";
                }
                if (builder.length() == 0) {
                    builder.append("These are the user's installed skills. Follow a skill when the task matches it.\n");
                }
                builder.append("\n## Skill: ").append(name).append('\n');
                String description = meta.optString("description", "").trim();
                if (!description.isEmpty()) builder.append(description).append('\n');
                builder.append(instructions).append('\n');
                used += instructions.length();
            } catch (Exception ignored) {
                // skip
            }
        }
        return builder.toString();
    }

    // -------------------------------------------------------------- frontmatter

    private static JSONObject frontmatter(String text) {
        JSONObject meta = new JSONObject();
        if (text == null || !text.startsWith("---")) return meta;
        int end = text.indexOf("\n---", 3);
        if (end == -1) return meta;
        String block = text.substring(3, end);
        for (String line : block.split("\n")) {
            int colon = line.indexOf(':');
            if (colon <= 0) continue;
            String key = line.substring(0, colon).trim();
            String value = line.substring(colon + 1).trim();
            if (value.length() >= 2 && (value.startsWith("\"") && value.endsWith("\""))) {
                value = value.substring(1, value.length() - 1);
            }
            try {
                meta.put(key, value);
            } catch (Exception ignored) {
                // skip
            }
        }
        return meta;
    }

    private static String body(String text) {
        if (text == null) return "";
        if (!text.startsWith("---")) return text;
        int end = text.indexOf("\n---", 3);
        if (end == -1) return text;
        int after = text.indexOf('\n', end + 4);
        return after == -1 ? "" : text.substring(after + 1);
    }
}
