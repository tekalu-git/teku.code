package sh.tekucode.mobile;

import android.content.Context;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.File;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;

/**
 * A persistent shell for the model, with no dependencies at all.
 *
 * Android ships toybox at `/system/bin`, so `sh -c` already has ls, cat, grep,
 * sed, awk, find, ps, getprop and friends. The only thing missing is a terminal,
 * and a pty needs JNI — so this keeps one `sh` process alive instead and frames
 * commands with a sentinel:
 *
 *   write: <command>; echo __TEKU_<n>_<rc>__
 *   read : everything up to that marker
 *
 * That gives the model a real working directory, real exit codes and real
 * stderr, without shipping a native library. It runs as the app's own uid
 * inside the app sandbox: it can read the app's files and the public system
 * tools, and cannot touch another app's data.
 */
public final class Terminal {
    private static final String TAG = "TekuCode";
    private static final long COMMAND_TIMEOUT_MS = 60_000;
    private static final int MAX_OUTPUT = 20000;

    private static Process process;
    private static OutputStream stdin;
    private static BufferedReader stdout;
    private static final AtomicLong COUNTER = new AtomicLong();
    private static final ConcurrentLinkedQueue<String> PENDING = new ConcurrentLinkedQueue<>();

    private static String cwd = "/data/data/sh.tekucode.mobile";

    private Terminal() {}

    /** Start (or restart) the shell. Idempotent. */
    public static synchronized void ensure(Context context) throws Exception {
        if (process != null && process.isAlive()) return;

        // Projects live in ~/work so the home directory stays tidy.
        File work = new Toolbox(context).work();
        if (!work.exists()) work.mkdirs();
        cwd = work.getAbsolutePath();
        ProcessBuilder builder = new ProcessBuilder("/system/bin/sh");
        builder.redirectErrorStream(true);
        builder.directory(new java.io.File(cwd));
        builder.environment().put("HOME", cwd);
        builder.environment().put("TERM", "dumb");
        // ~/bin first: every BusyBox applet and anything installed since.
        File bin = new Toolbox(context).bin();
        String path = bin.getAbsolutePath()
                + ":/system/bin:/system/xbin:/vendor/bin:/product/bin:/system/sbin";
        builder.environment().put("PATH", path);
        builder.environment().put("PS1", "");
        process = builder.start();
        stdin = process.getOutputStream();
        stdout = new BufferedReader(new InputStreamReader(process.getInputStream(), StandardCharsets.UTF_8));

        Thread reader = new Thread(Terminal::pump, "teku-terminal");
        reader.setDaemon(true);
        reader.start();

        // Establish a known starting point, then load the shims. Sourcing is the
        // point: env.sh defines wget/curl/install-tool as functions, which run
        // where a shebang script in app storage could not be executed.
        File env = new Toolbox(context).env();
        run(context, "cd " + quote(cwd)
                + " && export HOME=" + quote(context.getFilesDir().getAbsolutePath())
                + " && unset LD_PRELOAD LD_LIBRARY_PATH"
                + " && { [ -f " + quote(env.getAbsolutePath()) + " ] && . "
                + quote(env.getAbsolutePath()) + " || true; }");
    }

    /** Read stdout until the shell exits, publishing it to whoever is waiting. */
    private static void pump() {
        try {
            String line;
            while ((line = stdout.readLine()) != null) {
                PENDING.add(line);
                synchronized (PENDING) {
                    PENDING.notifyAll();
                }
            }
        } catch (Exception ignored) {
            // the shell went away; run() notices at the next timeout
        } finally {
            synchronized (PENDING) {
                PENDING.notifyAll();
            }
        }
    }

    private static String quote(String value) {
        return "'" + value.replace("'", "'\\''") + "'";
    }

    /**
     * Run one command in the persistent shell and return its combined output.
     *
     * @param command anything `sh -c` accepts
     */
    public static String run(Context context, String command) throws Exception {
        String text = command == null ? "" : command.trim();
        if (text.isEmpty()) throw new IllegalArgumentException("a command is required");
        ensure(context);

        long id = COUNTER.incrementAndGet();
        String marker = "__TEKU_" + id + "__";

        // The marker is echoed whatever happens; the shell itself never prints it.
        String wrapped = text + "\n__teku_rc=$?\necho " + marker + "$__teku_rc\n";
        synchronized (Terminal.class) {
            PENDING.clear();
            stdin.write(wrapped.getBytes(StandardCharsets.UTF_8));
            stdin.flush();
        }

        StringBuilder output = new StringBuilder();
        int exit = -1;
        long deadline = System.currentTimeMillis() + COMMAND_TIMEOUT_MS;
        boolean done = false;

        while (System.currentTimeMillis() < deadline) {
            String line;
            synchronized (PENDING) {
                line = PENDING.poll();
                if (line == null) {
                    try {
                        PENDING.wait(120);
                    } catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                        break;
                    }
                }
            }
            if (line == null) {
                if (process == null || !process.isAlive()) break;
                continue;
            }
            if (line.startsWith(marker)) {
                try {
                    exit = Integer.parseInt(line.substring(marker.length()).trim());
                } catch (NumberFormatException ignored) {
                    exit = 0;
                }
                done = true;
                break;
            }
            output.append(line).append('\n');
            if (output.length() > MAX_OUTPUT) {
                output.append("…(output truncated)\n");
                break;
            }
        }

        if (!done && output.length() == 0) {
            output.append("(no output before the 60s timeout)\n");
        }

        String body = output.toString();
        if (body.length() > MAX_OUTPUT) body = body.substring(0, MAX_OUTPUT) + "…(truncated)";
        return body + (exit >= 0 ? "\n[exit " + exit + "]" : "");
    }

    /** Where the shell currently is, for the UI and for the model's context. */
    public static String cwd() {
        return cwd;
    }

    /** Leave nothing running. */
    public static synchronized void stop() {
        try {
            if (stdin != null) stdin.close();
        } catch (Exception ignored) {
            // already gone
        }
        try {
            if (process != null) {
                process.destroy();
                if (!process.waitFor(2, TimeUnit.SECONDS)) process.destroyForcibly();
            }
        } catch (Exception ignored) {
            // nothing left to stop
        }
        process = null;
        stdin = null;
        stdout = null;
        PENDING.clear();
    }

    /** A short description of what the shell can reach, for the settings sheet. */
    public static String describe() {
        if (process == null || !process.isAlive()) return "not started";
        return "running · " + cwd;
    }
}
