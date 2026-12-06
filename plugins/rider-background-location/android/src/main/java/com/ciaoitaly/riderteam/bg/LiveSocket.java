package com.ciaoitaly.riderteam.bg;

import android.util.Log;

import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import okio.ByteString;

import org.json.JSONObject;

import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;
import java.util.Random;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;

/**
 * OkHttp WebSocket client for the Rider Team live GPS room
 * (Cloudflare Worker + Durable Object).
 *
 * Protocol (shared contract — do not change unilaterally):
 *   WS endpoint: wss://&lt;worker-domain&gt;/room/&lt;teamId&gt;?token=&lt;firebase-id-token&gt;
 *   Client -&gt; server: {"t":"loc","lat":..,"lng":..,"spd":..,"hdg":..,"acc":..,"ts":..}
 *     (ts = GPS timestamp ms, preserved from Location.getTime())
 *     Heartbeat: {"t":"ping"} every 20 s.
 *   Server -&gt; client: {"t":"state",...}, {"t":"loc","uid":..,...},
 *     {"t":"join"/"leave","uid":..}, {"t":"err","code":401,...} then close.
 *
 * Behaviour:
 *   - 1 Hz sends while the service feeds it fixes (the service owns the
 *     sampling rate; this class just sends what it is given, and reports
 *     false when there is no open socket so the caller can count it).
 *   - Exponential-backoff reconnect: 1 s, 2 s, 4 s, 8 s, ... capped at
 *     60 s, plus up to 1 s of jitter. Backoff resets on a successful open.
 *   - On 401 (HTTP upgrade response, or a {"t":"err","code":401} message
 *     followed by close) the token is refreshed through the TokenProvider
 *     — which uses the Secure Token API with the stored refresh token,
 *     exactly like FirestoreRest — and reconnects with the fresh token.
 *     No JS bridge is involved in the refresh path on purpose: when the
 *     phone is locked the WebView JS is paused, so a JS round-trip could
 *     never answer; the JS side can still push a fresh token proactively
 *     via RiderBackgroundLocationPlugin.refreshLiveToken().
 *   - Incoming broadcasts are parsed defensively (a malformed message is
 *     logged and dropped, never a crash) and handed to the EventSink;
 *     the latest position per teammate is kept in memory so the plugin's
 *     getLiveStatus() can report it even when no JS listener is attached.
 *   - All OkHttp callbacks run on OkHttp's own threads; send() is
 *     thread-safe. This class never touches the UI or the WebView.
 */
public class LiveSocket {

    private static final String TAG = "RiderBgLoc";

    private static final long BACKOFF_BASE_MS = 1_000;
    private static final long BACKOFF_CAP_MS = 60_000;
    private static final long HEARTBEAT_MS = 20_000;
    private static final int MAX_BACKOFF_STEP = 6; // 1,2,4,8,16,32,60,60,...

    /** Supplies a fresh Firebase ID token (Secure Token API). Null = cannot refresh. */
    public interface TokenProvider {
        String refreshToken();
    }

    /** Receives parsed server broadcasts. Called on OkHttp threads; keep it fast and non-throwing. */
    public interface EventSink {
        void onLiveEvent(String event, JSONObject data);
    }

    private final OkHttpClient client;
    private final String baseWsUrl;
    private final String teamId;
    private final TokenProvider tokenProvider;
    private final Random random = new Random();

    private final ScheduledExecutorService scheduler = Executors.newSingleThreadScheduledExecutor();
    private ScheduledFuture<?> heartbeatTask;

    private final Object lock = new Object();
    private volatile WebSocket socket;
    private volatile String currentToken;
    private volatile boolean stopped = false;
    private volatile boolean connected = false;
    /** True while a 401 token refresh owns the next reconnect — onClosed/onFailure must not also schedule one. */
    private volatile boolean authRefreshPending = false;
    private int backoffStep = 0;

    private volatile EventSink eventSink;
    private final Map<String, JSONObject> latestTeammates = new ConcurrentHashMap<>();

    public LiveSocket(String baseWsUrl, String teamId, TokenProvider tokenProvider) {
        this.baseWsUrl = baseWsUrl != null ? baseWsUrl.trim() : "";
        this.teamId = teamId;
        this.tokenProvider = tokenProvider;
        this.client = new OkHttpClient.Builder()
                .connectTimeout(10, TimeUnit.SECONDS)
                // A WebSocket is long-lived: no read timeout, or an idle
                // socket would be killed between fixes. Liveness is the
                // JSON {"t":"ping"} heartbeat below + OkHttp pings.
                .readTimeout(0, TimeUnit.SECONDS)
                .writeTimeout(10, TimeUnit.SECONDS)
                .pingInterval(20, TimeUnit.SECONDS)
                .build();
    }

    public void setEventSink(EventSink sink) {
        this.eventSink = sink;
    }

    public boolean isConnected() {
        return connected && socket != null;
    }

    /** Latest known position per teammate uid (copies — callers may not mutate the stored objects). */
    public Map<String, JSONObject> getLatestTeammates() {
        Map<String, JSONObject> copy = new HashMap<>();
        for (Map.Entry<String, JSONObject> e : latestTeammates.entrySet()) {
            try {
                copy.put(e.getKey(), new JSONObject(e.getValue().toString()));
            } catch (Exception ex) {
                // toString() output of a JSONObject always re-parses; if it
                // ever does not, keep the stored object rather than failing.
                copy.put(e.getKey(), e.getValue());
            }
        }
        return copy;
    }

    /** Open (or re-open) the socket with the given token. No-op if already connected. */
    public void connect(String idToken) {
        if (stopped) return;
        synchronized (lock) {
            if (socket != null) return; // already open or connecting
            if (idToken == null || idToken.isEmpty()) {
                Log.w(TAG, "live socket: no ID token, cannot connect");
                scheduleReconnect();
                return;
            }
            currentToken = idToken;
            String url = buildUrl(idToken);
            Request request = new Request.Builder().url(url).build();
            try {
                socket = client.newWebSocket(request, new SocketListener());
            } catch (Exception e) {
                Log.w(TAG, "live socket connect failed: " + e.getMessage());
                socket = null;
                scheduleReconnect();
            }
        }
    }

    /** Push a fresh token in (e.g. from JS while the app is open). Reconnects if currently down. */
    public void updateToken(String freshToken) {
        if (freshToken == null || freshToken.isEmpty()) return;
        currentToken = freshToken;
        if (!stopped && socket == null) {
            backoffStep = 0;
            connect(freshToken);
        }
    }

    /**
     * Send one fix. Returns false when there is no open socket — the
     * caller counts that (the fix is NOT queued for live delivery: at
     * 1 Hz the next fix arrives in a second, and a stale re-send would
     * arrive out of order). Route history is queued separately by the
     * service, so nothing is lost from the recorded track.
     */
    public boolean sendLocation(double lat, double lng, double spd, double hdg, double acc, long ts) {
        WebSocket ws = socket;
        if (ws == null || !connected) return false;
        try {
            JSONObject msg = new JSONObject();
            msg.put("t", "loc");
            msg.put("lat", lat);
            msg.put("lng", lng);
            if (spd >= 0) msg.put("spd", spd);
            if (hdg >= 0) msg.put("hdg", hdg);
            if (acc >= 0) msg.put("acc", acc);
            msg.put("ts", ts);
            return ws.send(msg.toString());
        } catch (Exception e) {
            Log.w(TAG, "live socket send failed: " + e.getMessage());
            return false;
        }
    }

    /** Stop everything: no more reconnects, socket closed, scheduler shut down. Idempotent. */
    public void close() {
        stopped = true;
        stopHeartbeat();
        WebSocket ws;
        synchronized (lock) {
            ws = socket;
            socket = null;
        }
        if (ws != null) {
            try {
                ws.close(1000, "delivery off");
            } catch (Exception ignored) {
            }
        }
        scheduler.shutdownNow();
        connected = false;
    }

    /* ================= URL ================= */

    private String buildUrl(String token) {
        String base = baseWsUrl;
        while (base.endsWith("/")) base = base.substring(0, base.length() - 1);
        String url;
        if (base.contains("/room/")) {
            url = base; // caller already gave the full room URL
        } else {
            url = base + "/room/" + teamId;
        }
        url += (url.contains("?") ? "&" : "?") + "token="
                + URLEncoder.encode(token, StandardCharsets.UTF_8);
        return url;
    }

    /* ================= reconnect / heartbeat ================= */

    private void scheduleReconnect() {
        if (stopped) return;
        long delay = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS << Math.min(backoffStep, MAX_BACKOFF_STEP));
        backoffStep++;
        delay += random.nextInt(1000); // jitter up to 1 s
        final long d = delay;
        try {
            scheduler.schedule(() -> {
                if (stopped) return;
                synchronized (lock) {
                    if (socket != null) return;
                }
                if (currentToken != null && !currentToken.isEmpty()) {
                    connect(currentToken);
                }
            }, d, TimeUnit.MILLISECONDS);
        } catch (Exception e) {
            Log.w(TAG, "live socket reconnect schedule failed: " + e.getMessage());
        }
    }

    private void startHeartbeat() {
        stopHeartbeat();
        try {
            heartbeatTask = scheduler.scheduleAtFixedRate(() -> {
                if (stopped) return;
                WebSocket ws = socket;
                if (ws == null || !connected) return;
                try {
                    ws.send("{\"t\":\"ping\"}");
                } catch (Exception e) {
                    Log.w(TAG, "live socket heartbeat failed: " + e.getMessage());
                }
            }, HEARTBEAT_MS, HEARTBEAT_MS, TimeUnit.MILLISECONDS);
        } catch (Exception e) {
            Log.w(TAG, "live socket heartbeat schedule failed: " + e.getMessage());
        }
    }

    private void stopHeartbeat() {
        if (heartbeatTask != null) {
            heartbeatTask.cancel(false);
            heartbeatTask = null;
        }
    }

    /** Refresh the token via the TokenProvider, then reconnect. Falls back to normal backoff. */
    private void refreshTokenAndReconnect() {
        if (stopped) return;
        authRefreshPending = true;
        try {
            scheduler.execute(() -> {
                if (stopped) return;
                String fresh = null;
                try {
                    if (tokenProvider != null) fresh = tokenProvider.refreshToken();
                } catch (Exception e) {
                    Log.w(TAG, "live socket token refresh error: " + e.getMessage());
                }
                authRefreshPending = false;
                if (fresh != null && !fresh.isEmpty()) {
                    Log.i(TAG, "live socket: token refreshed, reconnecting");
                    backoffStep = 0;
                    synchronized (lock) {
                        if (socket != null) return; // a connect is already in flight
                    }
                    connect(fresh);
                } else {
                    Log.w(TAG, "live socket: token refresh failed, backing off");
                    scheduleReconnect();
                }
            });
        } catch (Exception e) {
            Log.w(TAG, "live socket token refresh schedule failed: " + e.getMessage());
            scheduleReconnect();
        }
    }

    private void emit(String event, JSONObject data) {
        EventSink sink = eventSink;
        if (sink == null) return;
        try {
            sink.onLiveEvent(event, data);
        } catch (Exception e) {
            Log.w(TAG, "live socket event sink failed: " + e.getMessage());
        }
    }

    /* ================= OkHttp listener ================= */

    private class SocketListener extends WebSocketListener {
        @Override
        public void onOpen(WebSocket webSocket, Response response) {
            backoffStep = 0;
            authRefreshPending = false;
            connected = true;
            Log.i(TAG, "live socket connected");
            startHeartbeat();
            try {
                JSONObject data = new JSONObject();
                data.put("connected", true);
                emit("liveState", data);
            } catch (Exception ignored) {
            }
        }

        @Override
        public void onMessage(WebSocket webSocket, String text) {
            handleMessage(text);
        }

        @Override
        public void onMessage(WebSocket webSocket, ByteString bytes) {
            // The protocol is JSON text only; binary frames are ignored.
            Log.w(TAG, "live socket: unexpected binary message ignored");
        }

        @Override
        public void onClosing(WebSocket webSocket, int code, String reason) {
            connected = false;
            try {
                webSocket.close(1000, null);
            } catch (Exception ignored) {
            }
        }

        @Override
        public void onClosed(WebSocket webSocket, int code, String reason) {
            connected = false;
            synchronized (lock) {
                if (socket == webSocket) socket = null;
            }
            stopHeartbeat();
            if (stopped) return;
            Log.i(TAG, "live socket closed (" + code + "), reconnecting");
            try {
                JSONObject data = new JSONObject();
                data.put("connected", false);
                data.put("code", code);
                emit("liveState", data);
            } catch (Exception ignored) {
            }
            if (!authRefreshPending) scheduleReconnect();
        }

        @Override
        public void onFailure(WebSocket webSocket, Throwable t, Response response) {
            connected = false;
            synchronized (lock) {
                if (socket == webSocket) socket = null;
            }
            stopHeartbeat();
            if (stopped) return;
            int code = response != null ? response.code() : -1;
            Log.w(TAG, "live socket failure (HTTP " + code + "): "
                    + (t != null ? t.getMessage() : "unknown"));
            try {
                JSONObject data = new JSONObject();
                data.put("connected", false);
                data.put("code", code);
                emit("liveState", data);
            } catch (Exception ignored) {
            }
            if (code == 401) {
                refreshTokenAndReconnect();
            } else if (!authRefreshPending) {
                scheduleReconnect();
            }
        }
    }

    /** Parse one server message. Never throws — malformed input is logged and dropped. */
    private void handleMessage(String text) {
        JSONObject msg;
        try {
            msg = new JSONObject(text);
        } catch (Exception e) {
            Log.w(TAG, "live socket: malformed message ignored: " + e.getMessage());
            return;
        }
        try {
            String type = msg.optString("t", "");
            switch (type) {
                case "loc": {
                    String uid = msg.optString("uid", "");
                    if (!uid.isEmpty()) {
                        latestTeammates.put(uid, new JSONObject(msg.toString()));
                        emit("liveLocation", new JSONObject(msg.toString()));
                    }
                    break;
                }
                case "state":
                    emit("liveState", new JSONObject(msg.toString()));
                    break;
                case "join":
                    emit("liveJoin", new JSONObject(msg.toString()));
                    break;
                case "leave": {
                    String uid = msg.optString("uid", "");
                    if (!uid.isEmpty()) latestTeammates.remove(uid);
                    emit("liveLeave", new JSONObject(msg.toString()));
                    break;
                }
                case "err": {
                    int code = msg.optInt("code", 0);
                    Log.w(TAG, "live socket server error: code=" + code);
                    emit("liveError", new JSONObject(msg.toString()));
                    // The server closes after an err; the 401 path
                    // refreshes the token instead of plain backoff.
                    // onClosed will also fire, but authRefreshPending
                    // tells it the refresh path owns the reconnect.
                    if (code == 401) refreshTokenAndReconnect();
                    break;
                }
                default:
                    Log.w(TAG, "live socket: unknown message type ignored: " + type);
                    break;
            }
        } catch (Exception e) {
            Log.w(TAG, "live socket: message handling failed: " + e.getMessage());
        }
    }
}
