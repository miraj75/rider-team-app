/**
 * Rider Team — Cloudflare Durable Objects live socket (pure, no DOM).
 *
 * One persistent WebSocket per team room, replacing the Firestore
 * live path ONLY while it is up (see app.js fallback selection):
 *   wss://<worker-domain>/room/<teamId>?token=<firebase-id-token>
 *
 * Client -> server: {"t":"loc", lat, lng, spd, hdg, acc, ts} (ts = GPS
 * timestamp ms) at most once per second, and {"t":"ping"} every 20 s.
 * Server -> client: {"t":"state", riders:[...]} on join,
 * {"t":"loc", uid, lat, lng, spd, hdg, acc, ts} broadcasts,
 * {"t":"join"/"leave", uid} presence, {"t":"err", code, ...} then close.
 *
 * Pure and unit-testable: the WebSocket class, clock and timers are
 * injectable (opts.WebSocketClass / opts.now / opts.timers), so Node
 * tests can drive connects, closes, 401s and backoff without a network.
 * Incoming messages are parsed + validated — a malformed message is
 * ignored and can never crash the app.
 *
 * Also home to the smooth-marker math (MarkerGlider): rider markers
 * glide between fixes instead of jumping, clamped so a marker never
 * overshoots its latest fix.
 */
'use strict';

/** Minimum gap between own location sends (1 Hz target, 900 ms floor). */
export const LIVE_SEND_MIN_INTERVAL_MS = 900;
/** Heartbeat ping interval while the socket is open. */
export const LIVE_HEARTBEAT_MS = 20000;
/** Reconnect backoff cap. */
export const LIVE_MAX_BACKOFF_MS = 60000;
/** A live fix older than this is stale and must never be shown
 * (same 10-minute freshness rule as the Firestore live path). */
export const LIVE_MAX_AGE_MS = 10 * 60 * 1000;

/** True when a fix timestamp is fresh enough to show (a missing
 * timestamp counts as now — the same treatment handleLiveState gave
 * it before this helper existed). */
export function isFreshTs(ts, now) {
  if (ts == null) return true;
  const n = (now == null ? Date.now() : now);
  return (n - ts) <= LIVE_MAX_AGE_MS;
}

/**
 * Reconnect delay for the nth consecutive failed attempt (0-based):
 * 1 s, 2 s, 4 s, 8 s, … capped at 60 s, plus up to 500 ms of jitter.
 * Pass rand = () => 0 in tests for the exact deterministic sequence.
 */
export function backoffDelayMs(attempt, rand) {
  const base = Math.min(LIVE_MAX_BACKOFF_MS, 1000 * 2 ** Math.max(0, attempt));
  const jitter = (typeof rand === 'function' ? rand() : Math.random()) * 500;
  return base + Math.floor(jitter);
}

/**
 * Build the room URL. `base` is the Worker origin from live-config.js;
 * if it already contains /room/ it is used as-is (token appended).
 * teamId is the user's own team id (teams/{myUid}).
 */
export function buildRoomUrl(base, teamId, token) {
  const b = String(base || '').replace(/\/+$/, '');
  const sep = b.includes('?') ? '&' : '?';
  if (b.includes('/room/')) return b + sep + 'token=' + encodeURIComponent(token || '');
  return b + '/room/' + encodeURIComponent(teamId) + '?token=' + encodeURIComponent(token || '');
}

/** Which live path should the app use right now? WS only when it is
 * configured AND the socket is actually connected — anything else
 * falls back to the Firestore live path (refreshLive/sendLocation). */
export function chooseLivePath({ wsUrl, socketConnected }) {
  return (typeof wsUrl === 'string' && wsUrl.length > 0 && socketConnected) ? 'ws' : 'firestore';
}

function isFiniteNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}
function validLatLng(lat, lng) {
  return isFiniteNum(lat) && isFiniteNum(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;
}
function numOrNull(v) {
  return isFiniteNum(v) ? v : null;
}

/**
 * Parse + validate one server message. Returns a normalized object
 * ({ kind: 'state'|'loc'|'join'|'leave'|'err', ... }) or null for
 * anything malformed / unknown — the caller ignores null, never throws.
 * A state snapshot drops invalid rider entries instead of rejecting
 * the whole snapshot.
 */
export function parseServerMessage(raw) {
  let msg;
  try {
    msg = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch (e) { return null; }
  if (!msg || typeof msg !== 'object' || typeof msg.t !== 'string') return null;
  if (msg.t === 'state') {
    if (!Array.isArray(msg.riders)) return null;
    const riders = [];
    for (const r of msg.riders) {
      if (!r || typeof r !== 'object' || typeof r.uid !== 'string' || !r.uid) continue;
      if (!validLatLng(r.lat, r.lng)) continue;
      riders.push({
        uid: r.uid, lat: r.lat, lng: r.lng,
        spd: numOrNull(r.spd), hdg: numOrNull(r.hdg),
        acc: numOrNull(r.acc), ts: isFiniteNum(r.ts) ? r.ts : null,
      });
    }
    return { kind: 'state', riders };
  }
  if (msg.t === 'loc') {
    if (typeof msg.uid !== 'string' || !msg.uid) return null;
    if (!validLatLng(msg.lat, msg.lng)) return null;
    return {
      kind: 'loc', uid: msg.uid, lat: msg.lat, lng: msg.lng,
      spd: numOrNull(msg.spd), hdg: numOrNull(msg.hdg),
      acc: numOrNull(msg.acc), ts: isFiniteNum(msg.ts) ? msg.ts : null,
    };
  }
  if (msg.t === 'join' || msg.t === 'leave') {
    if (typeof msg.uid !== 'string' || !msg.uid) return null;
    return { kind: msg.t, uid: msg.uid };
  }
  if (msg.t === 'err') {
    return { kind: 'err', code: isFiniteNum(msg.code) ? msg.code : null, message: typeof msg.message === 'string' ? msg.message : null };
  }
  return null; // unknown message type — ignore
}

/**
 * Linear interpolation between two {lat, lng} positions.
 * `fraction` is clamped to [0, 1], so the result can never overshoot
 * the target — a marker at fraction 1 sits exactly on the latest fix.
 */
export function interpolateLatLng(from, to, fraction) {
  const f = Math.min(1, Math.max(0, Number(fraction) || 0));
  return { lat: from.lat + (to.lat - from.lat) * f, lng: from.lng + (to.lng - from.lng) * f };
}

/**
 * Smooth marker animation: a marker glides from its current position
 * toward the latest fix over `durationMs` (default 1 s — the gap
 * between 1 Hz fixes). setTarget() re-bases the glide on the marker's
 * position at that moment, so a new fix mid-glide never jumps or
 * overshoots; a stationary target means no movement at all.
 */
export class MarkerGlider {
  constructor(durationMs) {
    this.durationMs = durationMs || 1000;
    this._start = null;
    this._target = null;
    this._startAt = 0;
  }
  setTarget(pos, now) {
    const t = (now == null ? Date.now() : now);
    if (!pos || !isFiniteNum(pos.lat) || !isFiniteNum(pos.lng)) return;
    if (!this._target) {
      this._start = { lat: pos.lat, lng: pos.lng };
      this._target = { lat: pos.lat, lng: pos.lng };
      this._startAt = t;
      return;
    }
    this._start = this.positionAt(t);
    this._target = { lat: pos.lat, lng: pos.lng };
    this._startAt = t;
  }
  positionAt(now) {
    if (!this._target) return null;
    const t = (now == null ? Date.now() : now);
    const elapsed = t - this._startAt;
    if (elapsed >= this.durationMs) return { ...this._target };
    if (elapsed <= 0) return { ...this._start };
    return interpolateLatLng(this._start, this._target, elapsed / this.durationMs);
  }
  get target() { return this._target ? { ...this._target } : null; }
}

/**
 * Open (and keep open) the live socket for one team room.
 *
 * @param {string} url - Worker origin (LIVE_WS_URL), or a full room URL.
 * @param {function} getToken - async () => fresh Firebase ID token (or null).
 * @param {object} handlers - { onState(riders), onLoc(fix), onJoin(uid),
 *   onLeave(uid), onStatus(status) } — every handler is optional and
 *   guarded, so a throwing handler can never kill the socket.
 * @param {object} opts - { teamId, WebSocketClass, now, timers, random }.
 *   WebSocketClass defaults to globalThis.WebSocket; timers defaults
 *   to the global setTimeout/clearTimeout/setInterval/clearInterval.
 *
 * Returns { sendLoc(fix), close(), isConnected(), getStatus() }.
 * sendLoc returns true only when a fix was actually sent (open socket
 * and >= 900 ms since the last send); throttled / closed sends return
 * false so the caller can fall back to Firestore.
 */
export function createLiveSocket(url, getToken, handlers, opts) {
  const o = opts || {};
  const h = handlers || {};
  const WSClass = o.WebSocketClass || globalThis.WebSocket;
  const nowFn = o.now || (() => Date.now());
  const timers = o.timers || {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (id) => clearInterval(id),
  };
  const rand = o.random || Math.random;
  const teamId = o.teamId || '';

  let ws = null;
  let status = 'idle'; // idle | connecting | open | closed | auth-failed
  let manualClose = false;
  let attempt = 0; // consecutive failed reconnect attempts (backoff index)
  let reconnectTimer = null;
  let heartbeatTimer = null;
  let lastSentAt = 0;
  let tokenRefreshedOnce = false; // one immediate retry after a 401
  let authRetryPending = false; // the next close follows a 401

  function emitStatus(s) {
    status = s;
    try { if (typeof h.onStatus === 'function') h.onStatus(s); } catch (e) { /* never kill the socket */ }
  }
  function emit(name, arg) {
    try {
      const fn = h[name];
      if (typeof fn === 'function') fn(arg);
    } catch (e) { /* a throwing handler must never kill the socket */ }
  }
  function clearTimers() {
    if (reconnectTimer != null) { timers.clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (heartbeatTimer != null) { timers.clearInterval(heartbeatTimer); heartbeatTimer = null; }
  }

  function scheduleReconnect(delayMs) {
    if (manualClose) return;
    clearTimers();
    reconnectTimer = timers.setTimeout(() => {
      reconnectTimer = null;
      connectAttempt();
    }, delayMs);
  }

  async function connectAttempt() {
    if (manualClose) return;
    emitStatus('connecting');
    let token = null;
    try { token = await getToken(); } catch (e) { token = null; }
    if (manualClose) return;
    if (!token) {
      // No token (signed out / offline): back off and retry — the
      // app keeps working on Firestore meanwhile.
      const delay = backoffDelayMs(attempt++, rand);
      scheduleReconnect(delay);
      return;
    }
    let socket;
    try {
      socket = new WSClass(buildRoomUrl(url, teamId, token));
    } catch (e) {
      const delay = backoffDelayMs(attempt++, rand);
      scheduleReconnect(delay);
      return;
    }
    ws = socket;
    socket.onopen = () => {
      if (manualClose) return;
      attempt = 0;
      tokenRefreshedOnce = false;
      emitStatus('open');
      if (heartbeatTimer != null) timers.clearInterval(heartbeatTimer);
      heartbeatTimer = timers.setInterval(() => {
        try { if (ws && ws.readyState === 1) ws.send(JSON.stringify({ t: 'ping' })); } catch (e) { /* next beat retries */ }
      }, LIVE_HEARTBEAT_MS);
    };
    socket.onmessage = (event) => {
      const parsed = parseServerMessage(event && event.data);
      if (!parsed) return; // malformed — ignore, never crash
      if (parsed.kind === 'state') emit('onState', parsed.riders);
      else if (parsed.kind === 'loc') emit('onLoc', parsed);
      else if (parsed.kind === 'join') emit('onJoin', parsed.uid);
      else if (parsed.kind === 'leave') emit('onLeave', parsed.uid);
      else if (parsed.kind === 'err') {
        if (parsed.code === 401) {
          // Token rejected: refresh once and reconnect immediately.
          // A second 401 falls through to normal backoff (below, via
          // the close the server sends) instead of looping forever.
          if (!tokenRefreshedOnce) {
            tokenRefreshedOnce = true;
            authRetryPending = true;
            try { socket.close(); } catch (e) { /* server closes anyway */ }
          }
        }
        emit('onStatus', 'error:' + (parsed.code == null ? '?' : parsed.code));
      }
    };
    socket.onclose = () => {
      if (heartbeatTimer != null) { timers.clearInterval(heartbeatTimer); heartbeatTimer = null; }
      if (manualClose) { emitStatus('closed'); return; }
      if (authRetryPending) {
        // 401 path: one immediate retry with a fresh token (the next
        // getToken() call re-reads it; Firebase refreshes an expired
        // token on read). A second 401 does NOT set this flag again
        // until a successful open resets tokenRefreshedOnce.
        authRetryPending = false;
        emitStatus('connecting');
        scheduleReconnect(0);
        return;
      }
      emitStatus('connecting');
      const delay = backoffDelayMs(attempt++, rand);
      scheduleReconnect(delay);
    };
    socket.onerror = () => { /* onclose follows and owns the reconnect */ };
  }

  function sendLoc(fix) {
    if (!ws || ws.readyState !== 1) return false;
    const now = nowFn();
    if (now - lastSentAt < LIVE_SEND_MIN_INTERVAL_MS) return false;
    if (!fix || !validLatLng(fix.lat, fix.lng)) return false;
    try {
      ws.send(JSON.stringify({
        t: 'loc',
        lat: fix.lat, lng: fix.lng,
        spd: numOrNull(fix.spd), hdg: numOrNull(fix.hdg),
        acc: numOrNull(fix.acc), ts: isFiniteNum(fix.ts) ? fix.ts : now,
      }));
    } catch (e) { return false; }
    lastSentAt = now;
    return true;
  }

  function close() {
    manualClose = true;
    clearTimers();
    try { if (ws) ws.close(); } catch (e) { /* ignore */ }
    ws = null;
    emitStatus('closed');
  }

  connectAttempt();
  return {
    sendLoc,
    close,
    isConnected() { return status === 'open' && !!ws && ws.readyState === 1; },
    getStatus() { return status; },
  };
}

/** Convenience wrapper matching the shared-protocol signature. */
export function connect(url, getToken, handlers, opts) {
  return createLiveSocket(url, getToken, handlers, opts);
}

/**
 * Merge the WS rider set with a Firestore rider list (getLiveTeam),
 * fresher updatedAt wins per uid. A Firestore row only replaces a WS
 * row when it is STRICTLY fresher — a stale doc read must never
 * clobber a live WS fix — and a Firestore-only rider is added, so a
 * teammate whose WS room is down still shows while the Firestore path
 * sees them. Pure: neither input is mutated.
 */
export function mergeLiveRiders(wsRiders, firestoreRiders) {
  const byUid = new Map();
  for (const r of wsRiders || []) {
    if (r && typeof r.uid === 'string' && r.uid) byUid.set(r.uid, r);
  }
  for (const f of firestoreRiders || []) {
    if (!f || typeof f.uid !== 'string' || !f.uid) continue;
    const cur = byUid.get(f.uid);
    if (!cur || (f.updatedAt || 0) > (cur.updatedAt || 0)) byUid.set(f.uid, f);
  }
  return [...byUid.values()];
}

/**
 * Multi-room rider store: merges the state/loc/join/leave feeds of
 * several team rooms (one socket per team I'm a member of) into a
 * single rider set, so the map never shows a teammate twice and a
 * room never wipes another room's riders.
 *
 * Rules:
 *  - A room's `state` snapshot is authoritative FOR THAT ROOM ONLY:
 *    it replaces that room's rows, never another room's.
 *  - A fresher fix is never clobbered by an older snapshot for the
 *    same uid in the same room (out-of-order state after a loc).
 *  - Stale rows (ts older than maxAgeMs, default LIVE_MAX_AGE_MS)
 *    are dropped on arrival and skipped on read.
 *  - `leave` / `dropRoom` removes the uid/room; a rider survives
 *    while ANY room still reports them.
 *  - `join` records presence without a position (onlineUids, not
 *    riders): a joined rider with no fix yet has no marker to draw.
 *
 * Pure and unit-testable (opts.now injects the clock); app.js owns
 * the display enrichment (names, todayKm) on top of riders().
 */
export function createMultiRoomStore(opts) {
  const o = opts || {};
  const maxAgeMs = o.maxAgeMs != null ? o.maxAgeMs : LIVE_MAX_AGE_MS;
  const nowFn = o.now || (() => Date.now());
  // teamId -> Map uid -> rider row | null (null = joined, no fix yet)
  const rooms = new Map();

  function isFresh(r) {
    return r && (r.ts == null || nowFn() - r.ts <= maxAgeMs);
  }
  function norm(r) {
    return {
      uid: r.uid, lat: r.lat, lng: r.lng,
      spd: r.spd != null ? r.spd : null,
      hdg: r.hdg != null ? r.hdg : null,
      acc: r.acc != null ? r.acc : null,
      ts: r.ts != null ? r.ts : null,
    };
  }
  /** Merged rider set: freshest row per uid across all rooms. */
  function merged() {
    const out = new Map();
    for (const room of rooms.values()) {
      for (const [uid, r] of room) {
        if (!isFresh(r)) continue;
        const cur = out.get(uid);
        if (!cur || (r.ts || 0) > (cur.ts || 0)) out.set(uid, r);
      }
    }
    return [...out.values()];
  }
  function roomFor(teamId) {
    let room = rooms.get(teamId);
    if (!room) { room = new Map(); rooms.set(teamId, room); }
    return room;
  }

  return {
    /** Replace one room's rows with its state snapshot. Returns the merged set. */
    applyState(teamId, riders) {
      const room = new Map();
      const prev = rooms.get(teamId);
      for (const r of riders || []) {
        if (!r || typeof r.uid !== 'string' || !r.uid) continue;
        if (!isFresh(r)) continue; // stale snapshot row — never shown
        const old = prev ? prev.get(r.uid) : null;
        // An older snapshot must not clobber a fresher fix already seen.
        room.set(r.uid, (old && (old.ts || 0) > (r.ts || 0)) ? old : norm(r));
      }
      rooms.set(teamId, room);
      return merged();
    },
    /** One fix from one room. Returns the merged set. */
    applyLoc(teamId, fix) {
      if (!fix || typeof fix.uid !== 'string' || !fix.uid) return merged();
      if (!isFresh(fix)) return merged(); // stale fix ignored
      roomFor(teamId).set(fix.uid, norm(fix));
      return merged();
    },
    /** Presence only (no position yet). Returns the merged set. */
    applyJoin(teamId, uid) {
      if (typeof uid !== 'string' || !uid) return merged();
      const room = roomFor(teamId);
      if (!room.has(uid)) room.set(uid, null);
      return merged();
    },
    /** One rider left one room. Returns the merged set. */
    applyLeave(teamId, uid) {
      const room = rooms.get(teamId);
      if (room) room.delete(uid);
      return merged();
    },
    /** A whole room was left (I left / was removed). Returns the merged set. */
    dropRoom(teamId) {
      rooms.delete(teamId);
      return merged();
    },
    /** Current merged rider set (fresh rows only). */
    riders() { return merged(); },
    /** Uids reported online by any room (includes join-only, no-fix riders). */
    onlineUids() {
      const out = new Set();
      for (const room of rooms.values()) {
        for (const [uid, r] of room) {
          if (r === null || isFresh(r)) out.add(uid);
        }
      }
      return out;
    },
    roomIds() { return [...rooms.keys()]; },
    hasRoom(teamId) { return rooms.has(teamId); },
  };
}
