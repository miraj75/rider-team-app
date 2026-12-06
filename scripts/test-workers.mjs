/**
 * Tests for the Rider Team live-GPS Worker + Durable Object.
 *
 * Node only, NO network: the Google JWKS endpoint, the OAuth2 token
 * endpoint and the Firestore REST API are all mocked; the Durable
 * Object state / WebSocket surfaces are mocked too.
 *
 * What this suite guards:
 *  1. token verification — valid / expired / wrong-aud / wrong-iss /
 *     bad signature / unknown kid / malformed / JWKS fetch failure;
 *  2. service-account access-token minting (RS256 JWT assertion,
 *     claims, signature, caching) — against a locally generated key;
 *  3. membership allow/deny — member, cross-team denial, team
 *     not found, no profile;
 *  4. rate limit — locs <500 ms apart dropped, >=500 ms accepted;
 *  5. broadcast reaches all OTHER sockets but not the sender;
 *  6. join sends the `state` snapshot; leave broadcasts + removes
 *     presence (no ghost riders);
 *  7. hibernation serialize/deserialize round-trip + snapshot restore;
 *  8. malformed messages rejected without crashing the room;
 *  9. STORAGE RULE — no per-message storage write (100 accepted locs
 *     => only a handful of snapshot writes); state rebuilds from
 *     re-sent locs after an eviction with an empty snapshot;
 * 10. Worker routing — /health, 400/401/403/404 paths, DO forwarding
 *     with the verified uid/teamId headers.
 *
 * Usage: node scripts/test-workers.mjs
 */
import {
  verifyFirebaseIdToken,
  base64urlEncode,
  base64urlDecode,
  GOOGLE_JWKS_URL,
} from '../workers/src/firebase-auth.js';
import {
  mintAccessToken,
  checkMembership,
  firestoreGetDoc,
  firestoreStringField,
  firestoreStringArrayField,
  signRs256Jwt,
} from '../workers/src/firestore.js';
import {
  TeamRoom,
  RATE_LIMIT_MS,
  SNAPSHOT_INTERVAL_MS,
  validateLocMessage,
  isRateLimited,
} from '../workers/src/team-room.js';
import { createWorker } from '../workers/src/index.js';

let passed = 0, failed = 0;
const results = [];
function check(name, cond, extra) {
  if (cond) { passed++; results.push('ok - ' + name); }
  else { failed++; results.push('FAIL - ' + name + (extra !== undefined ? ' :: ' + extra : '')); }
}

/* ================= test helpers ================= */

async function genRsaKeyPair() {
  return crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true, ['sign', 'verify'],
  );
}

async function signTestJwt({ privateKey, kid, payload }) {
  const header = { alg: 'RS256', typ: 'JWT', kid };
  const headerB64 = base64urlEncode(new TextEncoder().encode(JSON.stringify(header)));
  const payloadB64 = base64urlEncode(new TextEncoder().encode(JSON.stringify(payload)));
  const data = new TextEncoder().encode(headerB64 + '.' + payloadB64);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, data);
  return headerB64 + '.' + payloadB64 + '.' + base64urlEncode(new Uint8Array(sig));
}

function pemFromPkcs8(buf) {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  const b64 = btoa(bin);
  const lines = b64.match(/.{1,64}/g).join('\n');
  return '-----BEGIN PRIVATE KEY-----\n' + lines + '\n-----END PRIVATE KEY-----\n';
}

/* ---- mock WebSocket / DO state surfaces ---- */

class MockWebSocket {
  constructor() {
    this.sent = [];
    this.attachment = undefined;
  }
  send(text) { this.sent.push(String(text)); }
  serializeAttachment(v) { this.attachment = JSON.parse(JSON.stringify(v)); }
  deserializeAttachment() {
    if (this.attachment === undefined) throw new Error('no attachment');
    return JSON.parse(JSON.stringify(this.attachment));
  }
}

class MockWebSocketPair {
  constructor() {
    this[0] = new MockWebSocket();
    this[1] = new MockWebSocket();
  }
}

class MockStorage {
  constructor(initial) {
    this.map = new Map(Object.entries(initial || {}));
    this.putCalls = 0;
    this.putKeys = [];
  }
  async get(key) { return this.map.has(key) ? this.map.get(key) : undefined; }
  async put(key, value) {
    this.putCalls++;
    this.putKeys.push(key);
    this.map.set(key, JSON.parse(JSON.stringify(value)));
  }
}

class MockState {
  constructor(storage) {
    this.storage = storage || new MockStorage();
    this.sockets = [];
  }
  async blockConcurrencyWhile(fn) { return fn(); }
  acceptWebSocket(ws, _tags) { this.sockets.push(ws); }
  getWebSockets() { return [...this.sockets]; }
  removeSocket(ws) { this.sockets = this.sockets.filter((s) => s !== ws); }
}

// The DO calls `new WebSocketPair()` in fetch(); Node has none.
globalThis.WebSocketPair = MockWebSocketPair;

// Node's undici Response rejects status 101, but the Cloudflare
// runtime REQUIRES `new Response(null, { status: 101, webSocket })`
// for WebSocket upgrades. Shim it for tests only: a 101 becomes a
// 200-status Response whose .status reads back as 101.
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

function makeRoom(storage) {
  const state = new MockState(storage);
  const room = new TeamRoom(state, {});
  return { room, state };
}

/** Join a rider; returns the server-side socket. Advances nothing. */
async function joinRoom(room, state, uid, teamId = 'owner1') {
  const req = new Request('https://worker.test/room/' + teamId, {
    headers: { Upgrade: 'websocket', 'X-Rider-Uid': uid, 'X-Team-Id': teamId },
  });
  const res = await room.fetch(req);
  if (res.status !== 101) throw new Error('join failed: ' + res.status);
  return state.sockets[state.sockets.length - 1];
}

function locMsg(lat = 41.89, lng = 12.5, extra = {}) {
  return JSON.stringify({ t: 'loc', lat, lng, spd: 8.2, hdg: 137, acc: 12, ts: 1796550000123, ...extra });
}

function sentParsed(ws) {
  return ws.sent.map((s) => { try { return JSON.parse(s); } catch { return null; } });
}

/* ================= 1. token verification ================= */

const keyPair = await genRsaKeyPair();
const pubJwk = await crypto.subtle.exportKey('jwk', keyPair.publicKey);
pubJwk.kid = 'test-key-1';
pubJwk.alg = 'RS256';
pubJwk.use = 'sig';

const otherKeyPair = await genRsaKeyPair();

const NOW_MS = 1796550000000; // fixed clock for the token tests
const NOW_SEC = Math.floor(NOW_MS / 1000);
function tokenPayload(over = {}) {
  return {
    iss: 'https://securetoken.google.com/rider-team-app',
    aud: 'rider-team-app',
    sub: 'uid-alice',
    iat: NOW_SEC - 60,
    exp: NOW_SEC + 3600,
    ...over,
  };
}
function jwksFetch(keys) {
  return async (url) => {
    if (url !== GOOGLE_JWKS_URL) throw new Error('unexpected JWKS url: ' + url);
    return { ok: true, json: async () => ({ keys }) };
  };
}
const verifyOpts = { fetchFn: jwksFetch([pubJwk]), nowMs: NOW_MS, cache: new Map() };

const validToken = await signTestJwt({ privateKey: keyPair.privateKey, kid: 'test-key-1', payload: tokenPayload() });
const verified = await verifyFirebaseIdToken(validToken, verifyOpts);
check('token: valid token verifies to uid-alice', verified.uid === 'uid-alice');

const expiredToken = await signTestJwt({ privateKey: keyPair.privateKey, kid: 'test-key-1', payload: tokenPayload({ exp: NOW_SEC - 10 }) });
try {
  await verifyFirebaseIdToken(expiredToken, verifyOpts);
  check('token: expired token rejected', false);
} catch (e) { check('token: expired token rejected', e.code === 'expired_token', e.code); }

const wrongAud = await signTestJwt({ privateKey: keyPair.privateKey, kid: 'test-key-1', payload: tokenPayload({ aud: 'other-project' }) });
try {
  await verifyFirebaseIdToken(wrongAud, verifyOpts);
  check('token: wrong aud rejected', false);
} catch (e) { check('token: wrong aud rejected', e.code === 'invalid_token', e.code); }

const wrongIss = await signTestJwt({ privateKey: keyPair.privateKey, kid: 'test-key-1', payload: tokenPayload({ iss: 'https://securetoken.google.com/other-project' }) });
try {
  await verifyFirebaseIdToken(wrongIss, verifyOpts);
  check('token: wrong iss rejected', false);
} catch (e) { check('token: wrong iss rejected', e.code === 'invalid_token', e.code); }

const badSig = await signTestJwt({ privateKey: otherKeyPair.privateKey, kid: 'test-key-1', payload: tokenPayload() });
try {
  await verifyFirebaseIdToken(badSig, verifyOpts);
  check('token: bad signature rejected', false);
} catch (e) { check('token: bad signature rejected', e.code === 'invalid_token', e.code); }

const unknownKid = await signTestJwt({ privateKey: keyPair.privateKey, kid: 'no-such-key', payload: tokenPayload() });
try {
  await verifyFirebaseIdToken(unknownKid, verifyOpts);
  check('token: unknown kid rejected', false);
} catch (e) { check('token: unknown kid rejected', e.code === 'invalid_token', e.code); }

try {
  await verifyFirebaseIdToken('not.a.token', verifyOpts);
  check('token: malformed token rejected', false);
} catch (e) { check('token: malformed token rejected', e.code === 'invalid_token', e.code); }

try {
  await verifyFirebaseIdToken('', verifyOpts);
  check('token: empty token rejected', false);
} catch (e) { check('token: empty token rejected', e.code === 'invalid_token', e.code); }

const failingJwksFetch = async () => ({ ok: false, status: 500, json: async () => ({}) });
try {
  await verifyFirebaseIdToken(validToken, { fetchFn: failingJwksFetch, nowMs: NOW_MS, cache: new Map() });
  check('token: JWKS fetch failure rejected', false);
} catch (e) { check('token: JWKS fetch failure rejected', e.code === 'jwks_fetch_failed', e.code); }

/* ================= 2. service-account token minting ================= */

const saKeyPair = await genRsaKeyPair();
const saPkcs8 = await crypto.subtle.exportKey('pkcs8', saKeyPair.privateKey);
const saPubJwk = await crypto.subtle.exportKey('jwk', saKeyPair.publicKey);
const saEnv = {
  CF_SERVICE_ACCOUNT_JSON: JSON.stringify({
    type: 'service_account',
    client_email: 'firebase-adminsdk-test@rider-team-app.iam.gserviceaccount.com',
    private_key_id: 'sa-key-1',
    private_key: pemFromPkcs8(saPkcs8),
  }),
};
let tokenEndpointCalls = 0;
let capturedAssertion = null;
const tokenFetch = async (url, init) => {
  tokenEndpointCalls++;
  const params = new URLSearchParams(init.body);
  capturedAssertion = params.get('assertion');
  check('mint: grant type is jwt-bearer', params.get('grant_type') === 'urn:ietf:params:oauth:grant-type:jwt-bearer');
  return { ok: true, json: async () => ({ access_token: 'ya29.test-token', expires_in: 3600, token_type: 'Bearer' }) };
};
const saCache = { current: null };
const minted = await mintAccessToken(saEnv, { fetchFn: tokenFetch, nowMs: NOW_MS, cache: saCache });
check('mint: returns the access token', minted === 'ya29.test-token');
check('mint: token endpoint called once', tokenEndpointCalls === 1);
// Verify the assertion JWT itself: claims + RS256 signature with the SA public key.
{
  const [hB64, pB64, sB64] = capturedAssertion.split('.');
  const header = JSON.parse(new TextDecoder().decode(base64urlDecode(hB64)));
  const payload = JSON.parse(new TextDecoder().decode(base64urlDecode(pB64)));
  check('mint: assertion alg RS256 + kid', header.alg === 'RS256' && header.kid === 'sa-key-1', JSON.stringify(header));
  check('mint: assertion iss is the service account',
    payload.iss === 'firebase-adminsdk-test@rider-team-app.iam.gserviceaccount.com', payload.iss);
  check('mint: assertion scope is datastore',
    payload.scope === 'https://www.googleapis.com/auth/datastore', payload.scope);
  check('mint: assertion aud is the token endpoint',
    payload.aud === 'https://oauth2.googleapis.com/token', payload.aud);
  check('mint: assertion exp is iat+3600', payload.exp === payload.iat + 3600);
  const key = await crypto.subtle.importKey('jwk', saPubJwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const sigBytes = base64urlDecode(sB64);
  const sigOk = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, sigBytes, new TextEncoder().encode(hB64 + '.' + pB64));
  check('mint: assertion signature verifies', sigOk);
}
// Second mint reuses the cache (no second endpoint call).
const minted2 = await mintAccessToken(saEnv, { fetchFn: tokenFetch, nowMs: NOW_MS + 1000, cache: saCache });
check('mint: cached token reused (no second call)', minted2 === 'ya29.test-token' && tokenEndpointCalls === 1, String(tokenEndpointCalls));
try {
  await mintAccessToken({}, { fetchFn: tokenFetch, nowMs: NOW_MS, cache: { current: null } });
  check('mint: missing secret rejected', false);
} catch (e) { check('mint: missing secret rejected', /CF_SERVICE_ACCOUNT_JSON/.test(e.message), e.message); }
// signRs256Jwt round-trip (same helper the minter uses).
const roundTrip = await signRs256Jwt({ alg: 'RS256', typ: 'JWT' }, { sub: 'x' }, pemFromPkcs8(saPkcs8));
check('mint: signRs256Jwt produces a 3-part JWT', roundTrip.split('.').length === 3);

/* ================= 3. membership (mocked Firestore REST) ================= */

function firestoreDoc(fields) { return { name: 'projects/rider-team-app/databases/(default)/documents/x/y', fields }; }
function strField(v) { return { stringValue: v }; }
function strArrayField(vs) { return { arrayValue: { values: vs.map((v) => ({ stringValue: v })) } }; }

const firestoreFixtures = {
  'users/uid-alice': firestoreDoc({ username: strField('alice') }),
  'users/uid-bob': firestoreDoc({ username: strField('bob') }),
  'users/uid-carol': firestoreDoc({ username: strField('carol') }),
  'teams/owner1': firestoreDoc({ members: strArrayField(['uid-alice', 'uid-bob']) }),
  'teams/owner2': firestoreDoc({ members: strArrayField(['uid-carol']) }),
};
function firestoreFetch(url) {
  const m = url.match(/\/documents\/(.+)$/);
  const key = m ? decodeURIComponent(m[1]) : '';
  const doc = firestoreFixtures[key];
  if (!doc) return { ok: false, status: 404, json: async () => ({}) };
  return { ok: true, status: 200, json: async () => doc };
}
const memberOpts = { fetchFn: firestoreFetch, getAccessToken: async () => 'tok' };

const allowAlice = await checkMembership('uid-alice', 'owner1', memberOpts);
check('membership: member allowed', allowAlice.allowed === true && allowAlice.code === 200 && allowAlice.username === 'alice', JSON.stringify(allowAlice));
const denyCross = await checkMembership('uid-alice', 'owner2', memberOpts);
check('membership: cross-team denial (alice not in owner2 team)',
  denyCross.allowed === false && denyCross.code === 403 && denyCross.reason === 'not-a-member', JSON.stringify(denyCross));
const denyCarol = await checkMembership('uid-carol', 'owner1', memberOpts);
check('membership: cross-team denial (carol not in owner1 team)',
  denyCarol.allowed === false && denyCarol.code === 403, JSON.stringify(denyCarol));
const teamMissing = await checkMembership('uid-alice', 'owner-nope', memberOpts);
check('membership: missing team is 404',
  teamMissing.allowed === false && teamMissing.code === 404 && teamMissing.reason === 'team-not-found', JSON.stringify(teamMissing));
const noProfile = await checkMembership('uid-ghost', 'owner1', memberOpts);
check('membership: uid with no users doc is 403 no-profile',
  noProfile.allowed === false && noProfile.code === 403 && noProfile.reason === 'no-profile', JSON.stringify(noProfile));
const missingDoc = await firestoreGetDoc('teams', 'owner-nope', 'tok', firestoreFetch);
check('firestore: get of a missing doc returns null', missingDoc === null);
check('firestore: string field parse', firestoreStringField(firestoreFixtures['users/uid-alice'], 'username') === 'alice');
check('firestore: string array field parse',
  JSON.stringify(firestoreStringArrayField(firestoreFixtures['teams/owner1'], 'members')) === JSON.stringify(['uid-alice', 'uid-bob']));

/* ================= 4. TeamRoom ================= */

check('room: RATE_LIMIT_MS is 500', RATE_LIMIT_MS === 500);
check('room: snapshot interval is 30 s', SNAPSHOT_INTERVAL_MS === 30 * 1000);
check('room: isRateLimited drops <500 ms', isRateLimited(1000, 1499) === true && isRateLimited(1000, 1500) === false);
check('room: validateLoc accepts a good loc', validateLocMessage(locMsg(), 1796550000000).ok === true);
check('room: validateLoc rejects bad lat', validateLocMessage('{"t":"loc","lat":91,"lng":12.5}', 0).ok === false);
check('room: validateLoc rejects non-JSON', validateLocMessage('not json', 0).ok === false);
check('room: validateLoc rejects wrong type', validateLocMessage('{"t":"ping"}', 0).ok === false);

// --- join sends state; broadcast reaches others, not the sender ---
{
  const { room, state } = makeRoom();
  await room.ready;
  let now = 1796550000000;
  room._nowFn = () => now;

  const alice = await joinRoom(room, state, 'uid-alice');
  const aliceState = sentParsed(alice);
  check('room: first join gets an empty state snapshot',
    aliceState.length === 1 && aliceState[0].t === 'state' && Array.isArray(aliceState[0].riders) && aliceState[0].riders.length === 0,
    JSON.stringify(aliceState));

  const bob = await joinRoom(room, state, 'uid-bob');
  const aliceAfterBobJoin = sentParsed(alice).slice(1);
  check('room: existing rider gets a join presence for the newcomer',
    aliceAfterBobJoin.length === 1 && aliceAfterBobJoin[0].t === 'join' && aliceAfterBobJoin[0].uid === 'uid-bob',
    JSON.stringify(aliceAfterBobJoin));

  room.webSocketMessage(alice, locMsg(41.89, 12.5));
  const bobGot = sentParsed(bob).filter((m) => m && m.t === 'loc');
  check('room: loc broadcast reaches the other socket',
    bobGot.length === 1 && bobGot[0].uid === 'uid-alice' && bobGot[0].lat === 41.89 && bobGot[0].lng === 12.5,
    JSON.stringify(bobGot));
  const aliceGotLoc = sentParsed(alice).filter((m) => m && m.t === 'loc');
  check('room: loc broadcast does NOT echo to the sender', aliceGotLoc.length === 0);

  // Second joiner gets a state snapshot containing the first rider.
  const carol = await joinRoom(room, state, 'uid-carol');
  const carolState = sentParsed(carol).find((m) => m && m.t === 'state');
  check('room: later joiner state includes the connected rider',
    !!carolState && carolState.riders.length === 1 && carolState.riders[0].uid === 'uid-alice',
    JSON.stringify(carolState));

  // Heartbeat.
  room.webSocketMessage(alice, '{"t":"ping"}');
  const pong = sentParsed(alice).find((m) => m && m.t === 'pong');
  check('room: ping gets a pong', !!pong && pong.ts === now, JSON.stringify(sentParsed(alice)));

  // --- rate limit: <500 ms dropped, >=500 ms accepted ---
  const bobLocBefore = sentParsed(bob).filter((m) => m && m.t === 'loc').length;
  now += 100;
  room.webSocketMessage(alice, locMsg(41.891, 12.501));
  const bobLocAfterFast = sentParsed(bob).filter((m) => m && m.t === 'loc').length;
  check('room: loc <500 ms after previous is dropped', bobLocAfterFast === bobLocBefore);
  now += 500; // 600 ms after the accepted one
  room.webSocketMessage(alice, locMsg(41.892, 12.502));
  const bobLocAfterSlow = sentParsed(bob).filter((m) => m && m.t === 'loc');
  check('room: loc >=500 ms after previous is accepted',
    bobLocAfterSlow.length === bobLocBefore + 1 && bobLocAfterSlow[bobLocAfterSlow.length - 1].lat === 41.892,
    JSON.stringify(bobLocAfterSlow));

  // --- malformed messages: dropped, room keeps working ---
  room.webSocketMessage(alice, 'this is not json');
  room.webSocketMessage(alice, '{"t":"loc","lat":"xx","lng":12.5}');
  room.webSocketMessage(alice, '{"t":"loc","lat":41.9}');
  room.webSocketMessage(alice, '{"t":"teleport","lat":0,"lng":0}');
  room.webSocketMessage(alice, '');
  now += 600;
  room.webSocketMessage(alice, locMsg(41.893, 12.503));
  const bobAfterJunk = sentParsed(bob).filter((m) => m && m.t === 'loc');
  check('room: malformed messages rejected without crashing the room',
    bobAfterJunk.length === bobLocAfterSlow.length + 1 && bobAfterJunk[bobAfterJunk.length - 1].lat === 41.893,
    JSON.stringify(bobAfterJunk));

  // --- leave: broadcast + presence removed ---
  room.webSocketClose(bob, 1000, '', true);
  state.removeSocket(bob);
  const aliceLeaves = sentParsed(alice).filter((m) => m && m.t === 'leave');
  check('room: close broadcasts leave to the others',
    aliceLeaves.length === 1 && aliceLeaves[0].uid === 'uid-bob', JSON.stringify(aliceLeaves));
  const dave = await joinRoom(room, state, 'uid-dave');
  const daveState = sentParsed(dave).find((m) => m && m.t === 'state');
  check('room: leaver is gone from later state snapshots (no ghost)',
    !!daveState && !daveState.riders.some((r) => r.uid === 'uid-bob') && daveState.riders.some((r) => r.uid === 'uid-alice'),
    JSON.stringify(daveState));
  // webSocketError path behaves like close.
  room.webSocketError(carol, new Error('boom'));
  state.removeSocket(carol);
  const aliceLeaves2 = sentParsed(alice).filter((m) => m && m.t === 'leave');
  check('room: error also broadcasts leave', aliceLeaves2.some((m) => m.uid === 'uid-carol'), JSON.stringify(aliceLeaves2));
}

// --- hibernation: attachment round-trip + snapshot restore ---
{
  const storage = new MockStorage();
  const { room, state } = makeRoom(storage);
  await room.ready;
  let now = 1796550000000;
  room._nowFn = () => now;
  const alice = await joinRoom(room, state, 'uid-alice');
  room.webSocketMessage(alice, locMsg(41.89, 12.5));
  // Attachment survives hibernation: what was serialized comes back identical.
  const att = alice.deserializeAttachment();
  check('room: hibernation attachment round-trips (uid/teamId/lastLocAt)',
    att.uid === 'uid-alice' && att.teamId === 'owner1' && typeof att.lastLocAt === 'number' && att.lastLocAt === now,
    JSON.stringify(att));
  // Force the throttled snapshot (disconnect path persists state).
  room.webSocketClose(alice, 1000, '', true);
  state.removeSocket(alice);
  check('room: snapshot row written on disconnect', storage.putCalls >= 1 && storage.putKeys.includes('latest'), String(storage.putCalls));
  const snap = storage.map.get('latest');
  check('room: snapshot no longer contains the disconnected rider',
    snap && !('uid-alice' in snap), JSON.stringify(snap));

  // A second room waking from that storage restores the snapshot.
  const storage2 = new MockStorage({
    latest: { 'uid-alice': { lat: 41.89, lng: 12.5, spd: 8.2, hdg: 137, acc: 12, ts: 1796550000123 } },
  });
  const { room: room2, state: state2 } = makeRoom(storage2);
  await room2.ready;
  room2._nowFn = () => now;
  const alice2 = await joinRoom(room2, state2, 'uid-alice');
  // A re-attached socket for the same rider makes the restored loc visible in state.
  const state2Msg = sentParsed(alice2).find((m) => m && m.t === 'state');
  check('room: hibernation wake restores snapshot into the state message',
    !!state2Msg && state2Msg.riders.length === 1 && state2Msg.riders[0].uid === 'uid-alice' && state2Msg.riders[0].lat === 41.89,
    JSON.stringify(state2Msg));
}

// --- STORAGE RULE: no per-message storage write ---
{
  const storage = new MockStorage();
  const { room, state } = makeRoom(storage);
  await room.ready;
  let now = 1796550000000;
  room._nowFn = () => now;
  const alice = await joinRoom(room, state, 'uid-alice');
  const bob = await joinRoom(room, state, 'uid-bob');
  // 100 accepted locs at 1 Hz = 100 s of activity. A per-message write
  // would be 100 row-writes; the throttled snapshot allows at most
  // ceil(100/30)+1 ≈ 5.
  for (let i = 0; i < 100; i++) {
    now += 600;
    room.webSocketMessage(alice, locMsg(41.89 + i * 0.0001, 12.5));
  }
  check('room: 100 accepted locs cause only a handful of storage writes (throttled snapshot)',
    storage.putCalls <= 5, 'putCalls=' + storage.putCalls);
  // A rapid burst inside one snapshot window adds no further writes.
  const putsBeforeBurst = storage.putCalls;
  for (let i = 0; i < 50; i++) {
    now += 600;
    room.webSocketMessage(bob, locMsg(41.9, 12.6 + i * 0.0001));
  }
  check('room: burst inside a snapshot window adds at most one more write',
    storage.putCalls - putsBeforeBurst <= 1, 'delta=' + (storage.putCalls - putsBeforeBurst));
  // Broadcasts still flowed for every accepted loc.
  const bobLocs = sentParsed(bob).filter((m) => m && m.t === 'loc' && m.uid === 'uid-alice');
  check('room: throttled storage does not slow the broadcast (100 locs out)',
    bobLocs.length === 100, 'got=' + bobLocs.length);
}

// --- state rebuilds from re-sent locs after an eviction (empty snapshot) ---
{
  const { room, state } = makeRoom(new MockStorage());
  await room.ready;
  let now = 1796550000000;
  room._nowFn = () => now;
  const alice = await joinRoom(room, state, 'uid-alice');
  const bob = await joinRoom(room, state, 'uid-bob');
  const bobFirstState = sentParsed(bob).find((m) => m && m.t === 'state');
  check('room: after eviction with an empty snapshot, a joiner sees no riders yet',
    !!bobFirstState && bobFirstState.riders.length === 0, JSON.stringify(bobFirstState));
  room.webSocketMessage(alice, locMsg(41.89, 12.5));
  const carol = await joinRoom(room, state, 'uid-carol');
  const carolState = sentParsed(carol).find((m) => m && m.t === 'state');
  check('room: state rebuilds from re-sent locs within one interval',
    !!carolState && carolState.riders.length === 1 && carolState.riders[0].uid === 'uid-alice',
    JSON.stringify(carolState));
}

/* ================= 5. Worker routing ================= */

const mockDoFetchCalls = [];
const mockEnv = {
  TEAM_ROOM: {
    idFromName: (name) => ({ name }),
    get: (id) => ({
      fetch: async (req) => {
        mockDoFetchCalls.push({ id, uid: req.headers.get('X-Rider-Uid'), team: req.headers.get('X-Team-Id') });
        return new Response(null, { status: 101 });
      },
    }),
  },
};
const worker = createWorker({
  verifyToken: async (t) => {
    if (t === 'good-token') return { uid: 'uid-alice' };
    throw Object.assign(new Error('bad'), { code: 'invalid_token' });
  },
  checkMembership: async (uid, teamId) => {
    if (teamId === 'owner-missing') return { allowed: false, code: 404, reason: 'team-not-found', username: 'alice' };
    if (teamId === 'owner2') return { allowed: false, code: 403, reason: 'not-a-member', username: 'alice' };
    return { allowed: true, code: 200, reason: 'member', username: 'alice' };
  },
});
async function workerFetch(url, headers) {
  return worker.fetch(new Request(url, { headers }), mockEnv, {});
}
{
  const health = await workerFetch('https://worker.test/health', {});
  check('worker: GET /health returns {ok:true}',
    health.status === 200 && (await health.json()).ok === true);

  const unknown = await workerFetch('https://worker.test/nope', {});
  check('worker: unknown path is 404', unknown.status === 404);

  const noUpgrade = await workerFetch('https://worker.test/room/owner1?token=good-token', {});
  check('worker: /room without Upgrade header is 400', noUpgrade.status === 400);

  const noToken = await workerFetch('https://worker.test/room/owner1', { Upgrade: 'websocket' });
  check('worker: /room without token is 401', noToken.status === 401);

  const badToken = await workerFetch('https://worker.test/room/owner1?token=bad-token', { Upgrade: 'websocket' });
  check('worker: /room with an invalid token is 401', badToken.status === 401);

  const notMember = await workerFetch('https://worker.test/room/owner2?token=good-token', { Upgrade: 'websocket' });
  check('worker: non-member is 403', notMember.status === 403);

  const teamGone = await workerFetch('https://worker.test/room/owner-missing?token=good-token', { Upgrade: 'websocket' });
  check('worker: missing team is 404', teamGone.status === 404);

  const badTeamId = await workerFetch('https://worker.test/room/..%2F..?token=good-token', { Upgrade: 'websocket' });
  check('worker: malformed team id is 400', badTeamId.status === 400);

  mockDoFetchCalls.length = 0;
  const okRoom = await workerFetch('https://worker.test/room/owner1?token=good-token', { Upgrade: 'websocket' });
  check('worker: member gets the 101 from the room', okRoom.status === 101);
  check('worker: DO receives the verified uid + teamId in headers',
    mockDoFetchCalls.length === 1
    && mockDoFetchCalls[0].id.name === 'team:owner1'
    && mockDoFetchCalls[0].uid === 'uid-alice'
    && mockDoFetchCalls[0].team === 'owner1',
    JSON.stringify(mockDoFetchCalls));
}

/* ================= summary ================= */

for (const r of results) console.log(r);
console.log(passed + ' passed, ' + failed + ' failed, ' + (passed + failed) + ' total');
if (failed > 0) process.exit(1);
