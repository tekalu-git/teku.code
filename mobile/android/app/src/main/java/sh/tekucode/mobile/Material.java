package sh.tekucode.mobile;

import android.content.Context;
import android.content.res.Configuration;
import android.graphics.Color;
import android.os.Build;

import org.json.JSONObject;

/**
 * Material You 3, read from the system.
 *
 * Android 12 (API 31) exposes the user's wallpaper-derived palette through
 * `android.R.color.system_accent*` / `system_neutral*`. Those resources are the
 * same tonal roles Material 3 names, so the shell can be painted from the
 * device's own theme instead of a hard-coded hand palette.
 *
 * What the page gets is a small, deliberate mapping:
 *
 *   primary        the system accent, and its container tone
 *   surface        the neutral tone the background sits on
 *   onSurface      the readable ink for that surface
 *   outline        the hairline between regions
 *
 * The TekuCode grass accent stays the default; a tonal palette only takes over
 * when the system actually provides one and the user has not asked for grass.
 */
public final class Material {
    private Material() {}

    private static int color(Context context, int resourceId, int fallback) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                return context.getColor(resourceId);
            }
        } catch (Exception ignored) {
            // the resource is absent on this build
        }
        return fallback;
    }

    /** Whether the device can hand over a real Material You palette. */
    public static boolean available() {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.S;
    }

    /** The palette as CSS custom properties, or `{}` when there is none. */
    public static JSONObject palette(Context context) {
        JSONObject out = new JSONObject();
        if (!available()) return out;
        try {
            int accent = color(context, android.R.color.system_accent1_200, 0);
            int accentDim = color(context, android.R.color.system_accent1_400, 0);
            int accentBright = color(context, android.R.color.system_accent1_100, 0);
            int neutralDark = color(context, android.R.color.system_neutral1_900, 0);
            int neutralDarker = color(context, android.R.color.system_neutral2_1000, 0);
            int neutralMid = color(context, android.R.color.system_neutral2_800, 0);
            int neutralLine = color(context, android.R.color.system_neutral2_700, 0);
            int neutralText = color(context, android.R.color.system_neutral1_200, 0);
            int neutralMuted = color(context, android.R.color.system_neutral1_500, 0);

            // The device's palette is adopted whole, monochrome included: a grey
            // wallpaper means the user chose a grey phone, and the app follows it.
            if (accent != 0) out.put("accent", hex(accent));
            if (accentDim != 0) out.put("accentDim", hex(accentDim));
            if (accentBright != 0) out.put("accentBright", hex(accentBright));
            out.put("accentDynamic", accent != 0);
            if (neutralDarker != 0) out.put("bgDeep", hex(neutralDarker));
            if (neutralDark != 0) out.put("bgBase", hex(neutralDark));
            if (neutralMid != 0) out.put("bgLayer", hex(neutralMid));
            if (neutralLine != 0) out.put("border", hex(neutralLine));
            if (neutralText != 0) out.put("text", hex(neutralText));
            if (neutralMuted != 0) out.put("textMuted", hex(neutralMuted));
            out.put("dynamic", true);
        } catch (Exception ignored) {
            // fall through to the app's own grass palette
        }
        return out;
    }

    public static boolean dark(Context context) {
        int mode = context.getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK;
        return mode == Configuration.UI_MODE_NIGHT_YES;
    }

    private static String hex(int color) {
        return String.format("#%06X", 0xFFFFFF & color);
    }

    static int contrast(int foreground, int background) {
        return Math.abs(luminance(foreground) - luminance(background)) > 0.35 ? 1 : 0;
    }

    private static double luminance(int color) {
        double red = Color.red(color) / 255.0;
        double green = Color.green(color) / 255.0;
        double blue = Color.blue(color) / 255.0;
        return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
    }
}
