package com.ciaoitaly.riderteam.bg;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.location.Location;
import android.os.Build;
import android.os.IBinder;
import android.os.Looper;
import android.util.Log;

import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;

import com.google.android.gms.location.FusedLocationProviderClient;
import com.google.android.gms.location.LocationCallback;
import com.google.android.gms.location.LocationRequest;
import com.google.android.gms.location.LocationResult;
import com.google.android.gms.location.LocationServices;
import com.google.android.gms.location.Priority;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Foreground service that keeps sharing the rider's location while the
 * app is in the background or the phone is locked.
 *
 * Sampling: FusedLocationProvider, 1 s interval / 1 s fastest / 5 m
 * displacement, high accuracy — dense enough that a ridden route draws
 * winding along the streets. (History: 60 s / 25 m recorded ~12 fixes
 * for a 12-minute ride; 20 s / 15 m in v5; 1 s / 5 m now that the live
 * channel is a WebSocket instead of one Firestore write per fix.)
 * The service only runs while Delivery is ON. It survives process death
 * (START_STICKY, params in SharedPreferences) and phone reboot
 * (BootReceiver).
 *
 * TWO LIVE PATHS, gated on configuration:
 *   - WS LIVE (wsUrl + teamId configured): fixes go to the team's
 *     Durable Object room over the LiveSocket WebSocket at ~1 Hz
 *     ({"t":"loc",...} with the GPS timestamp preserved). Firestore is
 *     used ONLY for route history, uploaded in batches (see below).
 *     Teammate proximity alerts are NOT computed here in this mode —
 *     the JS side receives the same broadcasts via liveLocation events
 *     and owns proximity while the app is open.
 *   - FIRESTORE LIVE (no wsUrl configured — e.g. before the Worker
 *     exists): the original behaviour, untouched — every fix is sent
 *     by FirestoreRest on a single background thread: locations/{uid}
 *     PATCH, day-track append, and proximity alerts to teammates.
 *
 * GPS NOISE FILTERING (both paths): a fix is dropped when its accuracy
 * is worse than ~50 m (or unknown), and when the implied speed from the
 * previous accepted fix exceeds 200 km/h (an impossible jump — a GPS
 * glitch, not a ride). GPS timestamps are preserved (Location.getTime())
 * all the way to the wire / the stored track point.
 *
 * ROUTE HISTORY (WS mode): every accepted fix is appended to a local
 * queue (in-memory + a SharedPreferences JSON backup, capped at 2000
 * points) and flushed to Firestore in batches — every 50 points or
 * every 45 s — via FirestoreRest.uploadTrackBatch, preserving order
 * and the winding path (never a straight chord). A failed flush keeps
 * the points queued; the backup survives a service kill and is
 * re-flushed on the next start.
 */
public class RiderLocationService extends Service {

    public static final String ACTION_START = "com.ciaoitaly.riderteam.bg.START";
    public static final String ACTION_STOP = "com.ciaoitaly.riderteam.bg.STOP";

    private static final String TAG = "RiderBgLoc";
    private static final int NOTIF_ID = 1001;
    private static final String CHANNEL_ID = "rider-team-location";

    /** Proximity alerts: a DEDICATED channel (IMPORTANCE_DEFAULT, sound
     * on) — the foreground service's own persistent notification stays
     * IMPORTANCE_LOW and silent, so it never makes noise. The id is the
     * SAME per-teammate id the web engine uses (proximityNotifId, from
     * the uid hash), so the two engines can never stack two
     * notifications or two sounds for the same teammate. */
    private static final String PROXIMITY_CHANNEL_ID = "rider_proximity";

    /** True while the service object exists in this process. */
    static volatile boolean sRunning = false;

    /** The live service instance, for plugin calls that arrive while the service runs
     * (refreshLiveToken / getLiveStatus). Set in onCreate, cleared in onDestroy. */
    private static volatile RiderLocationService sInstance;

    /** JS-side sink for live events (liveLocation / liveState / ...), set by the plugin
     * while the WebView bridge is alive. Best-effort only: null when the app is closed. */
    public interface LiveEventSink {
        void onLiveEvent(String event, JSONObject data);
    }

    private static volatile LiveEventSink sLiveEventSink;

    public static void setLiveEventSink(LiveEventSink sink) {
        sLiveEventSink = sink;
    }

    /** Push a fresh ID token into a running live socket (from JS while the app is open).
     * Also persists it so a restarted service picks it up. No-op when the service is not running. */
    public static void refreshLiveToken(String freshToken) {
        RiderLocationService svc = sInstance;
        if (svc == null || freshToken == null || freshToken.isEmpty()) return;
        SharedPreferences prefs = svc.getSharedPreferences(
                RiderBackgroundLocationPlugin.PREFS, MODE_PRIVATE);
        prefs.edit().putString("idToken", freshToken).apply();
        if (svc.liveSocket != null) svc.liveSocket.updateToken(freshToken);
    }

    /** Static snapshot for the plugin's getLiveStatus(). Safe to call when the service is dead. */
    public static boolean isLiveConfigured() {
        RiderLocationService svc = sInstance;
        return svc != null && svc.liveConfigured;
    }

    public static boolean isLiveConnected() {
        RiderLocationService svc = sInstance;
        return svc != null && svc.liveSocket != null && svc.liveSocket.isConnected();
    }

    public static int getQueuedPointCount() {
        RiderLocationService svc = sInstance;
        if (svc == null) return 0;
        synchronized (svc.routeQueueLock) {
            return svc.routeQueue.size();
        }
    }

    public static List<JSONObject> getLatestTeammates() {
        RiderLocationService svc = sInstance;
        if (svc == null || svc.liveSocket == null) return new ArrayList<>();
        return new ArrayList<>(svc.liveSocket.getLatestTeammates().values());
    }

    // ---- sampling / filtering constants ----
    private static final long LOCATION_INTERVAL_MS = 1_000;
    private static final long LOCATION_FASTEST_MS = 1_000;
    private static final float LOCATION_MIN_DISTANCE_M = 5f;
    /** Drop fixes with accuracy worse than this (metres). */
    private static final float MAX_ACCURACY_M = 50f;
    /** Drop implied speeds above this (m/s) — 200 km/h between consecutive fixes is a GPS glitch. */
    private static final double MAX_PLAUSIBLE_SPEED_MPS = 200_000.0 / 3600.0;

    // ---- route-history batching (WS mode) ----
    private static final int ROUTE_FLUSH_MIN_POINTS = 50;
    private static final long ROUTE_FLUSH_MAX_AGE_MS = 45_000;
    private static final int ROUTE_QUEUE_MAX_POINTS = 2000;
    private static final String KEY_ROUTE_QUEUE = "routeQueueJson";

    private FusedLocationProviderClient fused;
    private LocationCallback locationCallback;
    private ExecutorService executor;
    private FirestoreRest rest;
    private LiveSocket liveSocket;
    private String uid;
    private String username;
    private int alertRadius = 500;
    private boolean explicitStop = false;

    /** WS live path active only when both are configured (persisted by the plugin's start()). */
    private boolean liveConfigured = false;

    // Last ACCEPTED fix, for the impossible-jump filter.
    private Double lastLat;
    private Double lastLng;
    private long lastTs;

    // Route-history queue (WS mode): guarded by routeQueueLock.
    private final Object routeQueueLock = new Object();
    private final List<FirestoreRest.TrackPoint> routeQueue = new ArrayList<>();
    private long lastFlushAt = 0;
    private boolean flushInFlight = false;

    @Override
    public void onCreate() {
        super.onCreate();
        sRunning = true;
        sInstance = this;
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
        String wsUrl = prefs.getString("wsUrl", "");
        String teamId = prefs.getString("teamId", "");
        liveConfigured = wsUrl != null && !wsUrl.isEmpty() && teamId != null && !teamId.isEmpty();
        rest = new FirestoreRest(
                prefs.getString("apiKey", ""),
                prefs.getString("idToken", ""),
                prefs.getString("refreshToken", ""),
                prefs);
        rest.setProximityListener((teammateUid, text) -> postProximityNotification(teammateUid, text));
        if (liveConfigured) {
            restoreRouteQueue(prefs);
            lastFlushAt = System.currentTimeMillis();
            final FirestoreRest tokenRest = rest;
            liveSocket = new LiveSocket(wsUrl, teamId, () -> {
                try {
                    return tokenRest.refreshIdToken();
                } catch (Exception e) {
                    Log.w(TAG, "live socket token provider failed: " + e.getMessage());
                    return null;
                }
            });
            liveSocket.setEventSink((event, data) -> {
                LiveEventSink sink = sLiveEventSink;
                if (sink == null) return;
                try {
                    sink.onLiveEvent(event, data);
                } catch (Exception e) {
                    Log.w(TAG, "live event sink failed: " + e.getMessage());
                }
            });
            liveSocket.connect(prefs.getString("idToken", ""));
            Log.i(TAG, "live socket enabled for team " + teamId);
            // Re-flush any route points that were queued before a kill/restart.
            flushRouteQueueAsync();
        }
        Notification notif = buildNotification();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION);
        } else {
            startForeground(NOTIF_ID, notif);
        }
        startLocationUpdates();
        Log.i(TAG, "foreground location service started for " + username
                + (liveConfigured ? " (live: websocket)" : " (live: firestore)"));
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
        if (liveSocket != null) {
            try {
                liveSocket.close();
            } catch (Exception ignored) {
            }
            liveSocket = null;
        }
        // Best effort: tell teammates we stopped sharing. Only on an
        // explicit stop — if the system killed us, START_STICKY restarts
        // us and the next fix flips deliveryOn back to true anyway.
        // (In WS mode the socket close is the live signal to the room;
        // the Firestore write below only clears the stale locations doc.)
        if (explicitStop && rest != null && uid != null) {
            final FirestoreRest r = rest;
            final String u = uid;
            executor.execute(() -> r.sendDeliveryOff(u));
        }
        // Best effort: flush queued route points before the executor
        // dies. Points that do not make it stay in the SharedPreferences
        // backup and are re-flushed on the next start.
        if (liveConfigured) {
            persistRouteQueue();
            if (executor != null) executor.execute(this::flushRouteQueueNow);
        }
        if (executor != null) executor.shutdown();
        if (sInstance == this) sInstance = null;
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private void startLocationUpdates() {
        if (locationCallback != null) return; // already running
        if (fused == null) fused = LocationServices.getFusedLocationProviderClient(this);
        LocationRequest request = new LocationRequest.Builder(Priority.PRIORITY_HIGH_ACCURACY, LOCATION_INTERVAL_MS)
                .setMinUpdateIntervalMillis(LOCATION_FASTEST_MS)
                .setMinUpdateDistanceMeters(LOCATION_MIN_DISTANCE_M)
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
        if (liveSocket != null) {
            try {
                liveSocket.close();
            } catch (Exception ignored) {
            }
            liveSocket = null;
        }
        if (liveConfigured) persistRouteQueue();
        try {
            stopForeground(true);
        } catch (Exception ignored) {
        }
    }

    private void onFix(Location loc) {
        if (uid == null || username == null) return;
        // --- GPS noise filter: drop fixes with bad or unknown accuracy. ---
        if (!loc.hasAccuracy() || loc.getAccuracy() > MAX_ACCURACY_M) return;
        final double lat = loc.getLatitude();
        final double lng = loc.getLongitude();
        final long ts = loc.getTime(); // GPS timestamp, preserved end to end
        // --- Impossible-jump filter: >200 km/h from the last accepted fix is a glitch. ---
        if (lastLat != null && lastLng != null) {
            long dtMs = ts - lastTs;
            if (dtMs <= 0) return; // duplicate / out-of-order timestamp
            float[] dist = new float[1];
            Location.distanceBetween(lastLat, lastLng, lat, lng, dist);
            double impliedMps = dist[0] / (dtMs / 1000.0);
            if (impliedMps > MAX_PLAUSIBLE_SPEED_MPS) {
                Log.w(TAG, "dropping impossible jump: " + dist[0] + " m in " + dtMs + " ms");
                return;
            }
        }
        lastLat = lat;
        lastLng = lng;
        lastTs = ts;
        final float accuracy = loc.getAccuracy();
        final float speed = loc.hasSpeed() ? loc.getSpeed() : -1f;
        final float bearing = loc.hasBearing() ? loc.getBearing() : -1f;
        final int radius = alertRadius;
        if (liveConfigured && liveSocket != null) {
            handleLiveFix(lat, lng, accuracy, speed, bearing, ts);
        } else if (rest != null) {
            // No WS configured: original Firestore live path, untouched.
            executor.execute(() -> rest.sendLocationFix(uid, username, lat, lng, accuracy, speed, bearing, radius));
        }
    }

    /** WS mode: 1 Hz live send + enqueue for batched route history. Runs on the location callback thread — keep it light. */
    private void handleLiveFix(double lat, double lng, float accuracy, float speed, float bearing, long ts) {
        boolean sent = false;
        try {
            sent = liveSocket.sendLocation(lat, lng, speed, bearing, accuracy, ts);
        } catch (Exception e) {
            Log.w(TAG, "live send failed: " + e.getMessage());
        }
        if (!sent) {
            // Not an error worth logging every second: the socket may be
            // reconnecting, and the next fix follows in ~1 s. The point
            // still enters the route queue below, so the track loses nothing.
        }
        synchronized (routeQueueLock) {
            routeQueue.add(new FirestoreRest.TrackPoint(lat, lng, speed, ts));
            while (routeQueue.size() > ROUTE_QUEUE_MAX_POINTS) {
                routeQueue.remove(0); // oldest first; the backup is re-persisted below
            }
        }
        persistRouteQueue();
        long now = System.currentTimeMillis();
        synchronized (routeQueueLock) {
            if (routeQueue.size() >= ROUTE_FLUSH_MIN_POINTS || now - lastFlushAt >= ROUTE_FLUSH_MAX_AGE_MS) {
                flushRouteQueueAsync();
            }
        }
    }

    /** Schedule a batch flush on the service executor (at most one in flight). */
    private void flushRouteQueueAsync() {
        synchronized (routeQueueLock) {
            if (flushInFlight || executor == null || executor.isShutdown()) return;
            flushInFlight = true;
        }
        executor.execute(() -> {
            try {
                flushRouteQueueNow();
            } finally {
                synchronized (routeQueueLock) {
                    flushInFlight = false;
                }
            }
        });
    }

    /** Upload the queued points as one batch; on failure they stay queued for the next attempt. Runs on the executor thread. */
    private void flushRouteQueueNow() {
        List<FirestoreRest.TrackPoint> batch;
        synchronized (routeQueueLock) {
            if (routeQueue.isEmpty()) return;
            batch = new ArrayList<>(routeQueue);
        }
        if (rest == null || uid == null || username == null) return;
        boolean ok = false;
        try {
            List<String> shared = new ArrayList<>(rest.getSharedWith(uid));
            ok = rest.uploadTrackBatch(uid, username, batch, shared);
        } catch (Exception e) {
            Log.w(TAG, "route batch flush failed: " + e.getMessage());
            ok = false;
        }
        if (ok) {
            synchronized (routeQueueLock) {
                routeQueue.subList(0, Math.min(batch.size(), routeQueue.size())).clear();
                lastFlushAt = System.currentTimeMillis();
            }
            persistRouteQueue();
            Log.i(TAG, "route batch flushed: " + batch.size() + " points");
        } else {
            persistRouteQueue(); // keep the backup current for the next start
        }
    }

    /* ================= route queue persistence ================= */

    private void persistRouteQueue() {
        List<FirestoreRest.TrackPoint> copy;
        synchronized (routeQueueLock) {
            if (routeQueue.isEmpty()) {
                getSharedPreferences(RiderBackgroundLocationPlugin.PREFS, MODE_PRIVATE)
                        .edit().remove(KEY_ROUTE_QUEUE).apply();
                return;
            }
            copy = new ArrayList<>(routeQueue);
        }
        try {
            JSONArray arr = new JSONArray();
            for (FirestoreRest.TrackPoint p : copy) {
                JSONObject o = new JSONObject();
                o.put("lat", p.lat);
                o.put("lng", p.lng);
                o.put("spd", p.speed);
                o.put("ts", p.ts);
                arr.put(o);
            }
            getSharedPreferences(RiderBackgroundLocationPlugin.PREFS, MODE_PRIVATE)
                    .edit().putString(KEY_ROUTE_QUEUE, arr.toString()).apply();
        } catch (Exception e) {
            Log.w(TAG, "route queue persist failed: " + e.getMessage());
        }
    }

    private void restoreRouteQueue(SharedPreferences prefs) {
        String json = prefs.getString(KEY_ROUTE_QUEUE, null);
        if (json == null || json.isEmpty()) return;
        try {
            JSONArray arr = new JSONArray(json);
            synchronized (routeQueueLock) {
                routeQueue.clear();
                for (int i = 0; i < arr.length() && routeQueue.size() < ROUTE_QUEUE_MAX_POINTS; i++) {
                    JSONObject o = arr.optJSONObject(i);
                    if (o == null) continue;
                    routeQueue.add(new FirestoreRest.TrackPoint(
                            o.optDouble("lat"), o.optDouble("lng"),
                            o.optDouble("spd", -1), o.optLong("ts")));
                }
            }
            Log.i(TAG, "restored " + routeQueue.size() + " queued route points");
        } catch (Exception e) {
            Log.w(TAG, "route queue restore failed, dropping backup: " + e.getMessage());
            prefs.edit().remove(KEY_ROUTE_QUEUE).apply();
        }
    }

    /** System notification for a proximity alert (background/locked).
     * Same id per teammate as the web engine (uid hash), onlyAlertOnce
     * so an update never re-sounds, auto-cancel on tap, opens the app.
     * Android 13+ needs POST_NOTIFICATIONS — if it was denied we simply
     * stay silent (the bell list still has the alert). */
    private void postProximityNotification(String teammateUid, String text) {
        try {
            if (Build.VERSION.SDK_INT >= 33
                    && ContextCompat.checkSelfPermission(this, android.Manifest.permission.POST_NOTIFICATIONS)
                            != PackageManager.PERMISSION_GRANTED) {
                return;
            }
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return;
            int id = 3000 + ((teammateUid.hashCode() & 0x7fffffff) % 100000);
            Intent openApp = getPackageManager().getLaunchIntentForPackage(getPackageName());
            PendingIntent openPending = openApp != null
                    ? PendingIntent.getActivity(this, 0, openApp,
                            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE)
                    : null;
            NotificationCompat.Builder b = new NotificationCompat.Builder(this, PROXIMITY_CHANNEL_ID)
                    .setContentTitle("Rider Team")
                    .setContentText(text)
                    .setStyle(new NotificationCompat.BigTextStyle().bigText(text))
                    .setSmallIcon(android.R.drawable.ic_menu_mylocation)
                    .setAutoCancel(true)
                    .setOnlyAlertOnce(true);
            if (openPending != null) b.setContentIntent(openPending);
            nm.notify(id, b.build());
        } catch (SecurityException e) {
            Log.w(TAG, "cannot post proximity notification (permission): " + e.getMessage());
        } catch (Exception e) {
            Log.w(TAG, "proximity notification failed: " + e.getMessage());
        }
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;
        NotificationChannel ch = new NotificationChannel(
                CHANNEL_ID, "Rider Team লোকেশন", NotificationManager.IMPORTANCE_LOW);
        ch.setDescription("ডেলিভারি চালু থাকলে আপনার অবস্থান টিমের সাথে শেয়ার হচ্ছে।");
        nm.createNotificationChannel(ch);
        // Proximity alerts: default importance (sound on). Created here
        // so the sound behaviour is ours even if the web plugin's
        // default channel would be silent.
        NotificationChannel px = new NotificationChannel(
                PROXIMITY_CHANNEL_ID, "Rider Team কাছাকাছি সতর্কতা", NotificationManager.IMPORTANCE_DEFAULT);
        px.setDescription("টিমের কেউ কাছে এলে সতর্কতা।");
        nm.createNotificationChannel(px);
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
