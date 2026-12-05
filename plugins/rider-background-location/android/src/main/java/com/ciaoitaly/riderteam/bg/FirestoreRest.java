package com.ciaoitaly.riderteam.bg;

import android.content.SharedPreferences;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TimeZone;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Firestore REST client for the background service.
 *
 * The service runs without the WebView, so it cannot use the Firebase Web
 * SDK. It talks to the Firestore REST API with the user's own ID token
 * (refreshed via the Secure Token API when it expires) and follows the
 * same rules the web client follows:
 *   - locations/{uid}: full doc write, sharedWith recomputed fresh on
 *     every fix from users/{uid}.teams + each teams/{owner}.members.
 *   - tracks/{uid_YYYY-MM-DD UTC}: a point is appended only if the rider
 *     moved >= 10 m or >= 45 s since the last point (same gate as the
 *     web updateLocation), via documents:commit arrayUnion + totalKm
 *     increment. First point of the day creates the doc.
 *   - notifications/{uid}: proximity alerts use the same item shape as
 *     the web pushNotif ({id, ts, read, type, from, text}), appended
 *     with arrayUnion. Only teammates are read, and only to compute
 *     distance — a 403 (stale sharedWith) just means "not visible".
 *
 * Every failure is logged and swallowed: the service must never crash
 * because of a network or permission error. No token is ever logged.
 */
public class FirestoreRest {

    private static final String TAG = "RiderBgLoc";
    private static final String PROJECT = "rider-team-app";
    private static final String BASE =
            "https://firestore.googleapis.com/v1/projects/" + PROJECT + "/databases/(default)/documents";
    private static final String DOC_PREFIX =
            "projects/" + PROJECT + "/databases/(default)/documents/";

    private static final long LIVE_MAX_AGE_MS = 10 * 60 * 1000;
    private static final long ALERT_COOLDOWN_MS = 5 * 60 * 1000;
    private static final double TRACK_MIN_DIST_M = 10.0;
    private static final long TRACK_MIN_TIME_MS = 45 * 1000;

    private final String apiKey;
    private final SharedPreferences prefs;
    private String idToken;
    private String refreshToken;
    private long tokenExpiresAtMs = 0;

    private final Map<String, Long> lastAlertAt = new ConcurrentHashMap<>();
    private String myName = null;

    public FirestoreRest(String apiKey, String idToken, String refreshToken, SharedPreferences prefs) {
        this.apiKey = apiKey;
        this.idToken = idToken;
        this.refreshToken = refreshToken;
        this.prefs = prefs;
    }

    /* ================= HTTP ================= */

    private static class Resp {
        final int status;
        final String body;

        Resp(int status, String body) {
            this.status = status;
            this.body = body;
        }
    }

    private Resp http(String method, String url, String body, boolean authed) throws Exception {
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        conn.setRequestMethod(method);
        conn.setConnectTimeout(10000);
        conn.setReadTimeout(10000);
        conn.setRequestProperty("Accept", "application/json");
        if (authed && idToken != null && !idToken.isEmpty()) {
            conn.setRequestProperty("Authorization", "Bearer " + idToken);
        }
        if (body != null) {
            conn.setDoOutput(true);
            conn.setRequestProperty("Content-Type", "application/json");
            try (OutputStream out = conn.getOutputStream()) {
                out.write(body.getBytes(StandardCharsets.UTF_8));
            }
        }
        int status = conn.getResponseCode();
        InputStream in = status >= 200 && status < 300 ? conn.getInputStream() : conn.getErrorStream();
        StringBuilder sb = new StringBuilder();
        if (in != null) {
            try (BufferedReader r = new BufferedReader(new InputStreamReader(in, StandardCharsets.UTF_8))) {
                String line;
                while ((line = r.readLine()) != null) sb.append(line);
            }
        }
        conn.disconnect();
        return new Resp(status, sb.toString());
    }

    /** Authed request: refresh the ID token first if it is (nearly) expired; retry once after a 401. */
    private Resp authed(String method, String url, String body) throws Exception {
        ensureToken();
        Resp r = http(method, url, body, true);
        if (r.status == 401 && refreshToken()) {
            r = http(method, url, body, true);
        }
        return r;
    }

    private void ensureToken() {
        if (idToken == null || idToken.isEmpty()) return;
        if (tokenExpiresAtMs == 0 || System.currentTimeMillis() > tokenExpiresAtMs - 5 * 60 * 1000) {
            refreshToken();
        }
    }

    /** Exchange the refresh token for a fresh ID token (Secure Token API). Persists the new tokens. */
    private synchronized boolean refreshToken() {
        if (refreshToken == null || refreshToken.isEmpty() || apiKey == null || apiKey.isEmpty()) {
            return false;
        }
        try {
            String url = "https://securetoken.googleapis.com/v1/token?key=" + URLEncoder.encode(apiKey, "UTF-8");
            HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
            conn.setRequestMethod("POST");
            conn.setConnectTimeout(10000);
            conn.setReadTimeout(10000);
            conn.setRequestProperty("Content-Type", "application/x-www-form-urlencoded");
            String form = "grant_type=refresh_token&refresh_token=" + URLEncoder.encode(refreshToken, "UTF-8");
            conn.setDoOutput(true);
            try (OutputStream out = conn.getOutputStream()) {
                out.write(form.getBytes(StandardCharsets.UTF_8));
            }
            int status = conn.getResponseCode();
            InputStream in = status >= 200 && status < 300 ? conn.getInputStream() : conn.getErrorStream();
            StringBuilder sb = new StringBuilder();
            if (in != null) {
                try (BufferedReader r = new BufferedReader(new InputStreamReader(in, StandardCharsets.UTF_8))) {
                    String line;
                    while ((line = r.readLine()) != null) sb.append(line);
                }
            }
            conn.disconnect();
            if (status < 200 || status >= 300) {
                Log.w(TAG, "token refresh failed: HTTP " + status);
                return false;
            }
            JSONObject json = new JSONObject(sb.toString());
            String newId = json.optString("id_token", "");
            String newRefresh = json.optString("refresh_token", "");
            long expiresIn = 3600;
            try {
                expiresIn = Long.parseLong(json.optString("expires_in", "3600"));
            } catch (NumberFormatException ignored) {
            }
            if (newId.isEmpty()) return false;
            idToken = newId;
            if (!newRefresh.isEmpty()) refreshToken = newRefresh;
            tokenExpiresAtMs = System.currentTimeMillis() + expiresIn * 1000;
            if (prefs != null) {
                prefs.edit().putString("idToken", idToken).putString("refreshToken", refreshToken).apply();
            }
            Log.i(TAG, "ID token refreshed");
            return true;
        } catch (Exception e) {
            Log.w(TAG, "token refresh error: " + e.getMessage());
            return false;
        }
    }

    /* ================= Firestore value helpers ================= */

    private static JSONObject strVal(String s) throws Exception {
        return new JSONObject().put("stringValue", s);
    }

    private static JSONObject dblVal(double d) throws Exception {
        return new JSONObject().put("doubleValue", d);
    }

    private static JSONObject intVal(long n) throws Exception {
        return new JSONObject().put("integerValue", String.valueOf(n));
    }

    private static JSONObject boolVal(boolean b) throws Exception {
        return new JSONObject().put("booleanValue", b);
    }

    private static JSONObject nullVal() throws Exception {
        return new JSONObject().put("nullValue", JSONObject.NULL);
    }

    private static JSONObject arrVal(List<String> items) throws Exception {
        JSONArray values = new JSONArray();
        for (String s : items) values.put(strVal(s));
        return new JSONObject().put("arrayValue", new JSONObject().put("values", values));
    }

    private static JSONObject mapVal(JSONObject fields) throws Exception {
        return new JSONObject().put("mapValue", new JSONObject().put("fields", fields));
    }

    private static JSONObject fieldsOf(JSONObject doc) {
        if (doc == null) return null;
        return doc.optJSONObject("fields");
    }

    private static List<String> getStringArray(JSONObject fields, String field) {
        List<String> out = new ArrayList<>();
        if (fields == null) return out;
        JSONObject arr = fields.optJSONObject(field);
        if (arr == null) return out;
        JSONArray values = arr.optJSONArray("values");
        if (values == null) return out;
        for (int i = 0; i < values.length(); i++) {
            JSONObject v = values.optJSONObject(i);
            if (v != null) out.add(v.optString("stringValue", ""));
        }
        return out;
    }

    private static String getString(JSONObject fields, String field) {
        if (fields == null) return null;
        JSONObject v = fields.optJSONObject(field);
        return v == null ? null : v.optString("stringValue", null);
    }

    private static Double getDouble(JSONObject fields, String field) {
        if (fields == null) return null;
        JSONObject v = fields.optJSONObject(field);
        if (v == null) return null;
        if (v.has("doubleValue")) return v.optDouble("doubleValue");
        if (v.has("integerValue")) return (double) v.optLong("integerValue");
        return null;
    }

    private static Long getLong(JSONObject fields, String field) {
        if (fields == null) return null;
        JSONObject v = fields.optJSONObject(field);
        if (v == null) return null;
        if (v.has("integerValue")) return v.optLong("integerValue");
        if (v.has("doubleValue")) return (long) v.optDouble("doubleValue");
        return null;
    }

    private static Boolean getBool(JSONObject fields, String field) {
        if (fields == null) return null;
        JSONObject v = fields.optJSONObject(field);
        return v == null ? null : v.optBoolean("booleanValue");
    }

    /* ================= document ops ================= */

    /** GET a doc; returns null on 404/403/any error (caller decides what null means). */
    private JSONObject getDoc(String collection, String docId) {
        try {
            String url = BASE + "/" + collection + "/" + URLEncoder.encode(docId, "UTF-8");
            Resp r = authed("GET", url, null);
            if (r.status == 200) return new JSONObject(r.body);
            if (r.status != 404 && r.status != 403) Log.w(TAG, "GET " + collection + " failed: HTTP " + r.status);
            return null;
        } catch (Exception e) {
            Log.w(TAG, "GET " + collection + " error: " + e.getMessage());
            return null;
        }
    }

    private boolean patchDoc(String collection, String docId, JSONObject fields, List<String> mask) {
        try {
            StringBuilder url = new StringBuilder(BASE + "/" + collection + "/" + URLEncoder.encode(docId, "UTF-8"));
            if (mask != null && !mask.isEmpty()) {
                for (String m : mask) {
                    url.append(url.toString().contains("?") ? "&" : "?")
                            .append("updateMask.fieldPaths=").append(URLEncoder.encode(m, "UTF-8"));
                }
            }
            JSONObject body = new JSONObject().put("fields", fields);
            Resp r = authed("PATCH", url.toString(), body.toString());
            if (r.status < 200 || r.status >= 300) {
                Log.w(TAG, "PATCH " + collection + "/" + docId + " failed: HTTP " + r.status);
                return false;
            }
            return true;
        } catch (Exception e) {
            Log.w(TAG, "PATCH " + collection + " error: " + e.getMessage());
            return false;
        }
    }

    private boolean createDoc(String collection, String docId, JSONObject fields) {
        try {
            String url = BASE + "/" + collection + "?documentId=" + URLEncoder.encode(docId, "UTF-8");
            JSONObject body = new JSONObject().put("fields", fields);
            Resp r = authed("POST", url, body.toString());
            if (r.status < 200 || r.status >= 300) {
                Log.w(TAG, "POST " + collection + "/" + docId + " failed: HTTP " + r.status);
                return false;
            }
            return true;
        } catch (Exception e) {
            Log.w(TAG, "POST " + collection + " error: " + e.getMessage());
            return false;
        }
    }

    private boolean commitWrites(JSONArray writes) {
        try {
            JSONObject body = new JSONObject().put("writes", writes);
            Resp r = authed("POST", BASE + ":commit", body.toString());
            if (r.status < 200 || r.status >= 300) {
                Log.w(TAG, "commit failed: HTTP " + r.status);
                return false;
            }
            return true;
        } catch (Exception e) {
            Log.w(TAG, "commit error: " + e.getMessage());
            return false;
        }
    }

    /* ================= team / sharedWith ================= */

    /** All uids that share a team with me (teammates + me) — same logic as web myTeamUids(). */
    private Set<String> computeSharedWith(String uid) {
        Set<String> out = new HashSet<>();
        out.add(uid);
        JSONObject me = getDoc("users", uid);
        if (me != null && myName == null) myName = getString(fieldsOf(me), "name");
        List<String> owners = getStringArray(fieldsOf(me), "teams");
        if (!owners.contains(uid)) owners.add(uid);
        for (String ownerUid : owners) {
            JSONObject team = getDoc("teams", ownerUid);
            out.addAll(getStringArray(fieldsOf(team), "members"));
        }
        return out;
    }

    private static String todayUtc() {
        SimpleDateFormat fmt = new SimpleDateFormat("yyyy-MM-dd", Locale.US);
        fmt.setTimeZone(TimeZone.getTimeZone("UTC"));
        return fmt.format(new Date());
    }

    private static double haversineKm(double lat1, double lon1, double lat2, double lon2) {
        double r = 6371.0;
        double dLat = Math.toRadians(lat2 - lat1);
        double dLon = Math.toRadians(lon2 - lon1);
        double a = Math.sin(dLat / 2) * Math.sin(dLat / 2)
                + Math.cos(Math.toRadians(lat1)) * Math.cos(Math.toRadians(lat2))
                * Math.sin(dLon / 2) * Math.sin(dLon / 2);
        return 2 * r * Math.asin(Math.sqrt(a));
    }

    /* ================= public operations ================= */

    /** Write one background fix: location doc + day-track point + proximity alerts. */
    public void sendLocationFix(String uid, String username, double lat, double lng,
                                float accuracy, float speed, int alertRadius) {
        long now = System.currentTimeMillis();
        try {
            Set<String> sharedWith = computeSharedWith(uid);
            List<String> sharedList = new ArrayList<>(sharedWith);

            // 1. locations/{uid} — full doc, fresh sharedWith.
            JSONObject loc = new JSONObject();
            loc.put("uid", strVal(uid));
            loc.put("username", strVal(username));
            loc.put("lat", dblVal(lat));
            loc.put("lng", dblVal(lng));
            loc.put("accuracy", accuracy >= 0 ? dblVal(accuracy) : nullVal());
            loc.put("speed", speed >= 0 ? dblVal(speed) : nullVal());
            loc.put("deliveryOn", boolVal(true));
            loc.put("updatedAt", intVal(now));
            loc.put("sharedWith", arrVal(sharedList));
            List<String> mask = new ArrayList<>();
            for (String k : new String[]{"uid", "username", "lat", "lng", "accuracy", "speed", "deliveryOn", "updatedAt", "sharedWith"}) {
                mask.add(k);
            }
            patchDoc("locations", uid, loc, mask);

            // 2. tracks/{uid_YYYY-MM-DD} — same >=10 m / >=45 s gate as the web client.
            appendTrackPoint(uid, username, lat, lng, speed, now, sharedList);

            // 3. Proximity alerts to teammates within the radius.
            int radiusM = Math.min(1000, Math.max(200, alertRadius));
            for (String otherUid : sharedWith) {
                if (otherUid.equals(uid)) continue;
                JSONObject oLoc = getDoc("locations", otherUid);
                if (oLoc == null) continue; // 403 (stale sharedWith) or missing: not visible
                JSONObject oFields = fieldsOf(oLoc);
                Boolean oDelivery = getBool(oFields, "deliveryOn");
                Long oUpdated = getLong(oFields, "updatedAt");
                Double oLat = getDouble(oFields, "lat");
                Double oLng = getDouble(oFields, "lng");
                if (oDelivery == null || !oDelivery || oUpdated == null || oLat == null || oLng == null) continue;
                if (now - oUpdated > LIVE_MAX_AGE_MS) continue;
                double dM = haversineKm(lat, lng, oLat, oLng) * 1000;
                if (dM > radiusM) continue;
                Long last = lastAlertAt.get(otherUid);
                if (last != null && now - last < ALERT_COOLDOWN_MS) continue;
                lastAlertAt.put(otherUid, now);
                String name = myName != null ? myName : username;
                pushNotif(otherUid, username, name + " তোমার কাছে আছে");
            }
        } catch (Exception e) {
            Log.w(TAG, "sendLocationFix error: " + e.getMessage());
        }
    }

    private void appendTrackPoint(String uid, String username, double lat, double lng,
                                  float speed, long now, List<String> sharedList) {
        try {
            String date = todayUtc();
            String trackId = uid + "_" + date;
            JSONObject pointFields = new JSONObject();
            pointFields.put("lat", dblVal(lat));
            pointFields.put("lng", dblVal(lng));
            pointFields.put("ts", intVal(now));
            pointFields.put("speed", speed >= 0 ? dblVal(speed) : nullVal());
            JSONObject point = mapVal(pointFields);

            JSONObject track = getDoc("tracks", trackId);
            if (track == null) {
                // First point of the day: create the doc (totalKm starts at 0, like the web client).
                JSONObject fields = new JSONObject();
                fields.put("uid", strVal(uid));
                fields.put("username", strVal(username));
                fields.put("date", strVal(date));
                JSONArray points = new JSONArray();
                points.put(point);
                fields.put("points", new JSONObject().put("arrayValue", new JSONObject().put("values", points)));
                fields.put("totalKm", dblVal(0));
                fields.put("sharedWith", arrVal(sharedList));
                createDoc("tracks", trackId, fields);
                return;
            }
            // Gate: append only if moved >= 10 m or >= 45 s since the last point.
            JSONObject fields = fieldsOf(track);
            JSONObject pointsVal = fields != null ? fields.optJSONObject("points") : null;
            JSONObject pointsArr = pointsVal != null ? pointsVal.optJSONObject("arrayValue") : null;
            JSONArray values = pointsArr != null ? pointsArr.optJSONArray("values") : null;
            double lastLat = lat;
            double lastLng = lng;
            long lastTs = 0;
            boolean hasLast = false;
            if (values != null && values.length() > 0) {
                JSONObject lastPoint = values.optJSONObject(values.length() - 1);
                JSONObject mapValue = lastPoint != null ? lastPoint.optJSONObject("mapValue") : null;
                JSONObject pf = mapValue != null ? mapValue.optJSONObject("fields") : null;
                if (pf != null) {
                    Double la = getDouble(pf, "lat");
                    Double ln = getDouble(pf, "lng");
                    Long ts = getLong(pf, "ts");
                    if (la != null && ln != null) {
                        lastLat = la;
                        lastLng = ln;
                        lastTs = ts != null ? ts : 0;
                        hasLast = true;
                    }
                }
            }
            if (hasLast) {
                double movedKm = haversineKm(lastLat, lastLng, lat, lng);
                if (movedKm * 1000 < TRACK_MIN_DIST_M && now - lastTs < TRACK_MIN_TIME_MS) return;
                // Atomic append + totalKm increment.
                JSONObject transform = new JSONObject();
                transform.put("document", DOC_PREFIX + "tracks/" + trackId);
                JSONArray transforms = new JSONArray();
                JSONObject append = new JSONObject();
                append.put("fieldPath", "points");
                JSONArray onePoint = new JSONArray();
                onePoint.put(point);
                append.put("appendMissingElements", new JSONObject().put("values", onePoint));
                transforms.put(append);
                JSONObject inc = new JSONObject();
                inc.put("fieldPath", "totalKm");
                inc.put("increment", dblVal(movedKm));
                transforms.put(inc);
                transform.put("fieldTransforms", transforms);
                JSONArray writes = new JSONArray();
                writes.put(new JSONObject().put("transform", transform));
                if (!commitWrites(writes)) return;
            } else {
                // Track exists but has no points yet: patch points + totalKm directly.
                JSONObject f = new JSONObject();
                JSONArray onePoint = new JSONArray();
                onePoint.put(point);
                f.put("points", new JSONObject().put("arrayValue", new JSONObject().put("values", onePoint)));
                f.put("totalKm", dblVal(0));
                List<String> m = new ArrayList<>();
                m.add("points");
                m.add("totalKm");
                patchDoc("tracks", trackId, f, m);
            }
            // Keep sharedWith fresh on the track (best effort).
            List<String> existing = getStringArray(fieldsOf(track), "sharedWith");
            if (!new HashSet<>(existing).equals(new HashSet<>(sharedList))) {
                JSONObject f = new JSONObject();
                f.put("sharedWith", arrVal(sharedList));
                List<String> m = new ArrayList<>();
                m.add("sharedWith");
                patchDoc("tracks", trackId, f, m);
            }
        } catch (Exception e) {
            Log.w(TAG, "appendTrackPoint error: " + e.getMessage());
        }
    }

    /** Best-effort final write when Delivery is turned off: deliveryOn=false. */
    public void sendDeliveryOff(String uid) {
        try {
            JSONObject fields = new JSONObject();
            fields.put("deliveryOn", boolVal(false));
            fields.put("updatedAt", intVal(System.currentTimeMillis()));
            List<String> mask = new ArrayList<>();
            mask.add("deliveryOn");
            mask.add("updatedAt");
            patchDoc("locations", uid, fields, mask);
        } catch (Exception e) {
            Log.w(TAG, "sendDeliveryOff error: " + e.getMessage());
        }
    }

    /** Append one notification item (same shape as web pushNotif) to a teammate's doc. */
    private void pushNotif(String toUid, String fromUsername, String text) {
        try {
            JSONObject itemFields = new JSONObject();
            itemFields.put("id", strVal(UUID.randomUUID().toString().replace("-", "").substring(0, 16)));
            itemFields.put("ts", intVal(System.currentTimeMillis()));
            itemFields.put("read", boolVal(false));
            itemFields.put("type", strVal("nearby"));
            itemFields.put("from", strVal(fromUsername));
            itemFields.put("text", strVal(text));
            JSONObject item = mapVal(itemFields);

            JSONObject doc = getDoc("notifications", toUid);
            if (doc == null) {
                JSONObject fields = new JSONObject();
                JSONArray items = new JSONArray();
                items.put(item);
                fields.put("items", new JSONObject().put("arrayValue", new JSONObject().put("values", items)));
                createDoc("notifications", toUid, fields);
                return;
            }
            JSONObject transform = new JSONObject();
            transform.put("document", DOC_PREFIX + "notifications/" + toUid);
            JSONArray transforms = new JSONArray();
            JSONObject append = new JSONObject();
            append.put("fieldPath", "items");
            JSONArray one = new JSONArray();
            one.put(item);
            append.put("appendMissingElements", new JSONObject().put("values", one));
            transforms.put(append);
            transform.put("fieldTransforms", transforms);
            JSONArray writes = new JSONArray();
            writes.put(new JSONObject().put("transform", transform));
            commitWrites(writes);
        } catch (Exception e) {
            Log.w(TAG, "pushNotif error: " + e.getMessage());
        }
    }
}
