package sh.tekucode.mobile;

import android.content.Context;
import android.content.SharedPreferences;

import org.json.JSONObject;

import java.security.KeyPair;
import java.security.PrivateKey;

/**
 * The credential, kept in the app's private data directory.
 *
 * The refresh token and the DPoP private key live in one preferences file that
 * only this app can read (the Android equivalent of the CLI's mode-600
 * `session.json`). Refresh tokens rotate on every use, so the new one is written
 * before the access token is handed out: a crash cannot leave a dead chain.
 */
public final class Store {
    private static final String FILE = "session";
    private static final String KEY_REFRESH = "refreshToken";
    private static final String KEY_D = "key.d";
    private static final String KEY_X = "key.x";
    private static final String KEY_Y = "key.y";
    private static final String KEY_INSTALL = "installation";
    private static final String KEY_MODEL = "model";

    private final SharedPreferences prefs;

    Store(Context context) {
        this.prefs = context.getSharedPreferences(FILE, Context.MODE_PRIVATE);
    }

    public static String installation(Context context) {
        SharedPreferences prefs = context.getSharedPreferences(FILE, Context.MODE_PRIVATE);
        String stored = prefs.getString(KEY_INSTALL, null);
        if (stored != null && !stored.isEmpty()) return stored;
        String created = Identity.newInstallationId();
        prefs.edit().putString(KEY_INSTALL, created).apply();
        return created;
    }

    public boolean signedIn() {
        return prefs.getString(KEY_REFRESH, null) != null
                && prefs.getString(KEY_D, null) != null
                && prefs.getString(KEY_X, null) != null
                && prefs.getString(KEY_Y, null) != null;
    }

    public KeyPair keyPair() throws Exception {
        String d = prefs.getString(KEY_D, null);
        String x = prefs.getString(KEY_X, null);
        String y = prefs.getString(KEY_Y, null);
        if (d == null || x == null || y == null) return null;
        PrivateKey key = Jose.privateFromJwk(d, x, y);
        return new KeyPair(Jose.publicFromJwk(x, y), key);
    }

    public void saveCredential(String refreshToken, KeyPair pair) {
        prefs.edit()
                .putString(KEY_REFRESH, refreshToken)
                .putString(KEY_D, Jose.d(pair.getPrivate()))
                .putString(KEY_X, Jose.x(pair))
                .putString(KEY_Y, Jose.y(pair))
                .apply();
    }

    public void saveRefresh(String refreshToken) {
        prefs.edit().putString(KEY_REFRESH, refreshToken).apply();
    }

    public String refreshToken() {
        return prefs.getString(KEY_REFRESH, null);
    }

    public void clear() {
        String install = prefs.getString(KEY_INSTALL, null);
        String model = prefs.getString(KEY_MODEL, null);
        SharedPreferences.Editor editor = prefs.edit().clear();
        if (install != null) editor.putString(KEY_INSTALL, install);
        if (model != null) editor.putString(KEY_MODEL, model);
        editor.apply();
    }

    public String model() {
        return prefs.getString(KEY_MODEL, null);
    }

    public void saveModel(String model) {
        prefs.edit().putString(KEY_MODEL, model).apply();
    }

    /** A small JSON view for the status endpoint: never the token itself. */
    public JSONObject describe() {
        JSONObject value = new JSONObject();
        try {
            value.put("signedIn", signedIn());
        } catch (Exception ignored) {
            // nothing to add
        }
        return value;
    }
}
