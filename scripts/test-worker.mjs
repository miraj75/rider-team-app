/**
 * End-to-end test for the Cloudflare Worker (_worker.js) — runs in plain
 * Node with a mock KV namespace and a mock ASSETS binding. No credentials,
 * no network, no Cloudflare account needed.
 *
 * Flow mirrors scripts/test-api.mjs from the Vercel version:
 * signup A (miraj) + B (sakib) → duplicate rejected → wrong password
 * rejected → B requests join by username "miraj" → A sees pending →
 * B NOT visible before approval → A approves → B is a member →
 * B (delivery on) posts locations → A sees B live with km →
 * history returns km + route points → A removes B → B no longer visible.
 *
 * Usage: npm test   (or: node scripts/test-worker.mjs)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import worker from '../_worker.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = 'https://rider-team-app.pages.dev';

/* ---- mock KV (in-memory Map, same API shape as Workers KV) ---- */
class MockKV {
  constructor() { this.map = new Map(); }
  async get(key, type) {
    const v = this.map.get(key);
    if (v === undefined) return null;
    return type === 'json' ? JSON.parse(v) : v;
  }
  async put(key, value) { this.map.set(key, value); }
  async delete(key) { this.map.delete(key); }
  async list({ prefix } = {}) {
    const keys = [...this.map.keys()].filter((k) => !prefix || k.startsWith(prefix));
    return { keys: keys.map((name) => ({ name })), list_complete: true };
  }
}

/* ---- mock ASSETS: serve files from the project root ---- */
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };
const ASSETS = {
  async fetch(request) {
    const p = decodeURIComponent(new URL(request.url).pathname);
    const file = path.join(ROOT, p === '/' ? 'index.html' : p);
    if (!file.startsWith(ROOT)) return new Response('Forbidden', { status: 403 });
    try {
      const data = await fs.promises.readFile(file);
      return new Response(data, { headers: { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' } });
    } catch (e) {
      return new Response('Not found', { status: 404 });
    }
  },
};

const env = { RIDER_TEAM_KV: new MockKV(), ASSETS };

let passed = 0, failed = 0;
const results = [];
function check(name, cond, extra) {
  if (cond) { passed++; results.push(`PASS  ${name}`); }
  else { failed++; results.push(`FAIL  ${name}${extra ? ' — ' + extra : ''}`); }
}

async function call(pathName, body, token) {
  const res = await worker.fetch(new Request(BASE + pathName, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
    },
    body: JSON.stringify(body || {}),
  }), env);
  const data = await res.json().catch(() => ({}));
  return { status: res.status, ...data };
}

async function get(pathName, token) {
  const res = await worker.fetch(new Request(BASE + pathName, {
    headers: token ? { Authorization: 'Bearer ' + token } : {},
  }), env);
  return res;
}

/* ---- static frontend ---- */
const home = await get('/');
check('GET / serves the frontend (200, Rider Team)', home.status === 200 && (await home.text()).includes('Rider Team'));
const appJs = await get('/app.js');
check('GET /app.js serves the app script', appJs.status === 200 && (await appJs.text()).includes('getliveteam'));
const noAuth = await call('/api/team', { action: 'getteamstate' });
check('unauthenticated API call rejected (401)', noAuth.ok === false && noAuth.status === 401);

/* ---- 1. Signup A (miraj) ---- */
const a = await call('/api/signup', { name: 'Miraj Uddin', username: 'miraj', password: 'miraj123' });
check('signup A (miraj) succeeds', a.ok === true && !!a.token && a.user.username === 'miraj', JSON.stringify(a));
const tokenA = a.token;

/* ---- 2. Signup B (sakib) ---- */
const b = await call('/api/signup', { name: 'Sakib Hasan', username: 'sakib', password: 'sakib123' });
check('signup B (sakib) succeeds', b.ok === true && !!b.token, JSON.stringify(b));
const tokenB = b.token;

/* ---- 3. Duplicate username rejected ---- */
const dup = await call('/api/signup', { name: 'Copy', username: 'miraj', password: 'other123' });
check('duplicate username rejected (409)', dup.ok === false && dup.status === 409, JSON.stringify(dup));

/* ---- 4. Wrong password rejected ---- */
const wrong = await call('/api/login', { username: 'miraj', password: 'wrongpass' });
check('wrong password rejected (401)', wrong.ok === false && wrong.status === 401, JSON.stringify(wrong));

/* ---- 5. Login + session ---- */
const login = await call('/api/login', { username: 'miraj', password: 'miraj123' });
check('login with correct password succeeds', login.ok === true && !!login.token, JSON.stringify(login));
const sess = await call('/api/session', {}, login.token);
check('getsession returns my user + team', sess.ok === true && sess.user.username === 'miraj' && sess.team?.owner === 'miraj', JSON.stringify(sess));

/* ---- 6. B requests join by username ---- */
const joinReq = await call('/api/join', { action: 'requestjoinbyusername', username: 'miraj' }, tokenB);
check('B requests join by username "miraj"', joinReq.ok === true, JSON.stringify(joinReq));

/* ---- 7. A sees 1 pending request ---- */
const teamA = await call('/api/team', { action: 'getteamstate' }, tokenA);
check('A sees 1 pending join request', teamA.ok === true && teamA.pendingCount === 1, JSON.stringify(teamA));

/* ---- 8. B NOT visible before approval ---- */
const liveBefore = await call('/api/location', { action: 'getliveteam' }, tokenA);
check('B not visible to A before approval', liveBefore.ok === true && !liveBefore.riders.some((r) => r.username === 'sakib'), JSON.stringify(liveBefore));

/* ---- 9. A approves ---- */
const approve = await call('/api/join', { action: 'respondtorequest', from: 'sakib', decision: 'approve' }, tokenA);
check('A approves B', approve.ok === true && approve.approved === true, JSON.stringify(approve));
const teamA2 = await call('/api/team', { action: 'getteamstate' }, tokenA);
check('B is now a member of A team', teamA2.ownTeam.members.some((m) => m.username === 'sakib'), JSON.stringify(teamA2));

/* ---- 10. B posts locations (delivery on) ---- */
const ROME = { lat: 41.9028, lng: 12.4964 };
let lastKm = 0;
for (let i = 0; i < 5; i++) {
  const r = await call('/api/location', {
    action: 'updatelocation',
    lat: ROME.lat + i * 0.001, lng: ROME.lng + i * 0.001,
    deliveryOn: true, alertRadius: 500,
  }, tokenB);
  if (i === 4) lastKm = r.todayKm;
  check(`B location post ${i + 1} accepted`, r.ok === true && r.appended === true, JSON.stringify(r));
}
check('B todayKm is about 0.55 km after 4 diagonal ~0.139 km hops', lastKm > 0.5 && lastKm < 0.6, 'todayKm=' + lastKm);

/* ---- 11. A sees B live ---- */
const live = await call('/api/location', { action: 'getliveteam' }, tokenA);
const sakibLive = live.riders.find((r) => r.username === 'sakib');
check('A sees B live', !!sakibLive, JSON.stringify(live));
check('live todayKm matches', !!sakibLive && Math.abs(sakibLive.todayKm - lastKm) < 0.01, JSON.stringify(sakibLive));

/* ---- 12. History ---- */
const hist = await call('/api/history', {}, tokenB);
check('history returns matching km + route points', hist.ok === true && hist.pointCount >= 5 && Math.abs(hist.totalKm - lastKm) < 0.02, JSON.stringify(hist));

/* ---- 13. Proximity alert: A posts a location right next to B ---- */
const near = await call('/api/location', {
  action: 'updatelocation',
  lat: ROME.lat + 4 * 0.001, lng: ROME.lng + 4 * 0.001,
  deliveryOn: true, alertRadius: 500,
}, tokenA);
check('A posts next to B, nearby alert fires', near.ok === true && near.nearby.some((n) => n.username === 'sakib'), JSON.stringify(near));
const notifsB = await call('/api/notifications', { action: 'getnotifications' }, tokenB);
check('B got a nearby notification', notifsB.ok === true && notifsB.items.some((n) => n.type === 'nearby'), JSON.stringify(notifsB));

/* ---- 14. A removes B ---- */
const remove = await call('/api/team', { action: 'removemember', member: 'sakib' }, tokenA);
check('A removes B', remove.ok === true && !remove.team.members.some((m) => m.username === 'sakib'), JSON.stringify(remove));
const liveAfter = await call('/api/location', { action: 'getliveteam' }, tokenA);
check('B no longer visible after removal', !liveAfter.riders.some((r) => r.username === 'sakib'));

/* ---- 15. Logout invalidates session ---- */
const out = await call('/api/logout', {}, tokenB);
check('logout succeeds', out.ok === true, JSON.stringify(out));
const sessAfter = await call('/api/session', {}, tokenB);
check('session dead after logout (401)', sessAfter.ok === false && sessAfter.status === 401, JSON.stringify(sessAfter));

/* ---- 16. Stored user has no plaintext password ---- */
const stored = await env.RIDER_TEAM_KV.get('user:miraj', 'json');
check('stored user has PBKDF2 hash, no plaintext password',
  !!stored && stored.passwordHash.startsWith('pbkdf2:') && !JSON.stringify(stored).includes('miraj123'));

console.log(results.join('\n'));
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
