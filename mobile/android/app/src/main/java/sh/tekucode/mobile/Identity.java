package sh.tekucode.mobile;

import android.annotation.SuppressLint;
import android.content.Context;
import android.os.Build;
import android.provider.Settings;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.UUID;

/**
 * The `x-freecode-machine-identity` header.
 *
 * The API binds inference to a device and verifies the envelope (`v`, `f`, `q`,
 * `c`) and the shape of `c`: 43-character base64url SHA-256 component hashes,
 * an `f` fingerprint over a stable JSON snapshot, and a quality of strong /
 * medium / weak. This reproduces that shape from Android's own signals, so only
 * hashes leave the phone.
 *
 * Android has no /etc/machine-id; `Settings.Secure.ANDROID_ID` is the stable
 * per-install value, so it fills the machine-id role and gives strong quality.
 */
public final class Identity {
    private Identity() {}

    private static final int VERSION = 1;

    private static String stableJson(Object value) {
        if (value instanceof JSONArray) {
            JSONArray array = (JSONArray) value;
            StringBuilder builder = new StringBuilder("[");
            for (int index = 0; index < array.length(); index++) {
                if (index > 0) builder.append(',');
                builder.append(stableJson(array.opt(index)));
            }
            return builder.append(']').toString();
        }
        if (value instanceof JSONObject) {
            JSONObject object = (JSONObject) value;
            List<String> keys = new ArrayList<>();
            for (java.util.Iterator<String> it = object.keys(); it.hasNext(); ) keys.add(it.next());
            Collections.sort(keys);
            StringBuilder builder = new StringBuilder("{");
            boolean first = true;
            for (String key : keys) {
                if (!first) builder.append(',');
                first = false;
                builder.append(JSONObject.quote(key)).append(':').append(stableJson(object.opt(key)));
            }
            return builder.append('}').toString();
        }
        if (value == null || value == JSONObject.NULL) return "null";
        if (value instanceof String) return JSONObject.quote((String) value);
        if (value instanceof Boolean) return value.toString();
        if (value instanceof Number) {
            double number = ((Number) value).doubleValue();
            if (number == Math.rint(number) && !Double.isInfinite(number)) {
                return Long.toString(((Number) value).longValue());
            }
            return value.toString();
        }
        return JSONObject.quote(value.toString());
    }

    private static String componentHash(String kind, String value) {
        if (value == null || value.isEmpty() || "{}".equals(value)) return null;
        return Jose.sha256b64("freecode:machine-component:v" + VERSION + ":" + kind + "\u0000" + value);
    }

    private static int memoryBucket(long bytes) {
        return Math.max(1, (int) Math.round(Math.log(Math.max(1, bytes / 1073741824.0)) / Math.log(2)));
    }

    @SuppressLint("HardwareIds")
    private static String machineId(Context context) {
        try {
            String androidId = Settings.Secure.getString(context.getContentResolver(), Settings.Secure.ANDROID_ID);
            if (androidId != null && !androidId.isEmpty() && !"9774d56d682e549c".equals(androidId)) {
                return androidId;
            }
        } catch (Exception ignored) {
            // fall through to the install id
        }
        return Store.installation(context);
    }

    /** Stable machine fingerprint: a snapshot, then one hash over it. */
    public static String fingerprint(Context context) throws Exception {
        JSONObject snapshot = snapshot(context);
        return Jose.sha256b64("freecode:machine-fingerprint:v" + VERSION + "\u0000" + stableJson(snapshot));
    }

    private static JSONObject snapshot(Context context) throws Exception {
        String id = machineId(context);
        String manufacturer = safe(Build.MANUFACTURER);
        String model = safe(Build.MODEL);
        String serial = safe(Build.SERIAL);
        int cores = Runtime.getRuntime().availableProcessors();
        long memory = 0;
        try {
            android.app.ActivityManager manager =
                    (android.app.ActivityManager) context.getSystemService(Context.ACTIVITY_SERVICE);
            if (manager != null) {
                android.app.ActivityManager.MemoryInfo info = new android.app.ActivityManager.MemoryInfo();
                manager.getMemoryInfo(info);
                memory = info.totalMem;
            }
        } catch (Exception ignored) {
            // memory is a bucket, not an identity
        }

        JSONObject system = new JSONObject();
        system.put("manufacturer", manufacturer);
        system.put("model", model);
        system.put("serial", serial);
        system.put("uuid", "");

        JSONObject cpu = new JSONObject();
        cpu.put("manufacturer", "");
        cpu.put("brand", safe(Build.SOC_MODEL));
        cpu.put("cores", cores);
        cpu.put("physicalCores", cores);

        JSONObject os = new JSONObject();
        os.put("platform", "android");
        os.put("distro", "Android " + Build.VERSION.RELEASE);
        os.put("arch", Build.SUPPORTED_ABIS.length > 0 ? Build.SUPPORTED_ABIS[0] : "arm64-v8a");
        os.put("hostname", safe(Build.DEVICE));

        JSONObject runtime = new JSONObject();
        runtime.put("nodeVersion", "n/a");
        runtime.put("platform", "android");
        runtime.put("arch", os.optString("arch"));
        runtime.put("shell", "");
        runtime.put("cpuCount", cores);
        runtime.put("memoryBucketGiB", memoryBucket(memory));

        JSONObject network = new JSONObject();
        network.put("macAddresses", new JSONArray());
        network.put("interfaceCount", 0);

        JSONObject snapshot = new JSONObject();
        snapshot.put("machineId", id);
        snapshot.put("system", system);
        snapshot.put("cpu", cpu);
        snapshot.put("os", os);
        snapshot.put("runtime", runtime);
        snapshot.put("network", network);
        return snapshot;
    }

    /** The header value: envelope plus hashed components. */
    public static String header(Context context) throws Exception {
        JSONObject snapshot = snapshot(context);
        String fingerprint = Jose.sha256b64(
                "freecode:machine-fingerprint:v" + VERSION + "\u0000" + stableJson(snapshot));

        JSONObject systemShape = new JSONObject();
        systemShape.put("manufacturer", snapshot.getJSONObject("system").optString("manufacturer"));
        systemShape.put("model", snapshot.getJSONObject("system").optString("model"));
        systemShape.put("cpu", snapshot.getJSONObject("cpu"));
        systemShape.put("platform", snapshot.getJSONObject("os").optString("platform"));
        systemShape.put("distro", snapshot.getJSONObject("os").optString("distro"));
        systemShape.put("arch", snapshot.getJSONObject("os").optString("arch"));
        systemShape.put("memoryBucketGiB", snapshot.getJSONObject("runtime").optInt("memoryBucketGiB"));

        JSONObject components = new JSONObject();
        put(components, "os_machine", componentHash("os_machine", snapshot.optString("machineId")));
        put(components, "hardware_uuid", componentHash("hardware_uuid", snapshot.getJSONObject("system").optString("uuid")));
        put(components, "hardware_serial", componentHash("hardware_serial", snapshot.getJSONObject("system").optString("serial")));
        put(components, "hostname", componentHash("hostname", snapshot.getJSONObject("os").optString("hostname")));
        put(components, "system_shape", componentHash("system_shape", stableJson(systemShape)));

        JSONObject envelope = new JSONObject();
        envelope.put("v", VERSION);
        envelope.put("f", fingerprint);
        envelope.put("q", "strong");
        envelope.put("c", components);
        return Jose.b64url(envelope.toString());
    }

    private static void put(JSONObject object, String key, String value) throws Exception {
        if (value != null) object.put(key, value);
    }

    private static String safe(String value) {
        if (value == null) return "";
        String trimmed = value.trim();
        if (trimmed.equalsIgnoreCase("unknown") || trimmed.equalsIgnoreCase("null")) return "";
        return trimmed;
    }

    public static String newInstallationId() {
        return UUID.randomUUID().toString();
    }

    static String describe() {
        return String.format(Locale.US, "%s %s / Android %s", Build.MANUFACTURER, Build.MODEL, Build.VERSION.RELEASE);
    }
}
