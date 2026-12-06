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
import { createRiderApi, todayStr, compassBn, directionText, formatNearbyAlert, proximityNotifId, createNominatimGeocoder } from '../public/firebase-api.js';

/* ================= mock Auth ================= */
class MockAuth {
  constructor() {
    this.accounts = new Map(); // email -> { uid, password }
    this.current = null;
    this.listeners = new Set();
    this.nextUid = 1;
    this.info = new Map(); // uid -> { displayName, email } (Google users)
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
  currentUserInfo() {
    if (!this.current) return null;
    const i = this.info.get(this.current) || {};
    return { uid: this.current, displayName: i.displayName || null, email: i.email || null };
  }
  onAuthChange(cb) {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }
  emit() { for (const cb of this.listeners) cb(this.current); }
  // Test helper: switch the "signed-in" user without a password round-trip.
  signInAs(uid) { this.current = uid; this.emit(); }
  // Test helper: sign in as a Google user (Auth account exists, but no
  // Rider Team profile yet) with a display name, like the native plugin.
  signInGoogleAs(uid, displayName, email) {
    this.current = uid;
    this.info.set(uid, { displayName: displayName || null, email: email || null });
    this.emit();
  }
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
  async removeFromArray(coll, id, field, value) {
    // Mirror of Firestore arrayRemove: removes the first deep-equal
    // element; a missing doc or a non-matching value is a no-op.
    const col = this._col(coll);
    if (!col.has(id)) return;
    const d = col.get(id);
    const arr = Array.isArray(d[field]) ? [...d[field]] : [];
    const target = JSON.stringify(value);
    const idx = arr.findIndex((v) => JSON.stringify(v) === target);
    if (idx >= 0) arr.splice(idx, 1);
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

/* ---- 7b. Cancel (withdraw) a sent join request ---- */
const k = await api.signup({ name: 'Karim Hossain', username: 'karim', password: 'karim123' });
const uidK = auth.currentUid();
check('signup K (karim) succeeds', k.ok === true, JSON.stringify(k));
await asUser(uidK, async () => {
  const joinReq = await api.requestJoinByUsername('miraj');
  check('K requests join by username "miraj"', joinReq.ok === true, JSON.stringify(joinReq));
  const meK = await db.get('users', uidK);
  const outK = (meK.outgoing || []).find((o) => o.to === 'miraj');
  check('K outgoing entry stores the join notification (for cancel cleanup)',
    !!outK && outK.status === 'pending' && !!outK.notif && outK.notif.type === 'join_request', JSON.stringify(outK));
});
const notifsA0 = await db.get('notifications', uidA);
check('A got a join_request notification from K',
  !!notifsA0 && notifsA0.items.some((n) => n.type === 'join_request' && n.from === 'karim'),
  JSON.stringify(notifsA0 && notifsA0.items));
await asUser(uidA, async () => {
  const teamA = await api.getTeamState();
  check('A sees K pending (pendingCount 1)', teamA.pendingCount === 1, JSON.stringify(teamA));
});
await asUser(uidK, async () => {
  const cancel = await api.cancelJoinRequest('miraj');
  check('K cancels the sent request', cancel.ok === true, JSON.stringify(cancel));
  const meK2 = await db.get('users', uidK);
  check('K outgoing no longer lists miraj pending',
    !(meK2.outgoing || []).some((o) => o.to === 'miraj' && o.status === 'pending'), JSON.stringify(meK2.outgoing));
  let againErr = null;
  try { await api.cancelJoinRequest('miraj'); } catch (e) { againErr = e; }
  check('cancel of a non-existent request is a clear 404', !!againErr && againErr.status === 404, againErr && againErr.message);
});
const teamAAfter = await db.get('teams', uidA);
check('A team no longer has K pending request',
  !(teamAAfter.requests || []).some((r) => r.fromUid === uidK && r.status === 'pending'), JSON.stringify(teamAAfter.requests));
const notifsA1 = await db.get('notifications', uidA);
check('join_request notification from K removed from A',
  !!notifsA1 && !notifsA1.items.some((n) => n.type === 'join_request' && n.from === 'karim'),
  JSON.stringify(notifsA1 && notifsA1.items));
// A different user cannot cancel someone else's request:
const n = await api.signup({ name: 'Nasir Uddin', username: 'nasir', password: 'nasir123' });
const uidN = auth.currentUid();
check('signup N (nasir) succeeds', n.ok === true, JSON.stringify(n));
await asUser(uidN, async () => {
  await api.requestJoinByUsername('miraj');
});
let otherErr = null;
await asUser(uidB, async () => {
  try { await api.cancelJoinRequest('miraj'); } catch (e) { otherErr = e; }
});
check('a different user cannot cancel N request (404, nothing removed)', !!otherErr && otherErr.status === 404, otherErr && otherErr.message);
const teamAAfter2 = await db.get('teams', uidA);
check('N request still pending after B failed cancel',
  (teamAAfter2.requests || []).some((r) => r.fromUid === uidN && r.status === 'pending'), JSON.stringify(teamAAfter2.requests));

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

/* ---- 11b. Enriched proximity alerts: road + direction (pure fns) ---- */
check('compass 0° is উত্তর', compassBn(0) === 'উত্তর', compassBn(0));
check('compass 45° is উত্তর-পূর্ব', compassBn(45) === 'উত্তর-পূর্ব', compassBn(45));
check('compass 90° is পূর্ব', compassBn(90) === 'পূর্ব', compassBn(90));
check('compass 135° is দক্ষিণ-পূর্ব', compassBn(135) === 'দক্ষিণ-পূর্ব', compassBn(135));
check('compass 180° is দক্ষিণ', compassBn(180) === 'দক্ষিণ', compassBn(180));
check('compass 225° is দক্ষিণ-পশ্চিম', compassBn(225) === 'দক্ষিণ-পশ্চিম', compassBn(225));
check('compass 270° is পশ্চিম', compassBn(270) === 'পশ্চিম', compassBn(270));
check('compass 315° is উত্তর-পশ্চিম', compassBn(315) === 'উত্তর-পশ্চিম', compassBn(315));
check('compass 359° wraps to উত্তর', compassBn(359) === 'উত্তর', compassBn(359));
check('compass 22° is উত্তর, 23° is উত্তর-পূর্ব', compassBn(22) === 'উত্তর' && compassBn(23) === 'উত্তর-পূর্ব', compassBn(22) + '/' + compassBn(23));
check('compass of null is null', compassBn(null) === null && compassBn(undefined) === null, String(compassBn(null)));
check('directionText stationary (speed 0)', directionText(0, 90) === 'দাঁড়িয়ে আছে', directionText(0, 90));
check('directionText stationary (no heading)', directionText(5, null) === 'দাঁড়িয়ে আছে', directionText(5, null));
check('directionText moving east', directionText(5, 90) === 'পূর্ব দিকে যাচ্ছে', directionText(5, 90));
check('formatNearbyAlert with road + moving north',
  formatNearbyAlert('Raj', 306, 'Via Casilina', 5, 10) === 'Raj তোমার কাছে আছে (৩০৬ মি) • Via Casilina-তে • উত্তর দিকে যাচ্ছে',
  formatNearbyAlert('Raj', 306, 'Via Casilina', 5, 10));
check('formatNearbyAlert stationary with road',
  formatNearbyAlert('Raj', 306, 'Via Casilina', 0, null) === 'Raj তোমার কাছে আছে (৩০৬ মি) • Via Casilina-তে • দাঁড়িয়ে আছে',
  formatNearbyAlert('Raj', 306, 'Via Casilina', 0, null));
check('formatNearbyAlert without road falls back to name + distance',
  formatNearbyAlert('Raj', 306, null, 5, 180) === 'Raj তোমার কাছে আছে (৩০৬ মি) • দক্ষিণ দিকে যাচ্ছে',
  formatNearbyAlert('Raj', 306, null, 5, 180));
check('proximityNotifId is stable + in range',
  proximityNotifId('uid_1') === proximityNotifId('uid_1')
  && proximityNotifId('uid_1') >= 3000 && proximityNotifId('uid_1') < 103000,
  String(proximityNotifId('uid_1')));
check('proximityNotifId differs per uid', proximityNotifId('uid_1') !== proximityNotifId('uid_2'),
  proximityNotifId('uid_1') + ' vs ' + proximityNotifId('uid_2'));

/* ---- 11c. Nominatim geocoder (stub fetch — no network) ---- */
let geoCalls = 0;
const stubFetch = async () => {
  geoCalls++;
  return { ok: true, json: async () => ({ address: { road: 'Via Casilina', suburb: 'Torpignattara' } }) };
};
const geo = createNominatimGeocoder(stubFetch);
const road1 = await geo(41.88, 12.53);
check('geocoder returns road + suburb', road1 === 'Via Casilina, Torpignattara', road1);
const road2 = await geo(41.8801, 12.5301); // same ~100 m cell -> cached
check('geocoder caches by rounded coords (1 call for 2 lookups)', road2 === road1 && geoCalls === 1, 'calls=' + geoCalls);
const geoFail = createNominatimGeocoder(async () => { throw new Error('network down'); });
check('geocoder failure returns null, never throws', (await geoFail(41.88, 12.53)) === null);
const geoBad = createNominatimGeocoder(async () => ({ ok: false, json: async () => ({}) }));
check('geocoder non-200 returns null', (await geoBad(41.88, 12.53)) === null);

/* ---- 11d. Enriched alert flow (stub geocoder, fresh API instances) ---- */
const apiGeo = createRiderApi(store, { geocode: async () => 'Via Casilina' });
// B posts moving north via the SHARED api (so apiGeo's own cooldown
// stays fresh for A's post below — each API instance cools down
// separately, exactly like the web engine vs the native service).
await asUser(uidB, async () => {
  await api.updateLocation({
    lat: ROME.lat + 4 * 0.001, lng: ROME.lng + 4 * 0.001,
    speed: 5, heading: 10, deliveryOn: true, alertRadius: 500,
  });
});
let nearGeo;
await asUser(uidA, async () => {
  nearGeo = await apiGeo.updateLocation({
    lat: ROME.lat + 4 * 0.001, lng: ROME.lng + 4 * 0.001,
    speed: 3, heading: 90, deliveryOn: true, alertRadius: 500,
  });
});
check('enriched nearby item has road + northbound direction',
  !!nearGeo && nearGeo.nearby.some((n) => n.username === 'sakib'
    && n.text && n.text.includes('Via Casilina') && n.text.includes('উত্তর দিকে যাচ্ছে')),
  JSON.stringify(nearGeo && nearGeo.nearby));
const notifsB2 = await db.get('notifications', uidB);
check("B's enriched notif is about A going east on Via Casilina",
  !!notifsB2 && notifsB2.items.some((n) => n.type === 'nearby'
    && n.text.includes('Via Casilina') && n.text.includes('পূর্ব দিকে যাচ্ছে')),
  JSON.stringify(notifsB2 && notifsB2.items.slice(-2)));
let nearAgain;
await asUser(uidA, async () => {
  nearAgain = await apiGeo.updateLocation({
    lat: ROME.lat + 4 * 0.001, lng: ROME.lng + 4 * 0.001,
    speed: 3, heading: 90, deliveryOn: true, alertRadius: 500,
  });
});
check('cooldown suppresses the repeat alert text (null, no second sound)',
  !!nearAgain && nearAgain.nearby.some((n) => n.username === 'sakib' && n.text === null),
  JSON.stringify(nearAgain && nearAgain.nearby));
const apiBadGeo = createRiderApi(store, { geocode: async () => { throw new Error('geo down'); } });
let nearBad;
await asUser(uidA, async () => {
  nearBad = await apiBadGeo.updateLocation({
    lat: ROME.lat + 4 * 0.001, lng: ROME.lng + 4 * 0.001,
    speed: 3, heading: 90, deliveryOn: true, alertRadius: 500,
  });
});
check('failing geocoder falls back to name + distance, no crash',
  !!nearBad && nearBad.nearby.some((n) => n.username === 'sakib'
    && n.text && n.text.includes('তোমার কাছে আছে') && !n.text.includes('Via Casilina')),
  JSON.stringify(nearBad && nearBad.nearby));
await asUser(uidB, async () => {
  await apiGeo.updateLocation({
    lat: ROME.lat + 4 * 0.001, lng: ROME.lng + 4 * 0.001,
    speed: 0, heading: null, deliveryOn: true, alertRadius: 500,
  });
});
const apiGeo2 = createRiderApi(store, { geocode: async () => 'Via Casilina' });
let nearStill;
await asUser(uidA, async () => {
  nearStill = await apiGeo2.updateLocation({
    lat: ROME.lat + 4 * 0.001, lng: ROME.lng + 4 * 0.001,
    speed: 3, heading: 90, deliveryOn: true, alertRadius: 500,
  });
});
check('stationary teammate shows দাঁড়িয়ে আছে',
  !!nearStill && nearStill.nearby.some((n) => n.username === 'sakib'
    && n.text && n.text.includes('দাঁড়িয়ে আছে')),
  JSON.stringify(nearStill && nearStill.nearby));

/* ---- 11e. Joined-team visibility: B sees A (B joined A's team, doesn't own it) ----
 * The live bug (6 Dec): a member's user doc `teams` array can be
 * missing the owner uid even though the team doc's `members` lists
 * them — so myTeamUids must find joined teams by QUERYING teams
 * where members array-contains my uid, not by trusting `teams`.
 * Simulate that stale state here: strip uidA from B's `teams` array
 * in the db, then every check below can only pass via the query. */
const meB0 = await db.get('users', uidB);
await db.set('users', uidB, { teams: [uidB] }, { merge: true });
check('setup: B teams array stripped to own team only (simulates stale live state)',
  (await db.get('users', uidB)).teams.length === 1 && (await db.get('users', uidB)).teams[0] === uidB,
  JSON.stringify(meB0 && meB0.teams));
await asUser(uidB, async () => {
  const ownersB = await api.getMyTeamOwnerUids();
  check('getMyTeamOwnerUids (B) returns own + joined owner uids via query',
    Array.isArray(ownersB) && ownersB.includes(uidB) && ownersB.includes(uidA) && ownersB.length === 2,
    JSON.stringify(ownersB));
  const liveB = await api.getLiveTeam();
  check('B sees A live via the joined team (query path, teams array stale)',
    liveB.riders.some((r) => r.username === 'miraj'), JSON.stringify(liveB));
  check('B sees himself live too',
    liveB.riders.some((r) => r.username === 'sakib' && r.isMe), JSON.stringify(liveB));
});
// A joined nobody: only his own uid.
await asUser(uidA, async () => {
  const ownersA = await api.getMyTeamOwnerUids();
  check('getMyTeamOwnerUids (A) returns only own uid (joined nobody)',
    Array.isArray(ownersA) && ownersA.length === 1 && ownersA[0] === uidA,
    JSON.stringify(ownersA));
});
const apiGeo3 = createRiderApi(store, { geocode: async () => 'Via Casilina' });
let nearJoined;
await asUser(uidB, async () => {
  nearJoined = await apiGeo3.updateLocation({
    lat: ROME.lat + 4 * 0.001, lng: ROME.lng + 4 * 0.001,
    speed: 3, heading: 90, deliveryOn: true, alertRadius: 500,
  });
});
check('proximity alert fires for a joined-team member (B next to A)',
  !!nearJoined && nearJoined.nearby.some((n) => n.username === 'miraj'
    && n.text && n.text.includes('তোমার কাছে আছে')),
  JSON.stringify(nearJoined && nearJoined.nearby));
const locB2 = await db.get('locations', uidB);
check("B location sharedWith includes A (joined team, query path)",
  !!locB2 && locB2.sharedWith.includes(uidA) && locB2.sharedWith.includes(uidB),
  JSON.stringify(locB2 && locB2.sharedWith));

/* ---- 11f. B leaves A's team: the joined team drops out live ---- */
await asUser(uidB, async () => {
  const leave = await api.leaveTeam('miraj');
  check('B leaves A team', leave.ok === true, JSON.stringify(leave));
  const ownersAfter = await api.getMyTeamOwnerUids();
  check('getMyTeamOwnerUids (B) drops A after leaving',
    Array.isArray(ownersAfter) && ownersAfter.includes(uidB) && !ownersAfter.includes(uidA),
    JSON.stringify(ownersAfter));
  const liveAfterLeave = await api.getLiveTeam();
  check('B no longer sees A live after leaving',
    !liveAfterLeave.riders.some((r) => r.username === 'miraj'), JSON.stringify(liveAfterLeave));
});
// B rejoins so the later removeMember test (§13) still has a member to remove.
await asUser(uidB, async () => {
  const rejoin = await api.requestJoinByUsername('miraj');
  check('B re-requests join after leaving', rejoin.ok === true, JSON.stringify(rejoin));
});
await asUser(uidA, async () => {
  const reapprove = await api.respondToRequest('sakib', true);
  check('A re-approves B after re-join', reapprove.ok === true && reapprove.approved === true, JSON.stringify(reapprove));
  const teamRe = await db.get('teams', uidA);
  check('B is a member of A team again after re-approval',
    (teamRe.members || []).includes(uidB), JSON.stringify(teamRe && teamRe.members));
});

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
  // Direct myTeamUids evidence: A's next location no longer shares with B.
  await api.updateLocation({
    lat: ROME.lat + 4 * 0.001, lng: ROME.lng + 4 * 0.001,
    deliveryOn: true, alertRadius: 500,
  });
});
const locAAfterRemove = await db.get('locations', uidA);
check('A location sharedWith drops B after removal (owner myTeamUids)',
  !!locAAfterRemove && !locAAfterRemove.sharedWith.includes(uidB),
  JSON.stringify(locAAfterRemove && locAAfterRemove.sharedWith));
await asUser(uidB, async () => {
  await api.updateLocation({
    lat: ROME.lat + 5 * 0.001, lng: ROME.lng + 5 * 0.001,
    deliveryOn: true, alertRadius: 500,
  });
});
const locBAfterRemove = await db.get('locations', uidB);
check('removed member no longer shares with the ex-owner team (member myTeamUids)',
  !!locBAfterRemove && !locBAfterRemove.sharedWith.includes(uidA) && locBAfterRemove.sharedWith.includes(uidB),
  JSON.stringify(locBAfterRemove && locBAfterRemove.sharedWith));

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

/* ---- 16. Google sign-in + one-time username ---- */
auth.signInGoogleAs('google_uid_1', 'Rahim Uddin', 'rahim@gmail.com');
const hasBefore = await api.hasProfile();
check('Google user without profile: hasProfile false', hasBefore.hasProfile === false, JSON.stringify(hasBefore));
const prefill = await api.getGooglePrefill();
check('Google prefill carries the display name', prefill.displayName === 'Rahim Uddin', JSON.stringify(prefill));
const chkFree = await api.checkUsername('rahim28');
check('checkUsername: free name is available', chkFree.available === true, JSON.stringify(chkFree));
const chkShort = await api.checkUsername('ab');
check('checkUsername: too short is not available (format)', chkShort.available === false && chkShort.reason === 'format', JSON.stringify(chkShort));
const chkSpace = await api.checkUsername('bad name');
check('checkUsername: space is not available (format)', chkSpace.available === false && chkSpace.reason === 'format', JSON.stringify(chkSpace));
const gProfile = await api.completeGoogleProfile({ name: 'Rahim Uddin', username: 'rahim28' });
check('Google username setup creates the profile', gProfile.ok === true && gProfile.user.username === 'rahim28', JSON.stringify(gProfile));
const hasAfter = await api.hasProfile();
check('Google user with profile: hasProfile true', hasAfter.hasProfile === true, JSON.stringify(hasAfter));
const claimG = await db.get('usernames', 'rahim28');
check('Google username claim doc exists', !!claimG && claimG.uid === 'google_uid_1', JSON.stringify(claimG));
const teamG = await db.get('teams', 'google_uid_1');
check('Google user gets their own team', !!teamG && teamG.members.includes('google_uid_1'), JSON.stringify(teamG));
const chkTaken = await api.checkUsername('rahim28');
check('checkUsername: taken name is not available', chkTaken.available === false && chkTaken.reason === 'taken', JSON.stringify(chkTaken));
let secondErr = null;
try { await api.completeGoogleProfile({ name: 'Rahim Uddin', username: 'rahim29' }); } catch (e) { secondErr = e; }
check('second username setup is rejected (409)', !!secondErr && secondErr.status === 409, secondErr && secondErr.message);
auth.signInGoogleAs('google_uid_2', 'Karim', 'karim@gmail.com');
let badErr = null;
try { await api.completeGoogleProfile({ name: 'Karim', username: 'ab' }); } catch (e) { badErr = e; }
check('Google setup rejects a too-short username (400)', !!badErr && badErr.status === 400, badErr && badErr.message);
let takenErr = null;
try { await api.completeGoogleProfile({ name: 'Karim', username: 'rahim28' }); } catch (e) { takenErr = e; }
check('Google setup rejects a taken username (409)', !!takenErr && takenErr.status === 409, takenErr && takenErr.message);

/* ---- 17. Password login still works after the Google work ---- */
const relogin = await api.login({ username: 'miraj', password: 'miraj123' });
check('password login still works (miraj)', relogin.ok === true && relogin.user.username === 'miraj', JSON.stringify(relogin));

console.log(results.join('\n'));
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
