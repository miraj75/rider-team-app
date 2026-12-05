/**
 * Emulator test for the Firebase Rider Team app.
 *
 * Runs the REAL Firebase Auth + Firestore SDKs against the local Firebase
 * Emulator Suite (Auth 9099 + Firestore 8080, with firestore.rules loaded).
 * No project, no credentials, no network to Google needed — but Java is
 * required (Firestore emulator), and firebase-tools must be installed.
 *
 * Usage (from the project root):
 *   firebase emulators:exec --only auth,firestore --project rider-team-app \
 *     "node scripts/test-emulator.mjs"
 *
 * Flow mirrors scripts/test-firebase.mjs (mock test), plus rules checks:
 * a teammate CAN read another teammate's location doc directly, while a
 * non-teammate gets permission-denied, and an unauthenticated read fails.
 */
import { initializeApp } from 'firebase/app';
import {
  getAuth, createUserWithEmailAndPassword, signInWithEmailAndPassword,
  signOut, onAuthStateChanged, deleteUser, connectAuthEmulator,
} from 'firebase/auth';
import {
  getFirestore, initializeFirestore, doc, getDoc, setDoc, updateDoc, deleteDoc, addDoc,
  collection, query, where, getDocs, runTransaction, connectFirestoreEmulator,
} from 'firebase/firestore';
import { createRiderApi, todayStr } from '../public/firebase-api.js';

const app = initializeApp({ projectId: 'rider-team-app', apiKey: 'fake-api-key' });
const auth = getAuth(app);
// Long-polling transport: the VM's proxy breaks the Firestore gRPC stream
// (RST_STREAM); long polling works through it. Production browsers are
// unaffected — this setting is only used in the emulator test.
const db = initializeFirestore(app, { experimentalForceLongPolling: true });
connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
connectFirestoreEmulator(db, 'localhost', 8080);

/* ---- Node adapter: same store interface as public/firebase-adapter.js ---- */
function ref(coll, id) { return doc(db, coll, id); }
function shape(snap) { return snap.exists() ? { id: snap.id, ...snap.data() } : null; }

const store = {
  auth: {
    async createAccount(email, password) {
      const cred = await createUserWithEmailAndPassword(auth, email, password);
      return { uid: cred.user.uid };
    },
    async signIn(email, password) {
      const cred = await signInWithEmailAndPassword(auth, email, password);
      return { uid: cred.user.uid };
    },
    async signOut() { await signOut(auth); },
    async deleteAccount() { if (auth.currentUser) await deleteUser(auth.currentUser); },
    currentUid() { return auth.currentUser ? auth.currentUser.uid : null; },
    onAuthChange(cb) { return onAuthStateChanged(auth, (u) => cb(u ? u.uid : null)); },
  },
  db: {
    async get(coll, id) { return shape(await getDoc(ref(coll, id))); },
    async set(coll, id, data, opts) { await setDoc(ref(coll, id), data, opts || {}); },
    async update(coll, id, partial) { await updateDoc(ref(coll, id), partial); },
    async delete(coll, id) { await deleteDoc(ref(coll, id)); },
    async add(coll, data) { const r = await addDoc(collection(db, coll), data); return { id: r.id }; },
    async query(coll, filters) {
      const snap = await getDocs(query(collection(db, coll),
        ...(filters || []).map((f) => where(f.field, f.op, f.value))));
      return snap.docs.map(shape);
    },
    async transaction(fn) {
      return runTransaction(db, async (tx) => {
        const t = {
          async get(coll, id) { return shape(await tx.get(ref(coll, id))); },
          async set(coll, id, data) { tx.set(ref(coll, id), data); },
          async update(coll, id, partial) { tx.update(ref(coll, id), partial); },
        };
        return fn(t);
      });
    },
  },
};

let passed = 0, failed = 0;
const results = [];
function check(name, cond, extra) {
  if (cond) { passed++; results.push(`PASS  ${name}`); }
  else { failed++; results.push(`FAIL  ${name}${extra ? ' — ' + extra : ''}`); }
}

const api = createRiderApi(store);
const ROME = { lat: 41.9028, lng: 12.4964 };

const a = await api.signup({ name: 'Miraj Uddin', username: 'miraj', password: 'miraj123' });
check('emulator: signup A (miraj)', a.ok === true, JSON.stringify(a));
const uidA = store.auth.currentUid();

const b = await api.signup({ name: 'Sakib Hasan', username: 'sakib', password: 'sakib123' });
check('emulator: signup B (sakib)', b.ok === true, JSON.stringify(b));
const uidB = store.auth.currentUid();

let dupErr = null;
try { await api.signup({ name: 'Copy', username: 'miraj', password: 'other123' }); } catch (e) { dupErr = e; }
check('emulator: duplicate username rejected (409)', !!dupErr && dupErr.status === 409, dupErr && dupErr.message);

let wrongErr = null;
try { await api.login({ username: 'miraj', password: 'wrongpass' }); } catch (e) { wrongErr = e; }
check('emulator: wrong password rejected (401)', !!wrongErr && wrongErr.status === 401, wrongErr && wrongErr.message);

const login = await api.login({ username: 'miraj', password: 'miraj123' });
check('emulator: login succeeds', login.ok === true, JSON.stringify(login));

// B requests join; A approves.
await signInWithEmailAndPassword(auth, 'sakib@riderteam.app', 'sakib123');
const joinReq = await api.requestJoinByUsername('miraj');
check('emulator: B requests join', joinReq.ok === true, JSON.stringify(joinReq));
await signInWithEmailAndPassword(auth, 'miraj@riderteam.app', 'miraj123');
const teamA = await api.getTeamState();
check('emulator: A sees 1 pending request', teamA.pendingCount === 1, JSON.stringify(teamA));
const approve = await api.respondToRequest('sakib', true);
check('emulator: A approves B', approve.ok === true && approve.approved === true, JSON.stringify(approve));

// B posts locations.
await signInWithEmailAndPassword(auth, 'sakib@riderteam.app', 'sakib123');
let lastKm = 0;
for (let i = 0; i < 5; i++) {
  const r = await api.updateLocation({
    lat: ROME.lat + i * 0.001, lng: ROME.lng + i * 0.001, deliveryOn: true, alertRadius: 500,
  });
  if (i === 4) lastKm = r.todayKm;
}
check('emulator: B todayKm ~0.55 km', lastKm > 0.5 && lastKm < 0.6, 'todayKm=' + lastKm);

// A sees B live + history.
await signInWithEmailAndPassword(auth, 'miraj@riderteam.app', 'miraj123');
const live = await api.getLiveTeam();
const sakibLive = live.riders.find((r) => r.username === 'sakib');
check('emulator: A sees B live with matching km', !!sakibLive && Math.abs(sakibLive.todayKm - lastKm) < 0.01, JSON.stringify(sakibLive));
const hist = await api.getHistory(todayStr(), 'sakib');
check('emulator: history matches', hist.ok === true && hist.pointCount >= 5 && Math.abs(hist.totalKm - lastKm) < 0.02, JSON.stringify(hist));

// ---- Firestore rules, checked with raw SDK reads ----
// Teammate A CAN read B's location doc directly.
const locAsTeammate = await getDoc(doc(db, 'locations', uidB));
check('rules: teammate can read location doc', locAsTeammate.exists(), 'exists=' + locAsTeammate.exists());

// A non-teammate C CANNOT read B's location doc.
await api.signup({ name: 'Third Rider', username: 'third', password: 'third123' });
let deniedErr = null;
try { await getDoc(doc(db, 'locations', uidB)); } catch (e) { deniedErr = e; }
check('rules: non-teammate location read denied', !!deniedErr && deniedErr.code === 'permission-denied', deniedErr && (deniedErr.code + ': ' + deniedErr.message));

// Non-teammate C cannot read B's track doc either.
let trackDenied = null;
try { await getDoc(doc(db, 'tracks', uidB + '_' + todayStr())); } catch (e) { trackDenied = e; }
check('rules: non-teammate track read denied', !!trackDenied && trackDenied.code === 'permission-denied', trackDenied && trackDenied.code);

// Unauthenticated read denied.
await signOut(auth);
let unauthErr = null;
try { await getDoc(doc(db, 'locations', uidB)); } catch (e) { unauthErr = e; }
check('rules: unauthenticated read denied', !!unauthErr && unauthErr.code === 'permission-denied', unauthErr && unauthErr.code);

// A removes B; B invisible again.
await signInWithEmailAndPassword(auth, 'miraj@riderteam.app', 'miraj123');
const remove = await api.removeMember('sakib');
check('emulator: A removes B', remove.ok === true, JSON.stringify(remove));
const liveAfter = await api.getLiveTeam();
check('emulator: B invisible after removal', !liveAfter.riders.some((r) => r.username === 'sakib'));

// Logout kills session.
await signInWithEmailAndPassword(auth, 'sakib@riderteam.app', 'sakib123');
await api.logout();
let sessErr = null;
try { await api.session(); } catch (e) { sessErr = e; }
check('emulator: session dead after logout (401)', !!sessErr && sessErr.status === 401, sessErr && sessErr.message);

console.log(results.join('\n'));
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
