/**
 * TEST-ONLY entrypoint for local Miniflare smoke tests.
 *
 * Bypasses Firebase auth/membership (uid comes from the ?uid= query
 * param) so the real TeamRoom DO + real WebSockets can be exercised
 * locally without real Firebase ID tokens or a service account.
 *
 * NEVER deploy this: wrangler.toml points at src/index.js (the real,
 * authenticated entrypoint). Used only by scripts/test-miniflare-smoke.mjs
 * with `wrangler dev -c wrangler.test.toml --local`.
 */
import { TeamRoom } from './src/team-room.js';

export { TeamRoom };

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const m = url.pathname.match(/^\/room\/([A-Za-z0-9_-]+)$/);
    if (!m) {
      return new Response(JSON.stringify({ error: 'not found' }), {
        status: 404, headers: { 'Content-Type': 'application/json' },
      });
    }
    const uid = url.searchParams.get('uid');
    if (!uid) {
      return new Response(JSON.stringify({ error: 'missing ?uid=' }), {
        status: 400, headers: { 'Content-Type': 'application/json' },
      });
    }
    const id = env.TEAM_ROOM.idFromName('team:' + m[1]);
    const stub = env.TEAM_ROOM.get(id);
    return stub.fetch(new Request(request.url, {
      headers: {
        Upgrade: 'websocket',
        'X-Rider-Uid': uid,
        'X-Team-Id': m[1],
      },
    }));
  },
};
