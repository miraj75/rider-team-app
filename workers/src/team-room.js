/**
 * Rider Team live GPS — Durable Object room (TeamRoom).
 *
 * One TeamRoom per team (id `team:<teamId>`, teamId = the team owner's
 * Firebase uid). It holds the live broadcast state: the latest
 * location per connected rider, presence, and the WebSocket fan-out.
 *
 * Design constraints (see workers/README.md § Cost — these are load-
 * bearing, not style choices):
 *
 * - Latest locations live in MEMORY ONLY (this.latest Map). They are
 *   NOT written to DO storage on every message: one storage row-write
 *   per incoming loc would be 864,000 row-writes/day at 30 riders ×
 *   1 Hz × 8 h, over the 100,000/day free row-write limit.
 * - DO storage gets at most a throttled snapshot (SNAPSHOT_INTERVAL_MS
 *   = 30 s, only while state changed): ≤ ~960 writes/day at 8 h of
 *   activity, plus one on a disconnect that changed state. The
 *   snapshot exists only so a hibernation wake / eviction restores a
 *   recent picture instantly; it is NOT the source of truth.
 * - The source of truth is the clients: every client re-sends its loc
 *   at ~1 Hz, so after an eviction with an empty (or stale) snapshot
 *   the room rebuilds full state from re-sent locs within ~1 s.
 * - Presence is derived from live sockets (getWebSockets()), never
 *   from storage, so a disconnected rider can never linger as a ghost.
 * - No per-recipient HTTP, no Firestore writes for live samples.
 *
 * WebSocket Hibernation API: sockets are accepted with
 * ctx.acceptWebSocket(ws, [uid]) and the per-socket attachment
 * ({uid, teamId, lastLocAt}) survives hibernation via
 * serializeAttachment/deserializeAttachment. While hibernating the
 * object is NOT billed for duration — this is why hibernation is
 * mandatory in this design (without it, accept() bills duration for
 * the whole time a socket is connected).
 *
 * Trust: never trust a client-supplied uid or teamId. The Worker
 * verifies the Firebase ID token and team membership BEFORE routing
 * here, and passes the verified uid + URL teamId in the
 * X-Rider-Uid / X-Team-Id headers. The DO only ever uses those.
 */

export const RATE_LIMIT_MS = 500; // drop locs <500 ms after the previous one from the same socket (target 1 Hz)
export const SNAPSHOT_INTERVAL_MS = 30 * 1000; // throttled snapshot to DO storage, only when state changed
export const STORAGE_KEY_LATEST = 'latest';

/** Is `now` too soon after `lastAt` for another loc from this socket? */
export function isRateLimited(lastAt, now) {
  return typeof lastAt === 'number' && now - lastAt < RATE_LIMIT_MS;
}

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

/**
 * Validate a client `loc` message. Returns { ok:true, loc } or
 * { ok:false, reason }. `loc` is normalised: spd/hdg/acc are numbers
 * or null, ts defaults to `now` when missing/invalid.
 */
export function validateLocMessage(raw, now) {
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch (e) {
    return { ok: false, reason: 'not-json' };
  }
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    return { ok: false, reason: 'not-object' };
  }
  if (msg.t !== 'loc') return { ok: false, reason: 'not-loc' };
  if (!isFiniteNumber(msg.lat) || msg.lat < -90 || msg.lat > 90) {
    return { ok: false, reason: 'bad-lat' };
  }
  if (!isFiniteNumber(msg.lng) || msg.lng < -180 || msg.lng > 180) {
    return { ok: false, reason: 'bad-lng' };
  }
  const numOrNull = (v) => (isFiniteNumber(v) ? v : null);
  return {
    ok: true,
    loc: {
      lat: msg.lat,
      lng: msg.lng,
      spd: numOrNull(msg.spd),
      hdg: numOrNull(msg.hdg),
      acc: numOrNull(msg.acc),
      ts: isFiniteNumber(msg.ts) ? msg.ts : now,
    },
  };
}

export function buildStateMessage(riders) {
  return JSON.stringify({ t: 'state', riders });
}

export function buildLocMessage(uid, loc) {
  return JSON.stringify({
    t: 'loc', uid,
    lat: loc.lat, lng: loc.lng,
    spd: loc.spd, hdg: loc.hdg, acc: loc.acc, ts: loc.ts,
  });
}

export class TeamRoom {
  /**
   * @param {DurableObjectState} ctx - DO state (storage, acceptWebSocket, getWebSockets).
   * @param {object} env - Worker env (unused by the room itself today).
   */
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env || {};
    this.latest = new Map(); // uid -> loc (memory only; snapshot throttled, see header)
    this.lastSnapshotAt = 0;
    this.snapshotDirty = false;
    // Clock indirection so Node tests can drive time deterministically.
    this._nowFn = () => Date.now();

    // Restore the throttled snapshot (if any) before handling events.
    // blockConcurrencyWhile delays other events until this settles, so
    // no message can be processed against an unrestored room.
    this.ready = ctx.blockConcurrencyWhile(async () => {
      try {
        const snap = await ctx.storage.get(STORAGE_KEY_LATEST);
        if (snap && typeof snap === 'object') {
          for (const [uid, loc] of Object.entries(snap)) {
            if (typeof uid === 'string' && loc && isFiniteNumber(loc.lat) && isFiniteNumber(loc.lng)) {
              this.latest.set(uid, loc);
            }
          }
        }
      } catch (e) {
        // A corrupt/unreadable snapshot must never kill the room:
        // clients rebuild state from re-sent locs within ~1 s.
        this.latest = new Map();
      }
    });
  }

  _now() {
    return this._nowFn();
  }

  /** Uids with a live socket right now (from attachments). */
  liveUids() {
    const out = [];
    for (const ws of this.ctx.getWebSockets()) {
      try {
        const att = ws.deserializeAttachment();
        if (att && typeof att.uid === 'string') out.push(att.uid);
      } catch (e) { /* socket without an attachment: not a rider */ }
    }
    return out;
  }

  /** Latest loc per LIVE rider, for the `state` snapshot. */
  stateRiders() {
    const live = new Set(this.liveUids());
    const riders = [];
    for (const [uid, loc] of this.latest) {
      if (live.has(uid)) riders.push({ uid, ...loc });
    }
    return riders;
  }

  /** Throttled snapshot to DO storage. Never called per message. */
  maybeSnapshot(force = false) {
    if (!this.snapshotDirty) return;
    const now = this._now();
    if (!force && now - this.lastSnapshotAt < SNAPSHOT_INTERVAL_MS) return;
    this.lastSnapshotAt = now;
    this.snapshotDirty = false;
    const snap = Object.fromEntries(this.latest);
    // Fire-and-forget: a slow/failed snapshot must never block the
    // message path. The in-memory map is the live state either way.
    Promise.resolve(this.ctx.storage.put(STORAGE_KEY_LATEST, snap)).catch(() => {});
  }

  _send(ws, text) {
    try {
      ws.send(text);
    } catch (e) { /* dead socket: close handling cleans it up */ }
  }

  _broadcast(text, exceptWs) {
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === exceptWs) continue;
      this._send(ws, text);
    }
  }

  /** The Worker forwards the verified upgrade request here. */
  async fetch(request) {
    const upgrade = request.headers.get('Upgrade');
    if (!upgrade || upgrade.toLowerCase() !== 'websocket') {
      return new Response(JSON.stringify({ error: 'websocket upgrade required' }), {
        status: 400, headers: { 'Content-Type': 'application/json' },
      });
    }
    const uid = request.headers.get('X-Rider-Uid');
    const teamId = request.headers.get('X-Team-Id');
    if (!uid || !teamId) {
      return new Response(JSON.stringify({ error: 'missing verified identity' }), {
        status: 401, headers: { 'Content-Type': 'application/json' },
      });
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    // Attachment survives hibernation; the tag lets us look sockets up by rider.
    server.serializeAttachment({ uid, teamId, lastLocAt: 0 });
    this.ctx.acceptWebSocket(server, [uid]);

    // Join snapshot goes to the joining socket only.
    this._send(server, buildStateMessage(this.stateRiders()));
    // Presence to everyone else.
    this._broadcast(JSON.stringify({ t: 'join', uid }), server);

    return new Response(null, { status: 101, webSocket: client });
  }

  /** One inbound WebSocket message (also the hibernation wake entry point). */
  webSocketMessage(ws, message) {
    let att;
    try {
      att = ws.deserializeAttachment();
    } catch (e) {
      return; // no attachment: not a verified rider socket; ignore.
    }
    if (!att || typeof att.uid !== 'string') return;

    const text = typeof message === 'string' ? message : new TextDecoder().decode(message);

    // Heartbeat. Outgoing messages are free; a pong keeps NATs and the
    // client-side reconnect logic honest without any extra cost.
    if (text === '{"t":"ping"}' || text.trim() === '{"t":"ping"}') {
      this._send(ws, JSON.stringify({ t: 'pong', ts: this._now() }));
      return;
    }
    let probe;
    try {
      probe = JSON.parse(text);
    } catch (e) {
      return; // malformed: drop silently, room keeps running.
    }
    if (!probe || typeof probe !== 'object') return;
    if (probe.t === 'ping') {
      this._send(ws, JSON.stringify({ t: 'pong', ts: this._now() }));
      return;
    }
    if (probe.t !== 'loc') return; // unknown type: drop silently.

    const now = this._now();
    if (isRateLimited(att.lastLocAt, now)) return; // drop, no state change, no write.

    const checked = validateLocMessage(text, now);
    if (!checked.ok) return; // malformed loc: drop silently, room keeps running.

    att.lastLocAt = now;
    try {
      ws.serializeAttachment(att);
    } catch (e) { /* attachment update is best-effort */ }

    this.latest.set(att.uid, checked.loc);
    this.snapshotDirty = true;
    this.maybeSnapshot(false); // throttled: at most one storage write per 30 s
    this._broadcast(buildLocMessage(att.uid, checked.loc), ws);
  }

  _handleClose(ws) {
    let att = null;
    try {
      att = ws.deserializeAttachment();
    } catch (e) { /* nothing to clean up */ }
    if (!att || typeof att.uid !== 'string') return;
    const hadLoc = this.latest.delete(att.uid);
    if (hadLoc) {
      this.snapshotDirty = true;
      this.maybeSnapshot(true); // disconnect changed state: persist once, now
    }
    this._broadcast(JSON.stringify({ t: 'leave', uid: att.uid }), ws);
  }

  webSocketClose(ws, code, reason, wasClean) {
    this._handleClose(ws);
  }

  webSocketError(ws, error) {
    this._handleClose(ws);
  }
}
