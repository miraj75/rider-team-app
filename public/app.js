/**
 * Rider Team — frontend (plain JS, no build step).
 * MapLibre GL JS + OpenFreeMap vector tiles with a custom light style
 * (public/positron-custom.json — Google-Maps-like colours, light theme
 * only). OSRM for road routing and route matching (free, no key).
 * Backend: Firebase (Auth + Firestore). Session is Firebase Auth,
 * persisted in the browser. See firebase-api.js.
 */
import { CONFIGURED, firebaseConfig } from './firebase-config.js';
import { createFirebaseStore } from './firebase-adapter.js';
import { createRiderApi, createNominatimGeocoder, formatNearbyAlert, proximityNotifId, ADMIN_UID } from './firebase-api.js';
import { chooseRouteGeometry, createStyleGuard, ensureRouteLayersOn, setRouteDataOn } from './route-page.js';
import { BG_ENSURE_INTERVAL_MS, backgroundStatusText, formatBridgeDiag, shouldEnsureBackground } from './bg-health.js';
import { LIVE_WS_URL } from './live-config.js';
import { MarkerGlider, chooseLivePath, connect as connectLiveSocket, createMultiRoomStore, mergeLiveRiders, LIVE_MAX_AGE_MS } from './live-socket.js';
import { createTrackBatcher } from './track-batch.js';

const API = createRiderApi(createFirebaseStore(), { geocode: createNominatimGeocoder() });
'use strict';

/* ---------- state ---------- */
const S = {
  entered: false,
  user: null,
  deliveryOn: false,
  batterySaver: false,
  radiusM: 500,
  myPos: null,          // { lat, lng, speed, ts, accuracy }
  lastSent: null,       // last fix sent to server
  riders: [],           // live teammates from getliveteam
  markers: {},          // username -> MapLibre Marker
  navCoords: null,      // live nav route as [[lat, lng], ...] (re-applied after a style change)
  histCoords: null,     // today's route as [[lat, lng], ...] (re-applied after a style change)
  baseState: null,      // live map style guard (createStyleGuard: current style + loaded styles)
  histBaseState: null,  // history map style guard
  nav: null,            // { target, targetName, route, distKm, etaMin }
  navWatch: null,
  engine: { mode: 'বন্ধ — ট্র্যাকিং অফ', intervalMs: 0, nextInSec: 0, batteryPerHour: 0 },
  engineTimer: null,
  liveTimer: null,
  notifTimer: null,
  lastAlertKey: '',
  _bgPlugin: null,      // native RiderBackgroundLocation plugin (Android only)
  _bridgeDiag: null,    // last bridge probe state (see probeBridgeDiag) — pure data for formatBridgeDiag
  _bgPending: false,    // background start is waiting on a Settings choice
  _bgEverStarted: false, // a background start succeeded at least once (permissions were granted)
  _bgLastEnsure: 0,     // ts of the last quiet background-service ensure attempt
  _bgLive: null,         // last known live state of the native service (null = unknown)
  map: null,
  historyMap: null,
  teamState: null,
  follow: true,         // camera follows the rider until a manual drag
  serverPos: null,      // my location from the server (native service), { lat, lng, accuracy, speed, ts }
  lastPos: null,        // last-known real position saved on this phone
  gpsDenied: false,
  _gpsWatchdog: null,
  headingMarker: null,  // direction arrow marker (only while moving)
  myDotMarker: null,    // own blue dot — DOM marker (see ensureMyDotMarker)
  _dotAdded: false,
  _lnPlugin: null,      // @capacitor/local-notifications plugin (Android only)
  _sysNotifAt: null,    // Map uid -> ts of last system notification (sound once per 5 min)
  _liveSocket: null,    // Cloudflare DO live socket for MY OWN team room (null when WS path is off/down)
  _liveSockets: null,   // Map teamId -> live socket, one per team I'm a member of (own + joined)
  _liveStore: null,     // Multi-room rider merge store (see live-socket.js)
  _liveFirestoreRows: null, // Last fresh Firestore rider rows (merged in while any WS room is up)
  _liveOnline: null,    // Set of uids the WS rooms report online (null = WS not in use)
  _gliders: {},         // username -> MarkerGlider (smooth marker animation)
  _myGlider: null,      // MarkerGlider for my own blue dot
  _gliderRaf: null,     // requestAnimationFrame id for the glider loop
  _trackBatcher: null,  // route-history batcher (WS path only; see track-batch.js)
};

const $ = (id) => document.getElementById(id);
const bnNum = (n) => Number(n).toLocaleString('bn-BD');
const fmtKm = (km) => (km == null ? '—' : (km < 1 ? Math.round(km * 1000) + ' মি' : km.toFixed(2) + ' কি.মি.'));
const fmtTime = (ts) => new Date(ts).toLocaleTimeString('bn-BD', { hour: '2-digit', minute: '2-digit' });
const fmtDate = (ts) => new Date(ts).toLocaleDateString('bn-BD');

function toast(msg, ms) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(t._h);
  t._h = setTimeout(() => t.classList.add('hidden'), ms || 4000);
}

/* ---------- system notifications (phone shade) for proximity alerts ----------
 * A proximity alert must reach the PHONE as a real system notification
 * (with sound), not only as an in-app toast — and it must say which road
 * the teammate is on and which direction they are going. The web engine
 * posts it while the app is open (via @capacitor/local-notifications);
 * the native foreground service posts the same text while the app is
 * closed/locked (see RiderLocationService). Both use the SAME
 * notification id per teammate (proximityNotifId, from the uid hash),
 * so the two engines can never stack two notifications or two sounds
 * for the same teammate — an update replaces the one already showing.
 * Everything here is guarded: no plugin / no permission / old APK ->
 * toast only, never a crash, never blocking delivery tracking. */
function localNotifsPlugin() {
  try {
    if (typeof window === 'undefined' || !window.Capacitor) return null;
    const Cap = window.Capacitor;
    if (typeof Cap.isNativePlatform !== 'function' || !Cap.isNativePlatform()) return null;
    if (typeof Cap.registerPlugin !== 'function') return null;
    if (!S._lnPlugin) {
      S._lnPlugin = Cap.registerPlugin('LocalNotifications', {
        web: () => ({
          schedule: async () => ({}),
          requestPermissions: async () => ({ display: 'denied' }),
        }),
      });
    }
    return S._lnPlugin;
  } catch (e) { return null; }
}

/** Post a proximity alert to the system shade. Sound ONCE per teammate
 * per 5 min (client-side cooldown, same window as the server cooldown). */
async function postProximityNotification(subjectUid, text) {
  try {
    const key = String(subjectUid || '');
    if (!key) return;
    const now = Date.now();
    if (!S._sysNotifAt) S._sysNotifAt = new Map();
    const last = S._sysNotifAt.get(key) || 0;
    if (now - last < 5 * 60 * 1000) return;
    const plugin = localNotifsPlugin();
    if (!plugin || typeof plugin.schedule !== 'function') return; // toast only
    await plugin.schedule({
      notifications: [{
        id: proximityNotifId(key),
        title: 'Rider Team',
        body: text,
        sound: 'default',
        autoCancel: true,
      }],
    });
    S._sysNotifAt.set(key, now);
  } catch (e) { console.warn('system notification failed', e); }
}

/** Android 13+ needs POST_NOTIFICATIONS at runtime. Ask once when
 * Delivery turns on; a denial only means toasts, never a block. */
async function requestNotifPermission() {
  try {
    const plugin = localNotifsPlugin();
    if (!plugin || typeof plugin.requestPermissions !== 'function') return false;
    const res = await plugin.requestPermissions();
    return !!(res && (res.display === 'granted' || res.granted === true));
  } catch (e) { console.warn('notification permission request failed', e); return false; }
}

/** Enriched proximity alert for the client-side (refreshLive) path:
 * road via Nominatim + heading -> Bengali compass, then toast + system
 * notification. A failed lookup falls back to name + distance. */
async function fireProximityAlert(mate, distanceM) {
  let text = mate.name + ' তোমার কাছে আছে (' + distanceM + ' মি)';
  try {
    const road = (typeof API.geocodeRoad === 'function') ? await API.geocodeRoad(mate.lat, mate.lng) : null;
    text = formatNearbyAlert(mate.name, distanceM, road, mate.speed, mate.heading);
  } catch (e) { /* fallback text above */ }
  toast('⚠️ ' + text);
  postProximityNotification(mate.uid || mate.username, text);
}

/* ---------- API (Firebase — same calls, same shapes as the old /api/*) ---------- */
async function api(path, body, method) {
  const a = body && body.action;
  try {
    let data;
    if (path === '/api/signup') {
      if (a === 'approvalstatus') data = await API.getApprovalStatus();
      else if (a === 'listpending') data = await API.listPendingSignups();
      else if (a === 'approvesignup') data = await API.approveSignup(body.uid);
      else if (a === 'rejectsignup') data = await API.rejectSignup(body.uid);
      else if (a === 'cancelsignup') data = await API.cancelSignupRequest();
      else data = await API.signup(body);
    }
    else if (path === '/api/login') data = await API.login(body);
    else if (path === '/api/logout') data = await API.logout();
    else if (path === '/api/session') data = await API.session();
    else if (path === '/api/google') {
      if (a === 'prefill') data = await API.getGooglePrefill();
      else if (a === 'hasprofile') data = await API.hasProfile();
      else if (a === 'checkusername') data = await API.checkUsername(body.username);
      else if (a === 'completeprofile') data = await API.completeGoogleProfile(body);
      else if (a === 'credential') data = await API.signInWithGoogleCredential(body.idToken);
      else if (a === 'redirect') data = await API.signInWithGoogleRedirect();
      else if (a === 'redirectresult') data = await API.handleGoogleRedirect();
      else throw new Error('অজানা action।');
    } else if (path === '/api/team') {
      if (a === 'getteamstate') data = await API.getTeamState();
      else if (a === 'renameteam') data = await API.renameTeam(body.name);
      else if (a === 'removemember') data = await API.removeMember(body.member);
      else if (a === 'leaveteam') data = await API.leaveTeam(body.owner);
      else throw new Error('অজানা action।');
    } else if (path === '/api/join') {
      if (a === 'requestjoinbyusername') data = await API.requestJoinByUsername(body.username);
      else if (a === 'respondtorequest') data = await API.respondToRequest(body.from, body.decision === 'approve');
      else if (a === 'canceljoinrequest') data = await API.cancelJoinRequest(body.owner);
      else throw new Error('অজানা action।');
    } else if (path === '/api/location') {
      if (a === 'getliveteam') data = await API.getLiveTeam();
      else if (a === 'updatelocation') data = await API.updateLocation(body);
      else throw new Error('অজানা action।');
    } else if (path === '/api/history') data = await API.getHistory(body.date, body.username);
    else if (path === '/api/notifications') {
      if (a === 'markread') data = await API.markNotificationsRead();
      else data = await API.getNotifications();
    } else throw new Error('অজানা API: ' + path);
    return data;
  } catch (e) {
    throw new Error(e.message || 'কিছু একটা ভুল হয়েছে।');
  }
}

function haversineKm(a, b) {
  const R = 6371, dLa = (b.lat - a.lat) * Math.PI / 180, dLo = (b.lng - a.lng) * Math.PI / 180;
  const s = Math.sin(dLa / 2) ** 2 + Math.cos(a.lat * Math.PI / 180) * Math.cos(b.lat * Math.PI / 180) * Math.sin(dLo / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

/* ---------- auth ---------- */
let authMode = 'login';
function setAuthMode(mode) {
  authMode = mode;
  $('tabLogin').classList.toggle('active', mode === 'login');
  $('tabSignup').classList.toggle('active', mode === 'signup');
  $('nameLabel').classList.toggle('hidden', mode !== 'signup');
  $('authSubmit').textContent = mode === 'signup' ? 'সাইন আপ করুন' : 'লগ ইন';
  $('authError').classList.add('hidden');
}
$('tabLogin').onclick = () => setAuthMode('login');
$('tabSignup').onclick = () => setAuthMode('signup');

$('authForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('authSubmit');
  btn.disabled = true;
  $('authError').classList.add('hidden');
  try {
    const body = {
      username: $('usernameInput').value.trim(),
      password: $('passwordInput').value,
    };
    if (authMode === 'signup') body.name = $('nameInput').value.trim();
    const data = await api(authMode === 'signup' ? '/api/signup' : '/api/login', body);
    S.user = data.user;
    cacheProfile(data.user);
    // Entry gate: a new account waits for admin approval instead of
    // entering the app (see gateToApp). A failed status read (offline)
    // is an error, not a silent entry — the user retries the login.
    const gate = await gateToApp();
    if (gate.error) throw new Error(gate.error.message || 'অনুমোদনের স্থিতি যাচাই করা যায়নি। আবার চেষ্টা করুন।');
  } catch (err) {
    $('authError').textContent = err.message;
    $('authError').classList.remove('hidden');
  } finally {
    btn.disabled = false;
  }
});

/* ---------- signup approval: waiting screen + entry gate ----------
 * A new account starts unapproved (approved: false). Until the admin
 * approves it, the user waits here — the main app never opens. A
 * missing `approved` field means approved (accounts created before
 * this feature keep working). A rejected request shows the rejection
 * on this same screen; the account stays unusable until the user
 * cancels it and signs up again. */
function showWaiting(status) {
  if (status && status.username) {
    S.user = { uid: API.currentUid(), name: status.name || '', username: status.username };
  }
  $('waitingUsername').textContent = status && status.username ? '@' + status.username : '—';
  const rejected = status && status.signupStatus === 'rejected';
  $('waitingStatus').textContent = rejected
    ? 'অ্যাডমিন আপনার সাইন আপের অনুরোধ প্রত্যাখ্যান করেছেন। নতুন ইউজারনেম দিয়ে আবার সাইন আপ করতে চাইলে নিচে অনুরোধ বাতিল করুন।'
    : 'আপনার অনুরোধ অ্যাডমিনের কাছে পাঠানো হয়েছে। অনুমোদন পেলেই অ্যাপটি ব্যবহার করতে পারবেন।';
  $('waitingError').classList.add('hidden');
  showView('waiting');
}

// The gate every entry path goes through. Returns { entered: true }
// once the app is open, { waiting: true } on the waiting screen,
// { noProfile: true } for a Google user who still needs the one-time
// username setup, or { error } when the status could not be read
// (offline) — the caller decides what to do with that.
async function gateToApp() {
  let st;
  try {
    st = await api('/api/signup', { action: 'approvalstatus' });
  } catch (e) {
    return { entered: false, error: e };
  }
  if (!st.hasProfile) return { entered: false, noProfile: true };
  if (st.approved) {
    S.user = { uid: API.currentUid(), name: st.name, username: st.username };
    cacheProfile(S.user);
    enterApp();
    return { entered: true };
  }
  showWaiting(st);
  return { entered: false, waiting: true };
}

// Leave the main app for the waiting screen (used when a session
// restored from cache turns out to be unapproved once the network
// is back). Mirrors the logout cleanup, minus the reload.
function exitToWaiting(status) {
  S.entered = false;
  clearInterval(S.liveTimer); clearInterval(S.notifTimer); clearInterval(S.engineTimer);
  if (S.navWatch != null) navigator.geolocation.clearWatch(S.navWatch);
  showWaiting(status);
}

$('waitingRefreshBtn').onclick = async () => {
  const btn = $('waitingRefreshBtn');
  btn.disabled = true;
  $('waitingError').classList.add('hidden');
  try {
    const st = await api('/api/signup', { action: 'approvalstatus' });
    if (!st.hasProfile) { location.reload(); return; }
    if (st.approved) {
      S.user = { uid: API.currentUid(), name: st.name, username: st.username };
      cacheProfile(S.user);
      enterApp();
    } else {
      showWaiting(st);
      toast('এখনো অনুমোদন হয়নি।');
    }
  } catch (e) {
    $('waitingError').textContent = e.message || 'স্থিতি যাচাই করা যায়নি।';
    $('waitingError').classList.remove('hidden');
  } finally { btn.disabled = false; }
};

$('waitingCancelBtn').onclick = async () => {
  if (!confirm('আপনার সাইন আপের অনুরোধ বাতিল হবে এবং আপনার অ্যাকাউন্ট মুছে যাবে। নিশ্চিত?')) return;
  const btn = $('waitingCancelBtn');
  btn.disabled = true;
  $('waitingError').classList.add('hidden');
  try {
    const res = await api('/api/signup', { action: 'cancelsignup' });
    clearCachedProfile();
    if (res && res.accountDeleted === false) {
      // Docs + request are gone, but the Auth account could not be
      // deleted from this session (stale login) — say so plainly.
      alert('অনুরোধ বাতিল হয়েছে, তবে অ্যাকাউন্টটি পুরোপুরি মোছা যায়নি। অ্যাডমিনকে জানান — তিনি Firebase থেকে অ্যাকাউন্টটি মুছে দেবেন।');
    }
    location.reload();
  } catch (e) {
    $('waitingError').textContent = e.message || 'বাতিল করা যায়নি।';
    $('waitingError').classList.remove('hidden');
  } finally { btn.disabled = false; }
};

$('waitingLogoutBtn').onclick = async () => {
  try { await api('/api/logout', {}); } catch (e) { /* ignore */ }
  clearCachedProfile();
  location.reload();
};

/* ---------- session restore ----------
 * Firebase Auth persists the login in the browser, but the old boot()
 * showed the login form until API.session() (a network read) succeeded —
 * one slow/failed read on a cold start left the user staring at the
 * login screen, looking logged out. Now: show a loading state, enter
 * immediately from the cached profile when auth resolves, and refresh
 * the real profile in the background with retries. */
const PROFILE_KEY = 'riderteam.profile';
function cacheProfile(user) {
  try {
    if (typeof window !== 'undefined' && window.localStorage && user && user.uid) {
      window.localStorage.setItem(PROFILE_KEY, JSON.stringify({ uid: user.uid, name: user.name, username: user.username }));
    }
  } catch (e) { /* private mode etc. — login still works, just no cache */ }
}
function readCachedProfile() {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const p = JSON.parse(window.localStorage.getItem(PROFILE_KEY) || 'null');
      if (p && p.uid) return p;
    }
  } catch (e) { /* corrupted cache — fall through to uid-only entry */ }
  return null;
}
function clearCachedProfile() {
  try { if (typeof window !== 'undefined' && window.localStorage) window.localStorage.removeItem(PROFILE_KEY); } catch (e) {}
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function showView(which) {
  $('loadingView').classList.toggle('hidden', which !== 'loading');
  $('authView').classList.toggle('hidden', which !== 'auth');
  $('setupView').classList.toggle('hidden', which !== 'setup');
  $('waitingView').classList.toggle('hidden', which !== 'waiting');
  $('mainView').classList.toggle('hidden', which !== 'main');
}

/* ---------- Google sign-in + one-time username ----------
 * Android (native plugin): the plugin signs in with Google natively
 * (skipNativeAuth — it does NOT sign into native Firebase Auth) and
 * returns the Google ID token; the JS SDK signs in with that token.
 * Web/desktop (no plugin): the redirect flow. Either way the user
 * lands in Firebase Auth — then, if the Rider Team profile does not
 * exist yet, they must pick a username ONCE before entering. The
 * username can never be changed afterwards (no UI, no API, rules). */
function nativeGooglePlugin() {
  try {
    if (typeof window !== 'undefined' && window.Capacitor
      && typeof window.Capacitor.isNativePlatform === 'function'
      && window.Capacitor.isNativePlatform()) {
      return (window.Capacitor.Plugins && window.Capacitor.Plugins.FirebaseAuthentication) || null;
    }
  } catch (e) { /* no Capacitor — web fallback below */ }
  return null;
}

$('googleBtn').onclick = async () => {
  const btn = $('googleBtn');
  btn.disabled = true;
  $('authError').classList.add('hidden');
  try {
    const plugin = nativeGooglePlugin();
    if (plugin) {
      const result = await plugin.signInWithGoogle();
      const idToken = result && result.credential && result.credential.idToken;
      if (!idToken) throw new Error('Google লগইন থেকে টোকেন পাওয়া যায়নি।');
      await api('/api/google', { action: 'credential', idToken });
    } else if (typeof window !== 'undefined' && window.Capacitor
      && typeof window.Capacitor.isNativePlatform === 'function' && window.Capacitor.isNativePlatform()) {
      // Old APK without the native Google plugin: the redirect flow is
      // blocked by Google inside an app WebView, so don't send the user
      // into a dead end — the new APK brings native Gmail login.
      throw new Error('Gmail লগইন নতুন APK-তে আসছে — আপাতত ইউজারনেম দিয়ে লগইন করুন।');
    } else {
      // Web/desktop: redirect flow — the page reloads into Google,
      // and boot() picks the sign-in up on return.
      await api('/api/google', { action: 'redirect' });
      return;
    }
    await afterGoogleSignIn();
  } catch (err) {
    $('authError').textContent = err.message || 'Google লগইন করা যায়নি। আবার চেষ্টা করুন।';
    $('authError').classList.remove('hidden');
  } finally {
    btn.disabled = false;
  }
};

async function afterGoogleSignIn() {
  // Signed in via Google — but the Rider Team profile may not exist yet.
  let has;
  try {
    has = await api('/api/google', { action: 'hasprofile' });
  } catch (e) {
    $('authError').textContent = e.message;
    $('authError').classList.remove('hidden');
    return;
  }
  if (has.hasProfile) {
    // Entry gate: a new Google account also waits for admin approval.
    const gate = await gateToApp();
    if (gate.error) {
      $('authError').textContent = gate.error.message || 'অনুমোদনের স্থিতি যাচাই করা যায়নি।';
      $('authError').classList.remove('hidden');
      showView('auth');
    }
    // entered or waiting is handled inside gateToApp.
  } else {
    let prefill = { displayName: null };
    try { prefill = await api('/api/google', { action: 'prefill' }); } catch (e) { /* name stays empty */ }
    showUsernameSetup(prefill.displayName);
  }
}

function showUsernameSetup(displayName) {
  showView('setup');
  if (displayName) $('setupNameInput').value = displayName;
  $('setupUsernameInput').value = '';
  $('setupAvail').textContent = '';
  $('setupAvail').className = 'avail';
  $('setupError').classList.add('hidden');
  $('setupUsernameInput').focus();
}

let setupCheckTimer = null;
$('setupUsernameInput').addEventListener('input', () => {
  const el = $('setupAvail');
  clearTimeout(setupCheckTimer);
  const v = $('setupUsernameInput').value.trim().toLowerCase();
  if (!v) { el.textContent = ''; el.className = 'avail'; return; }
  if (!/^[a-z0-9]{3,20}$/.test(v)) {
    el.textContent = '❌ ৩–২০ অক্ষর — শুধু ছোট হাতের অক্ষর (a–z) ও সংখ্যা (0–9)';
    el.className = 'avail bad';
    return;
  }
  el.textContent = 'যাচাই করা হচ্ছে…';
  el.className = 'avail';
  setupCheckTimer = setTimeout(async () => {
    try {
      const r = await api('/api/google', { action: 'checkusername', username: v });
      if ($('setupUsernameInput').value.trim().toLowerCase() !== v) return;
      el.textContent = r.available ? '✅ এই ইউজারনেমটি নেওয়া যাবে' : '❌ এই ইউজারনেমটি ইতিমধ্যে নেওয়া হয়েছে';
      el.className = 'avail ' + (r.available ? 'ok' : 'bad');
    } catch (e) { el.textContent = ''; el.className = 'avail'; }
  }, 400);
});

$('setupForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('setupSubmit');
  btn.disabled = true;
  $('setupError').classList.add('hidden');
  try {
    const data = await api('/api/google', {
      action: 'completeprofile',
      username: $('setupUsernameInput').value.trim(),
      name: $('setupNameInput').value.trim(),
    });
    cacheProfile(data.user);
    // Clean re-entry: boot() restores from the fresh cache and enters.
    location.reload();
  } catch (err) {
    $('setupError').textContent = err.message;
    $('setupError').classList.remove('hidden');
  } finally {
    btn.disabled = false;
  }
});

async function boot() {
  setAuthMode('login');
  showView('loading');
  if (!CONFIGURED) {
    $('authError').textContent = 'Firebase এখনো সেটআপ হয়নি — firebase-config.js-এ প্রজেক্টের তথ্য বসাতে হবে।';
    $('authError').classList.remove('hidden');
    showView('auth');
    return;
  }
  let resolved = false;
  const timer = setTimeout(() => { if (!resolved && !S.entered) showView('auth'); }, 8000);
  // Web Google sign-in returns here via redirect — pick the result up
  // (no-op when there was no redirect); the auth listener below does
  // the actual entry.
  try { await api('/api/google', { action: 'redirectresult' }); } catch (e) { /* ignore */ }
  API.onAuthChange(async (uid) => {
    if (!uid) {
      // Signed out (or no session): show the login form.
      resolved = true;
      clearTimeout(timer);
      if (!S.entered) showView('auth');
      return;
    }
    if (S.entered) return;
    // First run for this account (no cached profile): a Google user
    // lands here with an Auth account but no Rider Team profile yet —
    // send them to the one-time username setup instead of entering
    // with an empty profile. A failed check (offline) falls through
    // to the normal cached entry below.
    const cached = readCachedProfile();
    if (!cached || cached.uid !== uid) {
      try {
        const has = await API.hasProfile();
        if (has && !has.hasProfile) {
          let prefill = { displayName: null };
          try { prefill = await API.getGooglePrefill(); } catch (e) { /* name stays empty */ }
          resolved = true;
          clearTimeout(timer);
          showUsernameSetup(prefill.displayName);
          return;
        }
      } catch (e) { /* offline — fall through to cached entry */ }
    }
    // Approval gate — a pending account must wait, never enter. The
    // read needs the network; if it fails (offline) enter from the
    // cache as today, and the background session refresh below
    // re-checks approval as soon as the network is back.
    let approval = null;
    try { approval = await API.getApprovalStatus(); } catch (e) { approval = null; }
    if (approval && approval.hasProfile && !approval.approved) {
      resolved = true;
      clearTimeout(timer);
      showWaiting(approval);
      return;
    }
    // Enter immediately from the cached profile — never block entry on
    // the network session read.
    S.user = (cached && cached.uid === uid) ? cached : { uid, name: 'রাইডার', username: '' };
    enterApp();
    resolved = true;
    clearTimeout(timer);
    // Refresh the real profile in the background, with retries.
    for (let i = 0; i < 3; i++) {
      try {
        const data = await API.session();
        // Re-check approval now that the network is back: a cached
        // entry made while offline may turn out to be unapproved.
        let ap = null;
        try { ap = await API.getApprovalStatus(); } catch (e) { ap = null; }
        if (ap && ap.hasProfile && !ap.approved) { exitToWaiting(ap); return; }
        // session() returns the public profile (no uid) — keep the uid
        // the entry gate / cached profile already set, or the admin
        // card and the live socket lose track of who I am.
        S.user = { ...data.user, uid: API.currentUid() };
        cacheProfile(S.user);
        $('profileName').textContent = S.user.name;
        $('profileUsername').textContent = '@' + S.user.username;
        $('myUsername').textContent = '@' + S.user.username;
        setAvatar($('profileAvatar'), S.user.name);
        fillHistoryRiders();
        return;
      } catch (e) { await sleep(1500); }
    }
    // Session never came back. If the profile genuinely does not exist
    // (Google user who closed the app mid-setup), send them to the
    // one-time username setup; if the check itself fails (offline),
    // stay in the app with the cached profile.
    try {
      const has = await API.hasProfile();
      if (has && !has.hasProfile) {
        let prefill = { displayName: null };
        try { prefill = await API.getGooglePrefill(); } catch (e) { /* name stays empty */ }
        S.entered = false;
        clearInterval(S.liveTimer); clearInterval(S.notifTimer);
        showUsernameSetup(prefill.displayName);
      }
    } catch (e) { /* offline — stay in the app */ }
    // Otherwise (offline?) — stay in the app with the cached profile;
    // live/team loads retry on their own timers.
  });
}

function enterApp() {
  if (S.entered) return;
  S.entered = true;
  showView('main');
  cacheProfile(S.user);
  $('profileName').textContent = S.user.name;
  $('profileUsername').textContent = '@' + S.user.username;
  $('myUsername').textContent = '@' + S.user.username;
  setAvatar($('profileAvatar'), S.user.name);
  S.lastPos = loadLastPos();
  initMap();
  initHistoryMap();
  // The map tab is a flex column now — tell MapLibre its real size once
  // laid out, so no half-rendered map or white gap can survive.
  setTimeout(() => {
    if (S.map) S.map.resize();
    if (S.historyMap) S.historyMap.resize();
  }, 100);
  const today = new Date();
  $('historyDate').value = today.toISOString().slice(0, 10);
  ensureTrackBatcher(); // route-history batching (WS path only)
  updateLiveModeBadge(); // 'লাইভ: Firestore' until the WS path is enabled
  loadTeam();
  loadNotifs();
  refreshLive();
  S.liveTimer = setInterval(refreshLive, 15000);
  S.notifTimer = setInterval(loadNotifs, 30000);
  startGeoWatch();
  startEngine();
  restoreBackgroundService();
  refreshBgStatus();
  fillHistoryRiders();
  loadHistory(true); // today's route, right away — no need to tap "দেখুন"
}

/* If the server says Delivery was ON when the app was last used (or a
 * background service was persisted as running), turn the toggle back ON
 * and restart the service — e.g. after a phone reboot. */
async function restoreBackgroundService() {
  try {
    const live = await api('/api/location', { action: 'getliveteam' });
    const wasOn = !!(live.myLocation && live.myLocation.deliveryOn);
    const running = await bgCall('isRunning');
    if (wasOn || (running && running.running)) {
      S.deliveryOn = true;
      setDeliveryUI(true);
      startEngine();
      ensureLiveSocket(); // Delivery was ON — rejoin the WS room too
      // Quiet: app launch must never pop permission/Settings screens —
      // the manual Delivery-ON flow owns those prompts.
      startBackgroundService({ quiet: true });
    }
  } catch (e) { /* stay foreground-only */ }
}

$('logoutBtn').onclick = async () => {
  try { await api('/api/logout', {}); } catch (e) { /* ignore */ }
  await stopBackgroundService();
  clearCachedProfile();
  clearInterval(S.liveTimer); clearInterval(S.notifTimer); clearInterval(S.engineTimer);
  if (S.navWatch != null) navigator.geolocation.clearWatch(S.navWatch);
  location.reload();
};

/* ---------- tabs ---------- */
document.querySelectorAll('.nav-btn').forEach((b) => {
  b.onclick = () => {
    document.querySelectorAll('.nav-btn').forEach((x) => x.classList.remove('active'));
    b.classList.add('active');
    document.querySelectorAll('.tab-page').forEach((p) => p.classList.remove('active'));
    $('tab-' + b.dataset.tab).classList.add('active');
    if (b.dataset.tab === 'map' && S.map) setTimeout(() => S.map.resize(), 50);
    if (b.dataset.tab === 'history' && S.historyMap) {
      setTimeout(() => {
        S.historyMap.resize();
        // Show the last loaded route immediately (already fitted) —
        // the fresh load below still re-snaps + re-fits after the OSRM
        // round trip, but the user must not stare at a wrong camera
        // while that takes ~1–2 s.
        if (S.histCoords && S.histCoords.length > 1) {
          ensureHistoryOverlays(S.historyMap);
          setHistoryRoute(S.histCoords);
          fitHistoryToRoute();
        }
      }, 150);
      fillHistoryRiders();
      loadHistory(true);
    }
    if (b.dataset.tab === 'team') loadTeam();
    if (b.dataset.tab === 'profile') refreshBgStatus();
  };
});

/* Window resize / rotation changes the flex-sized map — re-measure. */
window.addEventListener('resize', () => {
  if (S.map) S.map.resize();
  if (S.historyMap) S.historyMap.resize();
});

/* ---------- map engine: MapLibre GL JS + OpenFreeMap vector tiles ----------
 * The map is a vector map, not raster tiles: the style is a real
 * MapLibre Style JSON (public/positron-custom.json) built from
 * OpenFreeMap's Positron with the user's exact light colour table
 * (background #F8F9FA, primary #FDE293, motorway/trunk #F9AB00,
 * secondary #EDEFF1, local roads #FFFFFF, parks #DDF3E2, forests
 * #C8EFD2, water #AECBFA, labels #3C4043 — see scripts/build-map-style.mjs).
 * LIGHT THEME ONLY — no dark mode anywhere.
 * The tile provider is one configurable constant per style below: swap
 * the URLs to change provider without rewriting the map code.
 * Google/Apple tiles themselves cannot be used without an API key, so
 * this keyless OSM vector style is the closest free match. Rejected
 * raster providers, all tested 2026-12-06: CARTO Voyager (needs an API
 * key — "API KEY REQUIRED" watermarks), CARTO fastly light_all (blank
 * tiles), Wikimedia osm-intl (HTTP 403), Esri World Street Map (beige),
 * OSM.de raster (white but raster, superseded by this vector map). */
const MAP_STYLE_CUSTOM = 'positron-custom.json'; // local custom light style (served from Hosting)
const MAP_STYLE_BRIGHT = 'https://tiles.openfreemap.org/styles/bright'; // OpenFreeMap bright, keyless

/* A metre-radius circle as a GeoJSON polygon (MapLibre has no circle
 * primitive) — 64 points, good enough at city zoom. */
function circlePolygon(lat, lng, radiusM, points) {
  const n = points || 64;
  const R = 6378137;
  const d = radiusM / R;
  const latR = lat * Math.PI / 180, lngR = lng * Math.PI / 180;
  const coords = [];
  for (let i = 0; i <= n; i++) {
    const brng = (i / n) * 2 * Math.PI;
    const lat2 = Math.asin(Math.sin(latR) * Math.cos(d) + Math.cos(latR) * Math.sin(d) * Math.cos(brng));
    const lng2 = lngR + Math.atan2(Math.sin(brng) * Math.sin(d) * Math.cos(latR), Math.cos(d) - Math.sin(latR) * Math.sin(lat2));
    coords.push([lng2 * 180 / Math.PI, lat2 * 180 / Math.PI]);
  }
  return { type: 'Polygon', coordinates: [coords] };
}
const EMPTY_POINTS = { type: 'FeatureCollection', features: [] };
const EMPTY_FEATURES = { type: 'FeatureCollection', features: [] };

/* Last-known real position, persisted on this phone. Used to centre the
 * map on cold start and as the geofence centre until a fresh fix arrives
 * — never a sample coordinate. */
const LASTPOS_KEY = 'riderteam.lastpos';
function loadLastPos() {
  try {
    const p = JSON.parse(window.localStorage.getItem(LASTPOS_KEY) || 'null');
    if (p && Number.isFinite(p.lat) && Number.isFinite(p.lng)
      && p.lat >= -90 && p.lat <= 90 && p.lng >= -180 && p.lng <= 180) return p;
  } catch (e) { /* no saved position */ }
  return null;
}
function saveLastPos(p) {
  try {
    window.localStorage.setItem(LASTPOS_KEY,
      JSON.stringify({ lat: p.lat, lng: p.lng, accuracy: p.accuracy || null, ts: Date.now() }));
  } catch (e) { /* storage unavailable — live position still works */ }
}
/* Best real position for the dot / camera / geofence, in priority order:
 * 1. live WebView GPS fix · 2. the server's fresh copy of my location
 * (the native background service's GPS fixes, <10 min old) · 3. the
 * last-known position saved on this phone (<24 h old). Never a sample. */
function bestPos() {
  if (S.myPos) return { ...S.myPos, source: 'gps' };
  if (S.serverPos && Date.now() - S.serverPos.ts < 10 * 60 * 1000) return { ...S.serverPos, source: 'server' };
  if (!S.lastPos) S.lastPos = loadLastPos();
  const last = S.lastPos;
  if (last && Date.now() - (last.ts || 0) < 24 * 60 * 60 * 1000) return { ...last, source: 'last' };
  return null;
}
/* One place where a fresh GPS fix is accepted: live position, saved
 * last-known position, and the "no location" banner goes away. */
function acceptFix(p) {
  S.myPos = p;
  S.lastPos = { lat: p.lat, lng: p.lng, accuracy: p.accuracy, ts: p.ts };
  saveLastPos(S.lastPos);
  hideGpsBanner();
}

/* "No location" banner (map tab) — shown instead of a fake location when
 * no real position is available at all, with a retry action. */
function showGpsBanner() { const b = $('gpsBanner'); if (b) b.classList.remove('hidden'); }
function hideGpsBanner() { const b = $('gpsBanner'); if (b) b.classList.add('hidden'); }

/* Route layers (three-layer blue, Google-Maps style) for one map.
 * prefix 'nav' = live navigation route, 'history' = today's route.
 * White casing under the light-blue underlay keeps the line readable
 * on any background; the core is wide enough to see at a glance. */
/* Route line overlays (source + white casing / light-blue underlay /
 * #1A73E8 core) — implemented in route-page.js so the logic is
 * unit-testable in Node; this keeps the single implementation. */
function ensureRouteLayers(map, prefix) { ensureRouteLayersOn(map, prefix); }
/* Set a route's data. Self-healing: if the style is loaded but the
 * route source was dropped (style reload racing this call), recreate
 * the layers first instead of silently dropping the route — a dropped
 * setRouteData was why today's route once rendered stats + pins but
 * no line at all. When the style is not loaded yet, the caller must
 * have saved the coords in S (navCoords / histCoords) so the
 * style.load handler re-applies them. */
function setRouteData(map, prefix, latlngs) {
  if (!map || !map.isStyleLoaded()) return;
  setRouteDataOn(map, prefix, latlngs);
}
function clearRouteData(map, prefix) { setRouteData(map, prefix, []); }
function setNavRoute(latlngs) { S.navCoords = latlngs; setRouteData(S.map, 'nav', latlngs); }
function clearNavRoute() { S.navCoords = null; clearRouteData(S.map, 'nav'); }
function setHistoryRoute(latlngs) { S.histCoords = latlngs; setRouteData(S.historyMap, 'history', latlngs); }
function routeBounds(latlngs) {
  let minLat = 90, maxLat = -90, minLng = 180, maxLng = -180;
  for (const [lat, lng] of latlngs) {
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
    if (lng < minLng) minLng = lng;
    if (lng > maxLng) maxLng = lng;
  }
  return [[minLng, minLat], [maxLng, maxLat]];
}
/* Fit the history map to the loaded route — only when the tab is
 * actually visible. Fitting on a hidden (0-size) container computes a
 * garbage camera (the start pin then sits at the screen edge and the
 * route can sit off-screen), and the tab-switch handler re-fits once
 * the map is sized. */
function fitHistoryToRoute() {
  if (!S.historyMap || !S.histCoords || S.histCoords.length < 2) return;
  const el = $('historyMap');
  if (!el || el.clientWidth <= 0 || el.clientHeight <= 0) return;
  if (!$('tab-history').classList.contains('active')) return;
  try { S.historyMap.fitBounds(routeBounds(S.histCoords), { padding: 40 }); } catch (e) { console.warn('fitBounds failed', e); }
}

/* Live-map overlays: geofence circle and GPS accuracy circle as canvas
 * layers (they must be fills), and the own blue dot as a DOM MARKER —
 * never a canvas circle layer. The canvas dot never appeared on the
 * real phone even though the geofence (same position source) rendered,
 * so the dot's visibility depended entirely on WebGL layer state
 * (style reloads drop all custom layers). A DOM marker sits above the
 * canvas and survives style changes — the rider name pills are DOM
 * markers too and they render fine on this phone. (Re)applied on every
 * style load — setStyle() drops all custom sources/layers, so the
 * 'style.load' handler re-adds them and restores the data from S. */
function ensureLiveOverlays(map) {
  if (!map || !map.isStyleLoaded()) return;
  ensureRouteLayers(map, 'nav');
  if (!map.getSource('geofence')) {
    map.addSource('geofence', { type: 'geojson', data: EMPTY_FEATURES });
    map.addLayer({ id: 'geofence-fill', type: 'fill', source: 'geofence', paint: { 'fill-color': '#1a73e8', 'fill-opacity': 0.06 } });
    map.addLayer({ id: 'geofence-line', type: 'line', source: 'geofence', paint: { 'line-color': '#1a73e8', 'line-width': 2, 'line-opacity': 0.7 } });
  }
  if (!map.getSource('my-accuracy')) {
    map.addSource('my-accuracy', { type: 'geojson', data: EMPTY_FEATURES });
    map.addLayer({ id: 'my-accuracy-fill', type: 'fill', source: 'my-accuracy', paint: { 'fill-color': '#1a73e8', 'fill-opacity': 0.12 } });
  }
  raiseOverlays(map);
  refreshGeofence(map);
  refreshMyDot(map);
  if (S.navCoords) setRouteData(map, 'nav', S.navCoords);
}
/* Move the overlay layers to the top of the stack (in order), so the
 * accuracy circle stays above the route lines, the geofence and every
 * base-map layer. (The blue dot itself is a DOM marker now — see
 * ensureMyDotMarker — so it is above the canvas by construction.) */
function raiseOverlays(map) {
  if (!map || !map.isStyleLoaded()) return;
  for (const id of ['geofence-fill', 'geofence-line', 'my-accuracy-fill']) {
    if (map.getLayer(id)) map.moveLayer(id);
  }
}
/* Own blue GPS dot as a DOM marker: white ring + #1A73E8 core + glow,
 * always above every map layer, never lost in a style reload. Created
 * once, moved with setLngLat on every position update; removed when no
 * real position is known at all (never a fake dot). */
function ensureMyDotMarker(map) {
  if (!map || !window.maplibregl) return;
  const bp = bestPos();
  if (!bp) {
    if (S.myDotMarker) { S.myDotMarker.remove(); S.myDotMarker = null; S._dotAdded = false; }
    return;
  }
  if (!S.myDotMarker) {
    const el = document.createElement('div');
    el.className = 'my-dot-marker';
    el.innerHTML = '<span class="my-dot-glow"></span><span class="my-dot-core"></span>';
    S.myDotMarker = new window.maplibregl.Marker({ element: el, anchor: 'center' });
  }
  // The dot glides (MarkerGlider) when a glide is in progress, so it
  // never jumps between 1 Hz fixes; otherwise it sits on bestPos.
  const glidePos = S._myGlider ? S._myGlider.positionAt(Date.now()) : null;
  const dotPos = glidePos || bp;
  S.myDotMarker.setLngLat([dotPos.lng, dotPos.lat]);
  if (!S._dotAdded) { S.myDotMarker.addTo(map); S._dotAdded = true; }
}
function ensureHistoryOverlays(map) {
  if (!map || !map.isStyleLoaded()) return;
  ensureRouteLayers(map, 'history');
  if (S.histCoords) setRouteData(map, 'history', S.histCoords);
}
function refreshGeofence(map) {
  if (!map || !map.isStyleLoaded() || !map.getSource('geofence')) return;
  const bp = bestPos();
  map.getSource('geofence').setData(bp
    ? { type: 'Feature', properties: {}, geometry: circlePolygon(bp.lat, bp.lng, S.radiusM) }
    : EMPTY_FEATURES);
}
function refreshMyDot(map) {
  if (!map) return;
  const bp = bestPos();
  // Blue dot — DOM marker (always visible, above the canvas).
  ensureMyDotMarker(map);
  // Accuracy circle — separate from the geofence radius, drawn from the
  // GPS accuracy value (clamped so a bad fix cannot cover the map).
  if (map.isStyleLoaded() && map.getSource('my-accuracy')) {
    const acc = bp && Number.isFinite(bp.accuracy) ? Math.min(Math.max(bp.accuracy, 5), 500) : null;
    map.getSource('my-accuracy').setData(bp && acc
      ? { type: 'Feature', properties: {}, geometry: circlePolygon(bp.lat, bp.lng, acc) }
      : EMPTY_FEATURES);
  }
  updateHeadingMarker(bp);
}
/* Direction arrow (rotated triangle) — only while moving with a heading.
 * The rotation is applied to a CHILD div: MapLibre owns the marker
 * element's own transform, so rotating the element itself would break
 * its positioning. */
function updateHeadingMarker(bp) {
  const show = !!(bp && S.myPos && Number.isFinite(S.myPos.heading) && (S.myPos.speed || 0) > 0.5 && S.map && window.maplibregl);
  if (!show) {
    if (S.headingMarker) { S.headingMarker.remove(); S.headingMarker = null; }
    return;
  }
  if (!S.headingMarker) {
    const el = document.createElement('div');
    el.className = 'heading-arrow';
    el.innerHTML = '<div class="heading-arrow-inner">▲</div>';
    S.headingMarker = new window.maplibregl.Marker({ element: el, anchor: 'center' })
      .setLngLat([bp.lng, bp.lat]).addTo(S.map);
  } else {
    S.headingMarker.setLngLat([bp.lng, bp.lat]);
  }
  const inner = S.headingMarker.getElement().firstChild;
  if (inner) inner.style.transform = 'rotate(' + S.myPos.heading + 'deg)';
}

/* If a style has not loaded after 12 s (e.g. the style file failed to
 * fetch), switch to the other style once instead of a blank map.
 * Guarded (see route-page.js createStyleGuard): the flip may happen
 * ONLY while the wanted style has never loaded successfully and only
 * once per map, ever. Once the custom style has loaded, the map stays
 * on it — a slow first load can no longer flip the map to the old
 * bright style minutes later, while the user is zooming around. */
function armStyleWatchdog(map, guard) {
  clearTimeout(guard.timer);
  guard.timer = null;
  if (!guard.mayWatchdogFlip(false)) return; // a style already loaded, or already flipped once — never arm
  const wanted = guard.current;
  guard.timer = setTimeout(() => {
    guard.timer = null;
    if (!map || map.isStyleLoaded() || guard.current !== wanted) return;
    if (!guard.mayWatchdogFlip(map.isStyleLoaded())) return;
    guard.flipped = true;
    const other = wanted === 'custom' ? 'bright' : 'custom';
    guard.current = other;
    map.setStyle(other === 'custom' ? MAP_STYLE_CUSTOM : MAP_STYLE_BRIGHT);
    toast('ম্যাপের ধরন বদলে দেওয়া হয়েছে।');
  }, 12000);
}
function toggleMapStyle(guard, map) {
  if (!guard || !map) return;
  const next = guard.current === 'custom' ? 'bright' : 'custom';
  guard.current = next;
  map.setStyle(next === 'custom' ? MAP_STYLE_CUSTOM : MAP_STYLE_BRIGHT);
  armStyleWatchdog(map, guard); // no-op if the target style already loaded once
}

/* ---------- map ---------- */
function createMap(containerId, center, zoom, onStyleLoad) {
  if (typeof window === 'undefined' || !window.maplibregl) {
    toast('এই ফোনে ম্যাপ দেখানো যাচ্ছে না (WebGL দরকার)।');
    return null;
  }
  let map = null;
  try {
    map = new window.maplibregl.Map({
      container: containerId,
      style: MAP_STYLE_CUSTOM,
      center: [center[1], center[0]], // MapLibre wants [lng, lat]
      zoom,
      attributionControl: { compact: true },
      maxZoom: 19,
    });
  } catch (e) {
    console.warn('map init failed', e);
    toast('ম্যাপ চালু করা যায়নি — এই ফোনে WebGL চালু আছে কি না দেখুন।');
    return null;
  }
  map.on('style.load', onStyleLoad);
  return map;
}

function initMap() {
  if (S.map) return;
  // Centre on the rider's real position (last-known first, then the
  // fresh fix) — never a hardcoded sample coordinate.
  const bp = bestPos();
  const center = bp ? [bp.lat, bp.lng] : [0, 0];
  const zoom = bp ? 15 : 2;
  S.baseState = createStyleGuard();
  S.map = createMap('map', center, zoom, () => { S.baseState.markLoaded(); ensureLiveOverlays(S.map); });
  if (!S.map) return;
  // Belt and braces: the 'load' event fires once the style AND the
  // first tiles are in — re-assert the overlays and the dot there too,
  // in case a style.load fired before the map object was ready.
  S.map.on('load', () => { ensureLiveOverlays(S.map); refreshMyDot(S.map); });
  armStyleWatchdog(S.map, S.baseState);
  S.follow = true;
  $('centerBtn').classList.add('following');
  // A manual drag turns following off — the camera must not fight the
  // user while they explore. My Location turns it back on.
  S.map.on('dragstart', () => {
    S.follow = false;
    $('centerBtn').classList.remove('following');
  });
}

function initHistoryMap() {
  if (S.historyMap) return;
  const bp = bestPos();
  const center = bp ? [bp.lat, bp.lng] : [0, 0];
  const zoom = bp ? 12 : 2;
  S.histBaseState = createStyleGuard();
  S.historyMap = createMap('historyMap', center, zoom, () => { S.histBaseState.markLoaded(); ensureHistoryOverlays(S.historyMap); });
  if (!S.historyMap) return;
  // Belt and braces (same as the live map): re-assert the route layers
  // on 'load' too, not only on 'style.load' — the route line must never
  // depend on a single event firing.
  S.historyMap.on('load', () => ensureHistoryOverlays(S.historyMap));
  armStyleWatchdog(S.historyMap, S.histBaseState);
}

/* Floating map buttons — the live map has no layers toggle any more
 * (custom Positron permanently); the history map keeps its own.
 * The maps' own MapLibre zoom control is off; these are the controls. */
$('histLayersBtn').onclick = () => toggleMapStyle(S.histBaseState, S.historyMap);
$('zoomInBtn').onclick = () => { if (S.map) S.map.zoomIn(); };
$('zoomOutBtn').onclick = () => { if (S.map) S.map.zoomOut(); };
$('histZoomInBtn').onclick = () => { if (S.historyMap) S.historyMap.zoomIn(); };
$('histZoomOutBtn').onclick = () => { if (S.historyMap) S.historyMap.zoomOut(); };

$('radiusSlider').addEventListener('input', (e) => {
  S.radiusM = Number(e.target.value);
  const label = bnNum(S.radiusM) + ' মি';
  $('radiusLabel').textContent = label;
  const badge = $('radiusBadge');
  if (badge) badge.textContent = label;
  refreshGeofence(S.map);
});

$('centerBtn').onclick = () => {
  const bp = bestPos();
  if (bp && S.map) {
    // My Location: re-enable following and fly to the real position.
    S.follow = true;
    $('centerBtn').classList.add('following');
    try { S.map.flyTo({ center: [bp.lng, bp.lat], zoom: 16 }); } catch (e) { console.warn('flyTo failed', e); }
    hideGpsBanner();
  } else {
    showGpsBanner();
    toast('এখনো আপনার অবস্থান পাওয়া যায়নি।');
  }
};

/* Retry when no location is available: ask the Android permission
 * natively first (system dialog — more reliable than the WebView prompt),
 * then restart the watch. */
$('gpsRetryBtn').onclick = async () => {
  await bgCall('requestFineLocation');
  S.gpsDenied = false;
  hideGpsBanner();
  startGeoWatch(true);
  toast('অবস্থানের অনুমতি চাওয়া হচ্ছে…');
};

/* Marker map key: username normally; a WS rider whose name has not
 * been enriched from Firestore yet has no username, so the uid stands
 * in (two such riders must never share one marker). */
function markerKey(r) {
  return (r && r.username) ? r.username : ('uid:' + (r ? r.uid : ''));
}

/* Name pill shown on the map for one rider (HTML marker content).
 * While the WS path is live, a green presence dot marks riders the
 * room reports online right now. */
function riderMarkerHtml(r) {
  const dot = isRiderWsOnline(r) ? '<span class="presence-dot" title="অনলাইন"></span>' : '';
  return '<div style="position:relative;background:' + (r.isMe ? '#0b5fff' : '#0a8a3f') + ';color:#fff;border-radius:999px;padding:4px 8px;font-size:12px;font-weight:700;white-space:nowrap;border:2px solid #fff;box-shadow:0 1px 6px rgba(0,0,0,.4)">' + dot + escapeHtml(r.name) + '</div>';
}

function renderRiders() {
  // The rider LIST lived in the live-map bottom sheet — that sheet was
  // removed (members live in the Team tab now). What remains here is
  // the rider MARKERS on the map (tap opens the rider card) plus the
  // own blue dot / geofence refresh.
  if (S.map) {
    // Remove markers for riders no longer live
    const liveKeys = new Set(S.riders.map((r) => markerKey(r)));
    for (const u of Object.keys(S.markers)) {
      if (!liveKeys.has(u)) { S.markers[u].remove(); delete S.markers[u]; }
    }
    for (const r of S.riders) {
      // My own name marker follows my live GPS fix, not the last server
      // position — the server doc can be minutes stale after I move, which
      // left the name sitting at the old place while the blue dot moved.
      const pos = (r.isMe && S.myPos) ? [S.myPos.lat, S.myPos.lng] : [r.lat, r.lng];
      // Smooth animation: the marker GLIDES toward the new fix over
      // 1 s (MarkerGlider) instead of jumping. The rAF loop moves it;
      // without requestAnimationFrame it is placed directly.
      const glider = gliderFor(markerKey(r), { lat: pos[0], lng: pos[1] });
      if (S.markers[markerKey(r)]) {
        if (typeof requestAnimationFrame !== 'function') {
          S.markers[markerKey(r)].setLngLat([pos[1], pos[0]]);
        }
        S.markers[markerKey(r)].getElement().innerHTML = riderMarkerHtml(r);
      } else {
        const el = document.createElement('div');
        el.className = 'rider-marker';
        el.innerHTML = riderMarkerHtml(r);
        const marker = new window.maplibregl.Marker({ element: el, anchor: 'center' })
          .setLngLat([pos[1], pos[0]]).addTo(S.map);
        marker.getElement().addEventListener('click', () => openRiderCard(r));
        S.markers[markerKey(r)] = marker;
        // A fresh marker starts exactly on its fix (glider initialised
        // to the same position above), so the first frame never jumps.
        void glider;
      }
    }
    startGliderLoop();
    // My blue dot + radius circle follow live GPS (GeoJSON overlays).
    ensureLiveOverlays(S.map);
    refreshMyDot(S.map);
    refreshGeofence(S.map);
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/* ---------- avatars ----------
 * There are no profile photos in the system, so members get a coloured
 * initial-letter circle (deterministic colour per name). */
function initials(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  const first = parts[0][0] || '?';
  const last = parts.length > 1 ? (parts[parts.length - 1][0] || '') : '';
  return (first + last).toUpperCase();
}
function avatarColor(name) {
  let h = 0;
  for (const ch of String(name || '')) h = (h * 31 + ch.codePointAt(0)) % 360;
  return 'hsl(' + h + ', 62%, 42%)';
}
function setAvatar(el, name) {
  if (!el) return;
  el.textContent = initials(name);
  el.style.background = avatarColor(name);
}

/* ---------- Cloudflare Durable Objects live socket (WS path) ----------
 * Disabled by default: LIVE_WS_URL is '' in live-config.js, so the app
 * runs exactly as before on Firestore. When the Worker exists, one
 * line in live-config.js enables the WS path — and ONLY while the
 * socket is actually connected (chooseLivePath). If the socket is
 * down, unreachable, or the URL is empty, every send/receive falls
 * back to the Firestore live path (refreshLive / sendLocation)
 * unchanged — Cloudflare being down never breaks live tracking.
 * MULTI-ROOM (Dec 2026): I join the room of EVERY team I'm a member
 * of (own team + joined teams, via API.getMyTeamOwnerUids), one
 * socket per room; every room feeds the same merge store, so a fix
 * from any room lands in the same S.riders and no room can hide a
 * teammate the Firestore path still sees — refreshLive merges the
 * fresh Firestore rows in, fresher fix wins (mergeLiveRiders), and a
 * room whose socket is down falls back to Firestore rather than
 * vanishing. liveMode() still keys off the OWN-team socket only.
 * Presence: the rooms' state/join/leave feed S._liveOnline (uids);
 * markers get a green presence dot while WS-live (see
 * riderMarkerHtml), and the Team tab's online avatar dot already
 * follows S.riders, which the WS handlers keep populated. */
function liveWsEnabled() {
  return typeof LIVE_WS_URL === 'string' && LIVE_WS_URL.length > 0;
}
function liveMode() {
  return chooseLivePath({ wsUrl: LIVE_WS_URL, socketConnected: !!(S._liveSocket && S._liveSocket.isConnected()) });
}
function updateLiveModeBadge() {
  const el = $('liveModeBadge');
  if (!el) return;
  const m = liveMode();
  el.textContent = m === 'ws' ? '⚡ লাইভ: WS' : 'লাইভ: Firestore';
  el.classList.toggle('ws', m === 'ws');
}
function isRiderWsOnline(r) {
  return !!(S._liveOnline && r && r.uid && S._liveOnline.has(r.uid));
}
function ensureTrackBatcher() {
  if (S._trackBatcher) return S._trackBatcher;
  S._trackBatcher = createTrackBatcher({
    onFlush: async (points) => {
      try { await API.appendTrackPoints(points); } catch (e) { console.warn('track batch flush failed', e); }
    },
  });
  return S._trackBatcher;
}

/* Smooth marker animation: every marker glides toward its latest fix
 * over 1 s (the 1 Hz fix gap) instead of jumping. The rAF loop only
 * moves MARKERS — it never touches the camera, so it cannot fight
 * follow-mode or a manual pan. When requestAnimationFrame is
 * unavailable, renderRiders sets positions directly (fallback in
 * renderRiders). */
function gliderFor(username, pos) {
  let g = S._gliders[username];
  if (!g) { g = new MarkerGlider(1000); S._gliders[username] = g; }
  g.setTarget(pos, Date.now());
  return g;
}
function startGliderLoop() {
  if (S._gliderRaf != null || typeof requestAnimationFrame !== 'function') return;
  const frame = () => {
    applyGliderPositions(Date.now());
    S._gliderRaf = requestAnimationFrame(frame);
  };
  S._gliderRaf = requestAnimationFrame(frame);
}
function applyGliderPositions(now) {
  if (!S.map) return;
  for (const r of S.riders) {
    const g = S._gliders[markerKey(r)];
    const m = S.markers[markerKey(r)];
    if (!g || !m) continue;
    const p = g.positionAt(now);
    if (p) { try { m.setLngLat([p.lng, p.lat]); } catch (e) { /* marker gone */ } }
  }
  if (S._myGlider && S.myDotMarker) {
    const p = S._myGlider.positionAt(now);
    if (p) { try { S.myDotMarker.setLngLat([p.lng, p.lat]); } catch (e) { /* dot gone */ } }
  }
}

/** Team-owner uids whose DO rooms I should join: my own team + every
 * team I'm a member of (API.getMyTeamOwnerUids, added with the
 * Firestore-path fix). Falls back to my own team only when the API is
 * unavailable — a membership read must never break live tracking. */
async function getLiveTeamOwnerUids() {
  try {
    if (typeof API.getMyTeamOwnerUids === 'function') {
      const ids = await API.getMyTeamOwnerUids();
      if (Array.isArray(ids) && ids.length) {
        return [...new Set(ids.filter((id) => typeof id === 'string' && id))];
      }
    }
  } catch (e) { console.warn('live team list failed, own room only', e); }
  return S.user ? [S.user.uid] : [];
}

/** Rebuild S.riders from the WS merge store (+ the last fresh
 * Firestore rows), preserving each rider's known name/username/km.
 * A Firestore row only fills in a rider the WS rooms do not cover,
 * or replaces a WS row when strictly fresher (mergeLiveRiders) — so
 * a down joined-team room never hides a rider the Firestore path
 * still sees, and a stale doc never clobbers a live WS fix. */
function syncRidersFromLiveStore() {
  if (!S._liveStore) return;
  const byUid = new Map(S.riders.map((r) => [r.uid, r]));
  const fsByUid = new Map((S._liveFirestoreRows || []).map((r) => [r.uid, r]));
  const now = Date.now();
  const wsRows = S._liveStore.riders().map((sr) => {
    const prev = byUid.get(sr.uid);
    const fs = fsByUid.get(sr.uid);
    return {
      uid: sr.uid,
      username: (prev && prev.username) || (fs && fs.username) || '',
      name: (prev && prev.name) || (fs && fs.name) || 'রাইডার',
      lat: sr.lat, lng: sr.lng,
      accuracy: sr.acc != null ? sr.acc : null,
      speed: sr.spd != null ? sr.spd : null,
      heading: sr.hdg != null ? sr.hdg : null,
      updatedAt: sr.ts || now,
      isMe: S.user ? sr.uid === S.user.uid : false,
      todayKm: prev ? prev.todayKm : (fs ? fs.todayKm : 0),
    };
  });
  // Firestore rows go stale between 15 s polls — drop any that aged
  // past the 10-minute rule since they were fetched.
  const freshFs = (S._liveFirestoreRows || []).filter((r) => r && (r.updatedAt == null || now - r.updatedAt <= LIVE_MAX_AGE_MS));
  S.riders = mergeLiveRiders(wsRows, freshFs);
  S._liveOnline = S._liveStore.onlineUids();
  renderRiders();
  updateLiveModeBadge();
}

function handleLiveState(riders, teamId) {
  if (!S._liveStore) return;
  // One room's snapshot replaces ONLY that room's rows (the store
  // owns the per-room bookkeeping) — it can never wipe another
  // room's riders.
  S._liveStore.applyState(teamId, riders);
  syncRidersFromLiveStore();
}

function handleLiveLoc(fix, teamId) {
  if (!fix || !fix.uid || !S._liveStore) return;
  S._liveStore.applyLoc(teamId, fix);
  syncRidersFromLiveStore();
  // Proximity alert on the WS path (no server nearby list here):
  // same radius + 5-minute key as the refreshLive path.
  if (!S.user || fix.uid === S.user.uid || !S.myPos) return;
  const mate = S.riders.find((r) => r.uid === fix.uid);
  if (!mate) return;
  const dM = haversineKm(S.myPos, mate) * 1000;
  if (dM <= S.radiusM) {
    const key = (mate.username || mate.uid) + ':' + Math.floor(Date.now() / 300000);
    if (S.lastAlertKey !== key) {
      S.lastAlertKey = key;
      fireProximityAlert(mate, Math.round(dM));
    }
  }
}

/** Join the WS room of EVERY team I'm a member of (own team + joined
 * teams), one socket per room — each room's handlers feed the same
 * merge store, so a fix from any room lands in the same S.riders.
 * Re-derives the room list on every call (Delivery ON, foreground
 * return, team change): rooms I left / was removed from are closed
 * and their riders dropped. Never stacks a second socket for a room
 * that already has one (connecting/backing off counts). A failed
 * membership read falls back to the own-team room only, and a failed
 * connect is NOT an error for the app — the socket retries with
 * backoff internally and Firestore carries live tracking meanwhile.
 * Returns a promise of true when at least one socket object exists. */
let _liveSocketRefresh = null; // in-flight re-derive (avoid stacking)
async function ensureLiveSocket() {
  if (!liveWsEnabled() || !S.user || !S.deliveryOn) return false;
  if (_liveSocketRefresh) return _liveSocketRefresh;
  _liveSocketRefresh = (async () => {
    try {
      const wanted = await getLiveTeamOwnerUids();
      // Membership may have changed while the read was in flight.
      if (!liveWsEnabled() || !S.user || !S.deliveryOn) return false;
      if (!S._liveSockets) S._liveSockets = new Map();
      if (!S._liveStore) S._liveStore = createMultiRoomStore();
      // Close rooms I no longer belong to (left / removed): their
      // riders must stop showing.
      for (const teamId of [...S._liveSockets.keys()]) {
        if (!wanted.includes(teamId)) {
          try { S._liveSockets.get(teamId).close(); } catch (e) { /* ignore */ }
          S._liveSockets.delete(teamId);
          S._liveStore.dropRoom(teamId);
        }
      }
      for (const teamId of wanted) {
        if (S._liveSockets.has(teamId)) continue;
        try {
          const sock = connectLiveSocket(LIVE_WS_URL, async () => {
            const t = (typeof API.getAuthTokens === 'function') ? await API.getAuthTokens() : null;
            return t ? t.idToken : null;
          }, {
            onState: (riders) => handleLiveState(riders, teamId),
            onLoc: (fix) => handleLiveLoc(fix, teamId),
            onJoin: (uid) => {
              if (!S._liveStore) return;
              S._liveStore.applyJoin(teamId, uid);
              syncRidersFromLiveStore();
            },
            onLeave: (uid) => {
              if (!S._liveStore) return;
              S._liveStore.applyLeave(teamId, uid);
              syncRidersFromLiveStore();
            },
            onStatus: () => updateLiveModeBadge(),
          }, { teamId });
          S._liveSockets.set(teamId, sock);
        } catch (e) {
          console.warn('live socket connect failed for team ' + teamId, e);
        }
      }
      // Own-team socket stays the liveMode() signal (today's behaviour).
      S._liveSocket = S._liveSockets.get(S.user.uid) || null;
      if (S._liveSockets.size) syncRidersFromLiveStore(); // drop riders of closed rooms
      return S._liveSockets.size > 0;
    } finally {
      _liveSocketRefresh = null;
    }
  })();
  return _liveSocketRefresh;
}
function closeLiveSocket() {
  try {
    if (S._liveSockets) {
      for (const sock of S._liveSockets.values()) {
        try { sock.close(); } catch (e) { /* ignore */ }
      }
    } else if (S._liveSocket) S._liveSocket.close();
  } catch (e) { /* ignore */ }
  S._liveSockets = null;
  S._liveSocket = null;
  S._liveStore = null;
  S._liveFirestoreRows = null;
  S._liveOnline = null;
  updateLiveModeBadge();
}

/* ---------- live refresh ---------- */
async function refreshLive() {
  if (!S.user) return;
  try {
    const data = await api('/api/location', { action: 'getliveteam' });
    // Rider positions come from BOTH sources, merged fresher-wins
    // (mergeLiveRiders): the WS rooms own the riders they cover, and
    // Firestore fills in the rest — a joined-team room whose socket is
    // down falls back to Firestore instead of vanishing, and a
    // Firestore poll can never clobber a fresher WS fix. Riders in
    // neither source drop out. With no WS room at all this is exactly
    // today's behaviour (S.riders = Firestore riders). Firestore
    // still supplies the server copy of MY location, today's km,
    // pending count and badges on both paths.
    const wsLive = liveMode() === 'ws';
    S._liveFirestoreRows = data.riders || [];
    if (S._liveStore) syncRidersFromLiveStore();
    else S.riders = data.riders || [];
    // Server copy of MY location (the native background service's GPS
    // fixes): if the WebView GPS has not delivered a fix, the dot and
    // geofence use this real position instead of staying blank. This is
    // the fix for the missing blue dot — the service posts fixes to
    // Firestore, but nothing fed them back into the map before.
    if (data.myLocation && Number.isFinite(data.myLocation.lat) && Number.isFinite(data.myLocation.lng)) {
      const srv = {
        lat: data.myLocation.lat, lng: data.myLocation.lng,
        accuracy: data.myLocation.accuracy, speed: data.myLocation.speed,
        ts: data.myLocation.updatedAt,
      };
      if (Date.now() - srv.ts < 10 * 60 * 1000) {
        const isNew = !S.serverPos || S.serverPos.ts !== srv.ts;
        S.serverPos = srv;
        if (isNew && !S.myPos) {
          S.lastPos = { lat: srv.lat, lng: srv.lng, accuracy: srv.accuracy, ts: srv.ts };
          saveLastPos(S.lastPos);
        }
      }
    }
    // A teammate I can newly see means my team just changed (e.g. an
    // approval went through) — my stored location's sharedWith list is
    // stale for them, so re-share my position right now instead of
    // waiting up to 5 minutes for the next stationary update.
    // (Firestore path only: on the WS path the room membership is live.)
    const mates = wsLive ? (S._seenMates || new Set()) : new Set(S.riders.filter((r) => !r.isMe).map((r) => r.username));
    const gained = [...mates].some((u) => !(S._seenMates || (S._seenMates = new Set())).has(u));
    if (!wsLive) S._seenMates = mates;
    if (gained && S.myPos && S.deliveryOn) sendLocation(S.myPos, true);
    if (!S._liveStore) renderRiders(); // syncRidersFromLiveStore already rendered
    const me = S.riders.find((r) => r.isMe);
    $('profileKm').textContent = me ? fmtKm(me.todayKm) : '০ কি.মি.';
    updateBadges(data.pendingCount || 0);
    // Proximity toast from server-computed nearby list is delivered via notifs;
    // also toast immediately when a teammate is inside the radius right now.
    // (Firestore path only: the WS path alerts from handleLiveLoc.)
    if (!wsLive && S.myPos) {
      for (const r of S.riders) {
        if (r.isMe) continue;
        const dM = haversineKm(S.myPos, r) * 1000;
        if (dM <= S.radiusM) {
          const key = r.username + ':' + Math.floor(Date.now() / 300000);
          if (S.lastAlertKey !== key) {
            S.lastAlertKey = key;
            fireProximityAlert(r, Math.round(dM));
          }
        }
      }
    }
  } catch (e) {
    console.warn('live refresh failed', e);
  }
}

function updateBadges(pending) {
  $('teamBadge').textContent = pending;
  $('teamBadge').classList.toggle('hidden', !pending);
  $('pendingBadge').textContent = pending;
  $('pendingBadge').classList.toggle('hidden', !pending);
}

/* ---------- background location (native foreground service, Android) ----------
 * The APK's WebView stops running JS when the app is backgrounded, so the
 * foreground engine above cannot keep sharing. The local Capacitor plugin
 * "RiderBackgroundLocation" runs a native foreground service that sends
 * fixes to Firestore itself. Everything here is guarded: on plain web
 * (or if the plugin is missing) bgPlugin() returns null and the app
 * works exactly as before, foreground-only, with zero errors. */
/** Web fallback for the background plugin (plain web / old APK): every
 * method resolves to "not available" so the app keeps working
 * foreground-only and never crashes. */
function bgWebFallback() {
  return {
    start: async () => ({ started: false, reason: 'web' }),
    stop: async () => ({ stopped: false, reason: 'web' }),
    isRunning: async () => ({ running: false }),
    requestFineLocation: async () => ({ granted: false }),
    requestBackgroundLocation: async () => ({ granted: false }),
    openBatteryOptimizationSettings: async () => ({}),
    openAppSettings: async () => ({}),
    refreshLiveToken: async () => ({}),
    getLiveStatus: async () => ({ running: false, liveConfigured: false, liveConnected: false, queuedPoints: 0, teammates: [] }),
  };
}

/** Probe the Capacitor bridge step by step and record what happened.
 * Never throws. Returns { diag, plugin }: diag is pure data for
 * formatBridgeDiag() (bg-health.js); plugin is the registered proxy
 * (or null). Why this exists (2026-12-06, v7.1 phone evidence): the
 * Profile showed "প্ল্যাটফর্ম: নেটিভ অ্যাপ (APK)" (window.Capacitor
 * exists) AND "ব্যাকগ্রাউন্ড: এই ডিভাইসে নেই (ওয়েব)" (bgPlugin() null)
 * in the SAME refresh — on paper Cap.registerPlugin() never returns
 * null (double-register returns the existing proxy), so the failure
 * must be one of the steps below, and only recording each step shows
 * which one. Checks, in order: window.Capacitor present?
 * registerPlugin a function? Cap.PluginHeaders (the native-injected
 * plugin list) contains 'RiderBackgroundLocation'? registerPlugin()
 * returns a proxy or throws (message recorded)? */
function probeBridgeDiag() {
  const diag = { capPresent: false, registerFn: false, registered: false, headerFound: undefined, registerError: null };
  let plugin = null;
  try {
    const Cap = (typeof window !== 'undefined') ? window.Capacitor : undefined;
    diag.capPresent = !!Cap;
    if (!Cap) return { diag, plugin };
    diag.registerFn = typeof Cap.registerPlugin === 'function';
    try {
      const headers = Cap.PluginHeaders;
      if (Array.isArray(headers)) diag.headerFound = headers.some((h) => h && h.name === 'RiderBackgroundLocation');
    } catch (e) { /* headers unreadable — leave undefined */ }
    if (!diag.registerFn) return { diag, plugin };
    try {
      plugin = Cap.registerPlugin('RiderBackgroundLocation', { web: bgWebFallback });
      diag.registered = !!plugin;
    } catch (e) {
      diag.registerError = String((e && e.message) || e).slice(0, 60);
    }
  } catch (e) {
    diag.registerError = String((e && e.message) || e).slice(0, 60);
  }
  return { diag, plugin };
}

function bgPlugin() {
  if (S._bgPlugin) return S._bgPlugin;
  const { diag, plugin } = probeBridgeDiag();
  S._bridgeDiag = diag;
  if (plugin) S._bgPlugin = plugin;
  return S._bgPlugin;
}

async function bgCall(method, arg) {
  const p = bgPlugin();
  if (!p || typeof p[method] !== 'function') return null;
  // Pass {} (never undefined) so the native bridge always gets an options object.
  try { return await p[method](arg === undefined ? {} : arg); } catch (e) { console.warn('bg plugin ' + method + ' failed', e); return null; }
}

/** Start background sharing. Returns true only if the native service is running.
 * opts.quiet: the self-heal path (foreground return / periodic check) —
 * no toasts, no Settings screens. A quiet start only succeeds when the
 * permissions were already granted once (a previous start succeeded);
 * the manual Delivery-ON flow owns all permission prompts. */
async function startBackgroundService(opts) {
  const quiet = !!(opts && opts.quiet);
  const plugin = bgPlugin();
  if (!plugin) return false; // web/desktop: foreground only, as before
  try {
    // 1. Fine location first — resolves immediately when already granted.
    const fine = await bgCall('requestFineLocation');
    if (!fine || fine.granted === false) {
      if (!quiet) toast('ব্যাকগ্রাউন্ড লোকেশন চালু হয়নি — লোকেশনের অনুমতি দিন।', 6000);
      return false;
    }
    // 2. Background location. Android 11+ shows NO dialog for this —
    // the user must pick "Allow all the time" in Settings, so (manual
    // flow only) we open the app's Settings page and retry when they
    // come back. A quiet retry never opens Settings.
    const bg = await bgCall('requestBackgroundLocation');
    if (!bg || bg.granted === false) {
      S._bgPending = true;
      if (!quiet) {
        toast('ব্যাকগ্রাউন্ডে লোকেশন শেয়ার করতে Settings → Location → "সবসময় অনুমতি দিন" (Allow all the time) বেছে নিন।', 9000);
        await bgCall('openAppSettings');
      }
      return false;
    }
    S._bgPending = false;
    // 3. Battery optimisation off, otherwise Android may kill the service.
    // Manual flow only — a quiet restart must never pop a Settings screen.
    if (!quiet) await bgCall('openBatteryOptimizationSettings');
    // 4. Tokens + start. The service refreshes the ID token itself.
    const tokens = (typeof API.getAuthTokens === 'function') ? await API.getAuthTokens() : null;
    if (!tokens) return false;
    // Native WS live path (Cloudflare DO rooms): one room per team I'm
    // a member of (own + joined) — teamIds is the list, teamId stays
    // for older APKs that only know the single own-team room.
    const teamIds = await getLiveTeamOwnerUids();
    const res = await bgCall('start', {
      uid: tokens.uid, username: S.user.username,
      idToken: tokens.idToken, refreshToken: tokens.refreshToken,
      apiKey: firebaseConfig.apiKey, alertRadius: S.radiusM,
      // Native WS live path (Cloudflare DO room): both-or-neither.
      // Empty LIVE_WS_URL = WS disabled -> native keeps Firestore live.
      ...(LIVE_WS_URL ? { wsUrl: LIVE_WS_URL, teamId: S.user.uid, teamIds } : {}),
    });
    if (res && res.started) {
      S._bgEverStarted = true;
      S._bgLive = true;
      if (!quiet) toast('ব্যাকগ্রাউন্ড লোকেশন চালু — অ্যাপ বন্ধ থাকলেও টিম আপনাকে দেখতে পাবে।', 5000);
      refreshBgStatus();
      return true;
    }
    return false;
  } catch (e) {
    console.warn('background start failed', e);
    return false;
  }
}

/** True only inside the installed APK's WebView (Capacitor bridge present).
 * Plain web / browser / home-screen shortcut has no window.Capacitor, so
 * the native background service cannot exist there — this is the line
 * that tells the rider (and a screenshot) which one they opened. */
function isNativeApp() {
  try {
    return typeof window !== 'undefined' && !!window.Capacitor
      && typeof window.Capacitor.isNativePlatform === 'function'
      && window.Capacitor.isNativePlatform();
  } catch (e) { return false; }
}

/** Refresh the Profile-tab background status line from the native
 * service's live state (isRunning reports the service object alive
 * right now; on older APKs it also counted a merely-persisted start).
 * Never throws — the status line is diagnostic, not critical path. */
async function refreshBgStatus() {
  const el = $('bgStatus');
  const pl = $('platformStatus');
  const dg = $('bridgeDiag');
  if (pl) pl.textContent = isNativeApp() ? 'প্ল্যাটফর্ম: নেটিভ অ্যাপ (APK)' : 'প্ল্যাটফর্ম: ওয়েব (ব্রাউজার)';
  if (!el) return;
  // isRunning is called directly (not via bgCall) so a thrown error is
  // recorded for the diagnostic line instead of being swallowed.
  let isRunning = null; let isRunningError = null;
  try {
    const p = bgPlugin();
    if (p && typeof p.isRunning === 'function') {
      const st = await p.isRunning({});
      if (st && typeof st.running === 'boolean') { S._bgLive = st.running; isRunning = st.running; }
    }
  } catch (e) { isRunningError = String((e && e.message) || e).slice(0, 60); }
  el.textContent = backgroundStatusText({
    hasPlugin: !!bgPlugin(), deliveryOn: S.deliveryOn,
    liveRunning: S._bgLive, everStarted: S._bgEverStarted,
  });
  if (dg) dg.textContent = formatBridgeDiag({ ...(S._bridgeDiag || {}), isRunning, isRunningError });
}

/** Quiet self-heal: if Delivery is ON and a background start succeeded
 * at least once, re-check the service (throttled) and restart it —
 * without toasts or Settings screens — when it is dead (killed by the
 * OS, or never restarted after a reboot). The live state is refreshed
 * from the native side on every check, because a service alive at
 * start can die later. Called on foreground return and from the 1 s
 * engine tick (the throttle inside shouldEnsureBackground keeps it
 * cheap). */
async function ensureBackgroundServiceQuiet() {
  if (!shouldEnsureBackground({
    deliveryOn: S.deliveryOn, hasPlugin: !!bgPlugin(),
    everStarted: S._bgEverStarted,
    lastEnsureAt: S._bgLastEnsure, now: Date.now(),
  })) return;
  S._bgLastEnsure = Date.now();
  try {
    const st = await bgCall('isRunning');
    if (st && typeof st.running === 'boolean') S._bgLive = st.running;
  } catch (e) { /* keep the last known state */ }
  refreshBgStatus();
  if (S._bgLive) return; // alive — nothing to do
  await startBackgroundService({ quiet: true });
}

async function stopBackgroundService() {
  await bgCall('stop');
  S._bgPending = false;
  S._bgLive = false;
  refreshBgStatus();
}

// If the user granted "Allow all the time" in Settings and came back,
// retry the background start while Delivery is still ON. Otherwise,
// quietly re-check the service (it may have been killed while the app
// was hidden) and restart it if it is dead. Either way, re-derive the
// WS rooms — membership may have changed while the app was hidden.
document.addEventListener('visibilitychange', () => {
  if (document.hidden || !S.deliveryOn) return;
  ensureLiveSocket(); // re-join rooms of teams I joined / leave rooms I left
  if (S._bgPending) startBackgroundService();
  else ensureBackgroundServiceQuiet();
});

/* ---------- delivery toggle + geolocation + battery saver ---------- */
function setDeliveryUI(on) {
  const btn = $('deliveryToggle');
  btn.classList.toggle('on', on);
  btn.classList.toggle('off', !on);
  btn.textContent = 'ডেলিভারি: ' + (on ? 'চালু' : 'বন্ধ');
  btn.setAttribute('aria-pressed', String(on));
  const pd = $('profileDelivery');
  pd.textContent = on ? 'চালু' : 'বন্ধ';
  pd.classList.toggle('on', on);
  pd.classList.toggle('off', !on);
}

$('deliveryToggle').onclick = async () => {
  S.deliveryOn = !S.deliveryOn;
  setDeliveryUI(S.deliveryOn);
  if (S.deliveryOn) {
    toast('ডেলিভারি চালু — আপনার অবস্থান টিমের সাথে শেয়ার হচ্ছে।');
    requestNotifPermission(); // fire and forget — a denial only means toasts
    ensureLiveSocket(); // WS path when configured; Firestore otherwise
    if (S.myPos) sendLocation(S.myPos, true);
    startBackgroundService(); // fire and forget; foreground works even if this fails
  } else {
    toast('ডেলিভারি বন্ধ — আপনার অবস্থান আর শেয়ার হচ্ছে না।');
    stopBackgroundService(); // fire and forget
    // Flush any buffered route points, then drop the WS room — the
    // final delivery-off update below goes via Firestore on purpose
    // (force: the server must learn delivery is off even if WS is up).
    if (S._trackBatcher) S._trackBatcher.flush();
    closeLiveSocket();
    if (S.myPos) sendLocation(S.myPos, true); // one final update so server knows delivery is off
    refreshLive();
  }
  startEngine();
};

/* Battery saver is a radio choice (অন / অফ) so the state is obvious at a
 * glance — the selected pill is filled, the other is just an outline. */
function syncSaverRadios() {
  document.querySelectorAll('.saver-opt').forEach((el) => {
    el.classList.toggle('selected', el.dataset.saverOpt === (S.batterySaver ? 'on' : 'off'));
  });
}
document.querySelectorAll('input[name="batterySaverMode"]').forEach((r) => {
  r.addEventListener('change', (e) => {
    S.batterySaver = e.target.value === 'on';
    syncSaverRadios();
    startEngine();
  });
});
syncSaverRadios();

let geoWatchId = null;
function startGeoWatch(force) {
  if (!('geolocation' in navigator)) { showGpsBanner(); toast('এই ডিভাইসে GPS পাওয়া যায়নি।'); return; }
  if (geoWatchId != null) {
    if (!force) return;
    navigator.geolocation.clearWatch(geoWatchId);
    geoWatchId = null;
  }
  geoWatchId = navigator.geolocation.watchPosition(
    (pos) => {
      const p = {
        lat: pos.coords.latitude, lng: pos.coords.longitude,
        accuracy: pos.coords.accuracy, speed: pos.coords.speed,
        heading: pos.coords.heading, ts: Date.now(),
      };
      const moved = !S.myPos || haversineKm(S.myPos, p) * 1000 >= 5;
      acceptFix(p);
      // Own blue dot glides between fixes (MarkerGlider, 1 s) — the
      // rAF loop moves it; refreshMyDot below places it on the glide.
      if (!S._myGlider) S._myGlider = new MarkerGlider(1000);
      S._myGlider.setTarget({ lat: p.lat, lng: p.lng }, Date.now());
      startGliderLoop();
      if (!S.map) return;
      // Move the blue dot FIRST, directly — it must not depend on the
      // rider-list render below (which can throw on a bad rider row).
      try { refreshMyDot(S.map); } catch (e) { console.warn('refreshMyDot failed', e); }
      try {
        // Follow mode: keep the camera on the rider, but never fight the
        // user — a manual drag turns following off (see dragstart).
        if (S.follow) {
          const z = S.map.getZoom() < 14 ? 15 : S.map.getZoom();
          S.map.easeTo({ center: [p.lng, p.lat], zoom: z, duration: 500 });
        }
      } catch (e) { console.warn('follow easeTo failed', e); }
      try { renderRiders(); } catch (e) { console.warn('renderRiders failed', e); }
      if (moved) maybeSendLocation();
      // WS live path: while moving, send at 1 Hz (throttled inside
      // sendLoc) — the engine's 5–45 s Firestore cadence must not slow
      // live positions down to one fix per 45 s on the WS path.
      if (liveMode() === 'ws' && (p.speed || 0) > 0.5) sendLocation(p, false);
    },
    (err) => {
      console.warn('geolocation error', err);
      if (err && err.code === 1) {
        S.gpsDenied = true;
        showGpsBanner();
        toast('লোকেশনের অনুমতি দিন: Settings → Apps → Rider Team → Permissions → Location → Allow করুন, তারপর "আবার চেষ্টা করুন" চাপুন।', 8000);
      } else if (err && err.code === 3) {
        toast('GPS সিগন্যাল পাওয়া যাচ্ছে না — খোলা জায়গায় গিয়ে আবার চেষ্টা করুন।', 5000);
      } else if (err && err.code === 2) {
        toast('অবস্থান পাওয়া যাচ্ছে না — GPS চালু আছে কি না দেখুন।', 5000);
      }
    },
    { enableHighAccuracy: true, maximumAge: 10000, timeout: 20000 }
  );
  // If no fix arrives at all (prompt never answered, GPS off), say so
  // plainly with a retry action instead of leaving a blank dot.
  clearTimeout(S._gpsWatchdog);
  S._gpsWatchdog = setTimeout(() => { if (!bestPos()) showGpsBanner(); }, 20000);
}

/** Battery-saver engine: decides HOW OFTEN to send a location update. */
function engineDecision() {
  if (!S.deliveryOn) return { mode: 'বন্ধ — ট্র্যাকিং অফ', intervalMs: 0, batteryPerHour: 0 };
  if (!S.myPos) return { mode: 'GPS-এর অপেক্ষায়…', intervalMs: 15000, batteryPerHour: 3 };
  const speed = S.myPos.speed || 0;
  const moving = speed > 0.5;
  const nearestM = S.riders.filter((r) => !r.isMe && S.myPos)
    .reduce((min, r) => Math.min(min, haversineKm(S.myPos, r) * 1000), Infinity);
  if (nearestM <= S.radiusM) return { mode: 'টিমমেট কাছে — উচ্চ নির্ভুলতা', intervalMs: 5000, batteryPerHour: 12 };
  if (!moving && S.batterySaver) return { mode: 'থেমে আছে + ব্যাটারি সেভার — বিরতি', intervalMs: Infinity, batteryPerHour: 0.5 };
  if (!moving) return { mode: 'থেমে আছে — ৫ মিনিট পর পর', intervalMs: 5 * 60 * 1000, batteryPerHour: 1 };
  if (moving) return { mode: 'চলছে — ২৫ মি / ৪৫ সে পর পর', intervalMs: 45000, batteryPerHour: 6 };
  return { mode: 'দূরে — কম নির্ভুলতা, ৬০ সে পর পর', intervalMs: 60000, batteryPerHour: 2 };
}

function maybeSendLocation() {
  if (!S.deliveryOn || !S.myPos) return;
  const d = engineDecision();
  if (!Number.isFinite(d.intervalMs)) return; // paused by battery saver
  const now = Date.now();
  const sinceLast = S.lastSent ? now - S.lastSent.ts : Infinity;
  const movedM = S.lastSent ? haversineKm(S.lastSent, S.myPos) * 1000 : Infinity;
  if (sinceLast >= d.intervalMs || movedM >= 25) sendLocation(S.myPos, false);
}

async function sendLocation(pos, force) {
  if (!S.user) return;
  if (!force && !S.deliveryOn) return;
  // WS live path: while ANY room socket is actually connected, send
  // the fix at 1 Hz over EVERY connected room socket (each socket
  // throttles inside sendLoc, so every room gets the fix at most once
  // per second) and buffer the point for the batched route-history
  // flush — NO Firestore write. A throttled send just returns (the
  // next fix comes in ~1 s). If NO room socket is connected, fall
  // through to Firestore below.
  if (!force && S.deliveryOn) {
    const sockets = S._liveSockets ? [...S._liveSockets.values()]
      : (S._liveSocket ? [S._liveSocket] : []);
    let anyConnected = false;
    let sentAny = false;
    const fix = {
      lat: pos.lat, lng: pos.lng,
      spd: pos.speed != null ? pos.speed : null,
      hdg: pos.heading != null ? pos.heading : null,
      acc: pos.accuracy != null ? pos.accuracy : null,
      ts: pos.ts || Date.now(),
    };
    for (const sock of sockets) {
      if (!sock.isConnected()) continue;
      anyConnected = true;
      try { if (sock.sendLoc(fix)) sentAny = true; } catch (e) { /* next fix retries */ }
    }
    if (anyConnected) {
      if (sentAny) {
        S.lastSent = { ...pos };
        ensureTrackBatcher().add({ lat: pos.lat, lng: pos.lng, ts: pos.ts || Date.now(), speed: pos.speed != null ? pos.speed : null });
      }
      return;
    }
  }
  try {
    const data = await api('/api/location', {
      action: 'updatelocation',
      lat: pos.lat, lng: pos.lng,
      accuracy: pos.accuracy, speed: pos.speed, heading: pos.heading,
      deliveryOn: S.deliveryOn, alertRadius: S.radiusM,
    });
    S.lastSent = { ...pos };
    if (data.nearby && data.nearby.length) {
      // text is null while the 5-min cooldown is active — toast + sound
      // at most once per teammate per window (the bell entry already
      // carries the same enriched text from the server path).
      for (const n of data.nearby) {
        if (!n.text) continue;
        toast('⚠️ ' + n.text);
        postProximityNotification(n.uid || n.username, n.text);
      }
    }
    if (data.todayKm != null) $('profileKm').textContent = fmtKm(data.todayKm);
  } catch (e) {
    console.warn('location send failed', e);
  }
}

function startEngine() {
  clearInterval(S.engineTimer);
  let countdown = 0;
  const tick = () => {
    const d = engineDecision();
    S.engine = d;
    $('engineMode').textContent = d.mode;
    $('engineInterval').textContent = !d.intervalMs ? 'আপডেট বন্ধ'
      : !Number.isFinite(d.intervalMs) ? 'বিরতি (ব্যাটারি সেভার)'
      : 'আপডেট প্রতি ' + Math.round(d.intervalMs / 1000) + ' সে';
    $('engineBattery').textContent = 'আনুমানিক ব্যাটারি: ~' + d.batteryPerHour + '%/ঘণ্টা';
    if (Number.isFinite(d.intervalMs) && d.intervalMs > 0) {
      countdown = countdown <= 0 ? Math.round(d.intervalMs / 1000) : countdown - 1;
      $('engineCountdown').textContent = 'পরের আপডেট: ' + countdown + ' সে';
      if (countdown <= 0) maybeSendLocation();
    } else {
      $('engineCountdown').textContent = 'পরের আপডেট: —';
    }
    // Quiet background self-heal (throttled inside to once per 5 min).
    ensureBackgroundServiceQuiet();
  };
  tick();
  S.engineTimer = setInterval(tick, 1000);
}

/* ---------- rider card + navigation (OSRM) ---------- */
let selectedRider = null;
function openRiderCard(r) {
  selectedRider = r;
  $('modalName').textContent = r.name;
  $('modalUser').textContent = '@' + r.username;
  const distKm = S.myPos ? haversineKm(S.myPos, r) : null;
  $('modalDist').textContent = distKm == null ? '—' : fmtKm(distKm);
  const moving = r.speed != null && r.speed > 0.5;
  $('modalStatus').textContent = (moving ? 'চলছে' : 'থেমে আছে') + ' • ' + fmtTime(r.updatedAt);
  $('modalKm').textContent = fmtKm(r.todayKm);
  $('gmapsLink').href = 'https://www.google.com/maps/dir/?api=1&destination=' + r.lat + ',' + r.lng
    + (S.myPos ? '&origin=' + S.myPos.lat + ',' + S.myPos.lng : '');
  $('riderModal').classList.remove('hidden');
}
$('modalClose').onclick = () => $('riderModal').classList.add('hidden');
$('riderModal').addEventListener('click', (e) => { if (e.target === $('riderModal')) $('riderModal').classList.add('hidden'); });

$('navigateBtn').onclick = () => {
  if (!selectedRider) return;
  $('riderModal').classList.add('hidden');
  startNavigation(selectedRider);
};

async function fetchRoute(from, to) {
  // Free OSRM demo server, no key. Falls back to a straight line on failure.
  try {
    const url = 'https://router.project-osrm.org/route/v1/driving/'
      + from.lng + ',' + from.lat + ';' + to.lng + ',' + to.lat
      + '?overview=full&geometries=geojson';
    const res = await fetch(url);
    const data = await res.json();
    if (data.routes && data.routes[0]) {
      const coords = data.routes[0].geometry.coordinates.map(([lng, lat]) => [lat, lng]);
      return { points: coords, distKm: data.routes[0].distance / 1000, etaMin: data.routes[0].duration / 60, road: true };
    }
  } catch (e) { console.warn('OSRM failed, straight line fallback', e); }
  return { points: [[from.lat, from.lng], [to.lat, to.lng]], distKm: haversineKm(from, to), etaMin: null, road: false };
}

async function startNavigation(target) {
  if (!S.myPos) { toast('নেভিগেশনের জন্য প্রথমে আপনার অবস্থান দরকার।'); return; }
  endNavigation(true);
  const route = await fetchRoute(S.myPos, target);
  S.nav = { target, targetName: target.name, ...route };
  setNavRoute(route.points);
  if (S.map) S.map.fitBounds(routeBounds(route.points), { padding: 40 });
  updateNavBanner();
  $('navBanner').classList.remove('hidden');
  // Re-route as we move (watchPosition, high accuracy only while navigating).
  S.navWatch = navigator.geolocation.watchPosition(
    async (pos) => {
      acceptFix({ lat: pos.coords.latitude, lng: pos.coords.longitude, speed: pos.coords.speed, accuracy: pos.coords.accuracy, heading: pos.coords.heading, ts: Date.now() });
      if (!S.nav) return;
      const dM = haversineKm(S.myPos, S.nav.target) * 1000;
      if (dM <= 80) {
        $('navInfo').textContent = 'পৌঁছে গেছো 🎉';
        return;
      }
      const fresh = await fetchRoute(S.myPos, S.nav.target);
      S.nav = { ...S.nav, ...fresh };
      setNavRoute(fresh.points);
      updateNavBanner();
    },
    (err) => console.warn('nav watch error', err),
    { enableHighAccuracy: true, maximumAge: 5000, timeout: 20000 }
  );
}

function updateNavBanner() {
  if (!S.nav) return;
  $('navTarget').textContent = '➡️ ' + S.nav.targetName;
  $('navInfo').textContent = fmtKm(S.nav.distKm)
    + (S.nav.etaMin != null ? ' • আনুমানিক ' + Math.round(S.nav.etaMin) + ' মিনিট' : '')
    + (S.nav.road ? '' : ' • (সরলরেখা — রুট সার্ভার পাওয়া যায়নি)');
}

function endNavigation(silent) {
  if (S.navWatch != null) { navigator.geolocation.clearWatch(S.navWatch); S.navWatch = null; }
  clearNavRoute();
  S.nav = null;
  $('navBanner').classList.add('hidden');
  if (!silent) toast('নেভিগেশন শেষ হয়েছে।');
}
$('navEndBtn').onclick = () => endNavigation(false);

/* ---------- team ---------- */
async function loadTeam() {
  if (!S.user) return;
  try {
    const data = await api('/api/team', { action: 'getteamstate' });
    S.teamState = data;
    $('ownTeamName').textContent = data.ownTeam ? data.ownTeam.name : '—';
    setAvatar($('ownTeamAvatar'), S.user.name);
    updateBadges(data.pendingCount || 0);

    const members = $('memberList');
    members.innerHTML = '';
    const memberArr = data.ownTeam?.members || [];
    $('membersTitle').textContent = 'সদস্যরা (' + bnNum(memberArr.length) + ' জন)';
    memberArr.forEach((m) => {
      const li = document.createElement('li');
      // Online = has a fresh live location right now (getLiveTeam only
      // returns fixes <10 min old, so presence in S.riders is the signal).
      const online = S.riders.some((r) => r.username === m.username);
      const isOwner = data.ownTeam && m.username === data.ownTeam.owner;
      li.innerHTML = '<span class="member-main"><span class="avatar small' + (online ? ' online' : '') + '" style="background:' + avatarColor(m.name) + '">' + escapeHtml(initials(m.name)) + '</span>'
        + '<span class="member-text"><strong>' + escapeHtml(m.name) + '</strong> '
        + (isOwner ? '<span class="owner-badge">👑 মালিক</span>' : '')
        + '<br><span class="muted">@' + escapeHtml(m.username) + '</span></span></span>';
      if (m.username !== S.user.username) {
        const btn = document.createElement('button');
        btn.className = 'btn small'; btn.type = 'button'; btn.textContent = 'সরান';
        btn.onclick = async () => {
          if (!confirm(m.name + ' কে টিম থেকে সরাবেন?')) return;
          await api('/api/team', { action: 'removemember', member: m.username });
          loadTeam(); refreshLive();
        };
        const wrap = document.createElement('span'); wrap.className = 'row-actions'; wrap.appendChild(btn);
        li.appendChild(wrap);
      }
      members.appendChild(li);
    });
    if (!members.children.length) members.innerHTML = '<li class="muted">এখনো কোনো সদস্য নেই।</li>';

    const reqs = $('requestList');
    reqs.innerHTML = '';
    const pending = (data.ownTeam?.requests || []).filter((r) => r.status === 'pending');
    pending.forEach((r) => {
      const li = document.createElement('li');
      li.innerHTML = '<span><strong>' + escapeHtml(r.name) + '</strong> <span class="muted">@' + escapeHtml(r.fromUsername) + '</span></span>';
      const wrap = document.createElement('span'); wrap.className = 'row-actions';
      const ok = document.createElement('button'); ok.className = 'btn small primary'; ok.type = 'button'; ok.textContent = 'অনুমোদন';
      ok.onclick = async () => { await api('/api/join', { action: 'respondtorequest', from: r.fromUsername, decision: 'approve' }); loadTeam(); refreshLive(); if (S.myPos) sendLocation(S.myPos, true); };
      const no = document.createElement('button'); no.className = 'btn small'; no.type = 'button'; no.textContent = 'প্রত্যাখ্যান';
      no.onclick = async () => { await api('/api/join', { action: 'respondtorequest', from: r.fromUsername, decision: 'reject' }); loadTeam(); };
      wrap.append(ok, no); li.appendChild(wrap);
      reqs.appendChild(li);
    });
    if (!pending.length) reqs.innerHTML = '<li class="muted">কোনো অপেক্ষমাণ অনুরোধ নেই।</li>';

    const joined = $('joinedList');
    joined.innerHTML = '';
    (data.joinedTeams || []).forEach((t) => {
      const li = document.createElement('li');
      li.innerHTML = '<span><strong>' + escapeHtml(t.name) + '</strong> <span class="muted">(@' + escapeHtml(t.owner) + ')</span></span>';
      const btn = document.createElement('button');
      btn.className = 'btn small'; btn.type = 'button'; btn.textContent = 'টিম ছাড়ুন';
      btn.onclick = async () => {
        if (!confirm('আপনি কি ' + t.name + ' ছাড়তে চান?')) return;
        await api('/api/team', { action: 'leaveteam', owner: t.owner });
        loadTeam(); refreshLive();
      };
      const wrap = document.createElement('span'); wrap.className = 'row-actions'; wrap.appendChild(btn);
      li.appendChild(wrap);
      joined.appendChild(li);
    });
    if (!joined.children.length) joined.innerHTML = '<li class="muted">আপনি এখনো অন্য কোনো টিমে যোগ দেননি।</li>';

    const out = $('outgoingList');
    out.innerHTML = '';
    (data.outgoing || []).forEach((o) => {
      const li = document.createElement('li');
      const statusBn = o.status === 'pending' ? 'অপেক্ষমাণ' : o.status === 'approved' ? 'অনুমোদিত' : 'প্রত্যাখ্যাত';
      const when = o.ts ? ' <span class="muted">' + escapeHtml(fmtDate(o.ts) + ' ' + fmtTime(o.ts)) + '</span>' : '';
      li.innerHTML = '<span><strong>' + escapeHtml(o.toName || o.to) + '</strong> <span class="muted">@' + escapeHtml(o.to) + '</span>' + when + '</span>';
      const wrap = document.createElement('span'); wrap.className = 'row-actions';
      const st = document.createElement('span'); st.textContent = statusBn; wrap.appendChild(st);
      // A pending outgoing request can be withdrawn by the sender.
      if (o.status === 'pending') {
        const cancel = document.createElement('button');
        cancel.className = 'btn small danger'; cancel.type = 'button'; cancel.textContent = 'বাতিল করুন';
        cancel.onclick = async () => {
          try {
            await api('/api/join', { action: 'canceljoinrequest', owner: o.to });
            toast('অনুরোধ বাতিল করা হয়েছে।');
            loadTeam();
          } catch (e) { toast(e.message || 'বাতিল করা যায়নি।'); }
        };
        wrap.appendChild(cancel);
      }
      li.appendChild(wrap);
      out.appendChild(li);
    });
    if (!out.children.length) out.innerHTML = '<li class="muted">আপনি কোনো অনুরোধ পাঠাননি।</li>';

    loadPendingSignups();
    // Team membership may just have changed (joined / left / removed)
    // — re-derive the WS rooms so a left room is dropped and a newly
    // joined room is opened. No-op while Delivery is OFF.
    ensureLiveSocket();
  } catch (e) {
    console.warn('team load failed', e);
  }
}

/* ---------- admin: pending signup approvals ----------
 * Visible ONLY to the admin (Miraj @miraj28, ADMIN_UID). Lists new
 * accounts waiting for approval, with Approve / Reject. Everyone else
 * never sees the card — and the API enforces it too (403). */
async function loadPendingSignups() {
  const card = $('adminSignupCard');
  if (!S.user || S.user.uid !== ADMIN_UID) { card.classList.add('hidden'); return; }
  card.classList.remove('hidden');
  const list = $('signupRequestList');
  try {
    const data = await api('/api/signup', { action: 'listpending' });
    const badge = $('signupPendingBadge');
    badge.textContent = data.requests.length || 0;
    badge.classList.toggle('hidden', !data.requests.length);
    list.innerHTML = '';
    data.requests.forEach((r) => {
      const li = document.createElement('li');
      const when = r.createdAt ? ' <span class="muted">' + escapeHtml(fmtDate(r.createdAt) + ' ' + fmtTime(r.createdAt)) + '</span>' : '';
      li.innerHTML = '<span><strong>' + escapeHtml(r.displayName || r.username) + '</strong> <span class="muted">@' + escapeHtml(r.username) + '</span>' + when + '</span>';
      const wrap = document.createElement('span'); wrap.className = 'row-actions';
      const ok = document.createElement('button'); ok.className = 'btn small primary'; ok.type = 'button'; ok.textContent = 'অনুমোদন';
      ok.onclick = async () => {
        try {
          await api('/api/signup', { action: 'approvesignup', uid: r.uid });
          toast('অনুমোদন করা হয়েছে।');
          loadPendingSignups();
        } catch (e) { toast(e.message || 'অনুমোদন করা যায়নি।'); }
      };
      const no = document.createElement('button'); no.className = 'btn small'; no.type = 'button'; no.textContent = 'প্রত্যাখ্যান';
      no.onclick = async () => {
        if (!confirm((r.displayName || r.username) + ' এর সাইন আপের অনুরোধ প্রত্যাখ্যান করবেন?')) return;
        try {
          await api('/api/signup', { action: 'rejectsignup', uid: r.uid });
          toast('প্রত্যাখ্যান করা হয়েছে।');
          loadPendingSignups();
        } catch (e) { toast(e.message || 'প্রত্যাখ্যান করা যায়নি।'); }
      };
      wrap.append(ok, no); li.appendChild(wrap);
      list.appendChild(li);
    });
    if (!data.requests.length) list.innerHTML = '<li class="muted">কোনো অপেক্ষমাণ সাইন আপের অনুরোধ নেই।</li>';
  } catch (e) {
    console.warn('pending signups load failed', e);
    list.innerHTML = '<li class="muted">অনুরোধগুলো লোড করা যায়নি।</li>';
  }
}

$('renameBtn').onclick = async () => {
  const name = prompt('টিমের নতুন নাম লিখুন:', $('ownTeamName').textContent);
  if (!name || !name.trim()) return;
  try { await api('/api/team', { action: 'renameteam', name: name.trim() }); loadTeam(); }
  catch (e) { toast(e.message); }
};

$('copyUsernameBtn').onclick = async () => {
  const text = '@' + S.user.username;
  try { await navigator.clipboard.writeText(text); toast('ইউজারনেম কপি হয়েছে: ' + text); }
  catch (e) {
    const ta = document.createElement('textarea');
    ta.value = text; document.body.appendChild(ta); ta.select();
    document.execCommand('copy'); ta.remove();
    toast('ইউজারনেম কপি হয়েছে: ' + text);
  }
};

$('joinBtn').onclick = async () => {
  const username = $('joinUsernameInput').value.trim();
  if (!username) { $('joinMsg').textContent = 'ইউজারনেম লিখুন।'; return; }
  try {
    const data = await api('/api/join', { action: 'requestjoinbyusername', username });
    $('joinMsg').textContent = data.message || 'অনুরোধ পাঠানো হয়েছে।';
    $('joinUsernameInput').value = '';
    loadTeam();
  } catch (e) { $('joinMsg').textContent = e.message; }
};

/* ---------- notifications ---------- */
$('bellBtn').onclick = async () => {
  $('notifDrawer').classList.remove('hidden');
  await loadNotifs();
};
$('notifClose').onclick = () => $('notifDrawer').classList.add('hidden');
$('markReadBtn').onclick = async () => {
  await api('/api/notifications', { action: 'markread' });
  loadNotifs();
};

async function loadNotifs() {
  if (!S.user) return;
  try {
    const data = await api('/api/notifications', { action: 'getnotifications' });
    const badge = $('bellBadge');
    badge.textContent = data.unread || 0;
    badge.classList.toggle('hidden', !data.unread);
    const list = $('notifList');
    list.innerHTML = '';
    (data.items || []).forEach((n) => {
      const li = document.createElement('li');
      li.innerHTML = '<span>' + (n.read ? '' : '🔴 ') + escapeHtml(n.text) + '<br><span class="muted">' + fmtDate(n.ts) + ' ' + fmtTime(n.ts) + '</span></span>';
      list.appendChild(li);
    });
    if (!list.children.length) list.innerHTML = '<li class="muted">কোনো নোটিফিকেশন নেই।</li>';
  } catch (e) { console.warn('notif load failed', e); }
}

/* ---------- history ---------- */
let historyLoading = false;
let historyLoadSeq = 0; // a newer load wins over a stale OSRM snap
let historyArrows = []; // MapLibre Markers holding the direction triangles

/* Snap raw GPS fixes to the roads actually travelled (OSRM match).
 * Returns [lat, lng] pairs along the road, or null to fall back to the
 * raw polyline. Chunked at ≤100 points per request, chunks overlapped
 * by one point so the segments join seamlessly.
 * Two guards, because the public match endpoint is unreliable for
 * this app's sparse 60-second fixes (verified live 2026-12-06: even a
 * 12-point on-road trace along one straight road returns TooBig) and
 * an unchecked match can come back as a shortcut: (1) radiuses=50 m
 * per point, so a fix is only snapped to a road within GPS-error
 * range instead of anywhere on the map; (2) the matched geometry is
 * accepted only if chooseRouteGeometry() proves it follows the
 * recorded points — a shorter / collapsed / deviating match is
 * discarded and the raw winding path is drawn instead. Multiple
 * matchings (gaps=split) are concatenated in trace order, then
 * guarded as one geometry. Never an OSRM directions route between
 * start and end — the line always comes from the recorded fixes. */
async function snapToRoads(points) {
  if (!points || points.length < 2) return null;
  try {
    const all = [];
    for (let i = 0; i < points.length; i += 99) {
      const chunk = points.slice(i, Math.min(points.length, i + 100));
      const coords = chunk.map((p) => p.lng + ',' + p.lat).join(';');
      const radiuses = chunk.map(() => '50').join(';');
      // A hung OSRM request must not block later history loads forever
      // (the historyLoading flag would stay stuck and the route would
      // never re-draw): 15 s per chunk, then fall back to raw points.
      const ctrl = new AbortController();
      const to = setTimeout(() => ctrl.abort(), 15000);
      let res;
      try {
        res = await fetch('https://router.project-osrm.org/match/v1/driving/' + coords + '?overview=full&geometries=geojson&radiuses=' + radiuses, { signal: ctrl.signal });
      } finally { clearTimeout(to); }
      if (!res.ok) return null;
      const data = await res.json();
      const matchings = data.matchings || [];
      if (!matchings.length) return null;
      for (const m of matchings) {
        const g = m.geometry;
        if (!g || !g.coordinates || g.coordinates.length < 2) return null;
        const pts = g.coordinates.map(([lng, lat]) => [lat, lng]);
        if (all.length) pts.shift(); // drop the shared overlap point
        all.push(...pts);
      }
    }
    if (all.length < 2) return null;
    const picked = chooseRouteGeometry(points.map((p) => [p.lat, p.lng]), all);
    if (picked.source !== 'matched') {
      console.warn('OSRM match deviates from recorded path, raw polyline fallback');
      return null;
    }
    return picked.geometry;
  } catch (e) {
    console.warn('OSRM match failed, raw polyline fallback', e);
    return null;
  }
}

/* Small white direction triangles along the route, rotated to the
 * bearing of travel. Plain HTML markers — no plugin needed. Returns
 * the marker list (call .remove() on each to clear). */
function addDirectionArrows(map, latlngs) {
  const markers = [];
  if (!map || !latlngs || latlngs.length < 3) return markers;
  const step = latlngs.length > 60 ? 15 : 8;
  for (let i = 10; i < latlngs.length - 1; i += step) {
    const [lat1, lng1] = latlngs[i];
    const [lat2, lng2] = latlngs[i + 1];
    const dLng = (lng2 - lng1) * Math.PI / 180;
    const a1 = lat1 * Math.PI / 180, a2 = lat2 * Math.PI / 180;
    const y = Math.sin(dLng) * Math.cos(a2);
    const x = Math.cos(a1) * Math.sin(a2) - Math.sin(a1) * Math.cos(a2) * Math.cos(dLng);
    const bearing = (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
    const el = document.createElement('div');
    el.className = 'route-arrow';
    el.style.pointerEvents = 'none';
    el.innerHTML = '<div style="transform: rotate(' + Math.round(bearing) + 'deg)">▲</div>';
    markers.push(new window.maplibregl.Marker({ element: el, anchor: 'center' })
      .setLngLat([lng1, lat1]).addTo(map));
  }
  return markers;
}

/* (Re)draw today's route: line + direction arrows + start/end pins.
 * Clears the previous drawing first. The coords are saved in
 * S.histCoords by setHistoryRoute, so a style reload re-applies them
 * via ensureHistoryOverlays on style.load. */
function drawHistoryRoute(latlngs, points) {
  if (historyArrows.length) { historyArrows.forEach((m) => m.remove()); historyArrows = []; }
  if (S.historyStart) { S.historyStart.remove(); S.historyStart = null; }
  if (S.historyEnd) { S.historyEnd.remove(); S.historyEnd = null; }
  ensureHistoryOverlays(S.historyMap);
  setHistoryRoute(latlngs);
  historyArrows = addDirectionArrows(S.historyMap, latlngs);
  S.historyStart = new window.maplibregl.Marker().setLngLat([latlngs[0][1], latlngs[0][0]])
    .setPopup(new window.maplibregl.Popup().setText('শুরু: ' + fmtTime(points[0].ts))).addTo(S.historyMap);
  S.historyEnd = new window.maplibregl.Marker().setLngLat([latlngs[latlngs.length - 1][1], latlngs[latlngs.length - 1][0]])
    .setPopup(new window.maplibregl.Popup().setText('শেষ: ' + fmtTime(points[points.length - 1].ts))).addTo(S.historyMap);
}

async function loadHistory(quiet) {
  if (historyLoading) return;
  const date = $('historyDate').value;
  const username = $('historyRider').value;
  if (!date) return;
  historyLoading = true;
  try {
    const data = await api('/api/history', { date, username: username || undefined });
    const mins = (data.points && data.points.length > 1)
      ? Math.max(0, Math.round((data.points[data.points.length - 1].ts - data.points[0].ts) / 60000)) : 0;
    $('historySummary').innerHTML =
      '<div class="sum-head"><span class="avatar" style="background:' + avatarColor(data.name) + '">' + escapeHtml(initials(data.name)) + '</span>'
      + '<span class="sum-who"><strong>' + escapeHtml(data.name) + '</strong><span class="muted">📅 ' + escapeHtml(data.date) + '</span></span>'
      + '<span class="sum-dist"><span class="muted">মোট দূরত্ব</span><strong>' + fmtKm(data.totalKm) + '</strong></span></div>'
      + '<div class="sum-stats"><div><span class="muted">থামা</span><strong>' + bnNum(data.stopCount) + ' বার</strong></div>'
      + '<div><span class="muted">রুট পয়েন্ট</span><strong>' + bnNum(data.pointCount) + '</strong></div>'
      + '<div><span class="muted">সময়</span><strong>' + bnNum(mins) + ' মিনিট</strong></div></div>'
      + (data.stopCount === 0 ? '<div class="info-strip">ℹ️ এই দিনে ৩ মিনিটের বেশি কোনো থামা নেই।</div>' : '');
    // The collapsed one-line bar over the map: date • rider • distance
    // • stops • time. Tapping it expands the full details.
    const line = $('historySummaryLine');
    if (line) {
      line.textContent = '📅 ' + data.date + ' • ' + data.name + ' • ' + fmtKm(data.totalKm)
        + ' • ' + bnNum(data.stopCount) + ' বার থামা • ' + bnNum(mins) + ' মিনিট';
    }
    const stops = $('stopList');
    stops.innerHTML = '';
    (data.stops || []).forEach((s) => {
      const li = document.createElement('li');
      li.innerHTML = '<span>🛑 থামা: ' + fmtTime(s.startTs) + ' – ' + fmtTime(s.endTs) + '</span><span>' + bnNum(s.minutes) + ' মিনিট</span>';
      stops.appendChild(li);
    });
    if (!stops.children.length) stops.innerHTML = '<li class="muted">এই দিনে ৩ মিনিটের বেশি কোনো থামা নেই।</li>';
    // Draw the day's route from the recorded GPS fixes FIRST — the
    // raw polyline IS the winding path actually ridden, so the line is
    // on the map immediately (zooming right after opening the tab
    // never finds an empty map again). OSRM snapping then runs in the
    // background and only upgrades the line if the snapped geometry
    // provably follows the recorded points; a failed or deviating
    // match leaves the raw line in place. The old code cleared the
    // line and waited on the network first, so the map sat empty for
    // seconds — and a style reload in that window dropped the line
    // until the next tab switch.
    if (data.points && data.points.length) {
      const myLoad = ++historyLoadSeq;
      const rawLatLngs = data.points.map((p) => [p.lat, p.lng]);
      drawHistoryRoute(rawLatLngs, data.points);
      // Fit only when the tab is visible — fitting on the hidden
      // (0-size) container computes a garbage camera.
      fitHistoryToRoute();
      const snapped = await snapToRoads(data.points);
      // A newer load (tab re-opened, another day picked) wins — a stale
      // snap must never overwrite it.
      if (snapped && myLoad === historyLoadSeq) {
        drawHistoryRoute(snapped, data.points);
        fitHistoryToRoute();
      }
    } else if (!quiet) {
      toast('এই দিনে কোনো রুট পাওয়া যায়নি।');
    }
  } catch (e) { if (!quiet) toast(e.message); }
  finally { historyLoading = false; }
}
$('historyLoadBtn').onclick = () => loadHistory(false);

/* Route page: collapsed one-line summary bar over the full-page map.
 * Tapping the bar expands the details sheet (pickers, দেখুন, stats,
 * stops); the close button collapses it again. Collapsed by default. */
function setHistoryDetails(open) {
  $('historyDetails').classList.toggle('hidden', !open);
  $('historySummaryBar').classList.toggle('hidden', open);
  if (open && S.historyMap) setTimeout(() => S.historyMap.resize(), 50);
}
$('historySummaryBar').onclick = () => setHistoryDetails(true);
$('historyDetailsClose').onclick = () => setHistoryDetails(false);

async function fillHistoryRiders() {
  // Riders I can view history for: me + teammates.
  const sel = $('historyRider');
  sel.innerHTML = '';
  const opt = document.createElement('option');
  opt.value = S.user.username; opt.textContent = S.user.name + ' (আমি)';
  sel.appendChild(opt);
  for (const r of S.riders) {
    if (r.isMe || !r.username) continue; // WS riders without a username yet cannot be picked
    const o = document.createElement('option');
    o.value = r.username; o.textContent = r.name;
    sel.appendChild(o);
  }
}
// Refresh rider dropdown whenever live data changes.
setInterval(() => { if (S.user && !$('mainView').classList.contains('hidden')) fillHistoryRiders(); }, 30000);

boot();
