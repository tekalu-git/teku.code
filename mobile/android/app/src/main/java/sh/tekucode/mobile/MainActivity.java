package sh.tekucode.mobile;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.Insets;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

import org.json.JSONObject;

import java.util.Locale;

/**
 * The app is one WebView on the loopback server this process runs.
 *
 * The WebView is laid out edge to edge and the page is told the real geometry:
 * the system bar insets and each rounded corner's radius are read from
 * {@link WindowInsets} at runtime, so nothing is written for one phone. The page
 * turns them into CSS custom properties and its own padding, which is why the
 * composer and the sheets stay inside the display on any device instead of
 * hanging off the edge.
 */
public class MainActivity extends Activity {
    private WebView web;
    private FrameLayout root;
    private int port;
    private String launchUrl;
    private String lastInsets = "";

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        Intent intent = new Intent(this, AppService.class);
        intent.setAction(AppService.ACTION_START);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            startForegroundService(intent);
        } else {
            startService(intent);
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            getWindow().setNavigationBarColor(Color.parseColor("#101316"));
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            getWindow().setDecorFitsSystemWindows(false);
        }

        // The shell is the app; being able to inspect it from adb is worth the
        // one line. Nothing is exposed beyond the debug socket on this device.
        WebView.setWebContentsDebuggingEnabled(true);

        web = new WebView(this);
        web.setBackgroundColor(Color.parseColor("#101316"));
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setSupportZoom(false);
        settings.setBuiltInZoomControls(false);
        settings.setTextZoom(100);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setUseWideViewPort(false);
        settings.setLoadWithOverviewMode(false);
        settings.setUserAgentString(
                settings.getUserAgentString().replace("; wv", "") + " TekuCodeMobile/" + Freecode.VERSION);

        CookieManager cookies = CookieManager.getInstance();
        cookies.setAcceptCookie(true);
        cookies.setAcceptThirdPartyCookies(web, false);

        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, android.webkit.WebResourceRequest request) {
                Uri uri = request.getUrl();
                String host = uri.getHost() == null ? "" : uri.getHost();
                if (host.equals("127.0.0.1") || host.equals("localhost")) return false;
                // Anything off-device (the Freecode approval page) goes to the real browser.
                startActivity(new Intent(Intent.ACTION_VIEW, uri));
                return true;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                // A fresh document has none of the injected values yet.
                lastInsets = "";
                pushInsets(view);
                pushTheme(view);
                pushDevice(view);
            }
        });

        root = new FrameLayout(this);
        root.addView(web, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
        setContentView(root);

        // Re-measure on every insets change: rotation, the keyboard, the
        // navigation mode switching, a display cutout appearing.
        root.setOnApplyWindowInsetsListener((view, insets) -> {
            view.onApplyWindowInsets(insets);
            pushInsets(web);
            return insets;
        });

        keepScreenAwake();
        backHandling();
        loadWhenReady();
    }

    private void keepScreenAwake() {
        // A streaming reply should not be cut off because the screen slept.
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
    }

    private void backHandling() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT,
                    () -> {
                        if (web != null && web.canGoBack()) {
                            web.goBack();
                        } else {
                            finish();
                        }
                    });
        }
    }

    @Override
    public void onBackPressed() {
        if (web != null && web.canGoBack()) {
            web.goBack();
            return;
        }
        super.onBackPressed();
    }

    /**
     * Hand the page the geometry it cannot get from CSS inside a WebView:
     * `env(safe-area-inset-*)` is always zero here, and a rounded display corner
     * is not expressible at all.
     */
    private void pushInsets(WebView view) {
        if (view == null) return;
        WindowInsets insets = view.getRootWindowInsets();
        if (insets == null) return;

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

        int top = Math.max(bars.top, cutout.top);
        int bottom = Math.max(bars.bottom, cutout.bottom);
        int left = Math.max(bars.left, cutout.left);
        int right = Math.max(bars.right, cutout.right);

        float density = getResources().getDisplayMetrics().density;
        String payload = String.format(Locale.US,
                "{\"top\":%d,\"bottom\":%d,\"left\":%d,\"right\":%d,\"ime\":%d,"
                        + "\"topLeft\":%d,\"topRight\":%d,\"bottomLeft\":%d,\"bottomRight\":%d,\"density\":%.3f}",
                dp(top, density), dp(bottom, density), dp(left, density), dp(right, density), dp(ime.bottom, density),
                corner(android.view.RoundedCorner.POSITION_TOP_LEFT, density),
                corner(android.view.RoundedCorner.POSITION_TOP_RIGHT, density),
                corner(android.view.RoundedCorner.POSITION_BOTTOM_LEFT, density),
                corner(android.view.RoundedCorner.POSITION_BOTTOM_RIGHT, density),
                density);

        if (payload.equals(lastInsets)) return;
        lastInsets = payload;
        view.evaluateJavascript("window.__tekuInsets && window.__tekuInsets(" + payload + ")", null);
    }

    /** Hand the page the device's Material You palette, if it has one. */
    /** The full device description, shared with the page and the server thread. */
    private void pushDevice(WebView view) {
        if (view == null) return;
        JSONObject description = Device.describe(this, view.getRootWindowInsets());
        try {
            description.put("profile", Device.profile(description));
        } catch (Exception ignored) {
            // a profile is advisory
        }
        Device.remember(this, description);
        view.evaluateJavascript("window.__tekuDevice && window.__tekuDevice(" + description + ")", null);
    }

    private void pushTheme(WebView view) {
        if (view == null) return;
        JSONObject palette = Material.palette(this);
        try {
            palette.put("dark", Material.dark(this));
        } catch (Exception ignored) {
            // an empty palette still tells the page the mode
        }
        String script = "window.__tekuTheme && window.__tekuTheme(" + palette + ")";
        view.evaluateJavascript(script, null);
    }

    @Override
    public void onConfigurationChanged(android.content.res.Configuration configuration) {
        super.onConfigurationChanged(configuration);
        // A wallpaper change or a light/dark switch repaints the whole shell.
        lastInsets = "";
        pushInsets(web);
        pushTheme(web);
        pushDevice(web);
    }

    private static int dp(int pixels, float density) {
        return Math.round(pixels / density);
    }

    /** A corner as a CSS pixel radius, or 0 when the display has no such corner. */
    private int corner(int position, float density) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return 0;
        try {
            WindowInsets insets = web.getRootWindowInsets();
            if (insets == null) return 0;
            android.view.RoundedCorner rounded = insets.getRoundedCorner(position);
            if (rounded == null) return 0;
            return Math.round(rounded.getRadius() / density);
        } catch (Exception error) {
            return 0;
        }
    }

    private void loadWhenReady() {
        AppService.whenReady((readyPort, url) -> runOnUiThread(() -> {
            port = readyPort;
            launchUrl = url;
            if (web != null) web.loadUrl(url);
        }));
    }

    @Override
    protected void onDestroy() {
        if (web != null) {
            web.loadUrl("about:blank");
            web.destroy();
            web = null;
        }
        super.onDestroy();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (web != null && launchUrl != null) web.loadUrl(launchUrl);
    }
}
