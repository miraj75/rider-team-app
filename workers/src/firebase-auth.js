/**
 * Rider Team live GPS — Firebase ID-token verification (Workers).
 *
 * Verifies a Firebase Auth ID token WITHOUT a service account: the
 * token is an RS256 JWT signed by Google, so the Worker only needs
 * Google's public JWKS. Runs on plain WebCrypto (SubtleCrypto) +
 * fetch, so it works in a Worker and in Node tests with an injected
 * fetch.
 *
 * Checks: RS256 signature against the JWKS key matching `kid`,
 * iss == https://securetoken.google.com/rider-team-app,
 * aud == rider-team-app, exp in the future, sub present.
 *
 * JWKS keys are cached in memory (module-level Map, 1 h TTL) so a
 * busy room does not fetch them on every connection. Tests pass their
 * own cache (or `cache: null` to disable caching).
 */

export const FIREBASE_PROJECT_ID = 'rider-team-app';
export const FIREBASE_ISSUER = 'https://securetoken.google.com/rider-team-app';
export const GOOGLE_JWKS_URL =
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
export const JWKS_TTL_MS = 60 * 60 * 1000; // 1 h

// Shared in-process JWKS cache: url -> { keys, fetchedAt }.
const jwksCache = new Map();

export function base64urlDecode(str) {
  const s = String(str);
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/')
    + '='.repeat((4 - (s.length % 4)) % 4);
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

export function base64urlEncode(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function decodeJwtPart(part) {
  return JSON.parse(new TextDecoder().decode(base64urlDecode(part)));
}

function tokenError(code, msg) {
  const e = new Error(msg);
  e.code = code;
  return e;
}

async function fetchJwks(jwksUrl, fetchFn, cache, nowMs) {
  if (cache) {
    const hit = cache.get(jwksUrl);
    if (hit && nowMs - hit.fetchedAt < JWKS_TTL_MS) return hit.keys;
  }
  const res = await fetchFn(jwksUrl, {
    headers: { Accept: 'application/json' },
  });
  if (!res || !res.ok) {
    throw tokenError('jwks_fetch_failed', 'Could not fetch Google signing keys');
  }
  const data = await res.json();
  const keys = Array.isArray(data && data.keys) ? data.keys : [];
  if (cache) cache.set(jwksUrl, { keys, fetchedAt: nowMs });
  return keys;
}

/**
 * Verify a Firebase ID token.
 * @param {string} token - the raw JWT from the `?token=` query param.
 * @param {object} [opts]
 * @param {function} [opts.fetchFn=globalThis.fetch] - fetch implementation (injected in tests).
 * @param {number} [opts.nowMs=Date.now()] - clock (injected in tests).
 * @param {string} [opts.jwksUrl=GOOGLE_JWKS_URL]
 * @param {Map|null} [opts.cache=jwksCache] - JWKS cache; pass `null` to disable.
 * @param {string} [opts.projectId=FIREBASE_PROJECT_ID]
 * @returns {Promise<{uid:string, claims:object}>} uid is the token `sub`.
 * @throws Error with .code ('invalid_token' | 'expired_token' | 'jwks_fetch_failed').
 */
export async function verifyFirebaseIdToken(token, opts = {}) {
  const fetchFn = opts.fetchFn || globalThis.fetch;
  const nowMs = typeof opts.nowMs === 'number' ? opts.nowMs : Date.now();
  const jwksUrl = opts.jwksUrl || GOOGLE_JWKS_URL;
  const cache = opts.cache === undefined ? jwksCache : opts.cache;
  const projectId = opts.projectId || FIREBASE_PROJECT_ID;
  const issuer = 'https://securetoken.google.com/' + projectId;

  if (typeof token !== 'string' || !token) {
    throw tokenError('invalid_token', 'Missing token');
  }
  const parts = token.split('.');
  if (parts.length !== 3) throw tokenError('invalid_token', 'Malformed token');
  const [headerB64, payloadB64, signatureB64] = parts;

  let header;
  let payload;
  try {
    header = decodeJwtPart(headerB64);
    payload = decodeJwtPart(payloadB64);
  } catch (e) {
    throw tokenError('invalid_token', 'Malformed token');
  }
  if (!header || header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid) {
    throw tokenError('invalid_token', 'Unsupported token header');
  }

  // Claims first (cheap): reject obviously wrong tokens before crypto.
  const nowSec = Math.floor(nowMs / 1000);
  if (payload.iss !== issuer) throw tokenError('invalid_token', 'Wrong issuer');
  if (payload.aud !== projectId) throw tokenError('invalid_token', 'Wrong audience');
  if (typeof payload.sub !== 'string' || !payload.sub) {
    throw tokenError('invalid_token', 'Missing subject');
  }
  if (typeof payload.exp !== 'number') throw tokenError('invalid_token', 'Missing expiry');
  if (payload.exp <= nowSec) throw tokenError('expired_token', 'Token expired');
  if (typeof payload.iat === 'number' && payload.iat > nowSec + 300) {
    throw tokenError('invalid_token', 'Token issued in the future');
  }

  const keys = await fetchJwks(jwksUrl, fetchFn, cache, nowMs);
  const jwk = keys.find((k) => k && k.kid === header.kid);
  if (!jwk) throw tokenError('invalid_token', 'Unknown signing key');

  let key;
  try {
    key = await crypto.subtle.importKey(
      'jwk', jwk,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false, ['verify'],
    );
  } catch (e) {
    throw tokenError('invalid_token', 'Unusable signing key');
  }
  const data = new TextEncoder().encode(headerB64 + '.' + payloadB64);
  let ok = false;
  try {
    ok = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5', key, base64urlDecode(signatureB64), data,
    );
  } catch (e) {
    ok = false;
  }
  if (!ok) throw tokenError('invalid_token', 'Bad signature');

  return { uid: payload.sub, claims: payload };
}
