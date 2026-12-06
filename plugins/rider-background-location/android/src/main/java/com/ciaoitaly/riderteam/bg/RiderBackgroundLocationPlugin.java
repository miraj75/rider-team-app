package com.ciaoitaly.riderteam.bg;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.PowerManager;
import android.provider.Settings;

import androidx.core.content.ContextCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

/**
 * Capacitor bridge for the Rider Team background location service.
 *
 * Methods (called from public/app.js via window.Capacitor):
 *   start({uid, username, idToken, refreshToken, apiKey, alertRadius, wsUrl, teamId})
 *   stop() / isRunning() / getLiveStatus() / refreshLiveToken({idToken})
 *   requestFineLocation() / requestBackgroundLocation()
 *   openBatteryOptimizationSettings() / openAppSettings()
 *
 * Live events (JS: plugin.addListener('liveLocation' | 'liveState' | 'liveJoin' |
 * 'liveLeave' | 'liveError', cb)) forward the Durable Object room broadcasts
 * while the app is open. No listener is required: the service keeps the latest
 * teammate positions in memory and getLiveStatus() reports them.
 *
 * The service itself (RiderLocationService) does the work; this class
 * only validates + persists the start parameters, asks for runtime
 * permissions, and opens the two Settings screens Android requires:
 * location "Allow all the time" (Android 11+ shows no dialog for
 * background location — the user must pick it in Settings) and the
 * "ignore battery optimisations" prompt (otherwise Android may kill
 * the service while the phone is idle).
 *
 * wsUrl/teamId are OPTIONAL: when both are given, the service sends live
 * fixes over the WebSocket to the team's Durable Object room and uses
 * Firestore only for batched route history. When either is missing, the
 * service keeps the original Firestore live path (locations PATCH +
 * track append + proximity alerts) so the app works before the Worker
 * exists. wsUrl is the Worker base (e.g. wss://&lt;worker-domain&gt;) — the
 * service appends /room/&lt;teamId&gt;?token=... itself; a full room URL is
 * also accepted as-is.
 */
@CapacitorPlugin(
        name = "RiderBackgroundLocation",
        permissions = {
                @Permission(
                        strings = {
                                Manifest.permission.ACCESS_FINE_LOCATION,
                                Manifest.permission.ACCESS_COARSE_LOCATION
                        },
                        alias = "fine"),
                @Permission(
                        strings = { Manifest.permission.ACCESS_BACKGROUND_LOCATION },
                        alias = "background")
        }
)
public class RiderBackgroundLocationPlugin extends Plugin {

    static final String PREFS = "rider-team-bg";
    static final String KEY_RUNNING = "running";

    private SharedPreferences prefs() {
        return getContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    @PluginMethod
    public void start(PluginCall call) {
        String uid = call.getString("uid");
        String username = call.getString("username");
        String idToken = call.getString("idToken");
        String refreshToken = call.getString("refreshToken");
        String apiKey = call.getString("apiKey");
        Integer alertRadius = call.getInt("alertRadius", 500);
        // Optional live-socket config: both or neither.
        String wsUrl = call.getString("wsUrl", "");
        String teamId = call.getString("teamId", "");
        if (wsUrl == null) wsUrl = "";
        if (teamId == null) teamId = "";
        if (uid == null || username == null || idToken == null || refreshToken == null || apiKey == null) {
            call.reject("start: uid, username, idToken, refreshToken and apiKey are required");
            return;
        }
        if ((wsUrl.isEmpty()) != (teamId.isEmpty())) {
            call.reject("start: wsUrl and teamId must be given together (or neither, for the Firestore live path)");
            return;
        }
        prefs().edit()
                .putBoolean(KEY_RUNNING, true)
                .putString("uid", uid)
                .putString("username", username)
                .putString("idToken", idToken)
                .putString("refreshToken", refreshToken)
                .putString("apiKey", apiKey)
                .putString("wsUrl", wsUrl)
                .putString("teamId", teamId)
                .putInt("alertRadius", alertRadius != null ? alertRadius : 500)
                .apply();
        // Forward room broadcasts to JS listeners while the bridge is alive.
        // The service guards the sink itself (null-safe, exception-safe);
        // when the app is closed the sink simply has no listeners.
        RiderLocationService.setLiveEventSink((event, data) -> {
            try {
                if (getBridge() == null) return;
                notifyListeners(event, JSObject.fromJSONObject(data));
            } catch (Exception ignored) {
            }
        });
        Intent intent = new Intent(getContext(), RiderLocationService.class);
        intent.setAction(RiderLocationService.ACTION_START);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            getContext().startForegroundService(intent);
        } else {
            getContext().startService(intent);
        }
        JSObject ret = new JSObject();
        ret.put("started", true);
        ret.put("live", !wsUrl.isEmpty());
        call.resolve(ret);
    }

    @PluginMethod
    public void stop(PluginCall call) {
        RiderLocationService.setLiveEventSink(null);
        prefs().edit().putBoolean(KEY_RUNNING, false).apply();
        getContext().stopService(new Intent(getContext(), RiderLocationService.class));
        JSObject ret = new JSObject();
        ret.put("stopped", true);
        call.resolve(ret);
    }

    /** Push a fresh Firebase ID token into the running live socket (JS side, while the app is open).
     * The socket normally refreshes itself via the Secure Token API, so this is a proactive top-up,
     * not a requirement. Persists the token either way. */
    @PluginMethod
    public void refreshLiveToken(PluginCall call) {
        String idToken = call.getString("idToken");
        if (idToken == null || idToken.isEmpty()) {
            call.reject("refreshLiveToken: idToken is required");
            return;
        }
        RiderLocationService.refreshLiveToken(idToken);
        JSObject ret = new JSObject();
        ret.put("updated", true);
        call.resolve(ret);
    }

    /** Live-socket status: whether the service runs, whether the WS path is configured/connected,
     * how many route points are queued for the batched Firestore upload, and the latest known
     * teammate positions (from room broadcasts). Works even with no JS listener attached. */
    @PluginMethod
    public void getLiveStatus(PluginCall call) {
        boolean persisted = prefs().getBoolean(KEY_RUNNING, false);
        String wsUrl = prefs().getString("wsUrl", "");
        JSObject ret = new JSObject();
        ret.put("running", RiderLocationService.sRunning);
        ret.put("persisted", persisted);
        ret.put("liveConfigured", RiderLocationService.isLiveConfigured()
                || (wsUrl != null && !wsUrl.isEmpty()));
        ret.put("liveConnected", RiderLocationService.isLiveConnected());
        ret.put("queuedPoints", RiderLocationService.getQueuedPointCount());
        com.getcapacitor.JSArray teammates = new com.getcapacitor.JSArray();
        try {
            for (org.json.JSONObject mate : RiderLocationService.getLatestTeammates()) {
                teammates.put(JSObject.fromJSONObject(mate));
            }
        } catch (Exception ignored) {
        }
        ret.put("teammates", teammates);
        call.resolve(ret);
    }

    @PluginMethod
    public void isRunning(PluginCall call) {
        // "running" is the service object alive RIGHT NOW. A merely
        // persisted start (KEY_RUNNING) must NOT count: the OS may have
        // killed the service since, and the JS self-heal restarts it
        // when Delivery is ON but the service is dead. "persisted"
        // stays available so the app can tell "started once, now dead"
        // from "never started".
        boolean persisted = prefs().getBoolean(KEY_RUNNING, false);
        JSObject ret = new JSObject();
        ret.put("running", RiderLocationService.sRunning);
        ret.put("persisted", persisted);
        call.resolve(ret);
    }

    @PluginMethod
    public void requestFineLocation(PluginCall call) {
        if (hasFineLocation()) {
            JSObject ret = new JSObject();
            ret.put("granted", true);
            call.resolve(ret);
            return;
        }
        requestPermissionForAlias("fine", call, "fineLocationCallback");
    }

    @PermissionCallback
    private void fineLocationCallback(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("granted", hasFineLocation());
        call.resolve(ret);
    }

    @PluginMethod
    public void requestBackgroundLocation(PluginCall call) {
        // Below Android 10 there is no separate background-location
        // permission: fine location covers the background too.
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            JSObject ret = new JSObject();
            ret.put("granted", hasFineLocation());
            call.resolve(ret);
            return;
        }
        if (hasBackgroundLocation()) {
            JSObject ret = new JSObject();
            ret.put("granted", true);
            call.resolve(ret);
            return;
        }
        requestPermissionForAlias("background", call, "backgroundLocationCallback");
    }

    @PermissionCallback
    private void backgroundLocationCallback(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("granted", hasBackgroundLocation());
        call.resolve(ret);
    }

    @PluginMethod
    public void openBatteryOptimizationSettings(PluginCall call) {
        try {
            PowerManager pm = (PowerManager) getContext().getSystemService(Context.POWER_SERVICE);
            String pkg = getContext().getPackageName();
            if (pm != null && pm.isIgnoringBatteryOptimizations(pkg)) {
                call.resolve();
                return;
            }
            Intent intent = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
            intent.setData(Uri.parse("package:" + pkg));
            startActivitySafe(intent);
            call.resolve();
        } catch (Exception e) {
            // Some OEM builds block the direct prompt — fall back to the
            // battery-optimisation list screen.
            try {
                Intent intent = new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS);
                startActivitySafe(intent);
                call.resolve();
            } catch (Exception e2) {
                call.reject("cannot open battery settings");
            }
        }
    }

    @PluginMethod
    public void openAppSettings(PluginCall call) {
        Intent intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
        intent.setData(Uri.parse("package:" + getContext().getPackageName()));
        startActivitySafe(intent);
        call.resolve();
    }

    private boolean hasFineLocation() {
        return ContextCompat.checkSelfPermission(getContext(), Manifest.permission.ACCESS_FINE_LOCATION)
                == PackageManager.PERMISSION_GRANTED;
    }

    private boolean hasBackgroundLocation() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return hasFineLocation();
        return ContextCompat.checkSelfPermission(getContext(), Manifest.permission.ACCESS_BACKGROUND_LOCATION)
                == PackageManager.PERMISSION_GRANTED;
    }

    private void startActivitySafe(Intent intent) {
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        if (getActivity() != null) {
            getActivity().startActivity(intent);
        } else {
            getContext().startActivity(intent);
        }
    }
}
