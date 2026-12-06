/**
 * Rider Team — Firebase adapter (browser only).
 *
 * Implements the store interface that `firebase-api.js` needs, using the
 * real Firebase Auth + Firestore Web SDKs loaded from Google's CDN.
 * No build step, no bundler, no secrets: the config in firebase-config.js
 * holds public client identifiers only.
 */
import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js';
import {
  getAuth, createUserWithEmailAndPassword, signInWithEmailAndPassword,
  signOut, onAuthStateChanged, deleteUser, setPersistence,
  browserLocalPersistence, GoogleAuthProvider, signInWithCredential,
  signInWithRedirect, getRedirectResult,
} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js';
import {
  getFirestore, doc, getDoc, setDoc, updateDoc, deleteDoc, addDoc,
  collection, query, where, getDocs, runTransaction, arrayUnion, arrayRemove,
} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js';
import { firebaseConfig } from './firebase-config.js';

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);

// Keep the user signed in on this device (same as the old token session).
setPersistence(auth, browserLocalPersistence).catch(() => { /* ignore */ });

function ref(coll, id) {
  return doc(db, coll, id);
}

function shape(snap) {
  if (!snap.exists()) return null;
  return { id: snap.id, ...snap.data() };
}

export function createFirebaseStore() {
  return {
    auth: {
      async createAccount(email, password) {
        const cred = await createUserWithEmailAndPassword(auth, email, password);
        return { uid: cred.user.uid };
      },
      async signIn(email, password) {
        const cred = await signInWithEmailAndPassword(auth, email, password);
        return { uid: cred.user.uid };
      },
      async signOut() {
        await signOut(auth);
      },
      async deleteAccount() {
        if (auth.currentUser) await deleteUser(auth.currentUser);
      },
      currentUid() {
        return auth.currentUser ? auth.currentUser.uid : null;
      },
      currentUserInfo() {
        const u = auth.currentUser;
        return u ? { uid: u.uid, displayName: u.displayName, email: u.email } : null;
      },
      // Google sign-in: the native plugin (Android) hands us the Google
      // ID token; the JS SDK signs in with it. On the web there is no
      // native plugin, so the redirect flow is used instead.
      async signInWithGoogleCredential(idToken) {
        const cred = GoogleAuthProvider.credential(idToken);
        const result = await signInWithCredential(auth, cred);
        return { uid: result.user.uid };
      },
      async signInWithGoogleRedirect() {
        await signInWithRedirect(auth, new GoogleAuthProvider());
      },
      async handleGoogleRedirect() {
        try {
          const result = await getRedirectResult(auth);
          return { uid: result && result.user ? result.user.uid : null };
        } catch (e) { return { uid: null }; }
      },
      // Tokens for the native background service: it talks to Firestore
      // REST directly, so it needs the user's ID token + refresh token.
      // getIdToken() returns the cached token while it is still valid.
      async getTokens() {
        const u = auth.currentUser;
        if (!u) return null;
        return { uid: u.uid, idToken: await u.getIdToken(), refreshToken: u.refreshToken };
      },
      onAuthChange(cb) {
        return onAuthStateChanged(auth, (u) => cb(u ? u.uid : null));
      },
    },
    db: {
      async get(coll, id) {
        return shape(await getDoc(ref(coll, id)));
      },
      async set(coll, id, data, opts) {
        await setDoc(ref(coll, id), data, opts || {});
      },
      async update(coll, id, partial) {
        await updateDoc(ref(coll, id), partial);
      },
      // Append one value to an array field without reading the doc first
      // (needed for cross-user notifications: only the owner may read
      // their notifications doc, but anyone may append to `items`).
      async union(coll, id, field, value) {
        await updateDoc(ref(coll, id), { [field]: arrayUnion(value) });
      },
      // Remove one exact value from an array field without reading the
      // doc first (cancel-join cleanup: the exact notification entry
      // was stored in my outgoing entry when the request was sent).
      async removeFromArray(coll, id, field, value) {
        await updateDoc(ref(coll, id), { [field]: arrayRemove(value) });
      },
      async delete(coll, id) {
        await deleteDoc(ref(coll, id));
      },
      async add(coll, data) {
        const r = await addDoc(collection(db, coll), data);
        return { id: r.id };
      },
      async query(coll, filters) {
        const constraints = (filters || []).map((f) => where(f.field, f.op, f.value));
        const snap = await getDocs(query(collection(db, coll), ...constraints));
        return snap.docs.map(shape);
      },
      async transaction(fn) {
        return runTransaction(db, async (tx) => {
          const t = {
            async get(coll, id) {
              return shape(await tx.get(ref(coll, id)));
            },
            async set(coll, id, data) {
              tx.set(ref(coll, id), data);
            },
            async update(coll, id, partial) {
              tx.update(ref(coll, id), partial);
            },
          };
          return fn(t);
        });
      },
    },
  };
}
