/**
 * Signup-approval test for the Firebase API layer (public/firebase-api.js).
 *
 * Runs in plain Node with an in-memory mock of the store interface
 * (MockAuth + MockDB) — the same approach as scripts/test-firebase.mjs.
 * No Firebase project, no credentials, no network needed.
 *
 * Flow: admin (Miraj @miraj28, fixed ADMIN_UID) is seeded grandfathered
 * (no `approved` field) -> a password signup creates approved:false +
 * a pending signupRequests doc + an admin notification -> the entry
 * gate (getApprovalStatus) blocks while pending -> a non-admin cannot
 * list or approve -> the admin approves -> entry unblocks -> a second
 * signup is rejected -> it stays blocked and sees the rejection -> a
 * Google signup also starts pending -> a third signup cancels ->
 * its Auth account + all its docs are gone -> an approved user cannot
 * cancel -> legacy users (no approved field) can enter.
 *
 * The DOM waiting screen itself (app.js) cannot run in Node; what is
 * tested here is the API surface the gate and the admin UI use.
 *
 * Usage: node scripts/test-signup-approval.mjs
 */
import { createRiderApi, ADMIN_UID } from '../public/firebase-api.js';

/* ================= mock Auth (same style as test-firebase.mjs) ================= */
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
  // Test helper: register an Auth account with a CHOSEN uid (the real
  // admin uid is fixed, not generated) and sign in as them.
  addAccount(email, password, uid) {
    this.accounts.set(email, { uid, password });
    this.current = uid;
    this.emit();
    return { uid };
  }
  // Test helper: sign in as a Google user (Auth account exists, but no
  // Rider Team profile yet) with a display name, like the native plugin.
  signInGoogleAs(uid, displayName, email) {
    this.current = uid;
    this.info.set(uid, { displayName: displayName || null, email: email || null });
    this.emit();
  }
}

/* ================= mock Firestore (same style as test-firebase.mjs) ================= */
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

/* ---- 0. Seed the admin (Miraj @miraj28) grandfathered: NO approved field ---- */
auth.addAccount('miraj28@riderteam.app', 'adminpass', ADMIN_UID);
await db.set('usernames', 'miraj28', { uid: ADMIN_UID, username: 'miraj28', name: 'Miraj Uddin', createdAt: Date.now() });
await db.set('users', ADMIN_UID, { username: 'miraj28', name: 'Miraj Uddin', createdAt: Date.now(), teams: [ADMIN_UID], outgoing: [] });
await db.set('teams', ADMIN_UID, { ownerUid: ADMIN_UID, ownerUsername: 'miraj28', name: 'Miraj Uddin এর টিম', members: [ADMIN_UID], requests: [], createdAt: Date.now() });
await db.set('notifications', ADMIN_UID, { items: [] });

const adminStatus = await api.getApprovalStatus();
check('grandfathered admin (no approved field) can enter', adminStatus.ok === true && adminStatus.approved === true && adminStatus.hasProfile === true, JSON.stringify(adminStatus));

/* ---- 1. Password signup creates pending + admin notification ---- */
const s = await api.signup({ name: 'Sakib Hasan', username: 'sakib', password: 'sakib123' });
check('password signup succeeds', s.ok === true && s.user.username === 'sakib', JSON.stringify(s));
const uidSakib = auth.currentUid();
const userSakib = await db.get('users', uidSakib);
check('new user doc has approved: false', !!userSakib && userSakib.approved === false, JSON.stringify(userSakib));
const reqSakib = await db.get('signupRequests', uidSakib);
check('pending signupRequests doc created', !!reqSakib && reqSakib.status === 'pending'
  && reqSakib.username === 'sakib' && reqSakib.displayName === 'Sakib Hasan' && reqSakib.uid === uidSakib,
  JSON.stringify(reqSakib));
const notifsAdmin = await db.get('notifications', ADMIN_UID);
check('admin got a signup_request notification',
  !!notifsAdmin && notifsAdmin.items.some((n) => n.type === 'signup_request' && n.from === 'sakib'),
  JSON.stringify(notifsAdmin && notifsAdmin.items));
check('new user doc stores no password', !!userSakib && !('password' in userSakib) && !JSON.stringify(userSakib).includes('sakib123'), JSON.stringify(userSakib));
check('signup request stores no password', !!reqSakib && !JSON.stringify(reqSakib).includes('sakib123'), JSON.stringify(reqSakib));

/* ---- 2. Entry blocked while pending ---- */
const gatePending = await api.getApprovalStatus();
check('entry blocked while pending (approved false, status pending)',
  gatePending.approved === false && gatePending.signupStatus === 'pending' && gatePending.username === 'sakib',
  JSON.stringify(gatePending));

/* ---- 3. Non-admin cannot list or approve ---- */
let listErr = null;
try { await api.listPendingSignups(); } catch (e) { listErr = e; }
check('non-admin listPendingSignups is 403', !!listErr && listErr.status === 403, listErr && listErr.message);
let approveErr = null;
try { await api.approveSignup(uidSakib); } catch (e) { approveErr = e; }
check('non-admin approveSignup is 403', !!approveErr && approveErr.status === 403, approveErr && approveErr.message);
const reqStillPending = await db.get('signupRequests', uidSakib);
check('request still pending after non-admin approve attempt', !!reqStillPending && reqStillPending.status === 'pending', JSON.stringify(reqStillPending));

/* ---- 4. Admin lists + approves ---- */
await asUser(ADMIN_UID, async () => {
  const list = await api.listPendingSignups();
  check('admin lists 1 pending signup', list.ok === true && list.requests.length === 1 && list.requests[0].username === 'sakib', JSON.stringify(list));
  const approve = await api.approveSignup(uidSakib);
  check('admin approves sakib', approve.ok === true && approve.approved === true, JSON.stringify(approve));
});
const userSakib2 = await db.get('users', uidSakib);
check('approved user doc has approved: true', !!userSakib2 && userSakib2.approved === true, JSON.stringify(userSakib2));
const reqSakib2 = await db.get('signupRequests', uidSakib);
check('request status is approved after approval', !!reqSakib2 && reqSakib2.status === 'approved' && !!reqSakib2.decidedAt, JSON.stringify(reqSakib2));
const notifsSakib = await db.get('notifications', uidSakib);
check('requester got a signup_approved notification',
  !!notifsSakib && notifsSakib.items.some((n) => n.type === 'signup_approved'),
  JSON.stringify(notifsSakib && notifsSakib.items));
await asUser(uidSakib, async () => {
  const gate = await api.getApprovalStatus();
  check('approve unblocks entry', gate.approved === true, JSON.stringify(gate));
  let againErr = null;
  await asUser(ADMIN_UID, async () => {
    try { await api.approveSignup(uidSakib); } catch (e) { againErr = e; }
  });
  check('approving an already-decided request is 404', !!againErr && againErr.status === 404, againErr && againErr.message);
});

/* ---- 5. Reject keeps the account blocked ---- */
const r = await api.signup({ name: 'Rahim Uddin', username: 'rahim', password: 'rahim123' });
check('second signup (rahim) succeeds', r.ok === true, JSON.stringify(r));
const uidRahim = auth.currentUid();
await asUser(ADMIN_UID, async () => {
  const reject = await api.rejectSignup(uidRahim);
  check('admin rejects rahim', reject.ok === true && reject.approved === false, JSON.stringify(reject));
});
const reqRahim = await db.get('signupRequests', uidRahim);
check('request status is rejected after rejection', !!reqRahim && reqRahim.status === 'rejected' && !!reqRahim.decidedAt, JSON.stringify(reqRahim));
const userRahim = await db.get('users', uidRahim);
check('rejected user doc still has approved: false', !!userRahim && userRahim.approved === false, JSON.stringify(userRahim));
const notifsRahim = await db.get('notifications', uidRahim);
check('requester got a signup_rejected notification',
  !!notifsRahim && notifsRahim.items.some((n) => n.type === 'signup_rejected'),
  JSON.stringify(notifsRahim && notifsRahim.items));
await asUser(uidRahim, async () => {
  const gate = await api.getApprovalStatus();
  check('reject keeps entry blocked, status shows rejected',
    gate.approved === false && gate.signupStatus === 'rejected', JSON.stringify(gate));
  let rejectAgainErr = null;
  await asUser(ADMIN_UID, async () => {
    try { await api.rejectSignup(uidRahim); } catch (e) { rejectAgainErr = e; }
  });
  check('rejecting an already-decided request is 404', !!rejectAgainErr && rejectAgainErr.status === 404, rejectAgainErr && rejectAgainErr.message);
});

/* ---- 6. Google signup path also starts pending ---- */
auth.signInGoogleAs('google_uid_9', 'Karim Uddin', 'karim@gmail.com');
const g = await api.completeGoogleProfile({ name: 'Karim Uddin', username: 'karim28' });
check('Google username setup creates the profile', g.ok === true && g.user.username === 'karim28', JSON.stringify(g));
const uidKarim = auth.currentUid();
const userKarim = await db.get('users', uidKarim);
check('Google user doc has approved: false', !!userKarim && userKarim.approved === false, JSON.stringify(userKarim));
const reqKarim = await db.get('signupRequests', uidKarim);
check('Google signup creates a pending request', !!reqKarim && reqKarim.status === 'pending' && reqKarim.username === 'karim28', JSON.stringify(reqKarim));
const notifsAdmin2 = await db.get('notifications', ADMIN_UID);
check('admin got a signup_request notification for the Google user',
  !!notifsAdmin2 && notifsAdmin2.items.some((n) => n.type === 'signup_request' && n.from === 'karim28'),
  JSON.stringify(notifsAdmin2 && notifsAdmin2.items));
const gateKarim = await api.getApprovalStatus();
check('Google user entry blocked while pending', gateKarim.approved === false && gateKarim.signupStatus === 'pending', JSON.stringify(gateKarim));

/* ---- 7. Cancel a pending signup deletes the account + docs ---- */
const n = await api.signup({ name: 'Nasir Uddin', username: 'nasir', password: 'nasir123' });
check('third signup (nasir) succeeds', n.ok === true, JSON.stringify(n));
const uidNasir = auth.currentUid();
const cancel = await api.cancelSignupRequest();
check('pending user cancels their signup', cancel.ok === true && cancel.accountDeleted === true, JSON.stringify(cancel));
check('Auth account deleted after cancel', !auth.accounts.has('nasir@riderteam.app'), [...auth.accounts.keys()].join(','));
check('signed out after cancel', auth.currentUid() === null, String(auth.currentUid()));
check('user doc deleted after cancel', (await db.get('users', uidNasir)) === null);
check('username claim deleted after cancel', (await db.get('usernames', 'nasir')) === null);
check('team doc deleted after cancel', (await db.get('teams', uidNasir)) === null);
check('notifications doc deleted after cancel', (await db.get('notifications', uidNasir)) === null);
check('signup request deleted after cancel', (await db.get('signupRequests', uidNasir)) === null);
// The freed username can be taken again.
const n2 = await api.signup({ name: 'Nasir Uddin', username: 'nasir', password: 'nasir123' });
check('cancelled username can be registered again', n2.ok === true, JSON.stringify(n2));
const uidNasir2 = auth.currentUid();
check('re-registered user starts pending again', (await db.get('users', uidNasir2)).approved === false);

/* ---- 8. An approved user cannot cancel ---- */
await asUser(uidSakib, async () => {
  let cancelErr = null;
  try { await api.cancelSignupRequest(); } catch (e) { cancelErr = e; }
  check('approved user cannot cancel (400)', !!cancelErr && cancelErr.status === 400, cancelErr && cancelErr.message);
});
check('approved user docs untouched after failed cancel',
  (await db.get('users', uidSakib)) !== null && (await db.get('usernames', 'sakib')) !== null);

/* ---- 9. Legacy users (no approved field, no request) can enter ---- */
// Raj @raj28, created before this feature: profile docs, no approved
// field, no signupRequests doc — exactly like the seeded admin.
auth.addAccount('raj28@riderteam.app', 'rajpass', 'uid_legacy_raj');
await db.set('usernames', 'raj28', { uid: 'uid_legacy_raj', username: 'raj28', name: 'Raj', createdAt: Date.now() });
await db.set('users', 'uid_legacy_raj', { username: 'raj28', name: 'Raj', createdAt: Date.now(), teams: ['uid_legacy_raj'], outgoing: [] });
await db.set('teams', 'uid_legacy_raj', { ownerUid: 'uid_legacy_raj', ownerUsername: 'raj28', name: 'Raj এর টিম', members: ['uid_legacy_raj'], requests: [], createdAt: Date.now() });
await db.set('notifications', 'uid_legacy_raj', { items: [] });
const gateRaj = await api.getApprovalStatus();
check('legacy user without approved field can enter', gateRaj.approved === true && gateRaj.hasProfile === true, JSON.stringify(gateRaj));

/* ---- 10. Admin pending list only shows still-pending requests ---- */
await asUser(ADMIN_UID, async () => {
  const list = await api.listPendingSignups();
  const names = list.requests.map((x) => x.username).sort();
  check('pending list holds only karim28 + nasir (decided ones gone)',
    list.requests.length === 2 && names[0] === 'karim28' && names[1] === 'nasir',
    JSON.stringify(list.requests));
  let missingErr = null;
  try { await api.approveSignup('uid_does_not_exist'); } catch (e) { missingErr = e; }
  check('approving a non-existent request is 404', !!missingErr && missingErr.status === 404, missingErr && missingErr.message);
});

/* ---- 11. Duplicate username still rejected (409) after the change ---- */
let dupErr = null;
try { await api.signup({ name: 'Copy', username: 'sakib', password: 'other123' }); } catch (e) { dupErr = e; }
check('duplicate username rejected (409)', !!dupErr && dupErr.status === 409, dupErr && dupErr.message);

console.log(results.join('\n'));
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
