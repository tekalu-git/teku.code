package sh.tekucode.mobile;

import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.content.res.Configuration;
import android.graphics.Insets;
import android.os.BatteryManager;
import android.os.Build;
import android.os.PowerManager;
import android.os.StatFs;
import android.util.DisplayMetrics;
import android.view.WindowManager;
import android.view.WindowInsets;

import org.json.JSONObject;

import java.util.Locale;

/**
 * What the device reports about itself, handed to the shell so its behaviour
 * follows the hardware instead of a guess.
 *
 * Each value has one consumer, and each consumer degrades to a sane default when
 * a value is unavailable:
 *
 *   display   width, height, density, rounded corners → layout, sheet ceilings
 *   bars      status/navigation insets               → padding, never a fixed px
 *   ime       keyboard height                        → the composer's lift
 *   night     light/dark                             → which palette is used
 *   battery   level, charging                        → whether to warn mid-stream
 *   storage   free bytes                             → whether history can persist
 *   lowRam    the platform's own judgement           → how much history to keep
 *   locale    language and first day of week         → dates and copy
 *   refresh   the panel's top refresh rate           → how much motion to spend
 */
public final class Device {
    private Device() {}

    private static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences("device", Context.MODE_PRIVATE);
    }

    /** Everything the page can use, read fresh on every call. */
    public static JSONObject describe(Context context, WindowInsets insets) {
        JSONObject out = new JSONObject();
        try {
            DisplayMetrics metrics = context.getResources().getDisplayMetrics();
            Configuration configuration = context.getResources().getConfiguration();

            JSONObject display = new JSONObject();
            display.put("widthDp", configuration.screenWidthDp);
            display.put("heightDp", configuration.screenHeightDp);
            display.put("widthPx", metrics.widthPixels);
            display.put("heightPx", metrics.heightPixels);
            display.put("density", round(metrics.density));
            display.put("densityDpi", metrics.densityDpi);
            display.put("fontScale", round(configuration.fontScale));
            display.put("smallestWidthDp", configuration.smallestScreenWidthDp);
            display.put("orientation", configuration.orientation == Configuration.ORIENTATION_LANDSCAPE
                    ? "landscape" : "portrait");
            int refresh = 60;
            try {
                WindowManager window = (WindowManager) context.getSystemService(Context.WINDOW_SERVICE);
                if (window != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    refresh = Math.round(window.getDefaultDisplay().getMode().getRefreshRate());
                }
            } catch (Exception ignored) {
                // 60 is a fine floor
            }
            display.put("refreshHz", Math.max(60, refresh));
            display.put("hdr", configuration.isScreenHdr());
            display.put("wideColor", configuration.isScreenWideColorGamut());
            out.put("display", display);

            if (insets != null) {
                Insets bars;
                Insets cutout;
                Insets ime;
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    bars = insets.getInsets(WindowInsets.Type.systemBars());
                    cutout = insets.getInsets(WindowInsets.Type.displayCutout());
                    ime = insets.getInsets(WindowInsets.Type.ime());
                } else {
                    bars = Insets.of(0, insets.getSystemWindowInsetTop(), 0, insets.getSystemWindowInsetBottom());
                    cutout = Insets.NONE;
                    ime = Insets.NONE;
                }
                float density = metrics.density;
                JSONObject geometry = new JSONObject();
                geometry.put("top", dp(Math.max(bars.top, cutout.top), density));
                geometry.put("bottom", dp(Math.max(bars.bottom, cutout.bottom), density));
                geometry.put("left", dp(Math.max(bars.left, cutout.left), density));
                geometry.put("right", dp(Math.max(bars.right, cutout.right), density));
                geometry.put("ime", dp(ime.bottom, density));
                geometry.put("topLeft", corner(insets, android.view.RoundedCorner.POSITION_TOP_LEFT, density));
                geometry.put("topRight", corner(insets, android.view.RoundedCorner.POSITION_TOP_RIGHT, density));
                geometry.put("bottomLeft", corner(insets, android.view.RoundedCorner.POSITION_BOTTOM_LEFT, density));
                geometry.put("bottomRight", corner(insets, android.view.RoundedCorner.POSITION_BOTTOM_RIGHT, density));
                out.put("geometry", geometry);
            }

            JSONObject power = new JSONObject();
            BatteryManager battery = (BatteryManager) context.getSystemService(Context.BATTERY_SERVICE);
            int level = battery == null ? -1 : battery.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY);
            power.put("battery", level < 0 ? JSONObject.NULL : level);
            Intent status = context.registerReceiver(null, new IntentFilter(Intent.ACTION_BATTERY_CHANGED));
            boolean charging = false;
            if (status != null) {
                int plugged = status.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0);
                charging = plugged != 0;
            }
            power.put("charging", charging);
            PowerManager manager = (PowerManager) context.getSystemService(Context.POWER_SERVICE);
            power.put("powerSave", manager != null && manager.isPowerSaveMode());
            out.put("power", power);

            JSONObject memory = new JSONObject();
            Runtime runtime = Runtime.getRuntime();
            memory.put("heapFreeBytes", runtime.freeMemory());
            memory.put("heapMaxBytes", runtime.maxMemory());
            android.app.ActivityManager activity =
                    (android.app.ActivityManager) context.getSystemService(Context.ACTIVITY_SERVICE);
            memory.put("lowRam", activity != null && activity.isLowRamDevice());
            memory.put("classMb", activity == null ? 0 : activity.getMemoryClass());
            out.put("memory", memory);

            JSONObject storage = new JSONObject();
            try {
                StatFs stat = new StatFs(context.getFilesDir().getAbsolutePath());
                storage.put("freeBytes", stat.getAvailableBytes());
                storage.put("totalBytes", stat.getTotalBytes());
            } catch (Exception ignored) {
                storage.put("freeBytes", 0);
                storage.put("totalBytes", 0);
            }
            out.put("storage", storage);

            JSONObject locale = new JSONObject();
            locale.put("language", Locale.getDefault().getLanguage());
            locale.put("region", Locale.getDefault().getCountry());
            locale.put("today", java.text.DateFormat.getDateInstance(java.text.DateFormat.MEDIUM).format(new java.util.Date()));
            out.put("locale", locale);

            out.put("dark", Material.dark(context));
            out.put("dynamicColor", Material.available());
            out.put("sdk", Build.VERSION.SDK_INT);
            out.put("release", Build.VERSION.RELEASE);
            out.put("device", Build.MANUFACTURER + " " + Build.MODEL);
        } catch (Exception error) {
            // A partial description is still usable.
        }
        return out;
    }

    /** Which surfaces this device can afford, derived once and remembered. */
    public static JSONObject profile(JSONObject description) {
        JSONObject out = new JSONObject();
        try {
            JSONObject display = description.optJSONObject("display");
            JSONObject power = description.optJSONObject("power");
            JSONObject memory = description.optJSONObject("memory");
            JSONObject storage = description.optJSONObject("storage");

            int widthDp = display == null ? 360 : display.optInt("widthDp", 360);
            int refresh = display == null ? 60 : display.optInt("refreshHz", 60);
            boolean lowRam = memory != null && memory.optBoolean("lowRam", false);
            boolean saving = power != null && power.optBoolean("powerSave", false);
            long free = storage == null ? 0 : storage.optLong("freeBytes", 0);

            // Compact layouts were laid out for a thumb; wide ones get the drawer
            // pinned instead of a gesture.
            out.put("compact", widthDp < 600);
            out.put("motion", refresh >= 90 && !lowRam && !saving ? "full" : "reduced");
            out.put("keepChats", lowRam || free < 64L * 1024 * 1024 ? 12 : 40);
            out.put("historyBytes", lowRam ? 512 * 1024 : 4 * 1024 * 1024);
        } catch (Exception ignored) {
            // defaults stand
        }
        return out;
    }

    private static int corner(WindowInsets insets, int position, float density) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return 0;
        try {
            android.view.RoundedCorner rounded = insets.getRoundedCorner(position);
            return rounded == null ? 0 : Math.round(rounded.getRadius() / density);
        } catch (Exception ignored) {
            return 0;
        }
    }

    private static double round(float value) {
        return Math.round(value * 1000.0) / 1000.0;
    }

    private static int dp(int pixels, float density) {
        return Math.round(pixels / density);
    }

    /** The last description, for the server thread which has no insets. */
    public static void remember(Context context, JSONObject description) {
        prefs(context).edit().putString("last", description.toString()).apply();
    }

    public static JSONObject remembered(Context context) {
        try {
            return new JSONObject(prefs(context).getString("last", "{}"));
        } catch (Exception error) {
            return new JSONObject();
        }
    }
}
