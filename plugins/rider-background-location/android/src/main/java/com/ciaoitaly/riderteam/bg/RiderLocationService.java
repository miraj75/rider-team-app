package com.ciaoitaly.riderteam.bg;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.location.Location;
import android.os.Build;
import android.os.IBinder;
import android.os.Looper;
import android.util.Log;

import androidx.core.app.NotificationCompat;

import com.google.android.gms.location.FusedLocationProviderClient;
import com.google.android.gms.location.LocationCallback;
import com.google.android.gms.location.LocationRequest;
import com.google.android.gms.location.LocationResult;
import com.google.android.gms.location.LocationServices;
import com.google.android.gms.location.Priority;

import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Foreground service that keeps sharing the rider's location while the
 * app is in the background or the phone is locked.
 *
 * Battery: FusedLocationProvider, 60 s interval / 30 s fastest / 25 m
 * displacement, high accuracy — the same numbers as the web engine's
 * "moving" mode, and the service only runs while Delivery is ON.
 * It survives process death (START_STICKY, params in SharedPreferences)
 * and phone reboot (BootReceiver).
 *
 * Every fix is sent by FirestoreRest on a single background thread:
 * locations/{uid} PATCH, day-track append, and proximity alerts to
 * teammates. On explicit stop, a best-effort final PATCH sets
 * deliveryOn=false so teammates stop seeing a stale marker.
 */
public class RiderLocationService extends Service {

    public static final String ACTION_START = "com.ciaoitaly.riderteam.bg.START";
    public static final String ACTION_STOP = "com.ciaoitaly.riderteam.bg.STOP";

    private static final String TAG = "RiderBgLoc";
    private static final int NOTIF_ID = 1001;
    private static final String CHANNEL_ID = "rider-team-location";

    /** True while the service object exists in this process. */
    static volatile boolean sRunning = false;

    private FusedLocationProviderClient fused;
    private LocationCallback locationCallback;
    private ExecutorService executor;
    private FirestoreRest rest;
    private String uid;
    private String username;
    private int alertRadius = 500;
    private boolean explicitStop = false;

    @Override
    public void onCreate() {
        super.onCreate();
        sRunning = true;
        executor = Executors.newSingleThreadExecutor();
        createNotificationChannel();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            explicitStop = true;
            stopTracking();
            stopSelf();
            return START_NOT_STICKY;
        }
        SharedPreferences prefs = getSharedPreferences(RiderBackgroundLocationPlugin.PREFS, MODE_PRIVATE);
        if (!prefs.getBoolean(RiderBackgroundLocationPlugin.KEY_RUNNING, false)) {
            stopSelf();
            return START_NOT_STICKY;
        }
        uid = prefs.getString("uid", null);
        username = prefs.getString("username", null);
        alertRadius = prefs.getInt("alertRadius", 500);
        rest = new FirestoreRest(
                prefs.getString("apiKey", ""),
                prefs.getString("idToken", ""),
                prefs.getString("refreshToken", ""),
                prefs);
        Notification notif = buildNotification();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION);
        } else {
            startForeground(NOTIF_ID, notif);
        }
        startLocationUpdates();
        Log.i(TAG, "foreground location service started for " + username);
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        sRunning = false;
        if (locationCallback != null && fused != null) {
            try {
                fused.removeLocationUpdates(locationCallback);
            } catch (SecurityException ignored) {
            }
            locationCallback = null;
        }
        // Best effort: tell teammates we stopped sharing. Only on an
        // explicit stop — if the system killed us, START_STICKY restarts
        // us and the next fix flips deliveryOn back to true anyway.
        if (explicitStop && rest != null && uid != null) {
            final FirestoreRest r = rest;
            final String u = uid;
            executor.execute(() -> r.sendDeliveryOff(u));
        }
        if (executor != null) executor.shutdown();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private void startLocationUpdates() {
        if (locationCallback != null) return; // already running
        if (fused == null) fused = LocationServices.getFusedLocationProviderClient(this);
        LocationRequest request = new LocationRequest.Builder(Priority.PRIORITY_HIGH_ACCURACY, 60_000)
                .setMinUpdateIntervalMillis(30_000)
                .setMinUpdateDistanceMeters(25f)
                .build();
        locationCallback = new LocationCallback() {
            @Override
            public void onLocationResult(LocationResult result) {
                Location loc = result.getLastLocation();
                if (loc != null) onFix(loc);
            }
        };
        try {
            fused.requestLocationUpdates(request, locationCallback, Looper.getMainLooper());
        } catch (SecurityException e) {
            Log.w(TAG, "location permission lost while running, stopping");
            stopSelf();
        }
    }

    private void stopTracking() {
        if (locationCallback != null && fused != null) {
            try {
                fused.removeLocationUpdates(locationCallback);
            } catch (SecurityException ignored) {
            }
            locationCallback = null;
        }
        try {
            stopForeground(true);
        } catch (Exception ignored) {
        }
    }

    private void onFix(Location loc) {
        if (rest == null || uid == null || username == null) return;
        final double lat = loc.getLatitude();
        final double lng = loc.getLongitude();
        final float accuracy = loc.hasAccuracy() ? loc.getAccuracy() : -1f;
        final float speed = loc.hasSpeed() ? loc.getSpeed() : -1f;
        final int radius = alertRadius;
        executor.execute(() -> rest.sendLocationFix(uid, username, lat, lng, accuracy, speed, radius));
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;
        NotificationChannel ch = new NotificationChannel(
                CHANNEL_ID, "Rider Team লোকেশন", NotificationManager.IMPORTANCE_LOW);
        ch.setDescription("ডেলিভারি চালু থাকলে আপনার অবস্থান টিমের সাথে শেয়ার হচ্ছে।");
        nm.createNotificationChannel(ch);
    }

    private Notification buildNotification() {
        Intent openApp = getPackageManager().getLaunchIntentForPackage(getPackageName());
        PendingIntent openPending = openApp != null
                ? PendingIntent.getActivity(this, 0, openApp,
                        PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE)
                : null;
        Intent stopIntent = new Intent(this, RiderLocationService.class);
        stopIntent.setAction(ACTION_STOP);
        PendingIntent stopPending = PendingIntent.getService(this, 1, stopIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        NotificationCompat.Builder b = new NotificationCompat.Builder(this, CHANNEL_ID)
                .setContentTitle("Rider Team — লোকেশন শেয়ার চালু আছে")
                .setContentText("ডেলিভারি চালু — টিম আপনার অবস্থান দেখতে পাচ্ছে।")
                .setSmallIcon(android.R.drawable.ic_menu_mylocation)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .addAction(android.R.drawable.ic_menu_close_clear_cancel, "বন্ধ করুন", stopPending);
        if (openPending != null) b.setContentIntent(openPending);
        return b.build();
    }
}
