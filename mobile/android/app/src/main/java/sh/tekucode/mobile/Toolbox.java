package sh.tekucode.mobile;

import android.content.Context;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.Locale;

/**
 * The shell's working environment: a home, a workspace, and a way to get things.
 *
 * Two Android rules shape all of this, and both were found the hard way:
 *
 *   1. An app may not execute a file it wrote into its own data directory
 *      (EACCES, since Android 10). So the helpers are shell *functions* in
 *      `~/bin/env.sh`, sourced by the terminal, rather than scripts with a
 *      shebang. A function is read by a running shell, which is allowed.
 *   2. A static musl binary cannot run in an app at all: its startup issues
 *      `rseq`, which the app's seccomp filter kills with SIGSYS. That rules out
 *      shipping BusyBox or any downloaded musl tool — the phone's own toybox is
 *      the userland, and it is bionic, so it works.
 *
 * What is left is still a machine: 210 toybox applets, a persistent shell, a
 * real workspace, and network through the app, which is the only part with a
 * working resolver.
 */
public final class Toolbox {
    private static final String TAG = "TekuCode";
    private static final long MAX_DOWNLOAD = 256L * 1024 * 1024;

    private final Context context;

    public Toolbox(Context context) {
        this.context = context.getApplicationContext();
    }

    public File home() {
        return context.getFilesDir();
    }

    public File bin() {
        return new File(home(), "bin");
    }

    public File work() {
        return new File(home(), "work");
    }

    public File env() {
        return new File(bin(), "env.sh");
    }

    private File keyFile() {
        return new File(home(), ".teku-key");
    }

    /** Write the environment file. Idempotent, and cheap. */
    public synchronized void install() {
        try {
            if (!bin().exists() && !bin().mkdirs()) return;
            if (!work().exists()) work().mkdirs();
            pruneDeadLinks();
            File target = env();
            byte[] bytes;
            try (InputStream input = context.getAssets().open("bin/env.sh")) {
                bytes = input.readAllBytes();
            }
            if (target.exists() && target.length() == bytes.length) return;
            try (FileOutputStream output = new FileOutputStream(target)) {
                output.write(bytes);
            }
            //noinspection ResultOfMethodCallIgnored
            target.setReadable(true, true);
        } catch (Exception error) {
            android.util.Log.w(TAG, "toolbox install failed: " + error);
        }
    }

    /** Files left by earlier builds: symlinks to BusyBox, and the old script shims. */
    private void pruneDeadLinks() {
        for (String legacy : new String[]{"tak", "wget", "curl", "install-tool", "pkg", "busybox"}) {
            File file = new File(bin(), legacy);
            if (file.exists()) {
                //noinspection ResultOfMethodCallIgnored
                file.delete();
            }
        }
        File[] files = bin().listFiles();
        if (files == null) return;
        for (File file : files) {
            try {
                if (java.nio.file.Files.isSymbolicLink(file.toPath())) {
                    //noinspection ResultOfMethodCallIgnored
                    file.delete();
                }
            } catch (Exception ignored) {
                // leave it
            }
        }
    }

    /** The run key, so the shell functions can call the loopback API. */
    public void writeKey(String key) {
        try (FileOutputStream output = new FileOutputStream(keyFile())) {
            output.write(key.getBytes(StandardCharsets.UTF_8));
        } catch (Exception ignored) {
            // the functions report it themselves
        }
        //noinspection ResultOfMethodCallIgnored
        keyFile().setReadable(true, true);
    }

    // ------------------------------------------------------------------ fetching

    /**
     * Download a URL to a file.
     *
     * @param target a path relative to ~/work, or an absolute path
     * @return one line describing what happened
     */
    public String fetch(String url, String target) throws Exception {
        String value = requireUrl(url);
        File destination = resolve(target, value);
        File parent = destination.getParentFile();
        if (parent != null && !parent.exists() && !parent.mkdirs()) {
            throw new IOException("cannot create " + parent);
        }
        long written = Http.download(value, destination, 60000, MAX_DOWNLOAD);
        return String.format(Locale.US, "%s → %s (%d bytes)", value, destination.getAbsolutePath(), written);
    }

    /**
     * Put a shell script on PATH.
     *
     * A native binary is refused rather than downloaded and silently unusable:
     * an app cannot execute what it writes, so the honest answer is the reason.
     */
    public String install(String url, String name) throws Exception {
        String value = requireUrl(url);
        String base = name == null || name.trim().isEmpty() ? baseName(value) : name.trim();
        base = base.replaceAll("[^A-Za-z0-9._+-]", "-");
        if (base.isEmpty()) throw new IllegalArgumentException("a name is required");

        File temp = new File(work(), ".download-" + System.currentTimeMillis());
        try {
            Http.download(value, temp, 120000, MAX_DOWNLOAD);
            // Anything that is not text is refused: an app cannot execute what it
            // writes, so an archive or an ELF would be a file that never runs.
            if (!isTextual(temp)) {
                throw new IOException("that is a binary or an archive, not a script. Android will not let an "
                        + "app execute a file it downloaded (exec out of app storage is blocked), so an "
                        + "installed binary could never run. Install a shell script, or use `wget` and read "
                        + "the data in your own code.");
            }

            File target = new File(bin(), base);
            java.nio.file.Files.copy(temp.toPath(), target.toPath(),
                    java.nio.file.StandardCopyOption.REPLACE_EXISTING);
            return "saved " + base + " to " + target.getAbsolutePath()
                    + " (" + target.length() + " bytes). Run it as `sh " + target.getAbsolutePath() + "` — "
                    + "Android does not let a downloaded file be executed directly.";
        } finally {
            //noinspection ResultOfMethodCallIgnored
            temp.delete();
        }
    }

    private static String requireUrl(String url) {
        String value = url == null ? "" : url.trim();
        if (!value.startsWith("http://") && !value.startsWith("https://")) {
            throw new IllegalArgumentException("the url must start with http:// or https://");
        }
        return value;
    }

    private File resolve(String target, String url) {
        String value = target == null ? "" : target.trim();
        if (value.isEmpty()) value = baseName(url);
        File destination = new File(value);
        if (!destination.isAbsolute()) destination = new File(work(), value);
        return destination;
    }

    private static String baseName(String url) {
        String path = url;
        int query = path.indexOf('?');
        if (query != -1) path = path.substring(0, query);
        int slash = path.lastIndexOf('/');
        String name = slash == -1 ? path : path.substring(slash + 1);
        return name.isEmpty() ? "download" : name;
    }

    /** True when the head of the file is text: no NULs, few control bytes. */
    private static boolean isTextual(File file) {
        if (!file.isFile() || file.length() == 0) return false;
        byte[] head = new byte[8192];
        int read;
        try (InputStream input = new java.io.FileInputStream(file)) {
            read = input.read(head);
        } catch (Exception error) {
            return false;
        }
        if (read <= 0) return false;
        int control = 0;
        for (int index = 0; index < read; index++) {
            int value = head[index] & 0xff;
            if (value == 0) return false;
            if (value < 0x09) control++;
            else if (value > 0x0d && value < 0x20) control++;
        }
        return control * 20 <= read;
    }

    public String describe() {
        return "home " + home().getAbsolutePath() + " · work " + work().getAbsolutePath();
    }
}
