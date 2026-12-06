/**
 * Tests for the Cloudflare Durable Objects live path (web client):
 * public/live-socket.js (pure WS client + marker glide math),
 * public/track-batch.js (route-history batching),
 * public/firebase-api.js appendTrackPoints() (batch append with the
 * >=10 m / >=45 s gate), public/live-config.js (WS disabled by
 * default) and the fallback selection (WS down -> Firestore path).
 *
 * Runs in plain Node, no DOM, no network. A fake WebSocket + fake
 * timers stand in for the browser; a minimal in-memory store stands
 * in for Firestore.
 *
 * Usage: node scripts/test-live-socket.mjs
 */
import {
  LIVE_SEND_MIN_INTERVAL_MS, LIVE_HEARTBEAT_MS,
  backoffDelayMs, buildRoomUrl, chooseLivePath,
  parseServerMessage, interpolateLatLng, MarkerGlider,
  createLiveSocket,
} from '../public/live-socket.js';
import { LIVE_WS_URL } from '../public/live-config.js';
import { createTrackBatcher } from '../public/track-batch.js';
import { createRiderApi, haversineKm } from '../public/firebase-api.js';

let passed = 0, failed = 0;
const results = [];
function check(name, cond, extra) {
  if (cond) { passed++; results.push('ok - ' + name); }
  else { failed++; results.push('FAIL - ' + name + (extra !== undefined ? ' :: ' + extra : '')); }
}
const tick = () => new Promise((r) => setTimeout(r, 0));

/* ---------- fake WebSocket + fake timers ---------- */
class FakeWS {
  static instances = [];
  static reset() { FakeWS.instances = []; }
  constructor(url) {
    this.url = url;
    this.sent = [];
    this.readyState = 0; // CONNECTING
    this.onopen = null; this.onmessage = null; this.onclose = null; this.onerror = null;
    FakeWS.instances.push(this);
  }
  send(data) { this.sent.push(data); }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    if (typeof this.onclose === 'function') this.onclose({});
  }
  open() { this.readyState = 1; if (typeof this.onopen === 'function') this.onopen({}); }
  receive(data) { if (typeof this.onmessage === 'function') this.onmessage({ data }); }
}

function fakeTimers() {
  const t = {
    timeouts: [], intervals: [],
    setTimeout(fn, ms) { const h = { fn, ms }; t.timeouts.push(h); return h; },
    clearTimeout(h) { t.timeouts = t.timeouts.filter((x) => x !== h); },
    setInterval(fn, ms) { const h = { fn, ms }; t.intervals.push(h); return h; },
    clearInterval(h) { t.intervals = t.intervals.filter((x) => x !== h); },
    runTimeouts() { const list = t.timeouts; t.timeouts = []; for (const h of list) h.fn(); },
    runIntervals() { for (const h of [...t.intervals]) h.fn(); },
  };
  return t;
}

function makeSocket(handlers, opts) {
  const o = opts || {};
  let now = o.now0 != null ? o.now0 : 10000;
  const timers = o.timers || fakeTimers();
  let tokenCalls = 0;
  const sock = createLiveSocket(o.url || 'wss://live.example.workers.dev', async () => {
    tokenCalls++;
    return 'tok-' + tokenCalls;
  }, handlers || {}, {
    teamId: o.teamId || 'team-u1',
    WebSocketClass: FakeWS,
    now: () => now,
    timers,
    random: () => 0, // deterministic backoff (no jitter) in tests
  });
  return {
    sock, timers,
    get tokenCalls() { return tokenCalls; },
    setNow(v) { now = v; },
    get now() { return now; },
  };
}

/* ---------- 0. WS disabled by default ---------- */
check('live-config: LIVE_WS_URL is empty by default (WS path disabled)',
  LIVE_WS_URL === '', JSON.stringify(LIVE_WS_URL));

/* ---------- 1. Reconnect backoff sequence ---------- */
check('backoff: 1s, 2s, 4s, 8s, 16s (rand=0)',
  backoffDelayMs(0, () => 0) === 1000
  && backoffDelayMs(1, () => 0) === 2000
  && backoffDelayMs(2, () => 0) === 4000
  && backoffDelayMs(3, () => 0) === 8000
  && backoffDelayMs(4, () => 0) === 16000,
  [0, 1, 2, 3, 4].map((a) => backoffDelayMs(a, () => 0)).join(','));
check('backoff: capped at 60 s', backoffDelayMs(10, () => 0) === 60000);
check('backoff: jitter adds at most 500 ms', backoffDelayMs(0, () => 1) === 1500);

{
  FakeWS.reset();
  const env = makeSocket({});
  await tick();
  check('socket: connects with the room URL + fresh token',
    FakeWS.instances.length === 1
    && FakeWS.instances[0].url === 'wss://live.example.workers.dev/room/team-u1?token=tok-1',
    FakeWS.instances[0] && FakeWS.instances[0].url);
  const ws1 = FakeWS.instances[0];
  ws1.open();
  check('socket: open reports connected', env.sock.isConnected() && env.sock.getStatus() === 'open');
  // Drop the connection repeatedly without ever opening again: the
  // reconnect delays must walk 1 s, 2 s, 4 s.
  ws1.close();
  check('socket: first reconnect scheduled after 1 s',
    env.timers.timeouts.length === 1 && env.timers.timeouts[0].ms === 1000,
    env.timers.timeouts.map((h) => h.ms).join(','));
  env.timers.runTimeouts(); await tick();
  check('socket: reconnect uses a fresh token', env.tokenCalls === 2 && FakeWS.instances.length === 2);
  FakeWS.instances[1].close();
  check('socket: second reconnect scheduled after 2 s',
    env.timers.timeouts.length === 1 && env.timers.timeouts[0].ms === 2000,
    env.timers.timeouts.map((h) => h.ms).join(','));
  env.timers.runTimeouts(); await tick();
  FakeWS.instances[2].close();
  check('socket: third reconnect scheduled after 4 s',
    env.timers.timeouts.length === 1 && env.timers.timeouts[0].ms === 4000,
    env.timers.timeouts.map((h) => h.ms).join(','));
  // A successful open resets the backoff: next drop is 1 s again.
  env.timers.runTimeouts(); await tick();
  FakeWS.instances[3].open();
  FakeWS.instances[3].close();
  check('socket: backoff resets after a successful open',
    env.timers.timeouts.length === 1 && env.timers.timeouts[0].ms === 1000,
    env.timers.timeouts.map((h) => h.ms).join(','));
  // Manual close() stops all reconnects.
  env.timers.runTimeouts(); await tick();
  FakeWS.instances[4].open();
  env.sock.close();
  check('socket: close() stops reconnects', env.timers.timeouts.length === 0 && env.sock.getStatus() === 'closed');
}

/* ---------- 2. Room URL ---------- */
check('room URL: base + team + token',
  buildRoomUrl('wss://live.example.workers.dev', 'u1', 'abc') === 'wss://live.example.workers.dev/room/u1?token=abc');
check('room URL: full room URL used as-is, token appended',
  buildRoomUrl('wss://live.example.workers.dev/room/u1', 'u1', 'abc') === 'wss://live.example.workers.dev/room/u1?token=abc');
check('room URL: token is encoded',
  buildRoomUrl('wss://x', 'u1', 'a+b/c') === 'wss://x/room/u1?token=a%2Bb%2Fc');

/* ---------- 3. 1 Hz send throttle ---------- */
{
  FakeWS.reset();
  const env = makeSocket({});
  await tick();
  const ws = FakeWS.instances[0];
  check('throttle: no send before open', env.sock.sendLoc({ lat: 41.89, lng: 12.51 }) === false);
  ws.open();
  env.setNow(10000);
  const ok1 = env.sock.sendLoc({ lat: 41.89, lng: 12.51, spd: 5, hdg: 90, acc: 10, ts: 10000 });
  check('throttle: first send goes out', ok1 === true && ws.sent.length === 1);
  const sent = JSON.parse(ws.sent[0]);
  check('throttle: sent message is a loc frame with the fix',
    sent.t === 'loc' && sent.lat === 41.89 && sent.lng === 12.51 && sent.spd === 5 && sent.hdg === 90 && sent.ts === 10000,
    ws.sent[0]);
  env.setNow(10500);
  check('throttle: send 500 ms later is dropped', env.sock.sendLoc({ lat: 41.89, lng: 12.52 }) === false && ws.sent.length === 1);
  env.setNow(10899);
  check('throttle: send 899 ms later is still dropped', env.sock.sendLoc({ lat: 41.89, lng: 12.52 }) === false);
  env.setNow(10900);
  check('throttle: send at exactly 900 ms goes out', env.sock.sendLoc({ lat: 41.89, lng: 12.52 }) === true && ws.sent.length === 2);
  check('throttle: invalid fix is never sent', env.sock.sendLoc({ lat: 999, lng: 12.52 }) === false && ws.sent.length === 2);
}

/* ---------- 4. Heartbeat ---------- */
{
  FakeWS.reset();
  const env = makeSocket({});
  await tick();
  const ws = FakeWS.instances[0];
  ws.open();
  check('heartbeat: one 20 s interval is armed on open',
    env.timers.intervals.length === 1 && env.timers.intervals[0].ms === LIVE_HEARTBEAT_MS,
    env.timers.intervals.map((h) => h.ms).join(','));
  env.timers.runIntervals();
  check('heartbeat: ping frame sent', ws.sent.length === 1 && JSON.parse(ws.sent[0]).t === 'ping', ws.sent[0]);
}

/* ---------- 5. Token refresh on 401 ---------- */
{
  FakeWS.reset();
  const env = makeSocket({});
  await tick();
  const ws1 = FakeWS.instances[0];
  ws1.open();
  ws1.receive(JSON.stringify({ t: 'err', code: 401, message: 'bad token' }));
  // The handler closes the socket; the server close follows and the
  // client must retry IMMEDIATELY (delay 0) with a fresh token.
  check('401: first 401 schedules an immediate retry (delay 0)',
    env.timers.timeouts.length === 1 && env.timers.timeouts[0].ms === 0,
    env.timers.timeouts.map((h) => h.ms).join(','));
  env.timers.runTimeouts(); await tick();
  check('401: retry fetches a fresh token', env.tokenCalls === 2 && FakeWS.instances.length === 2);
  const ws2 = FakeWS.instances[1];
  ws2.open();
  // A 401 on the NEW (successfully opened) connection earns one fresh
  // retry again — the once-per-connection allowance resets on open.
  ws2.receive(JSON.stringify({ t: 'err', code: 401 }));
  check('401: a 401 after a successful open retries immediately again',
    env.timers.timeouts.length === 1 && env.timers.timeouts[0].ms === 0,
    env.timers.timeouts.map((h) => h.ms).join(','));
  env.timers.runTimeouts(); await tick();
  check('401: second episode also fetches a fresh token', env.tokenCalls === 3 && FakeWS.instances.length === 3);
  const ws3 = FakeWS.instances[2];
  // But two 401s WITHOUT an intervening successful open must NOT loop:
  // the second one falls back to normal backoff.
  ws3.receive(JSON.stringify({ t: 'err', code: 401 }));
  check('401: second 401 without an open does NOT schedule an immediate retry',
    env.timers.timeouts.length === 0, env.timers.timeouts.length + ' timeouts');
  ws3.close(); // the server closes after the err frame
  check('401: second 401 without an open falls back to normal backoff (1 s)',
    env.timers.timeouts.length === 1 && env.timers.timeouts[0].ms === 1000,
    env.timers.timeouts.map((h) => h.ms).join(','));
}

/* ---------- 6. Malformed-message tolerance ---------- */
{
  const seen = { state: 0, loc: 0, join: 0, leave: 0 };
  FakeWS.reset();
  const env = makeSocket({
    onState: () => { seen.state++; },
    onLoc: () => { seen.loc++; },
    onJoin: () => { seen.join++; },
    onLeave: () => { seen.leave++; },
  });
  await tick();
  const ws = FakeWS.instances[0];
  ws.open();
  const bad = [
    'not json at all',
    '',
    '{"t":"loc"}', // missing uid + coords
    '{"t":"loc","uid":"u2","lat":999,"lng":12.5}', // bad lat
    '{"t":"loc","uid":"u2","lat":41.89}', // missing lng
    '{"t":"state"}', // missing riders
    '{"t":"state","riders":"nope"}',
    '{"t":"join"}', // missing uid
    '{"t":"mystery","uid":"u2"}', // unknown type
    '[1,2,3]',
    '42',
  ];
  for (const m of bad) ws.receive(m);
  check('malformed: no handler fires and the socket survives',
    seen.state === 0 && seen.loc === 0 && seen.join === 0 && seen.leave === 0 && env.sock.isConnected(),
    JSON.stringify(seen));
  ws.receive(JSON.stringify({ t: 'loc', uid: 'u2', lat: 41.89, lng: 12.51 }));
  check('malformed: a good message still works afterwards', seen.loc === 1);
}

/* ---------- 7. State snapshot handling ---------- */
{
  let gotState = null;
  FakeWS.reset();
  const env = makeSocket({ onState: (riders) => { gotState = riders; } });
  await tick();
  const ws = FakeWS.instances[0];
  ws.open();
  ws.receive(JSON.stringify({
    t: 'state',
    riders: [
      { uid: 'u1', lat: 41.89, lng: 12.51, spd: 5, hdg: 90, acc: 10, ts: 111 },
      { uid: 'u2', lat: 41.88, lng: 12.52, spd: null, hdg: null, acc: null, ts: 222 },
      { uid: 'bad', lat: 999, lng: 12.52 }, // dropped, snapshot survives
      { uid: '', lat: 41.88, lng: 12.52 }, // dropped, no uid
    ],
  }));
  check('state: snapshot delivered with invalid riders dropped',
    gotState && gotState.length === 2 && gotState[0].uid === 'u1' && gotState[1].uid === 'u2',
    gotState && gotState.length + ' riders');
  check('state: rider fields normalised',
    gotState && gotState[0].spd === 5 && gotState[0].hdg === 90 && gotState[1].spd === null && gotState[1].ts === 222,
    JSON.stringify(gotState && gotState[0]));
  // parseServerMessage unit checks
  check('parse: join/leave normalised',
    parseServerMessage('{"t":"join","uid":"u9"}').kind === 'join'
    && parseServerMessage('{"t":"leave","uid":"u9"}').kind === 'leave');
  check('parse: err normalised', parseServerMessage('{"t":"err","code":401}').code === 401);
  check('parse: non-string / non-object rejected',
    parseServerMessage(null) === null && parseServerMessage(42) === null);
}

/* ---------- 8. Marker interpolation ---------- */
{
  const from = { lat: 41.89, lng: 12.51 };
  const to = { lat: 41.90, lng: 12.52 };
  const mid = interpolateLatLng(from, to, 0.5);
  check('glide: halfway is the midpoint',
    Math.abs(mid.lat - 41.895) < 1e-9 && Math.abs(mid.lng - 12.515) < 1e-9,
    JSON.stringify(mid));
  check('glide: fraction is clamped — never overshoots',
    interpolateLatLng(from, to, 2).lat === to.lat
    && interpolateLatLng(from, to, -1).lat === from.lat);
  const g = new MarkerGlider(1000);
  g.setTarget(from, 0);
  check('glide: first target places the marker exactly', JSON.stringify(g.positionAt(0)) === JSON.stringify(from));
  g.setTarget(to, 0);
  const half = g.positionAt(500);
  check('glide: moves toward the new fix (midpoint at 500 ms)',
    Math.abs(half.lat - 41.895) < 1e-9 && Math.abs(half.lng - 12.515) < 1e-9, JSON.stringify(half));
  check('glide: never overshoots — past the duration it sits on the fix',
    JSON.stringify(g.positionAt(5000)) === JSON.stringify(to));
  // A new fix mid-glide re-bases from the current position, no jump.
  const g2 = new MarkerGlider(1000);
  g2.setTarget(from, 0);
  g2.setTarget(to, 0);
  const midPos = g2.positionAt(500);
  const far = { lat: 41.92, lng: 12.54 };
  g2.setTarget(far, 500);
  check('glide: mid-glide retarget starts from the current position',
    JSON.stringify(g2.positionAt(500)) === JSON.stringify(midPos), JSON.stringify(g2.positionAt(500)));
  check('glide: retarget still ends exactly on the new fix',
    JSON.stringify(g2.positionAt(2000)) === JSON.stringify(far));
  // Stationary = no movement.
  const g3 = new MarkerGlider(1000);
  g3.setTarget(from, 0);
  g3.setTarget({ lat: 41.89, lng: 12.51 }, 1000);
  check('glide: stationary target means no movement',
    JSON.stringify(g3.positionAt(5000)) === JSON.stringify(from));
  check('glide: invalid target ignored', (() => { g3.setTarget({ lat: 999, lng: 0 }, 0); return JSON.stringify(g3.positionAt(0)) === JSON.stringify(from); })());
}

/* ---------- 9. Fallback selection ---------- */
check('fallback: WS URL empty -> Firestore path',
  chooseLivePath({ wsUrl: '', socketConnected: true }) === 'firestore');
check('fallback: WS URL set but socket down -> Firestore path',
  chooseLivePath({ wsUrl: 'wss://live.example.workers.dev', socketConnected: false }) === 'firestore');
check('fallback: WS URL set and socket connected -> WS path',
  chooseLivePath({ wsUrl: 'wss://live.example.workers.dev', socketConnected: true }) === 'ws');
check('fallback: undefined URL -> Firestore path',
  chooseLivePath({ wsUrl: undefined, socketConnected: true }) === 'firestore');

/* ---------- 10. Track batcher ---------- */
{
  const flushed = [];
  const timers = fakeTimers();
  const b = createTrackBatcher({ onFlush: (pts) => { flushed.push(pts); }, maxPoints: 3, flushIntervalMs: 45000, timers, now: () => 1000 });
  check('batcher: invalid point rejected', b.add({ lat: 999, lng: 12.5 }) === false && b.size() === 0);
  b.add({ lat: 41.89, lng: 12.51, ts: 1 });
  b.add({ lat: 41.891, lng: 12.511, ts: 2 });
  check('batcher: no flush before the trigger', flushed.length === 0 && b.size() === 2);
  b.add({ lat: 41.892, lng: 12.512, ts: 3 });
  check('batcher: flush fires at 50 points (3 here) with order preserved',
    flushed.length === 1 && flushed[0].length === 3
    && flushed[0][0].ts === 1 && flushed[0][1].ts === 2 && flushed[0][2].ts === 3
    && b.size() === 0,
    JSON.stringify(flushed));
  b.add({ lat: 41.893, lng: 12.513, ts: 4 });
  check('batcher: timer armed after the first point', timers.timeouts.length === 1 && timers.timeouts[0].ms === 45000);
  timers.runTimeouts();
  check('batcher: timer flush fires and empties the buffer',
    flushed.length === 2 && flushed[1].length === 1 && flushed[1][0].ts === 4 && b.size() === 0);
  check('batcher: flush on an empty buffer is a no-op', b.flush() === undefined && flushed.length === 2);
  check('batcher: pending() returns a copy in order', (() => {
    b.add({ lat: 41.894, lng: 12.514, ts: 5 });
    const p = b.pending();
    return p.length === 1 && p[0].ts === 5 && b.size() === 1;
  })());
}

/* ---------- 11. Batch append (firebase-api) ---------- */
{
  // Minimal in-memory store with the same interface the real adapter has.
  function mockStore() {
    const docs = new Map();
    let sets = 0;
    const key = (c, id) => c + '/' + id;
    return {
      sets: () => sets,
      docs,
      db: {
        async get(coll, id) {
          const d = docs.get(key(coll, id));
          return d ? JSON.parse(JSON.stringify(d)) : null;
        },
        async set(coll, id, data, opts) {
          sets++;
          const k = key(coll, id);
          if (opts && opts.merge && docs.has(k)) docs.set(k, { ...docs.get(k), ...JSON.parse(JSON.stringify(data)) });
          else docs.set(k, JSON.parse(JSON.stringify(data)));
        },
        async update(coll, id, partial) {
          const k = key(coll, id);
          docs.set(k, { ...(docs.get(k) || {}), ...partial });
        },
      },
      auth: { currentUid: () => 'u1' },
    };
  }
  const store = mockStore();
  store.docs.set('users/u1', { username: 'miraj28', name: 'Miraj', teams: ['u1'] });
  store.docs.set('teams/u1', { ownerUid: 'u1', members: ['u1'], requests: [] });
  const api = createRiderApi(store);
  const p0 = { lat: 41.89, lng: 12.51, ts: 1000000, speed: 5 };
  const p1 = { lat: 41.89001, lng: 12.51001, ts: 1005000, speed: 5 }; // ~1 m, 5 s: gated out
  const p2 = { lat: 41.892, lng: 12.51, ts: 1010000, speed: 6 }; // ~222 m: kept
  const p3 = { lat: 41.892, lng: 12.513, ts: 1015000, speed: 6 }; // ~250 m: kept
  const p4 = { lat: 41.89201, lng: 12.51301, ts: 1020000, speed: 0 }; // ~1 m, 5 s: gated out
  const p5 = { lat: 41.89202, lng: 12.51302, ts: 1065000, speed: 0 }; // ~1 m but 45 s after p3: kept (time gate)
  const before = store.sets();
  const res = await api.appendTrackPoints([p0, p1, p2, p3, p4, p5]);
  const track = store.docs.get('tracks/u1_' + new Date().toISOString().slice(0, 10));
  check('batch append: gate keeps p0, p2, p3, p5 and drops p1, p4 (order preserved)',
    res.appended === 4 && track && track.points.length === 4
    && track.points[0].ts === 1000000 && track.points[1].ts === 1010000
    && track.points[2].ts === 1015000 && track.points[3].ts === 1065000,
    res.appended + ' appended, ' + (track ? track.points.map((p) => p.ts).join(',') : 'no track'));
  check('batch append: totalKm is the sum of the accepted legs only',
    track && Math.abs(track.totalKm - (haversineKm(p0.lat, p0.lng, p2.lat, p2.lng) + haversineKm(p2.lat, p2.lng, p3.lat, p3.lng) + haversineKm(p3.lat, p3.lng, p5.lat, p5.lng))) < 1e-9,
    track && track.totalKm.toFixed(4));
  check('batch append: one Firestore write for the whole batch',
    store.sets() - before === 1, (store.sets() - before) + ' writes');
  check('batch append: empty batch is a no-op write',
    (await api.appendTrackPoints([])).appended === 0 && store.sets() - before === 1);
  check('batch append: invalid points skipped without breaking the batch',
    (await api.appendTrackPoints([{ lat: 999, lng: 0, ts: 2000000 }, { lat: 41.9, lng: 12.52, ts: 2001000 }])).appended === 1);
}

console.log(results.join('\n'));
console.log(passed + ' passed, ' + failed + ' failed');
process.exitCode = failed ? 1 : 0;
