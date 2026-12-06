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
import android.os.Handler;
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
 * SEPARATE PROCESS (:bg — see the plugin's AndroidManifest.xml):
 * the service runs in its own process, apart from the app's main
 * (WebView) process. Swiping the app away from recents kills the main
 * process, not this one, so recording keeps going as long as mobile
 * data is on. The service is fully self-contained — params from
 * SharedPreferences, Firestore via FirestoreRest (plain HTTPS), live
 * GPS via LiveSocket (OkHttp WebSocket) — it never touches the WebView
 * or any main-process memory, so nothing in it breaks across the
 * process split.
 *   HONEST LIMIT: a user FORCE-STOP (App info → Force stop) cannot be
 * survived by any app, including Google Maps — Android blocks ALL
 * components until the user reopens the app. The separate process +
 * START_STICKY covers recents-swipe and OS kills, not force-stop.
 *
 * CROSS-PROCESS LIVENESS (why there is a heartbeat, not a static):
 * Java static fields do NOT cross processes. The plugin runs in the
 * main process, the service in :bg, so a static flag like the old
 * sRunning / sInstance would always read unset from the plugin and
 * isRunning() / getLiveStatus() would always report the service dead
 * — the JS self-heal and the Profile status line would then restart
 * (or mourn) a service that is actually alive. Instead the service
 * writes a HEARTBEAT into its own SharedPreferences file every 10 s
 * (timestamp + live-socket state + queued points + latest teammates),
 * and the plugin reads that file with a 30 s staleness threshold.
 * A dedicated prefs file (HEARTBEAT_PREFS) is used on purpose: only
 * the :bg process ever writes it, the main process only reads it, so
 * two processes can never clobber each other's writes to the same
 * file. SharedPreferences reloads from disk when the file changes
 * (startReloadIfChangedUnexpectedly on every read), so the main
 * process sees the :bg writes; the 30 s threshold also absorbs any
 * reload lag. ActivityManager.getRunningServices() was NOT used: it
 * is deprecated and unreliable under Doze / on OEM builds, while a
 * heartbeat proves the service is not just listed but actually
 * running and ticking.
 * The old static LiveEventSink is gone for the same reason — a sink
 * set by the plugin would live in the main process and the :bg service
 * could never see it. Nothing is lost: while the app is open the web
 * side owns its own room connection (public/live-socket.js) and gets
 * broadcasts directly; when the app is closed there is no JS to
 * forward events to.
 *
 * TWO LIVE PATHS, gated on configuration:
 *   - WS LIVE (wsUrl + teamIds configured): fixes go to EVERY team's
 *     Durable Object room over one LiveSocket per room (~1 Hz each,
 *     {"t":"loc",...} with the GPS timestamp preserved) — the own
 *     team plus every team I'm a member of, so a joined-team member
 *     sees my live position and I see theirs. Firestore is used ONLY
 *     for route history, uploaded in batches (see below).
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

    /** Cross-process heartbeat (see the class header). The service
     * writes into HEARTBEAT_PREFS every HEARTBEAT_INTERVAL_MS; the
     * plugin treats a heartbeat older than HEARTBEAT_STALE_MS as a
     * dead service. 10 s / 30 s gives 3x margin for Doze/scheduling
     * lag while still noticing a real death within half a minute. */
    public static final String HEARTBEAT_PREFS = "rider-team-bg-heartbeat";
    public static final String KEY_HEARTBEAT_MS = "heartbeatMs";
    public static final String KEY_HEARTBEAT_LIVE_CONNECTED = "liveConnected";
    public static final String KEY_HEARTBEAT_QUEUED_POINTS = "queuedPoints";
    public static final String KEY_HEARTBEAT_TEAMMATES_JSON = "teammatesJson";
    public static final long HEARTBEAT_INTERVAL_MS = 10_000;
    public static final long HEARTBEAT_STALE_MS = 30_000;

    private Handler heartbeatHandler;
    private final Runnable heartbeatTick = new Runnable() {
        @Override
        public void run() {
            writeHeartbeat();
            if (heartbeatHandler != null) {
                heartbeatHandler.postDelayed(this, HEARTBEAT_INTERVAL_MS);
            }
        }
    };

    /** Write the liveness heartbeat + live state for the plugin (main
     * process) to read. Runs on the service's main thread every 10 s;
     * apply() is async, so a 1 Hz fix rate never blocks on disk. */
    private void writeHeartbeat() {
        try {
            JSONArray mates = new JSONArray();
            java.util.Set<String> seenUids = new java.util.HashSet<>();
            boolean connected = false;
            // One socket per team room: connected when ANY room is up,
            // teammates are the union across rooms (deduped by uid —
            // the same rider can be in several of my teams' rooms).
            for (LiveSocket sock : liveSockets) {
                if (sock.isConnected()) connected = true;
                try {
                    for (JSONObject mate : sock.getLatestTeammates().values()) {
                        String uid = mate.optString("uid", "");
                        if (!uid.isEmpty() && seenUids.add(uid)) mates.put(mate);
                    }
                } catch (Exception ignored) {
                }
            }
            int queued;
            synchronized (routeQueueLock) {
                queued = routeQueue.size();
            }
            getSharedPreferences(HEARTBEAT_PREFS, MODE_PRIVATE).edit()
                    .putLong(KEY_HEARTBEAT_MS, System.currentTimeMillis())
                    .putBoolean(KEY_HEARTBEAT_LIVE_CONNECTED, connected)
                    .putInt(KEY_HEARTBEAT_QUEUED_POINTS, queued)
                    .putString(KEY_HEARTBEAT_TEAMMATES_JSON, mates.toString())
                    .apply();
        } catch (Exception e) {
            Log.w(TAG, "heartbeat write failed: " + e.getMessage());
        }
    }

    /** Clear the heartbeat so a clean stop reads dead immediately
     * instead of stale-but-fresh for up to HEARTBEAT_STALE_MS. An OS
     * kill skips onDestroy, so the staleness threshold is still the
     * backstop for that case. */
    private void clearHeartbeat() {
        try {
            getSharedPreferences(HEARTBEAT_PREFS, MODE_PRIVATE).edit().clear().apply();
        } catch (Exception ignored) {
        }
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
    /** One LiveSocket per team room (own team + joined teams). Empty
     * when the WS path is off — the Firestore live path runs instead. */
    private final List<LiveSocket> liveSockets = new ArrayList<>();
    private String uid;
    private String username;
    private int alertRadius = 500;
    private boolean explicitStop = false;

    /** WS live path active only when wsUrl + at least one teamId are configured (persisted by the plugin's start()). */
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
        executor = Executors.newSingleThreadExecutor();
        createNotificationChannel();
        // Heartbeat starts immediately: the plugin must see the service
        // alive from the moment it exists, not only after the first fix
        // (a stationary rider may produce no fixes for minutes).
        heartbeatHandler = new Handler(Looper.getMainLooper());
        heartbeatHandler.post(heartbeatTick);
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
        // Multi-room: teamIds is the comma-joined list written by the
        // plugin (own team first, then joined teams). A prefs file
        // written by an older APK has only the single teamId — read
        // that as a one-room list so a restart after upgrade still
        // joins the own-team room.
        List<String> teamIds = parseTeamIds(prefs.getString("teamIds", ""));
        if (teamIds.isEmpty()) teamIds = parseTeamIds(prefs.getString("teamId", ""));
        liveConfigured = wsUrl != null && !wsUrl.isEmpty() && !teamIds.isEmpty();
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
            for (String teamId : teamIds) {
                LiveSocket sock = new LiveSocket(wsUrl, teamId, () -> {
                    try {
                        return tokenRest.refreshIdToken();
                    } catch (Exception e) {
                        Log.w(TAG, "live socket token provider failed: " + e.getMessage());
                        return null;
                    }
                });
                sock.connect(prefs.getString("idToken", ""));
                liveSockets.add(sock);
            }
            Log.i(TAG, "live sockets enabled for " + teamIds.size() + " team room(s): " + teamIds);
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
        if (heartbeatHandler != null) {
            heartbeatHandler.removeCallbacks(heartbeatTick);
            heartbeatHandler = null;
        }
        // Clean stop: clear the heartbeat so the plugin reads dead at
        // once. (An OS kill skips onDestroy; the staleness threshold
        // is the backstop there.)
        clearHeartbeat();
        if (locationCallback != null && fused != null) {
            try {
                fused.removeLocationUpdates(locationCallback);
            } catch (SecurityException ignored) {
            }
            locationCallback = null;
        }
        closeLiveSockets();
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
        closeLiveSockets();
        if (liveConfigured) persistRouteQueue();
        try {
            stopForeground(true);
        } catch (Exception ignored) {
        }
    }

    /** Close every room socket (Delivery OFF / service stop). Idempotent. */
    private void closeLiveSockets() {
        for (LiveSocket sock : liveSockets) {
            try {
                sock.close();
            } catch (Exception ignored) {
            }
        }
        liveSockets.clear();
    }

    /** Split a comma-joined teamIds pref value (or a single legacy
     * teamId) into a deduped list, in the order given. */
    private static List<String> parseTeamIds(String joined) {
        List<String> out = new ArrayList<>();
        if (joined == null || joined.isEmpty()) return out;
        for (String part : joined.split(",")) {
            String t = part.trim();
            if (!t.isEmpty() && !out.contains(t)) out.add(t);
        }
        return out;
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
        if (liveConfigured && !liveSockets.isEmpty()) {
            handleLiveFix(lat, lng, accuracy, speed, bearing, ts);
        } else if (rest != null) {
            // No WS configured: original Firestore live path, untouched.
            executor.execute(() -> rest.sendLocationFix(uid, username, lat, lng, accuracy, speed, bearing, radius));
        }
    }

    /** WS mode: 1 Hz live send to EVERY room + enqueue for batched route history. Runs on the location callback thread — keep it light. */
    private void handleLiveFix(double lat, double lng, float accuracy, float speed, float bearing, long ts) {
        boolean sent = false;
        // Same fix to every room; each socket sends at most once per
        // second (its own reconnect/backoff is per-room, so one down
        // room never blocks the others).
        for (LiveSocket sock : liveSockets) {
            try {
                if (sock.sendLocation(lat, lng, speed, bearing, accuracy, ts)) sent = true;
            } catch (Exception e) {
                Log.w(TAG, "live send failed: " + e.getMessage());
            }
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
