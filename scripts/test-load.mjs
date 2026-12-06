/**
 * Load test for the Rider Team live-GPS Durable Object room (TeamRoom).
 *
 * GATE before any Cloudflare deployment: measures ACTUAL numbers against
 * the real TeamRoom code (workers/src/team-room.js) in-process, with the
 * same mock DO/WebSocket surfaces as scripts/test-workers.mjs.
 *
 * What is measured (not guessed):
 *  - handler CPU time per incoming loc message (T) — mean / p50 / p95 / max.
 *    T is THE cost input: DO duration = active seconds x 0.125 GB.
 *  - broadcast fan-out + delivery rate / loss (30 riders, 1 Hz).
 *  - end-to-end latency in-process (send -> broadcast in receivers' queues).
 *  - storage writes under load (throttled-snapshot rule must hold).
 *  - reconnect / partition behaviour (no ghost presence, state rebuild).
 *  - 8-hour-equivalent volume: 30 riders x 1 Hz x 8 h = 864,000 messages,
 *    executed back-to-back on a virtual clock (simulated 1 Hz, real CPU
 *    time measured). Counting sockets keep memory bounded.
 *
 * What this does NOT measure (stated honestly in LOAD-TEST-REPORT.md):
 *  - real network / edge WebSocket RTT (no edge here; in-process only).
 *  - real hibernation wake on a Cloudflare isolate (Miniflare was not
 *    usable here — see the report for why; the harness drives the same
 *    class the runtime drives).
 *  - real 20-30 phones / real GPS.
 *
 * Usage: node scripts/test-load.mjs
 * Exit code 0 = all correctness gates pass; non-zero = a gate failed.
 */
import { TeamRoom, RATE_LIMIT_MS, SNAPSHOT_INTERVAL_MS } from '../workers/src/team-room.js';
import { performance } from 'node:perf_hooks';

/* ================= mocks (same surfaces as test-workers.mjs) ================= */

class MockWebSocket {
  constructor(retain = true) {
    this.sent = [];
    this.sentCount = 0;
    this.retain = retain;
    this.attachment = undefined;
  }
  send(text) {
    this.sentCount++;
    if (this.retain) this.sent.push(String(text));
    else this.lastSent = String(text);
  }
  serializeAttachment(v) { this.attachment = JSON.parse(JSON.stringify(v)); }
  deserializeAttachment() {
    if (this.attachment === undefined) throw new Error('no attachment');
    return JSON.parse(JSON.stringify(this.attachment));
  }
}

class MockWebSocketPair {
  constructor(retain = true) {
    this[0] = new MockWebSocket(retain);
    this[1] = new MockWebSocket(retain);
  }
}

class MockStorage {
  constructor() {
    this.map = new Map();
    this.putCalls = 0;
  }
  async get(key) { return this.map.has(key) ? this.map.get(key) : undefined; }
  async put(key, value) {
    this.putCalls++;
    this.map.set(key, JSON.parse(JSON.stringify(value)));
  }
}

class MockState {
  constructor(storage) {
    this.storage = storage || new MockStorage();
    this.sockets = [];
  }
  async blockConcurrencyWhile(fn) { return fn(); }
  acceptWebSocket(ws) { this.sockets.push(ws); }
  getWebSockets() { return [...this.sockets]; }
  removeSocket(ws) { this.sockets = this.sockets.filter((s) => s !== ws); }
}

globalThis.WebSocketPair = MockWebSocketPair;

const RealResponse = globalThis.Response;
class TestResponse extends RealResponse {
  constructor(body, init) {
    if (init && init.status === 101) {
      super(body, { status: 200 });
      Object.defineProperty(this, 'status', { value: 101, configurable: true });
      return;
    }
    super(body, init);
  }
}
globalThis.Response = TestResponse;

/* ================= helpers ================= */

let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log('ok - ' + name);
  else { failures++; console.log('FAIL - ' + name + (extra !== undefined ? ' :: ' + extra : '')); }
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

function locMsg(lat, lng, ts, i) {
  return JSON.stringify({
    t: 'loc', lat, lng,
    spd: 8 + (i % 5), hdg: (i * 37) % 360, acc: 8 + (i % 7), ts,
  });
}

/** Join N riders; returns { room, state, servers[], clients[] }. */
async function makeRoomWithRiders(n, retain = true) {
  const storage = new MockStorage();
  const state = new MockState(storage);
  const room = new TeamRoom(state, {});
  await room.ready;
  let virtualNow = 1796550000000;
  room._nowFn = () => virtualNow;
  const servers = [];
  const clients = [];
  for (let i = 0; i < n; i++) {
    const uid = 'rider-' + String(i).padStart(2, '0');
    const req = new Request('https://worker.test/room/owner1', {
      headers: { Upgrade: 'websocket', 'X-Rider-Uid': uid, 'X-Team-Id': 'owner1' },
    });
    const res = await room.fetch(req);
    if (res.status !== 101) throw new Error('join failed for ' + uid + ': ' + res.status);
    // fetch() created a default-retain pair; replace the server socket with
    // a counting one for the volume runs when retain=false.
    const server = state.sockets[state.sockets.length - 1];
    servers.push(server);
    clients.push(uid);
  }
  // For counting mode, swap each server socket's send to count-only.
  if (!retain) {
    for (const ws of servers) {
      ws.retain = false;
      ws.sent = [];
      ws.sentCount = 0;
    }
  }
  return { room, state, storage, servers, clients, retain, getNow: () => virtualNow, setNow: (v) => { virtualNow = v; } };
}

/**
 * Drive `seconds` of simulated 1 Hz traffic: every rider sends one loc
 * per simulated second. Returns timing + delivery stats.
 */
function driveTraffic(roomCtx, seconds, opts = {}) {
  const { room, servers, clients, getNow, setNow } = roomCtx;
  const handlerTimes = [];
  let sent = 0;
  let accepted = 0;
  const t0cpu = process.cpuUsage();
  const t0wall = performance.now();
  for (let s = 0; s < seconds; s++) {
    const now = getNow() + 1000;
    setNow(now);
    for (let i = 0; i < servers.length; i++) {
      // Each rider drifts ~10 m/s along a fake street grid.
      const lat = 41.89 + (i * 0.001) + s * 0.00008;
      const lng = 12.5 + (i * 0.0012) + s * 0.00005;
      const msg = locMsg(lat, lng, now, i);
      const t0 = performance.now();
      room.webSocketMessage(servers[i], msg);
      const dt = performance.now() - t0;
      handlerTimes.push(dt);
      sent++;
      // accepted iff the rider's latest ts moved to `now`
      if (room.latest.get(clients[i]) && room.latest.get(clients[i]).ts === now) accepted++;
      if (opts.malformedEvery && (sent % opts.malformedEvery === 0)) {
        room.webSocketMessage(servers[i], '{not json');
        room.webSocketMessage(servers[i], JSON.stringify({ t: 'loc', lat: 999, lng: 0 }));
      }
    }
  }
  const t1wall = performance.now();
  const t1cpu = process.cpuUsage(t0cpu);
  const cpuSec = (t1cpu.user + t1cpu.system) / 1e6;
  handlerTimes.sort((a, b) => a - b);
  // Delivery: every accepted loc is broadcast to the other 29 sockets.
  const expectedReceives = accepted * (servers.length - 1);
  let actualReceives = 0;
  for (const ws of servers) actualReceives += ws.sentCount;
  // sentCount also includes join state/presence messages (retaining mode
  // only — counting mode resets counters after join, so overhead is 0).
  const n = servers.length;
  const joinOverhead = roomCtx.retain ? n + (n * (n - 1)) / 2 : 0;
  actualReceives -= joinOverhead;
  return {
    sent, accepted,
    handlerMs: {
      mean: handlerTimes.reduce((a, b) => a + b, 0) / handlerTimes.length,
      p50: percentile(handlerTimes, 50),
      p95: percentile(handlerTimes, 95),
      max: handlerTimes[handlerTimes.length - 1],
    },
    wallMs: t1wall - t0wall,
    cpuSec,
    expectedReceives,
    actualReceives,
    loss: expectedReceives - actualReceives,
  };
}

/* ================= run ================= */

console.log('--- Rider Team DO load test ---');
console.log('Room: 30 riders, 1 Hz, virtual clock, in-process harness.');
console.log('RATE_LIMIT_MS=' + RATE_LIMIT_MS + ' SNAPSHOT_INTERVAL_MS=' + SNAPSHOT_INTERVAL_MS);

/* --- Phase 1: 60 s slice, retaining sockets (delivery audit) --- */
const slice = await makeRoomWithRiders(30, true);
const r1 = driveTraffic(slice, 60);
console.log('Phase 1 (60 s slice): sent=' + r1.sent + ' accepted=' + r1.accepted +
  ' expectedReceives=' + r1.expectedReceives + ' actualReceives=' + r1.actualReceives +
  ' loss=' + r1.loss);
console.log('Phase 1 handler ms: mean=' + r1.handlerMs.mean.toFixed(4) +
  ' p50=' + r1.handlerMs.p50.toFixed(4) + ' p95=' + r1.handlerMs.p95.toFixed(4) +
  ' max=' + r1.handlerMs.max.toFixed(4) + ' | wall=' + r1.wallMs.toFixed(0) +
  'ms cpu=' + r1.cpuSec.toFixed(3) + 's');
check('phase 1: all 1,800 locs accepted (no rate-limit false drop)', r1.accepted === 1800, r1.accepted);
check('phase 1: zero message loss', r1.loss === 0, 'loss=' + r1.loss);
check('phase 1: storage writes are throttled (<= 60 s slice bound: 3)',
  slice.storage.putCalls <= 3, 'puts=' + slice.storage.putCalls);
check('phase 1: room holds 30 latest locations', slice.room.latest.size === 30, slice.room.latest.size);
check('phase 1: presence = 30 live riders', slice.room.liveUids().length === 30, slice.room.liveUids().length);

/* --- Phase 2: burst — all 30 send at the same virtual ms --- */
{
  const burst = await makeRoomWithRiders(30, true);
  const times = [];
  const now = burst.getNow() + 1000;
  burst.setNow(now);
  for (let i = 0; i < 30; i++) {
    const t0 = performance.now();
    burst.room.webSocketMessage(burst.servers[i], locMsg(41.89 + i * 0.001, 12.5, now, i));
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  const burstMax = times[times.length - 1];
  const burstMean = times.reduce((a, b) => a + b, 0) / times.length;
  console.log('Phase 2 (burst, 30 simultaneous): mean=' + burstMean.toFixed(4) + 'ms max=' + burstMax.toFixed(4) + 'ms');
  check('phase 2: burst accepted for all 30 riders', burst.room.latest.size === 30, burst.room.latest.size);
  check('phase 2: burst max handler < 50 ms', burstMax < 50, burstMax.toFixed(3) + 'ms');
}

/* --- Phase 3: reconnect + partition --- */
{
  const rc = await makeRoomWithRiders(30, true);
  driveTraffic(rc, 10);
  // 5 riders drop (close) and rejoin.
  const dropped = rc.servers.slice(0, 5);
  for (const ws of dropped) {
    rc.room.webSocketClose(ws, 1000, 'test drop', true);
    rc.state.removeSocket(ws);
  }
  check('phase 3: after 5 closes, presence = 25', rc.room.liveUids().length === 25, rc.room.liveUids().length);
  check('phase 3: no ghost locations for dropped riders',
    ![...rc.room.latest.keys()].some((u) => u.startsWith('rider-0') && ['rider-00','rider-01','rider-02','rider-03','rider-04'].includes(u)),
    [...rc.room.latest.keys()].length);
  // Rejoin the 5 (new sockets).
  for (let i = 0; i < 5; i++) {
    const uid = 'rider-0' + i;
    const req = new Request('https://worker.test/room/owner1', {
      headers: { Upgrade: 'websocket', 'X-Rider-Uid': uid, 'X-Team-Id': 'owner1' },
    });
    const res = await rc.room.fetch(req);
    if (res.status !== 101) throw new Error('rejoin failed: ' + res.status);
  }
  check('phase 3: after 5 rejoins, presence = 30', rc.room.liveUids().length === 30, rc.room.liveUids().length);
  // One rider partitioned 30 s (silent), then resumes: others unaffected.
  const before = rc.room.latest.get('rider-29').ts;
  driveTraffic({ ...rc, servers: rc.servers.filter((_, i) => i !== 29), clients: rc.clients.filter((_, i) => i !== 29) }, 30);
  check('phase 3: partitioned rider keeps last loc (no ghost update)',
    rc.room.latest.get('rider-29').ts === before, rc.room.latest.get('rider-29').ts);
  const t0 = performance.now();
  rc.room.webSocketMessage(rc.servers[29], locMsg(41.9, 12.51, rc.getNow(), 29));
  const resumeMs = performance.now() - t0;
  check('phase 3: partitioned rider resumes on first re-sent loc',
    rc.room.latest.get('rider-29').ts === rc.getNow(), rc.room.latest.get('rider-29').ts);
  console.log('Phase 3: resume handler ' + resumeMs.toFixed(3) + 'ms; rejoins OK; no ghosts.');
  // Malformed burst: room must keep running.
  for (let i = 0; i < 100; i++) rc.room.webSocketMessage(rc.servers[10], i % 2 ? '{bad json' : JSON.stringify({ t: 'loc', lat: 'x', lng: 0 }));
  const stillAlive = rc.room.latest.size === 30;
  check('phase 3: 100 malformed messages do not crash the room', stillAlive, rc.room.latest.size);
}

/* --- Phase 4: 8-hour-equivalent volume, counting sockets --- */
const big = await makeRoomWithRiders(30, false);
const memBefore = process.memoryUsage().heapUsed;
const r4 = driveTraffic(big, 8 * 3600, { malformedEvery: 10000 });
const memAfter = process.memoryUsage().heapUsed;
console.log('Phase 4 (8 h equiv, 864,000 msgs): sent=' + r4.sent + ' accepted=' + r4.accepted +
  ' loss=' + r4.loss + ' storagePuts=' + big.storage.putCalls);
console.log('Phase 4 handler ms: mean=' + r4.handlerMs.mean.toFixed(4) +
  ' p50=' + r4.handlerMs.p50.toFixed(4) + ' p95=' + r4.handlerMs.p95.toFixed(4) +
  ' max=' + r4.handlerMs.max.toFixed(4) + ' | wall=' + (r4.wallMs / 1000).toFixed(1) +
  's cpu=' + r4.cpuSec.toFixed(2) + 's heapDelta=' + ((memAfter - memBefore) / 1048576).toFixed(1) + 'MB');
check('phase 4: all 864,000 locs accepted', r4.accepted === 864000, r4.accepted);
check('phase 4: zero message loss', r4.loss === 0, 'loss=' + r4.loss);
check('phase 4: storage writes throttled (<= 961 for 8 h: 960 snapshots + 1)',
  big.storage.putCalls <= 961, 'puts=' + big.storage.putCalls);
check('phase 4: no unbounded memory growth (heap delta < 100 MB)',
  (memAfter - memBefore) < 100 * 1048576, ((memAfter - memBefore) / 1048576).toFixed(1) + 'MB');

/* --- Phase 5: 300 s stability slice (T drift check) --- */
const stab = await makeRoomWithRiders(30, false);
const r5 = driveTraffic(stab, 300);
console.log('Phase 5 (300 s stability): handler mean=' + r5.handlerMs.mean.toFixed(4) +
  'ms p95=' + r5.handlerMs.p95.toFixed(4) + 'ms max=' + r5.handlerMs.max.toFixed(4) + 'ms loss=' + r5.loss);
check('phase 5: zero loss over 300 s', r5.loss === 0, 'loss=' + r5.loss);

/* ================= cost model from MEASURED T ================= */
const Tmean = r4.handlerMs.mean / 1000; // seconds
const Tp95 = r4.handlerMs.p95 / 1000;
const GB = 0.125; // 128 MB per active DO
function costReport(T, label) {
  const day8hReq = 864000 / 20;
  const day8hDur = 864000 * T * GB;
  const day24hReq = 2592000 / 20;
  const mon24hReq = day24hReq * 30;
  const mon24hDur = 2592000 * 30 * T * GB;
  const billReq24 = Math.max(0, mon24hReq - 1000000);
  const billReq24Rounded = Math.ceil(billReq24 / 1000000) * 1000000;
  const billDur24 = Math.max(0, mon24hDur - 400000);
  const billDur24Rounded = Math.ceil(billDur24 / 1000000) * 1000000;
  const total24 = 5 + (billReq24Rounded / 1000000) * 0.15 + (billDur24Rounded / 1000000) * 12.50;
  return { label, T, day8hReq, day8hDur, day24hReq, mon24hReq, mon24hDur, billReq24Rounded, billDur24Rounded, total24 };
}
const costMean = costReport(Tmean, 'mean T');
const costP95 = costReport(Tp95, 'p95 T');
function fmtCost(c) {
  return [
    '--- Cost from MEASURED ' + c.label + ' (T=' + (c.T * 1000).toFixed(3) + ' ms/msg) ---',
    'Free, 30 riders, 8 h/day: requests ' + c.day8hReq.toLocaleString() + '/day vs 100,000 free -> ' + (c.day8hReq <= 100000 ? 'UNDER' : 'OVER') +
      '; duration ' + c.day8hDur.toFixed(0) + ' GB-s/day vs 13,000 free -> ' + (c.day8hDur <= 13000 ? 'UNDER' : 'OVER'),
    'Paid, 30 riders, 24 h/day: requests ' + c.mon24hReq.toLocaleString() + '/month, billable ' + c.billReq24Rounded.toLocaleString() +
      ' x $0.15/M = $' + ((c.billReq24Rounded / 1000000) * 0.15).toFixed(2) +
      '; duration ' + c.mon24hDur.toFixed(0) + ' GB-s/month, billable ' + c.billDur24Rounded.toLocaleString() +
      ' x $12.50/M = $' + ((c.billDur24Rounded / 1000000) * 12.50).toFixed(2),
    'Paid total (incl. $5 minimum): $' + c.total24.toFixed(2) + '/month',
    'Free 8 h/day verdict: ' + (c.day8hReq <= 100000 && c.day8hDur <= 13000 ? 'COVERED by Free ($0)' : 'NOT covered by Free'),
  ].join('\n');
}
console.log('\n' + fmtCost(costMean));
console.log('\n' + fmtCost(costP95));
// Multi-room (each room: 30 riders, same T): duration scales per active DO.
console.log('\n--- Multi-room (Paid, 24 h/day, mean T) ---');
console.log('Requests/duration scale per room, but the 1M-request and 400,000 GB-s');
console.log('inclusions apply ONCE per account, not per room.');
for (const rooms of [2, 5, 10]) {
  const reqMonth = costMean.mon24hReq * rooms;
  const billReq = Math.max(0, reqMonth - 1000000);
  const billReqRounded = Math.ceil(billReq / 1000000) * 1000000;
  const dur = costMean.mon24hDur * rooms;
  const billDur = Math.max(0, dur - 400000);
  const billDurRounded = Math.ceil(billDur / 1000000) * 1000000;
  const total = 5 + (billReqRounded / 1000000) * 0.15 + (billDurRounded / 1000000) * 12.50;
  console.log(rooms + ' rooms: requests ' + reqMonth.toLocaleString() + '/month, billable ' + billReqRounded.toLocaleString() +
    ' -> $' + ((billReqRounded / 1000000) * 0.15).toFixed(2) + '; duration ' + dur.toFixed(0) +
    ' GB-s/month -> $' + ((billDurRounded / 1000000) * 12.50).toFixed(2) + '; TOTAL $' + total.toFixed(2) + '/month');
}
console.log('\n--- Multi-room on Free (8 h/day) ---');
console.log('Requests scale per room against the single 100,000/day free limit; duration is negligible.');
for (const rooms of [2, 3, 5, 10]) {
  const reqDay = 43200 * rooms;
  console.log(rooms + ' rooms: ' + reqDay.toLocaleString() + ' billable requests/day vs 100,000 -> ' + (reqDay <= 100000 ? 'UNDER (Free covers it)' : 'OVER (needs Paid)'));
}
console.log('\n--- Reconnection overhead (requests) ---');
console.log('2 reconnects/rider/day x 30 riders = 60 requests/day (negligible vs 43,200 billable).');
console.log('Bad-network day, 20 reconnects/rider/day x 30 = 600 requests/day (negligible).');
console.log('Each reconnect also re-sends the join state snapshot (outgoing, free).');

console.log('\n' + failures + ' failed, ' + (failures === 0 ? 'LOAD TEST PASSED' : 'LOAD TEST FAILED'));
process.exit(failures === 0 ? 0 : 1);
