/**
 * Rider Team — Firebase API layer (pure logic, no Firebase imports).
 *
 * This module implements the same 14 operations as the Cloudflare/Vercel
 * versions, on top of a small store interface so it can run in two places:
 *   - Browser: `firebase-adapter.js` implements the store with the real
 *     Firebase Auth + Firestore SDKs.
 *   - Node tests: `scripts/test-firebase.mjs` implements the store with
 *     in-memory Maps (same approach as the Cloudflare MockKV test).
 *
 * Auth: Firebase Auth, email/password. The email is synthetic and derived
 * from the username — the user only ever sees/enters a username + password:
 *   email = <username>@riderteam.app
 * Passwords are hashed by Firebase Auth itself (scrypt). No password or
 * password hash is ever stored in Firestore.
 *
 * Firestore data model (one JSON doc per entity, same as before):
 *   usernames/{username}  { uid, username, name, createdAt }   // unique-name claim
 *   users/{uid}           { username, name, createdAt, teams: [ownerUid], outgoing: [...], approved: bool }
 *                         // approved: false = new account waiting for the admin;
 *                         // a MISSING approved field means approved (pre-feature accounts)
 *   signupRequests/{uid}  { uid, username, displayName, createdAt, status: 'pending'|'approved'|'rejected' }
 *   teams/{ownerUid}      { ownerUid, ownerUsername, name, members: [uid], requests: [...] }
 *   locations/{uid}       { uid, username, lat, lng, accuracy, speed, deliveryOn, updatedAt, sharedWith: [uid] }
 *   tracks/{uid_YYYY-MM-DD} { uid, username, date, points: [...], totalKm, sharedWith: [uid] }
 *   notifications/{uid}   { items: [{ id, ts, read, type, from, text }] }
 *
 * `sharedWith` is the Firestore-rules enforcement hook: a location/track doc
 * may be read by its owner or by any uid listed in sharedWith (the writer
 * recomputes it from their current teams on every write). The client API
 * additionally only ever fetches teammates' docs.
 *
 * Store interface the API needs:
 *   auth: createAccount(email, password) -> { uid }
 *         signIn(email, password) -> { uid }
 *         signOut() -> void
 *         currentUid() -> uid | null
 *         onAuthChange(cb) -> unsubscribe
 *   db:   get(coll, id) -> doc data (with .id) | null
 *         set(coll, id, data, { merge }) -> void
 *         update(coll, id, partial) -> void
 *         delete(coll, id) -> void
 *         add(coll, data) -> { id }
 *         query(coll, filters) -> [doc data]   // filters: [{field, op, value}], op '==' | 'array-contains'
 *         transaction(fn) -> fn(tx)            // tx: { get, set, update } with (coll, id) signatures
 *
 * Errors: every method throws Error with a Bengali message; methods that
 * mirror HTTP endpoints also set err.status (409 duplicate, 401 auth).
 */

export const SESSION_NOTE = 'Firebase Auth handles the session (persisted in the browser).';

const TRACK_MIN_DIST_M = 10;
const TRACK_MIN_TIME_MS = 45 * 1000;
const LIVE_MAX_AGE_MS = 10 * 60 * 1000;
const ALERT_COOLDOWN_MS = 5 * 60 * 1000;
const STOP_MIN_MS = 3 * 60 * 1000;
const STOP_RADIUS_M = 50;

// Admin (Miraj Uddin @miraj28) — the only account that may approve or
// reject new signups. New accounts start unapproved (approved: false)
// and wait on the waiting screen until the admin approves them.
export const ADMIN_UID = '9tQOtcl9TuZ4Job5jiz9V7ZR6tu1';

export function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

export function todayStr(date = new Date()) {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return y + '-' + m + '-' + d;
}

export function isValidUsername(u) {
  return typeof u === 'string' && /^[a-zA-Z0-9_.]{3,20}$/.test(u);
}

export function emailFor(username) {
  return username.toLowerCase() + '@riderteam.app';
}

/* ================= proximity alerts: road + direction =================
 * A proximity alert must say MORE than the name: which road the rider
 * is on (Nominatim reverse-geocode, free, no key) and which direction
 * they are going (GPS heading -> Bengali 8-point compass). These are
 * pure functions so the Node mocks can test them; the async road lookup
 * is injected via createRiderApi(store, { geocode }) and must NEVER
 * break or delay an alert (timeout + try/catch -> null road).
 *
 * The SAME text is used by the web engine, the native service and the
 * Firestore notification doc, and the SAME notification id per teammate
 * (proximityNotifId, Java String.hashCode-compatible) is used by the web
 * local-notifications plugin and the native NotificationManager, so the
 * two engines can never produce two notifications or two sounds for the
 * same teammate — an update replaces the one already showing. */

const BN_DIGITS = '০১২৩৪৫৬৭৮৯';
export function bnDigits(n) {
  return String(n).replace(/\d/g, (d) => BN_DIGITS[Number(d)]);
}

const COMPASS_BN = ['উত্তর', 'উত্তর-পূর্ব', 'পূর্ব', 'দক্ষিণ-পূর্ব', 'দক্ষিণ', 'দক্ষিণ-পশ্চিম', 'পশ্চিম', 'উত্তর-পশ্চিম'];
export function compassBn(heading) {
  if (heading == null || !Number.isFinite(Number(heading))) return null;
  const h = ((Number(heading) % 360) + 360) % 360;
  return COMPASS_BN[Math.floor((h + 22.5) / 45) % 8];
}

/** Direction sentence for a rider: compass direction while moving, "দাঁড়িয়ে আছে" when still. */
export function directionText(speed, heading) {
  const s = Number(speed);
  const h = Number(heading);
  if (heading == null || !Number.isFinite(s) || s < 0.5 || !Number.isFinite(h)) return 'দাঁড়িয়ে আছে';
  return compassBn(h) + ' দিকে যাচ্ছে';
}

/** Full proximity alert text. Example: "Raj তোমার কাছে আছে (৩০৬ মি) • Via Casilina-তে • উত্তর দিকে যাচ্ছে". */
export function formatNearbyAlert(name, distanceM, road, speed, heading) {
  let text = name + ' তোমার কাছে আছে (' + bnDigits(Math.round(distanceM)) + ' মি)';
  if (road) text += ' • ' + road + '-তে';
  text += ' • ' + directionText(speed, heading);
  return text;
}

/** Stable system-notification id per teammate uid — identical to the
 * Java side (String.hashCode, 31*h + char), so web and native updates
 * replace the same notification instead of stacking two of them. */
export function proximityNotifId(uid) {
  let h = 0;
  const s = String(uid || '');
  for (let i = 0; i < s.length; i++) h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
  return 3000 + ((h & 0x7fffffff) % 100000);
}

/** Nominatim reverse-geocoder (free, no key) with a 5-minute cache keyed
 * by coordinates rounded to ~100 m. Returns the road name (+ suburb) or
 * null on any failure/timeout — never throws. The User-Agent header is
 * ignored by browsers (forbidden header) but honoured by server-side
 * fetch; the Referer/Origin the browser sends satisfies the policy. */
export function createNominatimGeocoder(fetchFn) {
  const fetchImpl = fetchFn || globalThis.fetch;
  const cache = new Map(); // key -> { road, at }
  return async function geocodeRoad(lat, lng) {
    if (!Number.isFinite(Number(lat)) || !Number.isFinite(Number(lng))) return null;
    const key = Number(lat).toFixed(3) + ',' + Number(lng).toFixed(3);
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.road;
    let road = null;
    try {
      const ctrl = new AbortController();
      const to = setTimeout(() => ctrl.abort(), 5000);
      let res;
      try {
        res = await fetchImpl(
          'https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=' + lat + '&lon=' + lng + '&zoom=18&addressdetails=1',
          { signal: ctrl.signal, headers: { 'User-Agent': 'RiderTeam/1.0 (rider-team-app)', Accept: 'application/json' } },
        );
      } finally { clearTimeout(to); }
      if (res && res.ok) {
        const data = await res.json();
        const a = data && data.address;
        if (a) {
          const parts = [];
          if (a.road) parts.push(a.road);
          if (a.suburb && a.suburb !== a.road) parts.push(a.suburb);
          road = parts.length ? parts.join(', ') : null;
        }
      }
    } catch (e) { road = null; }
    cache.set(key, { road, at: Date.now() });
    return road;
  };
}

function err(message, status) {
  const e = new Error(message);
  if (status) e.status = status;
  return e;
}

function randomId(nBytes = 8) {
  const b = new Uint8Array(nBytes);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

function publicUser(u) {
  return { username: u.username, name: u.name, createdAt: u.createdAt };
}

function computeStops(points) {
  const stops = [];
  let i = 0;
  while (i < points.length) {
    let j = i;
    while (j + 1 < points.length
      && haversineKm(points[i].lat, points[i].lng, points[j + 1].lat, points[j + 1].lng) * 1000 <= STOP_RADIUS_M) {
      j++;
    }
    const dur = points[j].ts - points[i].ts;
    if (dur >= STOP_MIN_MS && j > i) {
      stops.push({
        lat: points[i].lat, lng: points[i].lng,
        startTs: points[i].ts, endTs: points[j].ts,
        minutes: Math.round(dur / 60000),
      });
    }
    i = j + 1;
  }
  return stops;
}

export function createRiderApi(store, opts = {}) {
  const db = store.db;
  const auth = store.auth;

  // Road lookup for proximity alerts (injected; the browser passes a
  // Nominatim geocoder, the Node mocks pass a stub or nothing). Any
  // failure degrades to a road-less alert — never throws.
  const injectedGeocode = (opts && typeof opts.geocode === 'function') ? opts.geocode : null;
  async function geocodeRoad(lat, lng) {
    if (!injectedGeocode) return null;
    try { return await injectedGeocode(lat, lng); } catch (e) { return null; }
  }

  async function me() {
    const uid = auth.currentUid();
    if (!uid) return null;
    const u = await db.get('users', uid);
    if (!u) return null;
    return { ...u, uid };
  }

  async function requireMe() {
    const u = await me();
    if (!u) throw err('অনুগ্রহ করে আবার লগ ইন করুন।', 401);
    return u;
  }

  // NOTE (fix 2026-12-05): pushNotif must NOT read the target doc first.
  // The old version did get() then set() — but Firestore rules only let
  // the owner read their own notifications doc, so every cross-user
  // notification (join request, approval, nearby alert) failed with
  // "Missing or insufficient permissions". arrayUnion appends without
  // any read; the fallback creates the doc if it does not exist yet.
  async function pushNotif(uid, item) {
    const entry = { id: randomId(), ts: Date.now(), read: false, ...item };
    try {
      await db.union('notifications', uid, 'items', entry);
    } catch (e) {
      await db.set('notifications', uid, { items: [entry] }, { merge: true });
    }
    return { items: [entry] };
  }

  // Nearby-alert cooldown, kept in memory (per API instance): checking
  // the other rider's notifications doc for a recent alert would be
  // denied by the rules (owner-only reads), so dedup lives here instead.
  const nearbyAlertAt = new Map(); // key "whomUid>whoUid" -> ts of last alert

  /** Team-owner uids for every team I belong to: my own team, the teams
   * listed in my user doc, AND every team whose `members` array
   * contains my uid (teams I joined). The array-contains query is the
   * live source of truth — it does not depend on my user doc's `teams`
   * array being up to date (that bookkeeping can go stale: a member
   * added before it existed, or an interrupted write, leaves it
   * missing an owner uid while the team doc's `members` is correct).
   * Shaped team docs carry `id` (the doc id = owner uid for teams
   * docs) and the stored `ownerUid` field; prefer ownerUid, fall back
   * to id. Leave/remove updates `members`, so the team drops out of
   * the next query automatically — no cleanup needed here. */
  async function myTeamOwnerUids(user) {
    const owners = new Set([...(user.teams || []), user.uid]);
    const joined = await db.query('teams', [{ field: 'members', op: 'array-contains', value: user.uid }]);
    for (const t of joined || []) {
      const owner = t.ownerUid || t.id;
      if (owner) owners.add(owner);
    }
    return owners;
  }

  /** All uids that share a team with me (teammates + me). A team I
   * own AND am a member of is read once (owners is a Set). */
  async function myTeamUids(user) {
    const owners = await myTeamOwnerUids(user);
    const out = new Set([user.uid]);
    for (const ownerUid of owners) {
      const team = await db.get('teams', ownerUid);
      if (team) for (const m of team.members || []) out.add(m);
    }
    return out;
  }

  /** Team-owner uids for the WS live path (sibling contract): every
   * team I am a member of, INCLUDING my own team (my own uid). */
  async function getMyTeamOwnerUids() {
    const user = await requireMe();
    return [...await myTeamOwnerUids(user)];
  }

  /** Public view of a team: members + pending requests resolved to names. */
  async function teamView(ownerUid) {
    const team = await db.get('teams', ownerUid);
    if (!team) return null;
    const members = [];
    for (const uid of team.members || []) {
      const mu = await db.get('users', uid);
      if (mu) members.push(publicUser(mu));
    }
    const requests = [];
    for (const r of team.requests || []) {
      const ru = await db.get('users', r.fromUid);
      requests.push({ ...r, name: ru ? ru.name : r.fromUsername });
    }
    return {
      owner: team.ownerUsername, ownerUid: team.ownerUid,
      name: team.name, members, requests, createdAt: team.createdAt,
    };
  }

  async function trackTotalKm(uid, date) {
    const track = await db.get('tracks', uid + '_' + date);
    return track ? (track.totalKm || 0) : 0;
  }

  /* ================= auth ================= */

  // Shared profile creation (username claim + user doc + own team +
  // notifications), used by password signup AND by the one-time Google
  // username setup. The transaction makes the username claim atomic:
  // two users racing for the same name cannot both win.
  //
  // SIGNUP APPROVAL: a new profile starts UNAPPROVED (approved: false)
  // with a pending signupRequests doc, and the admin is notified (after
  // the transaction — see notifyAdminOfSignup). Until the admin
  // approves, the app shows the waiting screen and never enters the
  // main app (see getApprovalStatus). A MISSING `approved` field means
  // approved — that grandfathers the accounts created before this
  // feature (miraj28, zahir28, raj28).
  async function createProfileDocs(tx, uid, username, name) {
    const existing = await tx.get('usernames', username);
    if (existing) throw err('এই ইউজারনেমটি ইতিমধ্যে নেওয়া হয়েছে।', 409);
    const now = Date.now();
    await tx.set('usernames', username, { uid, username, name, createdAt: now });
    await tx.set('users', uid, {
      username, name, createdAt: now, teams: [uid], outgoing: [], approved: false,
    });
    await tx.set('signupRequests', uid, {
      uid, username, displayName: name, createdAt: now, status: 'pending',
    });
    await tx.set('teams', uid, {
      ownerUid: uid, ownerUsername: username,
      name: name + ' এর টিম', members: [uid], requests: [], createdAt: now,
    });
    await tx.set('notifications', uid, { items: [] });
    return now;
  }

  // Tell the admin a new account is waiting for approval. Best-effort:
  // a failed notification must never fail the signup itself.
  async function notifyAdminOfSignup(username, name) {
    try {
      await pushNotif(ADMIN_UID, {
        type: 'signup_request', from: username,
        text: name + ' (@' + username + ') নতুন অ্যাকাউন্টের অনুমোদন চায়।',
      });
    } catch (e) { /* signup already succeeded — never fail it on the notif */ }
  }

  async function signup({ name, username, password }) {
    name = (name || '').trim();
    username = (username || '').trim().toLowerCase();
    password = password || '';
    if (!name) throw err('নাম দিন।', 400);
    if (!isValidUsername(username)) {
      throw err('ইউজারনেম ৩–২০ অক্ষরের হতে হবে (অক্ষর, সংখ্যা, _ .)।', 400);
    }
    if (typeof password !== 'string' || password.length < 6) {
      throw err('পাসওয়ার্ড কমপক্ষে ৬ অক্ষরের হতে হবে।', 400);
    }
    const taken = await db.get('usernames', username);
    if (taken) throw err('এই ইউজারনেমটি ইতিমধ্যে নেওয়া হয়েছে।', 409);
    let uid;
    try {
      ({ uid } = await auth.createAccount(emailFor(username), password));
    } catch (e) {
      if (e && e.code === 'auth/email-already-in-use') {
        throw err('এই ইউজারনেমটি ইতিমধ্যে নেওয়া হয়েছে।', 409);
      }
      throw err('সাইন আপ করা যায়নি। আবার চেষ্টা করুন।', 400);
    }
    try {
      await db.transaction((tx) => createProfileDocs(tx, uid, username, name));
    } catch (e) {
      if (e && e.status === 409) {
        try { await auth.deleteAccount(uid); } catch (_cleanup) { /* best effort */ }
      }
      throw e;
    }
    await notifyAdminOfSignup(username, name);
    const user = await db.get('users', uid);
    return { ok: true, user: publicUser(user) };
  }

  async function login({ username, password }) {
    username = (username || '').trim().toLowerCase();
    const claim = await db.get('usernames', username);
    if (!claim) throw err('ইউজারনেম বা পাসওয়ার্ড ভুল।', 401);
    try {
      await auth.signIn(emailFor(username), password);
    } catch (e) {
      throw err('ইউজারনেম বা পাসওয়ার্ড ভুল।', 401);
    }
    const user = await db.get('users', claim.uid);
    return { ok: true, user: publicUser(user) };
  }

  async function logout() {
    await auth.signOut();
    return { ok: true };
  }

  async function session() {
    const user = await requireMe();
    const team = await db.get('teams', user.uid);
    return {
      ok: true, user: publicUser(user),
      team: team ? { owner: team.ownerUsername, name: team.name } : null,
    };
  }

  /* ================= Google sign-in =================
   * The Google account already exists in Firebase Auth (created by the
   * Google credential); only the Rider Team profile is missing. The
   * username is set ONCE here and can never be edited afterwards —
   * there is no API that changes it, and the Firestore rules reject
   * any users-doc update that touches `username`. */

  // Google usernames are lowercase letters + digits only, 3–20 chars
  // (stricter than the password-signup rule, which also allows _ and .).
  function isGoogleUsername(u) {
    return typeof u === 'string' && /^[a-z0-9]{3,20}$/.test(u);
  }

  async function hasProfile() {
    const uid = auth.currentUid();
    if (!uid) return { ok: true, hasProfile: false };
    const u = await db.get('users', uid);
    return { ok: true, hasProfile: !!u };
  }

  async function getGooglePrefill() {
    const info = (typeof auth.currentUserInfo === 'function') ? auth.currentUserInfo() : null;
    return { ok: true, displayName: info ? info.displayName : null, email: info ? info.email : null };
  }

  async function checkUsername(username) {
    username = (username || '').trim().toLowerCase();
    if (!isGoogleUsername(username)) {
      return { ok: true, available: false, reason: 'format' };
    }
    const taken = await db.get('usernames', username);
    return { ok: true, available: !taken, reason: taken ? 'taken' : null };
  }

  async function completeGoogleProfile({ name, username }) {
    const uid = auth.currentUid();
    if (!uid) throw err('অনুগ্রহ করে আবার লগ ইন করুন।', 401);
    const existing = await db.get('users', uid);
    if (existing) throw err('ইউজারনেম ইতিমধ্যে সেট করা হয়েছে।', 409);
    name = (name || '').trim();
    username = (username || '').trim().toLowerCase();
    if (!name) throw err('নাম দিন।', 400);
    if (!isGoogleUsername(username)) {
      throw err('ইউজারনেম ৩–২০ অক্ষর হতে হবে — শুধু ছোট হাতের অক্ষর (a–z) ও সংখ্যা (0–9)।', 400);
    }
    const taken = await db.get('usernames', username);
    if (taken) throw err('এই ইউজারনেমটি ইতিমধ্যে নেওয়া হয়েছে।', 409);
    await db.transaction((tx) => createProfileDocs(tx, uid, username, name));
    await notifyAdminOfSignup(username, name);
    const user = await db.get('users', uid);
    return { ok: true, user: publicUser(user) };
  }

  async function signInWithGoogleCredential(idToken) {
    if (!idToken) throw err('Google লগইন সম্পূর্ণ হয়নি। আবার চেষ্টা করুন।', 400);
    const { uid } = await auth.signInWithGoogleCredential(idToken);
    return { ok: true, uid };
  }

  async function signInWithGoogleRedirect() {
    await auth.signInWithGoogleRedirect();
    return { ok: true };
  }

  async function handleGoogleRedirect() {
    if (typeof auth.handleGoogleRedirect === 'function') await auth.handleGoogleRedirect();
    return { ok: true };
  }

  /* ================= signup approval (admin) =================
   * New accounts start with approved: false + a pending signupRequests
   * doc. Until the admin approves, the app shows the waiting screen
   * (app.js gates on getApprovalStatus) and never enters the main app.
   * A missing `approved` field means approved — accounts created before
   * this feature (miraj28, zahir28, raj28) keep working unchanged. */

  // The entry gate: approved, still pending, or rejected — plus the
  // username, so the waiting screen can show what was requested.
  async function getApprovalStatus() {
    const uid = auth.currentUid();
    if (!uid) throw err('অনুগ্রহ করে আবার লগ ইন করুন।', 401);
    const u = await db.get('users', uid);
    if (!u) return { ok: true, hasProfile: false, approved: false, signupStatus: null, username: null, name: null };
    const approved = u.approved !== false; // missing field = grandfathered approved
    let signupStatus = null;
    if (!approved) {
      const req = await db.get('signupRequests', uid);
      signupStatus = req ? req.status : 'pending';
    }
    return { ok: true, hasProfile: true, approved, signupStatus, username: u.username, name: u.name };
  }

  function requireAdmin() {
    const uid = auth.currentUid();
    if (!uid) throw err('অনুগ্রহ করে আবার লগ ইন করুন।', 401);
    if (uid !== ADMIN_UID) throw err('শুধু অ্যাডমিন এই কাজটি করতে পারবেন।', 403);
    return uid;
  }

  async function listPendingSignups() {
    requireAdmin();
    const reqs = await db.query('signupRequests', [{ field: 'status', op: '==', value: 'pending' }]);
    reqs.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    return {
      ok: true,
      requests: reqs.map((r) => ({
        uid: r.uid, username: r.username, displayName: r.displayName,
        createdAt: r.createdAt, status: r.status,
      })),
    };
  }

  async function approveSignup(targetUid) {
    requireAdmin();
    const req = await db.get('signupRequests', targetUid);
    if (!req || req.status !== 'pending') throw err('এই অনুরোধটি অপেক্ষমাণ নেই।', 404);
    await db.update('users', targetUid, { approved: true });
    await db.update('signupRequests', targetUid, { status: 'approved', decidedAt: Date.now() });
    await pushNotif(targetUid, {
      type: 'signup_approved', from: 'miraj28',
      text: 'অ্যাডমিন আপনার অ্যাকাউন্ট অনুমোদন করেছেন। এখন অ্যাপটি ব্যবহার করতে পারবেন।',
    });
    return { ok: true, approved: true };
  }

  async function rejectSignup(targetUid) {
    requireAdmin();
    const req = await db.get('signupRequests', targetUid);
    if (!req || req.status !== 'pending') throw err('এই অনুরোধটি অপেক্ষমাণ নেই।', 404);
    await db.update('signupRequests', targetUid, { status: 'rejected', decidedAt: Date.now() });
    await pushNotif(targetUid, {
      type: 'signup_rejected', from: 'miraj28',
      text: 'অ্যাডমিন আপনার সাইন আপের অনুরোধ প্রত্যাখ্যান করেছেন।',
    });
    // The account stays as it is — unapproved and unusable — and is
    // NOT deleted: only the account owner may delete their own Auth
    // account, and the client cannot delete another user's.
    return { ok: true, approved: false };
  }

  /* Cancel my own pending signup: delete my profile docs + the pending
   * request, then delete my own Auth account (best effort — Firebase
   * may refuse an old session with auth/requires-recent-login, in
   * which case the docs are gone and the account stays until the admin
   * removes it from the Firebase console) and sign out. Only a
   * still-pending account can cancel; an approved account logs out
   * instead. Returns accountDeleted so the UI can say plainly what
   * happened. */
  async function cancelSignupRequest() {
    const user = await requireMe();
    if (user.approved !== false) throw err('আপনার অ্যাকাউন্ট ইতিমধ্যে অনুমোদিত।', 400);
    const req = await db.get('signupRequests', user.uid);
    if (!req || req.status !== 'pending') throw err('বাতিল করার মতো কোনো অপেক্ষমাণ অনুরোধ নেই।', 404);
    await db.delete('signupRequests', user.uid);
    await db.delete('usernames', user.username);
    await db.delete('users', user.uid);
    await db.delete('teams', user.uid);
    await db.delete('notifications', user.uid);
    let accountDeleted = false;
    if (typeof auth.deleteAccount === 'function') {
      try { await auth.deleteAccount(); accountDeleted = true; } catch (e) { /* stale session — docs are gone, sign out below */ }
    }
    try { await auth.signOut(); } catch (e) { /* already signed out by the delete */ }
    return { ok: true, accountDeleted };
  }

  /* ================= teams ================= */

  async function getTeamState() {
    const user = await requireMe();
    const ownTeam = await teamView(user.uid);
    const joined = [];
    for (const ownerUid of user.teams || [user.uid]) {
      if (ownerUid === user.uid) continue;
      const t = await teamView(ownerUid);
      if (t) joined.push(t);
    }
    const pendingCount = (ownTeam?.requests || []).filter((r) => r.status === 'pending').length;
    return { ok: true, ownTeam, joinedTeams: joined, outgoing: user.outgoing || [], pendingCount };
  }

  async function renameTeam(name) {
    const user = await requireMe();
    name = (name || '').trim();
    if (!name || name.length > 60) throw err('টিমের নাম দিন (সর্বোচ্চ ৬০ অক্ষর)।', 400);
    await db.update('teams', user.uid, { name });
    return { ok: true, team: await teamView(user.uid) };
  }

  async function removeMember(memberUsername) {
    const user = await requireMe();
    const member = (memberUsername || '').trim().toLowerCase();
    if (member === user.username) throw err('নিজেকে সরানো যাবে না।', 400);
    const team = await db.get('teams', user.uid);
    const claim = await db.get('usernames', member);
    if (!claim || !(team.members || []).includes(claim.uid)) {
      throw err('এই সদস্য টিমে নেই।', 404);
    }
    const members = (team.members || []).filter((m) => m !== claim.uid);
    const requests = (team.requests || []).map((r) =>
      r.fromUsername === member && r.status === 'approved' ? { ...r, status: 'rejected' } : r);
    await db.set('teams', user.uid, { members, requests }, { merge: true });
    const mu = await db.get('users', claim.uid);
    if (mu) {
      await db.set('users', claim.uid, {
        teams: (mu.teams || []).filter((t) => t !== user.uid),
      }, { merge: true });
      await pushNotif(claim.uid, { type: 'removed', text: user.name + ' আপনাকে টিম থেকে সরিয়েছেন।', from: user.username });
    }
    return { ok: true, team: await teamView(user.uid) };
  }

  async function leaveTeam(ownerUsername) {
    const user = await requireMe();
    const owner = (ownerUsername || '').trim().toLowerCase();
    if (owner === user.username) throw err('নিজের টিম ছাড়া যাবে না।', 400);
    const claim = await db.get('usernames', owner);
    const team = claim ? await db.get('teams', claim.uid) : null;
    if (!team || !(team.members || []).includes(user.uid)) {
      throw err('আপনি এই টিমের সদস্য নন।', 404);
    }
    await db.set('teams', claim.uid, {
      members: (team.members || []).filter((m) => m !== user.uid),
    }, { merge: true });
    await db.set('users', user.uid, {
      teams: (user.teams || []).filter((t) => t !== claim.uid),
      outgoing: (user.outgoing || []).filter((o) => o.to !== owner),
    }, { merge: true });
    await pushNotif(claim.uid, { type: 'left', text: user.name + ' টিম ছেড়েছেন।', from: user.username });
    return { ok: true };
  }

  /* ================= join ================= */

  async function requestJoinByUsername(targetUsername) {
    const user = await requireMe();
    const target = (targetUsername || '').trim().toLowerCase();
    if (!target) throw err('ইউজারনেম দিন।', 400);
    if (target === user.username) throw err('নিজের টিমে যোগ দেওয়ার দরকার নেই — এটাই আপনার টিম।', 400);
    const claim = await db.get('usernames', target);
    if (!claim) throw err('এই ইউজারনেমের কোনো রাইডার পাওয়া যায়নি।', 404);
    const team = await db.get('teams', claim.uid);
    if (!team) throw err('টিম পাওয়া যায়নি।', 404);
    if ((team.members || []).includes(user.uid)) {
      throw err('আপনি ইতিমধ্যে এই টিমের সদস্য।', 400);
    }
    if ((team.requests || []).some((r) => r.fromUid === user.uid && r.status === 'pending')) {
      throw err('অনুরোধ ইতিমধ্যে অপেক্ষমাণ আছে।', 400);
    }
    const requests = [...(team.requests || []), {
      fromUid: user.uid, fromUsername: user.username, status: 'pending', ts: Date.now(),
    }];
    await db.set('teams', claim.uid, { requests }, { merge: true });
    // Keep the exact notification entry that was just sent, inside my
    // outgoing record — cancelJoinRequest needs it to arrayRemove the
    // notification from the owner's doc without reading that doc
    // (which the rules forbid for anyone but the owner).
    const notifRes = await pushNotif(claim.uid, {
      type: 'join_request', from: user.username,
      text: user.name + ' (@' + user.username + ') আপনার টিমে যোগ দিতে চায়।',
    });
    const outgoing = (user.outgoing || []).filter((o) => o.to !== target);
    outgoing.push({ to: target, toName: claim.name, status: 'pending', ts: Date.now(), notif: notifRes.items[0] });
    await db.set('users', user.uid, { outgoing }, { merge: true });
    return { ok: true, message: 'অনুরোধ পাঠানো হয়েছে। অনুমোদনের অপেক্ষায় আছে।' };
  }

  async function respondToRequest(fromUsername, approve) {
    const user = await requireMe();
    const from = (fromUsername || '').trim().toLowerCase();
    const team = await db.get('teams', user.uid);
    const reqItem = (team.requests || []).find((r) => r.fromUsername === from && r.status === 'pending');
    if (!reqItem) throw err('এই অনুরোধটি অপেক্ষমাণ নেই।', 404);
    reqItem.status = approve ? 'approved' : 'rejected';
    reqItem.decidedAt = Date.now();
    const members = [...(team.members || [])];
    if (approve && !members.includes(reqItem.fromUid)) members.push(reqItem.fromUid);
    await db.set('teams', user.uid, { requests: team.requests, members }, { merge: true });
    const ru = await db.get('users', reqItem.fromUid);
    if (ru) {
      const outgoing = (ru.outgoing || []).map((o) =>
        o.to === user.username ? { ...o, status: approve ? 'approved' : 'rejected' } : o);
      const teams = [...(ru.teams || [])];
      if (approve && !teams.includes(user.uid)) teams.push(user.uid);
      await db.set('users', reqItem.fromUid, { outgoing, teams }, { merge: true });
      await pushNotif(reqItem.fromUid, {
        type: approve ? 'join_approved' : 'join_rejected', from: user.username,
        text: approve
          ? user.name + ' আপনার টিমে যোগ দেওয়ার অনুরোধ অনুমোদন করেছেন।'
          : user.name + ' আপনার টিমে যোগ দেওয়ার অনুরোধ প্রত্যাখ্যান করেছেন।',
      });
    }
    return { ok: true, approved: approve };
  }

  /* Withdraw a join request I sent (outgoing). Only my OWN pending
   * request can be cancelled: the lookup matches fromUid == my uid,
   * so another rider's request can never be removed through this
   * function. Cancelling a request that does not exist (already
   * decided, already withdrawn, or never sent) is a clear 404.
   * Cleans up the owner's pending list, my outgoing list, and —
   * best-effort — the join_request notification in the owner's doc
   * (arrayRemove with the exact entry stored when the request was
   * sent; entries sent before that was stored simply skip this). */
  async function cancelJoinRequest(ownerUsername) {
    const user = await requireMe();
    const owner = (ownerUsername || '').trim().toLowerCase();
    if (!owner) throw err('ইউজারনেম দিন।', 400);
    if (owner === user.username) throw err('নিজের টিমের অনুরোধ বাতিল করা যায় না।', 400);
    const claim = await db.get('usernames', owner);
    const team = claim ? await db.get('teams', claim.uid) : null;
    if (!team) throw err('টিম পাওয়া যায়নি।', 404);
    const req = (team.requests || []).find((r) => r.fromUid === user.uid && r.status === 'pending');
    if (!req) throw err('এই অনুরোধটি অপেক্ষমাণ নেই।', 404);
    const requests = (team.requests || []).filter((r) => r !== req);
    await db.set('teams', claim.uid, { requests }, { merge: true });
    const outEntry = (user.outgoing || []).find((o) => o.to === owner && o.status === 'pending');
    const outgoing = (user.outgoing || []).filter((o) => !(o.to === owner && o.status === 'pending'));
    await db.set('users', user.uid, { outgoing }, { merge: true });
    if (outEntry && outEntry.notif && typeof db.removeFromArray === 'function') {
      try { await db.removeFromArray('notifications', claim.uid, 'items', outEntry.notif); } catch (e) { /* best-effort */ }
    }
    return { ok: true, message: 'অনুরোধ বাতিল করা হয়েছে।' };
  }

  /* ================= location ================= */

  async function updateLocation({ lat, lng, accuracy, speed, heading: bodyHeading, deliveryOn, alertRadius }) {
    const user = await requireMe();
    lat = Number(lat); lng = Number(lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      throw err('অবৈধ অবস্থান।', 400);
    }
    deliveryOn = deliveryOn === true;
    const now = Date.now();
    const date = todayStr();
    const sharedWith = [...await myTeamUids(user)];
    const heading = bodyHeading == null ? null
      : (Number.isFinite(Number(bodyHeading)) ? Number(bodyHeading) : null);
    const loc = {
      uid: user.uid, username: user.username, lat, lng,
      accuracy: Number(accuracy) || null, speed: Number(speed) || null,
      heading, deliveryOn, updatedAt: now, sharedWith,
    };
    await db.set('locations', user.uid, loc);
    const trackId = user.uid + '_' + date;
    let track = await db.get('tracks', trackId);
    if (!track) track = { uid: user.uid, username: user.username, date, points: [], totalKm: 0, sharedWith };
    const last = track.points[track.points.length - 1];
    let appended = false;
    if (!last) {
      track.points.push({ lat, lng, ts: now, speed: loc.speed });
      appended = true;
    } else {
      const movedKm = haversineKm(last.lat, last.lng, lat, lng);
      if (movedKm * 1000 >= TRACK_MIN_DIST_M || now - last.ts >= TRACK_MIN_TIME_MS) {
        track.totalKm += movedKm;
        track.points.push({ lat, lng, ts: now, speed: loc.speed });
        appended = true;
      }
    }
    if (appended) {
      track.sharedWith = sharedWith;
      await db.set('tracks', trackId, track);
    }
    const nearby = [];
    if (deliveryOn) {
      const radiusM = Math.min(1000, Math.max(200, Number(alertRadius) || 500));
      const teammates = await myTeamUids(user);
      for (const otherUid of teammates) {
        if (otherUid === user.uid) continue;
        const oLoc = await db.get('locations', otherUid);
        if (!oLoc || !oLoc.deliveryOn || now - oLoc.updatedAt > LIVE_MAX_AGE_MS) continue;
        const dKm = haversineKm(lat, lng, oLoc.lat, oLoc.lng);
        if (dKm * 1000 <= radiusM) {
          const otherUser = await db.get('users', otherUid);
          const mateName = otherUser ? otherUser.name : oLoc.username;
          const distM = Math.round(dKm * 1000);
          // Cooldown FIRST, geocode only if an alert will actually fire —
          // otherwise every fix would burn a Nominatim call for nothing.
          // text is null while cooling down, so the client toasts / sounds
          // at most once per 5 min per teammate (sound ONCE).
          const keyMe = otherUid + '>' + user.uid; // alert to me, about the mate
          const keyMate = user.uid + '>' + otherUid; // alert to the mate, about me
          const fireMe = now - (nearbyAlertAt.get(keyMe) || 0) >= ALERT_COOLDOWN_MS;
          const fireMate = now - (nearbyAlertAt.get(keyMate) || 0) >= ALERT_COOLDOWN_MS;
          let textForMe = null;
          if (fireMe) {
            const roadMate = await geocodeRoad(oLoc.lat, oLoc.lng);
            textForMe = formatNearbyAlert(mateName, distM, roadMate, oLoc.speed, oLoc.heading);
            nearbyAlertAt.set(keyMe, now);
            await pushNotif(user.uid, {
              type: 'nearby', from: oLoc.username, text: textForMe,
            });
          }
          if (fireMate) {
            const roadMe = await geocodeRoad(lat, lng);
            const textForMate = formatNearbyAlert(user.name, distM, roadMe, loc.speed, loc.heading);
            nearbyAlertAt.set(keyMate, now);
            await pushNotif(otherUid, {
              type: 'nearby', from: user.username, text: textForMate,
            });
          }
          nearby.push({
            uid: otherUid, username: oLoc.username, name: mateName, distanceM: distM,
            lat: oLoc.lat, lng: oLoc.lng, speed: oLoc.speed ?? null, heading: oLoc.heading ?? null,
            text: textForMe,
          });
        }
      }
    }
    return { ok: true, appended, todayKm: track.totalKm, nearby };
  }

  /* ================= route-history batch append =================
   * The WS live path sends fixes at 1 Hz, but the route history must
   * not become one Firestore write per second: the web client buffers
   * fixes locally (public/track-batch.js) and flushes them here in
   * batches — one db.set per flush. The SAME >=10 m / >=45 s gate as
   * updateLocation() is applied per point, in arrival order, so a
   * batch append records exactly what the per-fix path would have
   * recorded (minus the extra writes). Invalid points are skipped;
   * totalKm only grows by accepted legs. */

  async function appendTrackPoints(points, opts) {
    const user = await requireMe();
    const date = (opts && opts.date) || todayStr();
    const sharedWith = [...await myTeamUids(user)];
    const trackId = user.uid + '_' + date;
    let track = await db.get('tracks', trackId);
    if (!track) track = { uid: user.uid, username: user.username, date, points: [], totalKm: 0, sharedWith };
    let last = track.points[track.points.length - 1] || null;
    let appended = 0;
    for (const p of Array.isArray(points) ? points : []) {
      if (!p) continue;
      const lat = Number(p.lat), lng = Number(p.lng);
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) continue;
      const ts = Number.isFinite(Number(p.ts)) ? Number(p.ts) : Date.now();
      const speed = Number.isFinite(Number(p.speed)) ? Number(p.speed) : null;
      if (!last) {
        track.points.push({ lat, lng, ts, speed });
        last = track.points[track.points.length - 1];
        appended++;
        continue;
      }
      const movedKm = haversineKm(last.lat, last.lng, lat, lng);
      if (movedKm * 1000 >= TRACK_MIN_DIST_M || ts - last.ts >= TRACK_MIN_TIME_MS) {
        track.totalKm += movedKm;
        track.points.push({ lat, lng, ts, speed });
        last = track.points[track.points.length - 1];
        appended++;
      }
    }
    if (appended) {
      track.sharedWith = sharedWith;
      await db.set('tracks', trackId, track);
    }
    return { ok: true, appended, todayKm: track.totalKm };
  }

  async function getLiveTeam() {
    const user = await requireMe();
    const now = Date.now();
    const date = todayStr();
    const teammates = await myTeamUids(user);
    const riders = [];
    for (const uid of teammates) {
      const loc = await db.get('locations', uid);
      if (!loc || !loc.deliveryOn || now - loc.updatedAt > LIVE_MAX_AGE_MS) continue;
      const uDoc = await db.get('users', uid);
      riders.push({
        uid: loc.uid, username: loc.username,
        name: uDoc ? uDoc.name : loc.username,
        lat: loc.lat, lng: loc.lng,
        accuracy: loc.accuracy, speed: loc.speed, heading: loc.heading ?? null,
        updatedAt: loc.updatedAt,
        isMe: uid === user.uid,
        todayKm: await trackTotalKm(uid, date),
      });
    }
    riders.sort((a, b) => (a.isMe ? -1 : b.isMe ? 1 : a.name.localeCompare(b.name)));
    const ownTeam = await db.get('teams', user.uid);
    const pendingCount = (ownTeam?.requests || []).filter((r) => r.status === 'pending').length;
    const myLoc = await db.get('locations', user.uid);
    return { ok: true, riders, pendingCount, me: publicUser(user), myLocation: myLoc || null };
  }

  /* ================= history ================= */

  async function getHistory(date, whoUsername) {
    const user = await requireMe();
    date = (date || todayStr()).slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw err('তারিখ YYYY-MM-DD হতে হবে।', 400);
    const who = ((whoUsername || user.username) + '').trim().toLowerCase();
    let whoUid = user.uid;
    if (who !== user.username) {
      const claim = await db.get('usernames', who);
      if (!claim) throw err('এই রাইডারের ইতিহাস দেখার অনুমতি নেই।', 403);
      whoUid = claim.uid;
      const shared = await myTeamUids(user);
      if (!shared.has(whoUid)) throw err('এই রাইডারের ইতিহাস দেখার অনুমতি নেই।', 403);
    }
    const track = await db.get('tracks', whoUid + '_' + date);
    const points = track ? track.points : [];
    let totalKm = 0;
    for (let i = 1; i < points.length; i++) {
      totalKm += haversineKm(points[i - 1].lat, points[i - 1].lng, points[i].lat, points[i].lng);
    }
    const stops = computeStops(points);
    const whoDoc = await db.get('users', whoUid);
    return {
      ok: true,
      username: who,
      name: whoDoc ? whoDoc.name : who,
      date,
      totalKm: Math.round(totalKm * 100) / 100,
      stopCount: stops.length,
      stops,
      points,
      pointCount: points.length,
    };
  }

  /* ================= notifications ================= */

  async function getNotifications() {
    const user = await requireMe();
    const doc = (await db.get('notifications', user.uid)) || { items: [] };
    const unread = doc.items.filter((n) => !n.read).length;
    return { ok: true, unread, items: doc.items };
  }

  async function markNotificationsRead() {
    const user = await requireMe();
    const doc = (await db.get('notifications', user.uid)) || { items: [] };
    doc.items = doc.items.map((n) => ({ ...n, read: true }));
    await db.set('notifications', user.uid, { items: doc.items }, { merge: true });
    return { ok: true, unread: 0, items: doc.items };
  }

  return {
    signup, login, logout, session,
    hasProfile, getGooglePrefill, checkUsername, completeGoogleProfile,
    signInWithGoogleCredential, signInWithGoogleRedirect, handleGoogleRedirect,
    getApprovalStatus, listPendingSignups, approveSignup, rejectSignup, cancelSignupRequest,
    getTeamState, renameTeam, removeMember, leaveTeam,
    requestJoinByUsername, respondToRequest, cancelJoinRequest,
    updateLocation, appendTrackPoints, getLiveTeam, getHistory,
    getMyTeamOwnerUids,
    getNotifications, markNotificationsRead,
    // Road lookup for the client-side proximity toast (same Nominatim
    // geocoder the server path uses; null when no geocoder was injected).
    geocodeRoad,
    onAuthChange: auth.onAuthChange,
    currentUid: auth.currentUid,
    // May be undefined on stores without token support (e.g. the Node
    // mock store) — callers must guard with typeof === 'function'.
    getAuthTokens: auth.getTokens,
  };
}
