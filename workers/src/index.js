/**
 * Rider Team live GPS — Worker entry point (rider-team-live).
 *
 * Routes:
 *   GET  /health                    -> { ok: true }
 *   GET  /room/<teamId>?token=...   -> WebSocket upgrade to the team's Durable Object
 *   anything else                   -> 404 JSON
 *
 * The Firebase ID token travels in the query string because a browser
 * WebSocket cannot set headers. It is verified BEFORE the 101 upgrade
 * is returned: an unverified socket never reaches the room.
 *
 * Order of checks for /room/<teamId>:
 *   1. WebSocket upgrade present, teamId well-formed  -> 400 otherwise
 *   2. token present and a valid Firebase ID token    -> 401 otherwise
 *   3. team exists and the uid is a member             -> 404 / 403 otherwise
 *   4. forward the upgrade to TeamRoom (id `team:<teamId>`)
 *
 * The verified uid + teamId are passed to the DO in the X-Rider-Uid /
 * X-Team-Id headers. The DO never trusts anything the client sends
 * inside a WebSocket message.
 *
 * `createWorker(deps)` exists so Node tests can inject stubbed auth /
 * membership functions; the deployed Worker uses the real ones.
 */

import { verifyFirebaseIdToken } from './firebase-auth.js';
import { checkMembership } from './firestore.js';

// Wrangler requires every Durable Object class to be exported from the
// entrypoint file (this is what the `class_name` in wrangler.toml binds to).
export { TeamRoom } from './team-room.js';

const TEAM_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

function jsonResponse(status, obj) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

export function createWorker(deps = {}) {
  const verifyToken = deps.verifyToken || verifyFirebaseIdToken;
  const checkMember = deps.checkMembership || checkMembership;

  return {
    async fetch(request, env, ctx) {
      const url = new URL(request.url);

      if (request.method === 'GET' && url.pathname === '/health') {
        return jsonResponse(200, { ok: true });
      }

      const roomMatch = url.pathname.match(/^\/room\/([^/]+)$/);
      if (!roomMatch) {
        return jsonResponse(404, { error: 'not found' });
      }
      const teamId = decodeURIComponent(roomMatch[1]);

      const upgrade = request.headers.get('Upgrade');
      if (!upgrade || upgrade.toLowerCase() !== 'websocket') {
        return jsonResponse(400, { error: 'websocket upgrade required' });
      }
      if (!TEAM_ID_RE.test(teamId)) {
        return jsonResponse(400, { error: 'invalid team id' });
      }

      const token = url.searchParams.get('token');
      if (!token) {
        return jsonResponse(401, { error: 'missing token' });
      }

      let uid;
      try {
        ({ uid } = await verifyToken(token));
      } catch (e) {
        return jsonResponse(401, { error: 'invalid token' });
      }

      let membership;
      try {
        membership = await checkMember(uid, teamId, { env });
      } catch (e) {
        const status = e && typeof e.code === 'number' ? e.code : 503;
        return jsonResponse(status, { error: 'membership check unavailable' });
      }
      if (!membership.allowed && membership.code === 404) {
        return jsonResponse(404, { error: 'team not found' });
      }
      if (!membership.allowed) {
        return jsonResponse(403, { error: 'not a team member' });
      }

      // Route to the one Durable Object for this team.
      const id = env.TEAM_ROOM.idFromName('team:' + teamId);
      const stub = env.TEAM_ROOM.get(id);
      const headers = new Headers(request.headers);
      headers.set('X-Rider-Uid', uid);
      headers.set('X-Team-Id', teamId);
      const doRequest = new Request(request.url, {
        method: request.method,
        headers,
      });
      return stub.fetch(doRequest);
    },
  };
}

export default createWorker();
