/**
 * Rider Team — live-socket config.
 *
 * The Cloudflare Durable Objects live path is ENABLED (6 Dec 2026):
 * Worker rider-team-live is deployed at rider-team-live.miraj75.workers.dev
 * (health {"ok":true}; real-token non-member correctly gets 403 "not a
 * team member" on the live edge). The client appends
 * `/room/<teamId>?token=<firebase-id-token>` (see buildRoomUrl in
 * live-socket.js). If the socket cannot connect or drops, the app falls
 * back to Firestore automatically — Cloudflare being down never breaks
 * live tracking.
 */
'use strict';

export const LIVE_WS_URL = 'wss://rider-team-live.miraj75.workers.dev';
