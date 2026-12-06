/**
 * Rider Team — frontend (plain JS, no build step).
 * Leaflet + CARTO Voyager tiles (clean, colourful; OSM standard as a
 * toggleable fallback). OSRM for road routing and route matching
 * (free, no key). Backend: Firebase (Auth + Firestore). Session is
 * Firebase Auth, persisted in the browser. See firebase-api.js.
 */
import { CONFIGURED, firebaseConfig } from './firebase-config.js';
import { createFirebaseStore } from './firebase-adapter.js';
import { createRiderApi } from './firebase-api.js';

const API = createRiderApi(createFirebaseStore());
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
  markers: {},          // username -> Leaflet marker
  routeLine: null,
  historyLine: null,
  nav: null,            // { target, targetName, route, distKm, etaMin }
  navWatch: null,
  engine: { mode: 'বন্ধ — ট্র্যাকিং অফ', intervalMs: 0, nextInSec: 0, batteryPerHour: 0 },
  engineTimer: null,
  liveTimer: null,
  notifTimer: null,
  lastAlertKey: '',
  _bgPlugin: null,      // native RiderBackgroundLocation plugin (Android only)
  _bgPending: false,    // background start is waiting on a Settings choice
  map: null,
  historyMap: null,
  teamState: null,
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

/* ---------- API (Firebase — same calls, same shapes as the old /api/*) ---------- */
async function api(path, body, method) {
  const a = body && body.action;
  try {
    let data;
    if (path === '/api/signup') data = await API.signup(body);
    else if (path === '/api/login') data = await API.login(body);
    else if (path === '/api/logout') data = await API.logout();
    else if (path === '/api/session') data = await API.session();
    else if (path === '/api/team') {
      if (a === 'getteamstate') data = await API.getTeamState();
      else if (a === 'renameteam') data = await API.renameTeam(body.name);
      else if (a === 'removemember') data = await API.removeMember(body.member);
      else if (a === 'leaveteam') data = await API.leaveTeam(body.owner);
      else throw new Error('অজানা action।');
    } else if (path === '/api/join') {
      if (a === 'requestjoinbyusername') data = await API.requestJoinByUsername(body.username);
      else if (a === 'respondtorequest') data = await API.respondToRequest(body.from, body.decision === 'approve');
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
    enterApp();
  } catch (err) {
    $('authError').textContent = err.message;
    $('authError').classList.remove('hidden');
  } finally {
    btn.disabled = false;
  }
});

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
  $('mainView').classList.toggle('hidden', which !== 'main');
}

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
  API.onAuthChange(async (uid) => {
    if (!uid) {
      // Signed out (or no session): show the login form.
      resolved = true;
      clearTimeout(timer);
      if (!S.entered) showView('auth');
      return;
    }
    if (S.entered) return;
    // Enter immediately from the cached profile — never block entry on
    // the network session read.
    const cached = readCachedProfile();
    S.user = (cached && cached.uid === uid) ? cached : { uid, name: 'রাইডার', username: '' };
    enterApp();
    resolved = true;
    clearTimeout(timer);
    // Refresh the real profile in the background, with retries.
    for (let i = 0; i < 3; i++) {
      try {
        const data = await API.session();
        S.user = data.user;
        cacheProfile(data.user);
        $('profileName').textContent = S.user.name;
        $('profileUsername').textContent = '@' + S.user.username;
        $('myUsername').textContent = '@' + S.user.username;
        setAvatar($('profileAvatar'), S.user.name);
        fillHistoryRiders();
        return;
      } catch (e) { await sleep(1500); }
    }
    // Session never came back (offline?) — stay in the app with the
    // cached profile; live/team loads retry on their own timers.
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
  initMap();
  initHistoryMap();
  const today = new Date();
  $('historyDate').value = today.toISOString().slice(0, 10);
  loadTeam();
  loadNotifs();
  refreshLive();
  S.liveTimer = setInterval(refreshLive, 15000);
  S.notifTimer = setInterval(loadNotifs, 30000);
  startGeoWatch();
  startEngine();
  restoreBackgroundService();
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
      startBackgroundService();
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
    if (b.dataset.tab === 'map' && S.map) setTimeout(() => S.map.invalidateSize(), 50);
    if (b.dataset.tab === 'history' && S.historyMap) { setTimeout(() => S.historyMap.invalidateSize(), 50); fillHistoryRiders(); loadHistory(true); }
    if (b.dataset.tab === 'team') loadTeam();
  };
});

/* ---------- map tiles ----------
 * CARTO Voyager is the clean, colourful style; OSM standard is one tap
 * away via the layers button on each map. */
const VOYAGER_URL = 'https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png';
const VOYAGER_ATTR = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors &copy; <a href="https://carto.com/attributions">CARTO</a>';
const OSM_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const OSM_ATTR = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';
function addBaseLayers(map) {
  const voyager = L.tileLayer(VOYAGER_URL, { maxZoom: 19, attribution: VOYAGER_ATTR });
  const osm = L.tileLayer(OSM_URL, { maxZoom: 19, attribution: OSM_ATTR });
  voyager.addTo(map);
  return { voyager, osm, current: 'voyager' };
}
function toggleBaseLayer(state, map) {
  if (!state || !map) return;
  if (state.current === 'voyager') { map.removeLayer(state.voyager); state.osm.addTo(map); state.current = 'osm'; }
  else { map.removeLayer(state.osm); state.voyager.addTo(map); state.current = 'voyager'; }
}

/* ---------- map ---------- */
function initMap() {
  if (S.map) return;
  S.map = L.map('map', { zoomControl: false }).setView([41.9, 12.5], 13); // Rome default until GPS arrives
  S.baseState = addBaseLayers(S.map);
  S.radiusCircle = L.circle([41.9, 12.5], { radius: S.radiusM, color: '#0b5fff', fillOpacity: 0.06 }).addTo(S.map);
}

function initHistoryMap() {
  if (S.historyMap) return;
  S.historyMap = L.map('historyMap', { zoomControl: false }).setView([41.9, 12.5], 12);
  S.histBaseState = addBaseLayers(S.historyMap);
}

/* Floating map buttons (layers / locate / zoom) — the maps' own
 * Leaflet zoom control is off; these are the controls. */
$('layersBtn').onclick = () => toggleBaseLayer(S.baseState, S.map);
$('histLayersBtn').onclick = () => toggleBaseLayer(S.histBaseState, S.historyMap);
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
  if (S.radiusCircle && S.myPos) {
    S.radiusCircle.setLatLng([S.myPos.lat, S.myPos.lng]);
    S.radiusCircle.setRadius(S.radiusM);
  }
});

$('centerBtn').onclick = () => {
  if (S.myPos && S.map) S.map.setView([S.myPos.lat, S.myPos.lng], 16);
  else toast('এখনো আপনার অবস্থান পাওয়া যায়নি।');
};

function renderRiders() {
  const list = $('riderList');
  list.innerHTML = '';
  if (!S.myPos && S.riders.length === 0) {
    list.innerHTML = '<p class="muted">ডেলিভারি অন করুন — তাহলে আপনার টিমের সদস্যদের লাইভ অবস্থান এখানে দেখা যাবে।</p>';
  }
  // Remove markers for riders no longer live
  const liveNames = new Set(S.riders.map((r) => r.username));
  for (const u of Object.keys(S.markers)) {
    if (!liveNames.has(u)) { S.map.removeLayer(S.markers[u]); delete S.markers[u]; }
  }
  for (const r of S.riders) {
    const distKm = S.myPos ? haversineKm(S.myPos, r) : null;
    const moving = r.speed != null && r.speed > 0.5;
    const label = (moving ? 'চলছে' : 'থেমে আছে');
    // Marker
    const icon = L.divIcon({
      className: 'rider-marker',
      html: '<div style="background:' + (r.isMe ? '#0b5fff' : '#0a8a3f') + ';color:#fff;border-radius:999px;padding:4px 8px;font-size:12px;font-weight:700;white-space:nowrap;border:2px solid #fff;box-shadow:0 1px 6px rgba(0,0,0,.4)">' + escapeHtml(r.name) + '</div>',
      iconSize: null, iconAnchor: [20, 12],
    });
    // My own name marker follows my live GPS fix, not the last server
    // position — the server doc can be minutes stale after I move, which
    // left the name sitting at the old place while the blue dot moved.
    const pos = (r.isMe && S.myPos) ? [S.myPos.lat, S.myPos.lng] : [r.lat, r.lng];
    if (S.markers[r.username]) {
      S.markers[r.username].setLatLng(pos).setIcon(icon);
    } else {
      S.markers[r.username] = L.marker(pos, { icon }).addTo(S.map)
        .on('click', () => openRiderCard(r));
    }
    // Row
    const row = document.createElement('button');
    row.className = 'rider-row';
    row.type = 'button';
    row.innerHTML = '<span class="avatar small" style="background:' + avatarColor(r.name) + '">' + escapeHtml(initials(r.name)) + '</span>'
      + '<span class="rider-text"><strong>'
      + escapeHtml(r.name) + '</strong> ' + (r.isMe ? '(আমি)' : '') + '<br><span class="dist">'
      + '<span class="status-dot ' + (moving ? 'moving' : 'stopped') + '"></span>'
      + label + ' • আজ ' + fmtKm(r.todayKm) + ' • ' + fmtTime(r.updatedAt) + '</span></span>'
      + '<span class="dist">' + (distKm == null ? '' : fmtKm(distKm)) + '</span>';
    row.onclick = () => openRiderCard(r);
    list.appendChild(row);
  }
  // My marker + radius circle
  if (S.myPos && S.map) {
    if (!S.myMarker) {
      S.myMarker = L.circleMarker([S.myPos.lat, S.myPos.lng], { radius: 8, color: '#0b5fff', fillColor: '#0b5fff', fillOpacity: 0.9 }).addTo(S.map);
    } else S.myMarker.setLatLng([S.myPos.lat, S.myPos.lng]);
    S.radiusCircle.setLatLng([S.myPos.lat, S.myPos.lng]);
    S.radiusCircle.setRadius(S.radiusM);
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

/* ---------- live refresh ---------- */
async function refreshLive() {
  if (!S.user) return;
  try {
    const data = await api('/api/location', { action: 'getliveteam' });
    S.riders = data.riders || [];
    // A teammate I can newly see means my team just changed (e.g. an
    // approval went through) — my stored location's sharedWith list is
    // stale for them, so re-share my position right now instead of
    // waiting up to 5 minutes for the next stationary update.
    const mates = new Set(S.riders.filter((r) => !r.isMe).map((r) => r.username));
    const gained = [...mates].some((u) => !(S._seenMates || (S._seenMates = new Set())).has(u));
    S._seenMates = mates;
    if (gained && S.myPos && S.deliveryOn) sendLocation(S.myPos, true);
    renderRiders();
    const me = S.riders.find((r) => r.isMe);
    $('profileKm').textContent = me ? fmtKm(me.todayKm) : '০ কি.মি.';
    updateBadges(data.pendingCount || 0);
    // Proximity toast from server-computed nearby list is delivered via notifs;
    // also toast immediately when a teammate is inside the radius right now.
    if (S.myPos) {
      for (const r of S.riders) {
        if (r.isMe) continue;
        const dM = haversineKm(S.myPos, r) * 1000;
        if (dM <= S.radiusM) {
          const key = r.username + ':' + Math.floor(Date.now() / 300000);
          if (S.lastAlertKey !== key) {
            S.lastAlertKey = key;
            toast('⚠️ ' + r.name + ' তোমার কাছে আছে (' + Math.round(dM) + ' মি)');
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
function bgPlugin() {
  if (typeof window === 'undefined' || !window.Capacitor) return null;
  const Cap = window.Capacitor;
  if (typeof Cap.registerPlugin !== 'function') return null;
  if (!S._bgPlugin) {
    try {
      S._bgPlugin = Cap.registerPlugin('RiderBackgroundLocation', {
        web: () => ({
          start: async () => ({ started: false, reason: 'web' }),
          stop: async () => ({ stopped: false, reason: 'web' }),
          isRunning: async () => ({ running: false }),
          requestFineLocation: async () => ({ granted: false }),
          requestBackgroundLocation: async () => ({ granted: false }),
          openBatteryOptimizationSettings: async () => ({}),
          openAppSettings: async () => ({}),
        }),
      });
    } catch (e) { return null; }
  }
  return S._bgPlugin;
}

async function bgCall(method, arg) {
  const p = bgPlugin();
  if (!p || typeof p[method] !== 'function') return null;
  // Pass {} (never undefined) so the native bridge always gets an options object.
  try { return await p[method](arg === undefined ? {} : arg); } catch (e) { console.warn('bg plugin ' + method + ' failed', e); return null; }
}

/** Start background sharing. Returns true only if the native service is running. */
async function startBackgroundService() {
  const plugin = bgPlugin();
  if (!plugin) return false; // web/desktop: foreground only, as before
  try {
    // 1. Fine location first — shows the system dialog.
    const fine = await bgCall('requestFineLocation');
    if (!fine || fine.granted === false) {
      toast('ব্যাকগ্রাউন্ড লোকেশন চালু হয়নি — লোকেশনের অনুমতি দিন।', 6000);
      return false;
    }
    // 2. Background location. Android 11+ shows NO dialog for this —
    // the user must pick "Allow all the time" in Settings, so we open
    // the app's Settings page and retry when they come back.
    const bg = await bgCall('requestBackgroundLocation');
    if (!bg || bg.granted === false) {
      S._bgPending = true;
      toast('ব্যাকগ্রাউন্ডে লোকেশন শেয়ার করতে Settings → Location → "সবসময় অনুমতি দিন" (Allow all the time) বেছে নিন।', 9000);
      await bgCall('openAppSettings');
      return false;
    }
    S._bgPending = false;
    // 3. Battery optimisation off, otherwise Android may kill the service.
    await bgCall('openBatteryOptimizationSettings');
    // 4. Tokens + start. The service refreshes the ID token itself.
    const tokens = (typeof API.getAuthTokens === 'function') ? await API.getAuthTokens() : null;
    if (!tokens) return false;
    const res = await bgCall('start', {
      uid: tokens.uid, username: S.user.username,
      idToken: tokens.idToken, refreshToken: tokens.refreshToken,
      apiKey: firebaseConfig.apiKey, alertRadius: S.radiusM,
    });
    if (res && res.started) {
      toast('ব্যাকগ্রাউন্ড লোকেশন চালু — অ্যাপ বন্ধ থাকলেও টিম আপনাকে দেখতে পাবে।', 5000);
      return true;
    }
    return false;
  } catch (e) {
    console.warn('background start failed', e);
    return false;
  }
}

async function stopBackgroundService() {
  await bgCall('stop');
  S._bgPending = false;
}

// If the user granted "Allow all the time" in Settings and came back,
// retry the background start while Delivery is still ON.
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && S.deliveryOn && S._bgPending) startBackgroundService();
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
    if (S.myPos) sendLocation(S.myPos, true);
    startBackgroundService(); // fire and forget; foreground works even if this fails
  } else {
    toast('ডেলিভারি বন্ধ — আপনার অবস্থান আর শেয়ার হচ্ছে না।');
    stopBackgroundService(); // fire and forget
    if (S.myPos) sendLocation(S.myPos, true); // one final update so server knows delivery is off
    refreshLive();
  }
  startEngine();
};

$('batterySaver').addEventListener('change', (e) => {
  S.batterySaver = e.target.checked;
  startEngine();
});

let geoWatchId = null;
function startGeoWatch() {
  if (!('geolocation' in navigator)) { toast('এই ডিভাইসে GPS পাওয়া যায়নি।'); return; }
  if (geoWatchId != null) return;
  geoWatchId = navigator.geolocation.watchPosition(
    (pos) => {
      const p = {
        lat: pos.coords.latitude, lng: pos.coords.longitude,
        accuracy: pos.coords.accuracy, speed: pos.coords.speed,
        ts: Date.now(),
      };
      const moved = !S.myPos || haversineKm(S.myPos, p) * 1000 >= 5;
      S.myPos = p;
      if (!S.map) return;
      if (!S._centered) { S.map.setView([p.lat, p.lng], 15); S._centered = true; }
      renderRiders();
      if (moved) maybeSendLocation();
    },
    (err) => {
      console.warn('geolocation error', err);
      if (err && err.code === 1) {
        toast('লোকেশনের অনুমতি দিন: Settings → Apps → Rider Team → Permissions → Location → Allow করুন, তারপর অ্যাপটি আবার খুলুন।', 8000);
      } else if (err && err.code === 3) {
        toast('GPS সিগন্যাল পাওয়া যাচ্ছে না — খোলা জায়গায় গিয়ে আবার চেষ্টা করুন।', 5000);
      } else if (err && err.code === 2) {
        toast('অবস্থান পাওয়া যাচ্ছে না — GPS চালু আছে কি না দেখুন।', 5000);
      }
    },
    { enableHighAccuracy: true, maximumAge: 10000, timeout: 20000 }
  );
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
  try {
    const data = await api('/api/location', {
      action: 'updatelocation',
      lat: pos.lat, lng: pos.lng,
      accuracy: pos.accuracy, speed: pos.speed,
      deliveryOn: S.deliveryOn, alertRadius: S.radiusM,
    });
    S.lastSent = { ...pos };
    if (data.nearby && data.nearby.length) {
      for (const n of data.nearby) toast('⚠️ ' + n.name + ' তোমার কাছে আছে (' + n.distanceM + ' মি)');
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
  if (S.routeLine) S.map.removeLayer(S.routeLine);
  S.routeLine = L.polyline(route.points, { color: '#0b5fff', weight: 5 }).addTo(S.map);
  S.map.fitBounds(S.routeLine.getBounds().pad(0.2));
  updateNavBanner();
  $('navBanner').classList.remove('hidden');
  // Re-route as we move (watchPosition, high accuracy only while navigating).
  S.navWatch = navigator.geolocation.watchPosition(
    async (pos) => {
      S.myPos = { lat: pos.coords.latitude, lng: pos.coords.longitude, speed: pos.coords.speed, accuracy: pos.coords.accuracy, ts: Date.now() };
      if (!S.nav) return;
      const dM = haversineKm(S.myPos, S.nav.target) * 1000;
      if (dM <= 80) {
        $('navInfo').textContent = 'পৌঁছে গেছো 🎉';
        return;
      }
      const fresh = await fetchRoute(S.myPos, S.nav.target);
      S.nav = { ...S.nav, ...fresh };
      if (S.routeLine) S.map.removeLayer(S.routeLine);
      S.routeLine = L.polyline(fresh.points, { color: '#0b5fff', weight: 5 }).addTo(S.map);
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
  if (S.routeLine) { S.map.removeLayer(S.routeLine); S.routeLine = null; }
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
      li.innerHTML = '<span><strong>' + escapeHtml(o.toName || o.to) + '</strong> <span class="muted">@' + escapeHtml(o.to) + '</span></span><span>' + statusBn + '</span>';
      out.appendChild(li);
    });
    if (!out.children.length) out.innerHTML = '<li class="muted">আপনি কোনো অনুরোধ পাঠাননি।</li>';
  } catch (e) {
    console.warn('team load failed', e);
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
let historyArrows = null; // layer group holding the direction triangles

/* Snap raw GPS fixes to the roads actually travelled (OSRM match).
 * Returns [lat, lng] pairs along the road, or null to fall back to the
 * raw polyline. Chunked at ≤100 points per request, chunks overlapped
 * by one point so the segments join seamlessly. */
async function snapToRoads(points) {
  if (!points || points.length < 2) return null;
  try {
    const all = [];
    for (let i = 0; i < points.length; i += 99) {
      const chunk = points.slice(i, Math.min(points.length, i + 100));
      const coords = chunk.map((p) => p.lng + ',' + p.lat).join(';');
      const res = await fetch('https://router.project-osrm.org/match/v1/driving/' + coords + '?overview=full&geometries=geojson');
      if (!res.ok) return null;
      const data = await res.json();
      const g = data.matchings && data.matchings[0] && data.matchings[0].geometry;
      if (!g || !g.coordinates || g.coordinates.length < 2) return null;
      const pts = g.coordinates.map(([lng, lat]) => [lat, lng]);
      if (all.length) pts.shift(); // drop the shared overlap point
      all.push(...pts);
    }
    return all.length >= 2 ? all : null;
  } catch (e) {
    console.warn('OSRM match failed, raw polyline fallback', e);
    return null;
  }
}

/* Small white direction triangles along the route, rotated to the
 * bearing of travel. Plain Leaflet divIcons — no plugin needed. */
function addDirectionArrows(latlngs) {
  if (!latlngs || latlngs.length < 3) return null;
  const group = L.layerGroup();
  const step = latlngs.length > 60 ? 15 : 8;
  for (let i = 10; i < latlngs.length - 1; i += step) {
    const [lat1, lng1] = latlngs[i];
    const [lat2, lng2] = latlngs[i + 1];
    const dLng = (lng2 - lng1) * Math.PI / 180;
    const a1 = lat1 * Math.PI / 180, a2 = lat2 * Math.PI / 180;
    const y = Math.sin(dLng) * Math.cos(a2);
    const x = Math.cos(a1) * Math.sin(a2) - Math.sin(a1) * Math.cos(a2) * Math.cos(dLng);
    const bearing = (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
    const icon = L.divIcon({
      className: 'route-arrow',
      html: '<div style="transform: rotate(' + Math.round(bearing) + 'deg)">▲</div>',
      iconSize: [14, 14], iconAnchor: [7, 7],
    });
    L.marker(latlngs[i], { icon, interactive: false, keyboard: false }).addTo(group);
  }
  return group;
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
    const stops = $('stopList');
    stops.innerHTML = '';
    (data.stops || []).forEach((s) => {
      const li = document.createElement('li');
      li.innerHTML = '<span>🛑 থামা: ' + fmtTime(s.startTs) + ' – ' + fmtTime(s.endTs) + '</span><span>' + bnNum(s.minutes) + ' মিনিট</span>';
      stops.appendChild(li);
    });
    if (!stops.children.length) stops.innerHTML = '<li class="muted">এই দিনে ৩ মিনিটের বেশি কোনো থামা নেই।</li>';
    // Draw the day's route — snapped to the roads actually travelled
    // so the line bends along the streets instead of cutting corners.
    if (S.historyLine) S.historyMap.removeLayer(S.historyLine);
    S.historyLine = null;
    if (historyArrows) S.historyMap.removeLayer(historyArrows);
    historyArrows = null;
    if (S.historyStart) S.historyMap.removeLayer(S.historyStart);
    if (S.historyEnd) S.historyMap.removeLayer(S.historyEnd);
    if (data.points && data.points.length) {
      const snapped = await snapToRoads(data.points);
      const latlngs = snapped || data.points.map((p) => [p.lat, p.lng]);
      S.historyLine = L.polyline(latlngs, { color: '#0b5fff', weight: 5 }).addTo(S.historyMap);
      historyArrows = addDirectionArrows(latlngs);
      if (historyArrows) historyArrows.addTo(S.historyMap);
      S.historyStart = L.marker(latlngs[0]).addTo(S.historyMap).bindPopup('শুরু: ' + fmtTime(data.points[0].ts));
      S.historyEnd = L.marker(latlngs[latlngs.length - 1]).addTo(S.historyMap).bindPopup('শেষ: ' + fmtTime(data.points[data.points.length - 1].ts));
      S.historyMap.fitBounds(S.historyLine.getBounds().pad(0.2));
    } else if (!quiet) {
      toast('এই দিনে কোনো রুট পাওয়া যায়নি।');
    }
  } catch (e) { if (!quiet) toast(e.message); }
  finally { historyLoading = false; }
}
$('historyLoadBtn').onclick = () => loadHistory(false);

async function fillHistoryRiders() {
  // Riders I can view history for: me + teammates.
  const sel = $('historyRider');
  sel.innerHTML = '';
  const opt = document.createElement('option');
  opt.value = S.user.username; opt.textContent = S.user.name + ' (আমি)';
  sel.appendChild(opt);
  for (const r of S.riders) {
    if (r.isMe) continue;
    const o = document.createElement('option');
    o.value = r.username; o.textContent = r.name;
    sel.appendChild(o);
  }
}
// Refresh rider dropdown whenever live data changes.
setInterval(() => { if (S.user && !$('mainView').classList.contains('hidden')) fillHistoryRiders(); }, 30000);

boot();
