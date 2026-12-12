package sh.tekucode.mobile;

import org.json.JSONArray;
import org.json.JSONObject;

import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.TimeZone;

/**
 * Today's allowance, as `GET /api/workspace/usage` reports it.
 *
 *   today.usedRatio   share of today's allowance spent, 0..1
 *   today.resetsAt    when it comes back
 *   activity.days     one entry per day in the window, with the tokens it moved
 *   totals            every message this account has sent, and its tokens
 *
 * The numbers cover the account, not this install, so a second device signed in
 * the same way sees the same meter. They are read on request and never cached.
 */
public final class Usage {
    private Usage() {}

    public static JSONObject fetch(Freecode freecode) throws Exception {
        Http.Result result = freecode.usage();
        if (result == null || result.status == 401) {
            throw new Freecode.AuthException("authentication_required", 401);
        }
        if (!result.ok()) throw new Freecode.AuthException("usage_failed", result.status);

        JSONObject payload = result.json();
        JSONObject body = payload.optJSONObject("usage");
        if (body == null) body = payload;

        JSONObject today = body.optJSONObject("today");
        JSONObject activity = body.optJSONObject("activity");
        JSONObject totals = body.optJSONObject("totals");

        double ratio = today == null ? 0 : today.optDouble("usedRatio", 0);
        JSONObject out = new JSONObject();
        out.put("percent", Math.max(0, Math.min(100, ratio * 100)));
        out.put("resetsAt", today == null ? 0 : date(today.optString("resetsAt", "")));
        out.put("windowDays", activity == null ? 30 : Math.max(1, activity.optInt("windowDays", 30)));
        out.put("messages", totals == null ? 0 : Math.max(0, totals.optLong("messages", 0)));
        out.put("tokens", totals == null ? 0 : Math.max(0, totals.optLong("tokens", 0)));
        long memberSince = date(body.optString("memberSince", ""));
        if (memberSince > 0) out.put("memberSince", memberSince);

        JSONArray days = new JSONArray();
        JSONArray raw = activity == null ? null : activity.optJSONArray("days");
        if (raw != null) {
            for (int index = 0; index < raw.length(); index++) {
                JSONObject entry = raw.optJSONObject(index);
                if (entry == null) continue;
                String day = entry.optString("day", "");
                if (day.isEmpty()) continue;
                JSONObject value = new JSONObject();
                value.put("day", day);
                value.put("active", entry.optBoolean("active", false));
                value.put("tokens", Math.max(0, entry.optLong("tokens", 0)));
                days.put(value);
            }
        }
        out.put("days", days);
        return out;
    }

    private static long date(String value) {
        if (value == null || value.isEmpty()) return 0;
        try {
            SimpleDateFormat format = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US);
            format.setTimeZone(TimeZone.getTimeZone("UTC"));
            Date parsed = format.parse(value);
            return parsed == null ? 0 : parsed.getTime();
        } catch (Exception error) {
            try {
                // Some responses omit the milliseconds.
                SimpleDateFormat format = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", Locale.US);
                format.setTimeZone(TimeZone.getTimeZone("UTC"));
                Date parsed = format.parse(value);
                return parsed == null ? 0 : parsed.getTime();
            } catch (Exception ignored) {
                return 0;
            }
        }
    }
}
