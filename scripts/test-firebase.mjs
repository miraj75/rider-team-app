/**
 * End-to-end test for the Firebase API layer (public/firebase-api.js).
 *
 * Runs in plain Node with an in-memory mock of the store interface
 * (MockAuth + MockDB) — the same approach as the Cloudflare MockKV test.
 * No Firebase project, no credentials, no network needed.
 *
 * Flow mirrors scripts/test-worker.mjs from the Cloudflare version:
 * signup A (miraj) + B (sakib) → duplicate rejected → wrong password
 * rejected → login + session → B requests join by username "miraj" →
 * A sees pending → B NOT visible before approval → A approves →
 * B is a member → B (delivery on) posts locations → A sees B live with
 * km → history returns km + route points → A posts next to B (nearby
 * alert fires both ways + notification) → A removes B → B no longer
 * visible → logout kills the session → stored user has no password.
 *
 * Extra Firebase-specific checks: username claim doc exists, Auth account
 * exists with a synthetic email, team docs are keyed by owner uid,
 * location/track docs carry sharedWith, history of a non-teammate is 403.
 *
 * Usage: node scripts/test-firebase.mjs
 */
import { createRiderApi, todayStr } from '../public/firebase-api.js';

/* ================= mock Auth ================= */
class MockAuth {
  constructor() {
    this.accounts = new Map(); // email -> { uid, password }
    this.current = null;
    this.listeners = new Set();
    this.nextUid = 1;
  }
  async createAccount(email, password) {
    if (this.accounts.has(email)) {
      const e = new Error('email already in use');
      e.code = 'auth/email-already-in-use';
      throw e;
    }
    const uid = 'uid_' + (this.nextUid++);
    this.accounts.set(email, { uid, password });
    this.current = uid;
    this.emit();
    return { uid };
  }
  async signIn(email, password) {
    const acc = this.accounts.get(email);
    if (!acc) {
      const e = new Error('user not found');
      e.code = 'auth/user-not-found';
      throw e;
    }
    if (acc.password !== password) {
      const e = new Error('wrong password');
      e.code = 'auth/wrong-password';
      throw e;
    }
    this.current = acc.uid;
    this.emit();
    return { uid: acc.uid };
  }
  async signOut() {
    this.current = null;
    this.emit();
  }
  async deleteAccount() {
    for (const [email, acc] of this.accounts) {
      if (acc.uid === this.current) this.accounts.delete(email);
    }
    this.current = null;
    this.emit();
  }
  currentUid() { return this.current; }
  onAuthChange(cb) {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }
  emit() { for (const cb of this.listeners) cb(this.current); }
  // Test helper: switch the "signed-in" user without a password round-trip.
  signInAs(uid) { this.current = uid; this.emit(); }
}

/* ================= mock Firestore ================= */
class MockDB {
  constructor() { this.cols = new Map(); }
  _col(name) {
    if (!this.cols.has(name)) this.cols.set(name, new Map());
    return this.cols.get(name);
  }
  async get(coll, id) {
    const d = this._col(coll).get(id);
    return d === undefined ? null : JSON.parse(JSON.stringify({ id, ...d }));
  }
  async set(coll, id, data, opts) {
    const col = this._col(coll);
    if (opts && opts.merge && col.has(id)) {
      col.set(id, { ...col.get(id), ...JSON.parse(JSON.stringify(data)) });
    } else {
      col.set(id, JSON.parse(JSON.stringify(data)));
    }
  }
  async update(coll, id, partial) {
    const col = this._col(coll);
    if (!col.has(id)) throw new Error('not-found: ' + coll + '/' + id);
    col.set(id, { ...col.get(id), ...JSON.parse(JSON.stringify(partial)) });
  }
  async union(coll, id, field, value) {
    const col = this._col(coll);
    if (!col.has(id)) throw new Error('not-found: ' + coll + '/' + id);
    const d = col.get(id);
    const arr = Array.isArray(d[field]) ? [...d[field]] : [];
    arr.push(JSON.parse(JSON.stringify(value)));
    col.set(id, { ...d, [field]: arr });
  }
  async delete(coll, id) { this._col(coll).delete(id); }
  async add(coll, data) {
    const id = 'doc_' + Math.random().toString(36).slice(2, 10);
    await this.set(coll, id, data);
    return { id };
  }
  async query(coll, filters) {
    const out = [];
    for (const [id, d] of this._col(coll)) {
      let ok = true;
      for (const f of filters || []) {
        if (f.op === '==') { if (d[f.field] !== f.value) ok = false; }
        else if (f.op === 'array-contains') {
          if (!Array.isArray(d[f.field]) || !d[f.field].includes(f.value)) ok = false;
        } else throw new Error('unsupported op ' + f.op);
      }
      if (ok) out.push(JSON.parse(JSON.stringify({ id, ...d })));
    }
    return out;
  }
  async transaction(fn) {
    // Sequential mock: run directly (tests are single-threaded).
    const tx = {
      get: (coll, id) => this.get(coll, id),
      set: (coll, id, data) => this.set(coll, id, data),
      update: (coll, id, partial) => this.update(coll, id, partial),
    };
    return fn(tx);
  }
}

const auth = new MockAuth();
const db = new MockDB();
const store = { auth, db };

let passed = 0, failed = 0;
const results = [];
function check(name, cond, extra) {
  if (cond) { passed++; results.push(`PASS  ${name}`); }
  else { failed++; results.push(`FAIL  ${name}${extra ? ' — ' + extra : ''}`); }
}

// The API is per-signed-in-user (Auth state lives in the mock), so tests
// build one api object and switch users with auth.signInAs(uid) — exactly
// how the browser behaves with one signed-in user per device.
const api = createRiderApi(store);
async function asUser(uid, fn) {
  auth.signInAs(uid);
  return fn();
}

const ROME = { lat: 41.9028, lng: 12.4964 };
let uidA, uidB;

/* ---- 1. Signup A (miraj) ---- */
const a = await api.signup({ name: 'Miraj Uddin', username: 'miraj', password: 'miraj123' });
check('signup A (miraj) succeeds', a.ok === true && a.user.username === 'miraj', JSON.stringify(a));
uidA = auth.currentUid();
check('Auth account created for A (synthetic email)', auth.accounts.has('miraj@riderteam.app'), [...auth.accounts.keys()].join(','));
const claimA = await db.get('usernames', 'miraj');
check('username claim doc exists for miraj', !!claimA && claimA.uid === uidA, JSON.stringify(claimA));
const teamA0 = await db.get('teams', uidA);
check('own team created for A', !!teamA0 && teamA0.members.includes(uidA), JSON.stringify(teamA0));

/* ---- 2. Signup B (sakib) ---- */
const b = await api.signup({ name: 'Sakib Hasan', username: 'sakib', password: 'sakib123' });
check('signup B (sakib) succeeds', b.ok === true && b.user.username === 'sakib', JSON.stringify(b));
uidB = auth.currentUid();

/* ---- 3. Duplicate username rejected ---- */
let dupErr = null;
try { await api.signup({ name: 'Copy', username: 'miraj', password: 'other123' }); } catch (e) { dupErr = e; }
check('duplicate username rejected (409)', !!dupErr && dupErr.status === 409, dupErr && dupErr.message);

/* ---- 4. Wrong password rejected ---- */
let wrongErr = null;
try { await api.login({ username: 'miraj', password: 'wrongpass' }); } catch (e) { wrongErr = e; }
check('wrong password rejected (401)', !!wrongErr && wrongErr.status === 401, wrongErr && wrongErr.message);

/* ---- 5. Login + session ---- */
const login = await api.login({ username: 'miraj', password: 'miraj123' });
check('login with correct password succeeds', login.ok === true && login.user.username === 'miraj', JSON.stringify(login));
const sess = await api.session();
check('session returns my user + team', sess.ok === true && sess.user.username === 'miraj' && sess.team?.owner === 'miraj', JSON.stringify(sess));

/* ---- 6. B requests join by username ---- */
await asUser(uidB, async () => {
  const joinReq = await api.requestJoinByUsername('miraj');
  check('B requests join by username "miraj"', joinReq.ok === true, JSON.stringify(joinReq));
});

/* ---- 7. A sees 1 pending request ---- */
await asUser(uidA, async () => {
  const teamA = await api.getTeamState();
  check('A sees 1 pending join request', teamA.ok === true && teamA.pendingCount === 1, JSON.stringify(teamA));
  const liveBefore = await api.getLiveTeam();
  check('B not visible to A before approval', liveBefore.ok === true && !liveBefore.riders.some((r) => r.username === 'sakib'), JSON.stringify(liveBefore));
  const approve = await api.respondToRequest('sakib', true);
  check('A approves B', approve.ok === true && approve.approved === true, JSON.stringify(approve));
  const teamA2 = await api.getTeamState();
  check('B is now a member of A team', teamA2.ownTeam.members.some((m) => m.username === 'sakib'), JSON.stringify(teamA2));
});

/* ---- 8. B posts locations (delivery on) ---- */
let lastKm = 0;
await asUser(uidB, async () => {
  for (let i = 0; i < 5; i++) {
    const r = await api.updateLocation({
      lat: ROME.lat + i * 0.001, lng: ROME.lng + i * 0.001,
      deliveryOn: true, alertRadius: 500,
    });
    if (i === 4) lastKm = r.todayKm;
    check(`B location post ${i + 1} accepted`, r.ok === true && r.appended === true, JSON.stringify(r));
  }
});
check('B todayKm is about 0.55 km after 4 diagonal ~0.139 km hops', lastKm > 0.5 && lastKm < 0.6, 'todayKm=' + lastKm);
const locB = await db.get('locations', uidB);
check('location doc carries sharedWith incl. A', !!locB && locB.sharedWith.includes(uidA), JSON.stringify(locB && locB.sharedWith));

/* ---- 9. A sees B live ---- */
await asUser(uidA, async () => {
  const live = await api.getLiveTeam();
  const sakibLive = live.riders.find((r) => r.username === 'sakib');
  check('A sees B live', !!sakibLive, JSON.stringify(live));
  check('live todayKm matches', !!sakibLive && Math.abs(sakibLive.todayKm - lastKm) < 0.01, JSON.stringify(sakibLive));

  /* ---- 10. History ---- */
  const hist = await api.getHistory(todayStr(), 'sakib');
  check('history returns matching km + route points', hist.ok === true && hist.pointCount >= 5 && Math.abs(hist.totalKm - lastKm) < 0.02, JSON.stringify(hist));

  /* ---- 11. Proximity alert: A posts next to B ---- */
  const near = await api.updateLocation({
    lat: ROME.lat + 4 * 0.001, lng: ROME.lng + 4 * 0.001,
    deliveryOn: true, alertRadius: 500,
  });
  check('A posts next to B, nearby alert fires', near.ok === true && near.nearby.some((n) => n.username === 'sakib'), JSON.stringify(near));
});
const notifsB = await db.get('notifications', uidB);
check('B got a nearby notification', !!notifsB && notifsB.items.some((n) => n.type === 'nearby'), JSON.stringify(notifsB && notifsB.items));

/* ---- 12. History of a non-teammate is forbidden ---- */
const c = await api.signup({ name: 'Third Rider', username: 'third', password: 'third123' });
const uidC = auth.currentUid();
check('signup C (third) succeeds', c.ok === true, JSON.stringify(c));
let histErr = null;
try { await api.getHistory(todayStr(), 'sakib'); } catch (e) { histErr = e; }
check('non-teammate history is 403', !!histErr && histErr.status === 403, histErr && histErr.message);

/* ---- 13. A removes B ---- */
await asUser(uidA, async () => {
  const remove = await api.removeMember('sakib');
  check('A removes B', remove.ok === true && !remove.team.members.some((m) => m.username === 'sakib'), JSON.stringify(remove));
  const liveAfter = await api.getLiveTeam();
  check('B no longer visible after removal', !liveAfter.riders.some((r) => r.username === 'sakib'));
});

/* ---- 14. Logout kills the session ---- */
await asUser(uidB, async () => {
  const out = await api.logout();
  check('logout succeeds', out.ok === true, JSON.stringify(out));
});
let sessErr = null;
try { await api.session(); } catch (e) { sessErr = e; }
check('session dead after logout (401)', !!sessErr && sessErr.status === 401, sessErr && sessErr.message);

/* ---- 15. No password stored in Firestore ---- */
const storedA = await db.get('users', uidA);
check('stored user doc has no password field', !!storedA && !('password' in storedA) && !('passwordHash' in storedA) && !JSON.stringify(storedA).includes('miraj123'), JSON.stringify(storedA));
check('Auth stores only the account (password held by Auth, not in Firestore)', auth.accounts.get('miraj@riderteam.app').password === 'miraj123');

console.log(results.join('\n'));
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
