/**
 * Miniflare real-socket smoke test (test-only).
 *
 * Starts `wrangler dev --local` with wrangler.test.toml (the TEST entry
 * that bypasses Firebase auth), opens real WebSocket connections from
 * Node, and measures real local socket round-trip + broadcast delivery.
 *
 * This validates the real upgrade path + real DO storage + real sockets.
 * It does NOT measure edge latency (localhost only) and does NOT test
 * auth (the production entry src/index.js is covered by unit tests).
 *
 * Usage: node scripts/test-miniflare-smoke.mjs
 * Requires: wrangler installed in workers/ (npm install).
 * Exit code 0 = smoke passed; non-zero = failed.
 */
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';

const PORT = 8787;
const BASE = 'ws://127.0.0.1:' + PORT;

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function waitForServer(proc, timeoutMs = 30000) {
  const start = Date.now();
  for (;;) {
    try {
      const res = await fetch('http://127.0.0.1:' + PORT + '/room/nope');
      // Any HTTP response (even 400/404) means the server is up.
      if (res) return true;
    } catch { /* not up yet */ }
    if (Date.now() - start > timeoutMs) return false;
    if (proc.exitCode !== null) return false;
    await sleep(500);
  }
}

function connect(uid) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(BASE + '/room/owner1?uid=' + uid);
    const received = [];
    ws.onmessage = (ev) => {
      try { received.push(JSON.parse(ev.data)); } catch { /* ignore */ }
    };
    ws.onopen = () => resolve({ ws, received });
    ws.onerror = (e) => reject(new Error('ws error for ' + uid + ': ' + (e.message || 'unknown')));
    setTimeout(() => reject(new Error('connect timeout for ' + uid)), 10000);
  });
}

let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log('ok - ' + name);
  else { failures++; console.log('FAIL - ' + name + (extra !== undefined ? ' :: ' + extra : '')); }
}

console.log('--- Miniflare real-socket smoke test ---');
const proc = spawn('npx', ['wrangler', 'dev', '--local', '--port', String(PORT), '-c', 'wrangler.test.toml'],
  { cwd: new URL('../workers/', import.meta.url).pathname, stdio: ['ignore', 'pipe', 'pipe'] });
let serverLog = '';
proc.stdout.on('data', (d) => { serverLog += d.toString(); });
proc.stderr.on('data', (d) => { serverLog += d.toString(); });

try {
  const up = await waitForServer(proc);
  check('miniflare dev server starts locally', up, serverLog.slice(-500));
  if (!up) throw new Error('server did not start');

  const a = await connect('rider-a');
  const b = await connect('rider-b');
  // A and B each send one loc first: the `state` snapshot lists live
  // riders WITH a recorded location (presence alone is a `join` message,
  // not a state entry) — so C's snapshot can only list them after locs.
  a.ws.send(JSON.stringify({ t: 'loc', lat: 41.89, lng: 12.5, spd: 8, hdg: 90, acc: 10, ts: Date.now() }));
  b.ws.send(JSON.stringify({ t: 'loc', lat: 41.9, lng: 12.51, spd: 5, hdg: 180, acc: 9, ts: Date.now() }));
  await sleep(500);
  const c = await connect('rider-c');
  await sleep(500);

  // Join snapshots: b and c should have seen a's join; c's state should list a+b.
  const cState = c.received.find((m) => m.t === 'state');
  check('joiner receives state snapshot', !!cState, JSON.stringify(c.received));
  check('state snapshot lists the two earlier riders',
    !!cState && cState.riders.length === 2, cState ? cState.riders.length : 'no state');

  // A sends a loc; B and C must receive it; A must not receive its own.
  const t0 = performance.now();
  a.ws.send(JSON.stringify({ t: 'loc', lat: 41.89, lng: 12.5, spd: 8, hdg: 90, acc: 10, ts: Date.now() }));
  await sleep(500);
  const rtt = performance.now() - t0;
  const bLoc = b.received.find((m) => m.t === 'loc' && m.uid === 'rider-a');
  const cLoc = c.received.find((m) => m.t === 'loc' && m.uid === 'rider-a');
  const aEcho = a.received.find((m) => m.t === 'loc' && m.uid === 'rider-a');
  check('broadcast reaches rider B over a real socket', !!bLoc);
  check('broadcast reaches rider C over a real socket', !!cLoc);
  check('sender does not receive its own broadcast', !aEcho);
  check('broadcast loc carries the sent coordinates',
    !!bLoc && bLoc.lat === 41.89 && bLoc.lng === 12.5, JSON.stringify(bLoc));
  console.log('Local socket round-trip (send -> received, incl. 500 ms wait): ' + rtt.toFixed(0) + ' ms (upper bound; real delivery was within the wait)');

  // 1 Hz x 10 s from A: B must receive all 10. Sleep 700 ms first so the
  // first loop loc is safely past the DO's 500 ms rate-limit floor measured
  // from the single-send loc above (a 500 ms sleep can land a hair under).
  await sleep(700);
  const bBefore = b.received.filter((m) => m.t === 'loc' && m.uid === 'rider-a').length;
  for (let i = 0; i < 10; i++) {
    a.ws.send(JSON.stringify({ t: 'loc', lat: 41.89 + i * 0.0001, lng: 12.5, spd: 8, hdg: 90, acc: 10, ts: Date.now() }));
    await sleep(1000);
  }
  await sleep(1000);
  const bAfter = b.received.filter((m) => m.t === 'loc' && m.uid === 'rider-a').length;
  check('10 x 1 Hz locs all delivered to B', bAfter - bBefore === 10, 'got ' + (bAfter - bBefore));

  // Leave: closing A must broadcast a leave to B.
  a.ws.close();
  await sleep(500);
  const leave = b.received.find((m) => m.t === 'leave' && m.uid === 'rider-a');
  check('leave broadcast reaches B on close', !!leave);

  for (const { ws } of [b, c]) { try { ws.close(); } catch { /* ignore */ } }
} catch (e) {
  failures++;
  console.log('FAIL - smoke test error :: ' + (e && e.message));
  console.log('server log tail:\n' + serverLog.slice(-2000));
} finally {
  proc.kill('SIGTERM');
  await sleep(1000);
  try { proc.kill('SIGKILL'); } catch { /* ignore */ }
}

console.log('\n' + failures + ' failed, ' + (failures === 0 ? 'MINIFLARE SMOKE PASSED' : 'MINIFLARE SMOKE FAILED'));
process.exit(failures === 0 ? 0 : 1);
