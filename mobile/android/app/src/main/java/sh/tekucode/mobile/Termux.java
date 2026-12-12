package sh.tekucode.mobile;

import android.content.BroadcastReceiver;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.app.PendingIntent;
import android.os.Bundle;
import android.provider.Settings;

import java.util.UUID;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.TimeUnit;

/**
 * A real Linux on the phone, by borrowing Termux.
 *
 * This is Termux's own documented integration (`RUN_COMMAND`), not a shell-out:
 * the app posts an intent to `com.termux.app.RunCommandService` with a
 * PendingIntent for the result, and Termux runs the command in its own userland
 * and hands back stdout, stderr and the exit code.
 *
 * Why borrow instead of shipping a runtime: Termux's binaries are bionic and it
 * targets an SDK old enough to be allowed to exec from its own data directory,
 * so `pkg install nodejs git python` genuinely works there. An app cannot do
 * either of those things itself, which is what makes this the only route to a
 * usable machine without a 40 MB native runtime.
 *
 * Two things have to be true, and neither can be done silently:
 *
 *   1. the user grants `com.termux.permission.RUN_COMMAND` to this app
 *      (Settings → Apps → TekuCode → Permissions → Additional permissions)
 *   2. Termux has `allow-external-apps=true` in ~/.termux/termux.properties
 *
 * Both are surfaced as a setup checklist rather than assumed.
 */
public final class Termux {
    public static final String PACKAGE = "com.termux";
    public static final String SERVICE = "com.termux.app.RunCommandService";
    public static final String ACTION = "com.termux.RUN_COMMAND";
    public static final String PERMISSION = "com.termux.permission.RUN_COMMAND";

    private static final String EXTRA_COMMAND_PATH = "com.termux.RUN_COMMAND_PATH";
    private static final String EXTRA_ARGUMENTS = "com.termux.RUN_COMMAND_ARGUMENTS";
    private static final String EXTRA_WORKDIR = "com.termux.RUN_COMMAND_WORKDIR";
    private static final String EXTRA_BACKGROUND = "com.termux.RUN_COMMAND_BACKGROUND";
    private static final String EXTRA_SESSION_ACTION = "com.termux.RUN_COMMAND_SESSION_ACTION";
    private static final String EXTRA_COMMAND_LABEL = "com.termux.RUN_COMMAND_COMMAND_LABEL";
    private static final String EXTRA_PENDING_INTENT = "com.termux.RUN_COMMAND_PENDING_INTENT";

    private static final String EXTRA_RESULT_BUNDLE = "result";
    private static final String EXTRA_STDOUT = "stdout";
    private static final String EXTRA_STDERR = "stderr";
    private static final String EXTRA_EXIT_CODE = "exitCode";

    /** Termux's shell, which exists once its bootstrap has run. */
    private static final String BASH = "/data/data/com.termux/files/usr/bin/bash";
    private static final String HOME = "/data/data/com.termux/files/home";
    private static final long DEFAULT_TIMEOUT_MS = 300_000;

    /** The result of one command. */
    public static final class Result {
        public final String stdout;
        public final String stderr;
        public final int exitCode;

        Result(String stdout, String stderr, int exitCode) {
            this.stdout = stdout == null ? "" : stdout;
            this.stderr = stderr == null ? "" : stderr;
            this.exitCode = exitCode;
        }

        public boolean ok() {
            return exitCode == 0;
        }

        /** stdout, or stderr when stdout is empty, with the exit code appended. */
        public String text() {
            String body = stdout.trim();
            if (body.isEmpty()) body = stderr.trim();
            return body + (exitCode >= 0 ? "\n[exit " + exitCode + "]" : "");
        }
    }

    private Termux() {}

    // ------------------------------------------------------------------- status

    public static boolean installed(Context context) {
        try {
            context.getPackageManager().getPackageInfo(PACKAGE, 0);
            return true;
        } catch (Exception missing) {
            return false;
        }
    }

    public static boolean hasPermission(Context context) {
        return context.checkSelfPermission(PERMISSION) == PackageManager.PERMISSION_GRANTED;
    }

    /**
     * Whether the installed Termux can accept commands at all.
     *
     * The Google Play build does not declare `com.termux.permission.RUN_COMMAND`
     * — it is stripped, by policy — so no amount of granting makes it work. That
     * is worth detecting explicitly: otherwise the failure looks like a bug in
     * this app, and the fix (a different Termux build) is not guessable.
     */
    public static boolean canRunCommands(Context context) {
        try {
            android.content.pm.PackageInfo info = context.getPackageManager()
                    .getPackageInfo(PACKAGE, android.content.pm.PackageManager.GET_PERMISSIONS);
            String[] requested = info.requestedPermissions;
            if (requested != null) {
                for (String name : requested) {
                    if (PERMISSION.equals(name)) return true;
                }
            }
        } catch (Exception ignored) {
            // fall through to the definition check
        }
        // The permission is declared by Termux, so on an F-Droid build it exists
        // in the package manager even before any app has been granted it.
        try {
            android.content.pm.PermissionInfo definition = context.getPackageManager()
                    .getPermissionInfo(PERMISSION, 0);
            return definition != null && PACKAGE.equals(definition.packageName);
        } catch (Exception missing) {
            return false;
        }
    }

    /** `{installed, playBuild, permission, ready}` for the setup sheet. */
    public static org.json.JSONObject status(Context context) {
        org.json.JSONObject out = new org.json.JSONObject();
        try {
            boolean present = installed(context);
            boolean capable = present && canRunCommands(context);
            out.put("installed", present);
            out.put("playBuild", present && !capable);
            out.put("permission", capable && hasPermission(context));
            out.put("ready", capable && hasPermission(context));
        } catch (Exception ignored) {
            // an empty object is an honest "unknown"
        }
        return out;
    }

    /** The F-Droid page, which is where a working build comes from. */
    public static final String INSTALL_URL = "https://f-droid.org/packages/com.termux/";

    public static void openInstallPage(Context context) {
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(INSTALL_URL));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            context.startActivity(intent);
        } catch (Exception ignored) {
            // no browser
        }
    }

    /** Open this app's own permission page, where Termux's shows up as "Additional". */
    public static void openPermissionSettings(Context context) {
        try {
            Intent intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
            intent.setData(Uri.parse("package:" + context.getPackageName()));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            context.startActivity(intent);
        } catch (Exception ignored) {
            // nothing sensible to do
        }
    }

    public static void openTermux(Context context) {
        try {
            Intent intent = context.getPackageManager().getLaunchIntentForPackage(PACKAGE);
            if (intent == null) return;
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            context.startActivity(intent);
        } catch (Exception ignored) {
            // not installed, or no launcher activity
        }
    }

    // ------------------------------------------------------------------- running

    /**
     * Run one shell command in Termux and wait for its result.
     *
     * Backgrounded so Android gives it a foreground service rather than a
     * terminal session: no UI is wanted here, and the result is delivered to the
     * PendingIntent either way.
     */
    public static Result run(Context context, String command) throws Exception {
        return run(context, command, DEFAULT_TIMEOUT_MS);
    }

    public static Result run(Context context, String command, long timeoutMs) throws Exception {
        if (!installed(context)) {
            throw new IllegalStateException("Termux is not installed");
        }
        if (!canRunCommands(context)) {
            throw new IllegalStateException("this Termux is the Google Play build, which cannot run "
                    + "commands for other apps. Install the F-Droid build (uninstalling the Play one "
                    + "removes its files first), then grant com.termux.permission.RUN_COMMAND.");
        }
        if (!hasPermission(context)) {
            throw new IllegalStateException("this app has not been granted "
                    + "com.termux.permission.RUN_COMMAND — allow it in Settings → Apps → TekuCode → "
                    + "Permissions → Additional permissions");
        }

        String text = command == null ? "" : command.trim();
        if (text.isEmpty()) throw new IllegalArgumentException("a command is required");

        // A unique action per call, so two runs cannot receive each other's result.
        String action = "sh.tekucode.mobile.TERMUX_RESULT." + UUID.randomUUID();
        BlockingQueue<Intent> results = new ArrayBlockingQueue<>(1);
        BroadcastReceiver receiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context receiverContext, Intent intent) {
                results.offer(intent);
            }
        };

        Context app = context.getApplicationContext();
        IntentFilter filter = new IntentFilter(action);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            app.registerReceiver(receiver, filter, Context.RECEIVER_NOT_EXPORTED);
        } else {
            app.registerReceiver(receiver, filter);
        }

        try {
            Intent resultIntent = new Intent(action).setPackage(app.getPackageName());
            int flags = PendingIntent.FLAG_UPDATE_CURRENT
                    | (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S ? PendingIntent.FLAG_MUTABLE : 0);
            PendingIntent pending = PendingIntent.getBroadcast(
                    app, action.hashCode(), resultIntent, flags);

            Intent intent = new Intent();
            intent.setClassName(PACKAGE, SERVICE);
            intent.setAction(ACTION);
            intent.putExtra(EXTRA_COMMAND_PATH, BASH);
            intent.putExtra(EXTRA_ARGUMENTS, new String[]{"-lc", text});
            intent.putExtra(EXTRA_WORKDIR, HOME);
            intent.putExtra(EXTRA_BACKGROUND, true);
            intent.putExtra(EXTRA_SESSION_ACTION, "0");
            intent.putExtra(EXTRA_COMMAND_LABEL, "TekuCode");
            intent.putExtra(EXTRA_PENDING_INTENT, pending);

            app.startService(intent);

            Intent received = results.poll(timeoutMs, TimeUnit.MILLISECONDS);
            if (received == null) {
                return new Result("", "Termux did not answer within "
                        + (timeoutMs / 1000) + "s. Check that allow-external-apps=true is set in "
                        + "~/.termux/termux.properties and run `termux-reload-settings`.", -1);
            }

            Bundle bundle = received.getBundleExtra(EXTRA_RESULT_BUNDLE);
            if (bundle == null) {
                return new Result("", "Termux returned no result bundle.", -1);
            }
            return new Result(
                    bundle.getString(EXTRA_STDOUT),
                    bundle.getString(EXTRA_STDERR),
                    bundle.getInt(EXTRA_EXIT_CODE, -1));
        } finally {
            try {
                app.unregisterReceiver(receiver);
            } catch (Exception ignored) {
                // already gone
            }
        }
    }

    /**
     * The one-time setup: the external-apps flag and a small toolset.
     *
     * Written so it can be pasted into Termux by hand as well — the model cannot
     * set `allow-external-apps` itself, because that file is Termux's.
     */
    public static final String SETUP_SCRIPT =
            "mkdir -p ~/.termux && "
                    + "grep -qxF 'allow-external-apps=true' ~/.termux/termux.properties 2>/dev/null || "
                    + "echo 'allow-external-apps=true' >> ~/.termux/termux.properties; "
                    + "command -v termux-reload-settings >/dev/null && termux-reload-settings; "
                    + "pkg install -y nodejs git python tmux curl 2>&1 | tail -5";

    static ComponentName service() {
        return new ComponentName(PACKAGE, SERVICE);
    }
}
