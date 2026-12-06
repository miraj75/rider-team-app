/**
 * Rider Team live GPS — Firestore reads from the Worker.
 *
 * Two jobs, both over plain fetch (no Admin SDK, no service-account
 * library in the Worker):
 *
 * 1. Mint a Google OAuth2 access token from the service-account JSON
 *    stored as a Worker SECRET (CF_SERVICE_ACCOUNT_JSON). The Worker
 *    builds an RS256 JWT with WebCrypto, POSTs it to
 *    https://oauth2.googleapis.com/token (grant type jwt-bearer) and
 *    caches the access token in memory until shortly before expiry.
 *    The secret is NEVER in the repo — see workers/README.md for how
 *    to create the service account and set the secret.
 *
 * 2. Membership check via the Firestore REST API (read-only):
 *    users/{uid} gives the rider's username; teams/{teamId} gives the
 *    `members` array. Membership is by UID — the app stores member
 *    UIDs in teams/{ownerUid}.members (see public/firebase-api.js
 *    createProfileDocs and firestore.rules), NOT usernames, even
 *    though the team document is keyed by the owner UID.
 *
 * Live GPS samples are NEVER written to Firestore from here.
 */

import { base64urlEncode } from './firebase-auth.js';

export const FIREBASE_PROJECT_ID = 'rider-team-app';
export const FIRESTORE_SCOPE = 'https://www.googleapis.com/auth/datastore';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const FIRESTORE_BASE =
  'https://firestore.googleapis.com/v1/projects/' + FIREBASE_PROJECT_ID
  + '/databases/(default)/documents';

// In-memory access-token cache: { token, expiresAtMs }.
let tokenCache = null;

function pemToBytes(pem) {
  const b64 = String(pem)
    .replace(/-----BEGIN [^-]+-----/g, '')
    .replace(/-----END [^-]+-----/g, '')
    .replace(/\s+/g, '');
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/**
 * Parse the CF_SERVICE_ACCOUNT_JSON secret (the whole JSON file
 * contents, as one string). Returns { clientEmail, privateKey, privateKeyId }.
 * @throws Error when the secret is missing or malformed.
 */
export function parseServiceAccount(env) {
  const raw = env && env.CF_SERVICE_ACCOUNT_JSON;
  if (!raw) throw new Error('CF_SERVICE_ACCOUNT_JSON secret is not set');
  let json;
  try {
    json = JSON.parse(raw);
  } catch (e) {
    throw new Error('CF_SERVICE_ACCOUNT_JSON is not valid JSON');
  }
  if (!json.client_email || !json.private_key) {
    throw new Error('CF_SERVICE_ACCOUNT_JSON is missing client_email/private_key');
  }
  return {
    clientEmail: json.client_email,
    privateKey: json.private_key,
    privateKeyId: json.private_key_id || undefined,
  };
}

/**
 * Sign an RS256 JWT (header.payload.signature) with a PEM PKCS#8 key.
 * Exported for tests.
 */
export async function signRs256Jwt(header, payload, privateKeyPem) {
  const headerB64 = base64urlEncode(new TextEncoder().encode(JSON.stringify(header)));
  const payloadB64 = base64urlEncode(new TextEncoder().encode(JSON.stringify(payload)));
  const data = new TextEncoder().encode(headerB64 + '.' + payloadB64);
  const key = await crypto.subtle.importKey(
    'pkcs8', pemToBytes(privateKeyPem),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false, ['sign'],
  );
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, data);
  return headerB64 + '.' + payloadB64 + '.' + base64urlEncode(new Uint8Array(sig));
}

/**
 * Mint (or reuse a cached) Google OAuth2 access token for the
 * Firestore Datastore scope.
 * @param {object} env - Worker env (must carry CF_SERVICE_ACCOUNT_JSON).
 * @param {object} [opts]
 * @param {function} [opts.fetchFn=globalThis.fetch] - injected in tests.
 * @param {number} [opts.nowMs=Date.now()] - injected in tests.
 * @param {object} [opts.cache] - injectable cache holder { token, expiresAtMs } (tests).
 * @returns {Promise<string>} the access token.
 */
export async function mintAccessToken(env, opts = {}) {
  const fetchFn = opts.fetchFn || globalThis.fetch;
  const nowMs = typeof opts.nowMs === 'number' ? opts.nowMs : Date.now();
  const cache = opts.cache !== undefined ? opts.cache : null;
  const store = cache || { get: () => tokenCache, set: (v) => { tokenCache = v; } };
  const cached = typeof store.get === 'function' ? store.get() : store.current;
  if (cached && cached.token && cached.expiresAtMs > nowMs + 60 * 1000) {
    return cached.token;
  }

  const sa = parseServiceAccount(env);
  const nowSec = Math.floor(nowMs / 1000);
  const assertion = await signRs256Jwt(
    { alg: 'RS256', typ: 'JWT', kid: sa.privateKeyId },
    {
      iss: sa.clientEmail,
      scope: FIRESTORE_SCOPE,
      aud: GOOGLE_TOKEN_URL,
      iat: nowSec,
      exp: nowSec + 3600,
    },
    sa.privateKey,
  );

  const body = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion,
  });
  const res = await fetchFn(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  if (!res || !res.ok) {
    throw new Error('Failed to mint Google access token (HTTP ' + (res ? res.status : 'no response') + ')');
  }
  const data = await res.json();
  if (!data || !data.access_token) throw new Error('Token endpoint returned no access_token');
  const expiresInMs = (typeof data.expires_in === 'number' ? data.expires_in : 3600) * 1000;
  const entry = { token: data.access_token, expiresAtMs: nowMs + expiresInMs };
  if (typeof store.set === 'function') store.set(entry);
  else store.current = entry;
  return entry.token;
}

/* ---------------- Firestore REST reads ---------------- */

/** GET one Firestore document. Returns the raw REST doc or null on 404. */
export async function firestoreGetDoc(collection, docId, accessToken, fetchFn) {
  const url = FIRESTORE_BASE + '/' + encodeURIComponent(collection)
    + '/' + encodeURIComponent(docId);
  const res = await (fetchFn || globalThis.fetch)(url, {
    headers: {
      Authorization: 'Bearer ' + accessToken,
      Accept: 'application/json',
    },
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error('Firestore read failed: ' + collection + '/' + docId + ' (HTTP ' + res.status + ')');
  }
  return res.json();
}

/** Read a string field out of a Firestore REST document. */
export function firestoreStringField(doc, name) {
  const v = doc && doc.fields && doc.fields[name];
  return v && typeof v.stringValue === 'string' ? v.stringValue : null;
}

/** Read a string-array field out of a Firestore REST document. */
export function firestoreStringArrayField(doc, name) {
  const v = doc && doc.fields && doc.fields[name];
  const arr = v && v.arrayValue && Array.isArray(v.arrayValue.values)
    ? v.arrayValue.values : [];
  return arr.map((x) => x.stringValue).filter((s) => typeof s === 'string');
}

/**
 * Membership check: is `uid` a member of team `teamId`?
 * teamId is the team owner's UID (teams/{ownerUid}).
 *
 * @param {string} uid - verified Firebase Auth uid from the ID token.
 * @param {string} teamId - team (owner) uid from the URL.
 * @param {object} [opts]
 * @param {function} [opts.fetchFn] - injected in tests.
 * @param {function} [opts.getAccessToken] - async () => token; injected in tests.
 *   Defaults to mintAccessToken(env) — pass `env` too in that case.
 * @param {object} [opts.env] - Worker env (for the default token minter).
 * @param {string} [opts.projectId] - unused today (single project); kept for tests.
 * @returns {Promise<{allowed:boolean, code:number, reason:string, username:string|null}>}
 *   code is 200 (member), 403 (not a member / no profile) or 404 (team does not exist).
 */
export async function checkMembership(uid, teamId, opts = {}) {
  const fetchFn = opts.fetchFn || globalThis.fetch;
  const getAccessToken = opts.getAccessToken
    || (() => mintAccessToken(opts.env || {}, { fetchFn }));
  let accessToken;
  try {
    accessToken = await getAccessToken();
  } catch (e) {
    const err = new Error('Membership check unavailable: ' + e.message);
    err.code = 503;
    throw err;
  }

  const userDoc = await firestoreGetDoc('users', uid, accessToken, fetchFn);
  if (!userDoc) {
    return { allowed: false, code: 403, reason: 'no-profile', username: null };
  }
  const username = firestoreStringField(userDoc, 'username');

  const teamDoc = await firestoreGetDoc('teams', teamId, accessToken, fetchFn);
  if (!teamDoc) {
    return { allowed: false, code: 404, reason: 'team-not-found', username };
  }
  const members = firestoreStringArrayField(teamDoc, 'members');
  if (!members.includes(uid)) {
    return { allowed: false, code: 403, reason: 'not-a-member', username };
  }
  return { allowed: true, code: 200, reason: 'member', username };
}
