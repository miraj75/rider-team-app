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

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;

/**
 * Capacitor bridge for the Rider Team background location service.
 *
 * Methods (called from public/app.js via window.Capacitor):
 *   start({uid, username, idToken, refreshToken, apiKey, alertRadius, wsUrl, teamId, teamIds})
 *   stop() / isRunning() / getLiveStatus() / refreshLiveToken({idToken})
 *   requestFineLocation() / requestBackgroundLocation()
 *   openBatteryOptimizationSettings() / openAppSettings()
 *
 * There is no live-event listener on this plugin: the service runs in
 * the :bg process and cannot forward room broadcasts to JS (statics do
 * not cross processes). While the app is open the web side owns its own
 * room connection (public/live-socket.js); getLiveStatus() still reports
 * the latest teammate positions the service saw, via its heartbeat.
 *
 * The service itself (RiderLocationService) does the work; this class
 * only validates + persists the start parameters, asks for runtime
 * permissions, and opens the two Settings screens Android requires:
 * location "Allow all the time" (Android 11+ shows no dialog for
 * background location — the user must pick it in Settings) and the
 * "ignore battery optimisations" prompt (otherwise Android may kill
 * the service while the phone is idle).
 *
 * SEPARATE PROCESS (:bg): the service runs in its own process
 * (android:process=":bg" in the plugin manifest), so swiping the app
 * away from recents does not kill it. Two consequences live here:
 *   - Java statics do NOT cross processes, so isRunning() and
 *     getLiveStatus() must NEVER read a static flag on
 *     RiderLocationService — they read the HEARTBEAT the service
 *     writes into its own SharedPreferences file every 10 s, with a
 *     30 s staleness threshold (see isServiceAlive()). The heartbeat
 *     file is written only by the :bg process and only read here, so
 *     the two processes can never clobber each other's writes.
 *   - Explicit intents (new Intent(context, RiderLocationService.class))
 *     address the service component, and Android routes them to the
 *     :bg process automatically — startForegroundService() and
 *     stopService() need no process handling of their own. Start
 *     parameters survive the split because they live in
 *     SharedPreferences (same app UID, same files, visible to both
 *     processes); the service re-reads them in onStartCommand.
 *   - There is no live-event sink any more: a sink set here would live
 *     in the main process and the :bg service could never see it.
 *     While the app is open the web side owns its own room connection
 *     (public/live-socket.js); when closed there is no JS to forward to.
 * HONEST LIMIT: a user FORCE-STOP (App info → Force stop) cannot be
 * survived by any app, including Google Maps — Android blocks ALL
 * components until the user reopens the app. The :bg process +
 * START_STICKY covers recents-swipe and OS kills, not force-stop.
 *
 * wsUrl/teamIds are OPTIONAL: when wsUrl plus at least one team id
 * are given, the service sends live fixes over one WebSocket per team
 * room (own team + joined teams) and uses Firestore only for batched
 * route history. When either is missing, the service keeps the
 * original Firestore live path (locations PATCH + track append +
 * proximity alerts) so the app works before the Worker exists. wsUrl
 * is the Worker base (e.g. wss://&lt;worker-domain&gt;) — the service
 * appends /room/&lt;teamId&gt;?token=... itself; a full room URL is
 * also accepted as-is. teamId (singular) stays as a fallback for
 * older JS that only passes the own-team room.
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

    /** The service's heartbeat file — written only by the :bg process,
     * read only here. Kept separate from PREFS so the two processes
     * never write the same file (SharedPreferences writes replace the
     * whole file; concurrent writes from two processes could lose each
     * other's keys). */
    private SharedPreferences heartbeatPrefs() {
        return getContext().getSharedPreferences(
                RiderLocationService.HEARTBEAT_PREFS, Context.MODE_PRIVATE);
    }

    /** True only when Delivery was started AND the :bg service has
     * ticked its heartbeat within HEARTBEAT_STALE_MS. The persisted
     * flag alone is not enough (the OS may have killed the service
     * since), and the heartbeat alone is not enough (a stale heartbeat
     * from an old run must not count after an explicit stop — stop()
     * clears it, and the threshold is the backstop for an OS kill,
     * which skips onDestroy). */
    private boolean isServiceAlive() {
        if (!prefs().getBoolean(KEY_RUNNING, false)) return false;
        long lastBeat = heartbeatPrefs().getLong(
                RiderLocationService.KEY_HEARTBEAT_MS, 0);
        if (lastBeat <= 0) return false;
        return System.currentTimeMillis() - lastBeat
                <= RiderLocationService.HEARTBEAT_STALE_MS;
    }

    /** Milliseconds since the last heartbeat, or -1 when there never
     * was one. Diagnostic only (reported by getLiveStatus). */
    private long heartbeatAgeMs() {
        long lastBeat = heartbeatPrefs().getLong(
                RiderLocationService.KEY_HEARTBEAT_MS, 0);
        return lastBeat <= 0 ? -1 : System.currentTimeMillis() - lastBeat;
    }

    @PluginMethod
    public void start(PluginCall call) {
        String uid = call.getString("uid");
        String username = call.getString("username");
        String idToken = call.getString("idToken");
        String refreshToken = call.getString("refreshToken");
        String apiKey = call.getString("apiKey");
        Integer alertRadius = call.getInt("alertRadius", 500);
        // Optional live-socket config: wsUrl plus at least one team id.
        // teamIds is the list of team-owner uids whose rooms the
        // service joins (own team first, then joined teams); teamId
        // (singular) is the legacy single-room fallback for older JS.
        String wsUrl = call.getString("wsUrl", "");
        List<String> teamIds = new ArrayList<>();
        try {
            JSArray arr = call.getArray("teamIds", null);
            if (arr != null) {
                for (int i = 0; i < arr.length(); i++) {
                    String t = arr.optString(i, "");
                    if (t != null && !t.isEmpty() && !teamIds.contains(t)) teamIds.add(t);
                }
            }
        } catch (Exception ignored) {
            // Fall through to the legacy teamId below.
        }
        String teamId = call.getString("teamId", "");
        if (teamIds.isEmpty() && teamId != null && !teamId.isEmpty()) teamIds.add(teamId);
        if (teamId == null) teamId = "";
        if (wsUrl == null) wsUrl = "";
        if (uid == null || username == null || idToken == null || refreshToken == null || apiKey == null) {
            call.reject("start: uid, username, idToken, refreshToken and apiKey are required");
            return;
        }
        if ((wsUrl.isEmpty()) != (teamIds.isEmpty())) {
            call.reject("start: wsUrl and teamIds must be given together (or neither, for the Firestore live path)");
            return;
        }
        // teamIds is persisted comma-joined; teamId keeps the own-team
        // (first) id so prefs written by this build still work if the
        // service is ever started by older code reading teamId only.
        StringBuilder teamIdsJoined = new StringBuilder();
        for (String t : teamIds) {
            if (teamIdsJoined.length() > 0) teamIdsJoined.append(',');
            teamIdsJoined.append(t);
        }
        prefs().edit()
                .putBoolean(KEY_RUNNING, true)
                .putString("uid", uid)
                .putString("username", username)
                .putString("idToken", idToken)
                .putString("refreshToken", refreshToken)
                .putString("apiKey", apiKey)
                .putString("wsUrl", wsUrl)
                .putString("teamIds", teamIdsJoined.toString())
                .putString("teamId", teamIds.isEmpty() ? "" : teamIds.get(0))
                .putInt("alertRadius", alertRadius != null ? alertRadius : 500)
                .apply();
        // The service runs in the :bg process; this explicit intent
        // addresses the component and Android routes it there. Params
        // are already in SharedPreferences, which the service re-reads
        // in onStartCommand — nothing else needs to cross the process.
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
        prefs().edit().putBoolean(KEY_RUNNING, false).apply();
        // Clear the heartbeat so isRunning() reads dead at once instead
        // of stale-but-fresh for up to HEARTBEAT_STALE_MS. The explicit
        // intent stops the service in the :bg process.
        heartbeatPrefs().edit().clear().apply();
        getContext().stopService(new Intent(getContext(), RiderLocationService.class));
        JSObject ret = new JSObject();
        ret.put("stopped", true);
        call.resolve(ret);
    }

    /** Push a fresh Firebase ID token into the running live socket (JS side, while the app is open).
     * The socket normally refreshes itself via the Secure Token API, so this is a proactive top-up,
     * not a requirement. Cross-process, the token is persisted to SharedPreferences — the service
     * (in :bg) reads it on its next start, and its own socket refresh path mints fresh tokens
     * from the stored refresh token anyway. A static call into the service would be a no-op
     * across processes (statics do not cross), so it is deliberately not attempted. */
    @PluginMethod
    public void refreshLiveToken(PluginCall call) {
        String idToken = call.getString("idToken");
        if (idToken == null || idToken.isEmpty()) {
            call.reject("refreshLiveToken: idToken is required");
            return;
        }
        prefs().edit().putString("idToken", idToken).apply();
        JSObject ret = new JSObject();
        ret.put("updated", true);
        call.resolve(ret);
    }

    /** Live-socket status: whether the service runs, whether the WS path is configured/connected,
     * how many route points are queued for the batched Firestore upload, and the latest known
     * teammate positions. All of it comes from SharedPreferences — the persisted start params
     * plus the service's heartbeat file — because the service lives in the :bg process and no
     * static field or in-memory state on RiderLocationService is visible from here. Works even
     * with no JS listener attached. */
    @PluginMethod
    public void getLiveStatus(PluginCall call) {
        boolean persisted = prefs().getBoolean(KEY_RUNNING, false);
        boolean alive = isServiceAlive();
        String wsUrl = prefs().getString("wsUrl", "");
        SharedPreferences hb = heartbeatPrefs();
        JSObject ret = new JSObject();
        ret.put("running", alive);
        ret.put("persisted", persisted);
        ret.put("liveConfigured", wsUrl != null && !wsUrl.isEmpty());
        ret.put("liveConnected", alive
                && hb.getBoolean(RiderLocationService.KEY_HEARTBEAT_LIVE_CONNECTED, false));
        ret.put("queuedPoints", alive
                ? hb.getInt(RiderLocationService.KEY_HEARTBEAT_QUEUED_POINTS, 0) : 0);
        ret.put("heartbeatAgeMs", heartbeatAgeMs());
        com.getcapacitor.JSArray teammates = new com.getcapacitor.JSArray();
        if (alive) {
            try {
                String json = hb.getString(
                        RiderLocationService.KEY_HEARTBEAT_TEAMMATES_JSON, "[]");
                JSONArray arr = new JSONArray(json == null ? "[]" : json);
                for (int i = 0; i < arr.length(); i++) {
                    JSONObject mate = arr.optJSONObject(i);
                    if (mate != null) teammates.put(JSObject.fromJSONObject(mate));
                }
            } catch (Exception ignored) {
            }
        }
        ret.put("teammates", teammates);
        call.resolve(ret);
    }

    @PluginMethod
    public void isRunning(PluginCall call) {
        // "running" is the service alive RIGHT NOW, proven by a fresh
        // heartbeat from the :bg process — NOT a static flag (statics
        // do not cross processes; the old sRunning read always saw
        // false from here once the service moved to :bg). A merely
        // persisted start (KEY_RUNNING) must NOT count: the OS may have
        // killed the service since, and the JS self-heal restarts it
        // when Delivery is ON but the service is dead. "persisted"
        // stays available so the app can tell "started once, now dead"
        // from "never started".
        boolean persisted = prefs().getBoolean(KEY_RUNNING, false);
        JSObject ret = new JSObject();
        ret.put("running", isServiceAlive());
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
