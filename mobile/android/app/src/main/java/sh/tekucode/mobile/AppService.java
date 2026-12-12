package sh.tekucode.mobile;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.os.Build;
import android.os.IBinder;
import android.util.Log;

/**
 * Holds the loopback server for as long as the app is open.
 *
 * A foreground service keeps the process (and its listening socket) alive while
 * the WebView is backgrounded, so a reply that is still streaming is not cut off
 * the moment the screen turns off.
 */
public class AppService extends Service {
    public static final String ACTION_START = "sh.tekucode.mobile.START";
    private static final String CHANNEL = "teku-server";
    private static final int NOTIFICATION_ID = 41;
    private static final String TAG = "TekuCode";

    public interface Ready {
        void onReady(int port, String launchUrl);
    }

    private static volatile WebServer server;
    private static volatile Ready pending;

    private final Object lock = new Object();
    private boolean started;

    public static void whenReady(Ready callback) {
        WebServer current = server;
        if (current != null && current.port() > 0) {
            callback.onReady(current.port(), current.launchUrl());
            return;
        }
        pending = callback;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        createChannel();
        startForeground(NOTIFICATION_ID, notification());

        synchronized (lock) {
            if (!started) {
                started = true;
                try {
                    Store store = new Store(this);
                    Freecode freecode = new Freecode(this, store);
                    WebServer created = new WebServer(this, store, freecode);
                    created.start();
                    server = created;
                    Log.i(TAG, "server on " + created.launchUrl());
                    Ready callback = pending;
                    pending = null;
                    if (callback != null) callback.onReady(created.port(), created.launchUrl());
                } catch (Exception error) {
                    Log.e(TAG, "server failed to start", error);
                }
            } else if (server != null) {
                Ready callback = pending;
                pending = null;
                if (callback != null) callback.onReady(server.port(), server.launchUrl());
            }
        }
        return START_STICKY;
    }

    private void createChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager == null) return;
        NotificationChannel channel = new NotificationChannel(CHANNEL, "TekuCode server", NotificationManager.IMPORTANCE_MIN);
        channel.setDescription("Keeps the on-device server running while the app is open.");
        channel.setShowBadge(false);
        manager.createNotificationChannel(channel);
    }

    private Notification notification() {
        Intent open = new Intent(this, MainActivity.class);
        PendingIntent pendingIntent = PendingIntent.getActivity(
                this, 0, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        Notification.Builder builder = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? new Notification.Builder(this, CHANNEL)
                : new Notification.Builder(this);
        return builder
                .setContentTitle("TekuCode")
                .setContentText("The on-device server is running")
                .setSmallIcon(R.drawable.ic_stat)
                .setContentIntent(pendingIntent)
                .setOngoing(true)
                .setPriority(Notification.PRIORITY_MIN)
                .build();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public void onDestroy() {
        synchronized (lock) {
            if (server != null) {
                server.stop();
                server = null;
            }
            started = false;
        }
        super.onDestroy();
    }
}
