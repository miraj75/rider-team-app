# rider-team-live — Cloudflare Worker + Durable Object for Rider Team live GPS

Live broadcast for the Rider Team app: riders open one WebSocket per
team room and exchange GPS fixes at ~1 Hz. Firestore keeps profiles,
teams, membership, join requests and route history; **live GPS samples
never touch Firestore** — they live in the Durable Object's memory and
are fanned out over WebSockets.

## Architecture

```
phone / web client ── wss://<worker>/room/<teamId>?token=<firebase-id-token>
                          │
                          ▼
               Worker (src/index.js)          verifies the Firebase ID token
                          │                    (JWKS, no service account),
                          │                    then checks team membership
                          │                    (Firestore REST, service-account
                          │                    access token — secret only)
                          ▼
               Durable Object TeamRoom        one per team, id `team:<teamId>`
               (src/team-room.js)             in-memory latest-per-rider,
                                              WebSocket Hibernation API,
                                              throttled snapshot only
```

Files:

| File | What it does |
| --- | --- |
| `wrangler.toml` | Worker `rider-team-live`, DO binding `TEAM_ROOM`, SQLite DO (`new_sqlite_classes`, migrations tag `v1`). No secrets in this file. |
| `src/index.js` | `GET /health`, `GET /room/<teamId>?token=…` → 101 / 401 / 403 / 404 JSON. |
| `src/firebase-auth.js` | Firebase ID-token verification against Google's JWKS (RS256, iss/aud/exp checks, 1 h in-memory key cache). No service account needed. |
| `src/firestore.js` | Service-account JWT → OAuth2 access token (WebCrypto RS256, cached) + Firestore REST reads for the membership check. |
| `src/team-room.js` | The room: hibernated WebSockets, rate limit, broadcast, presence, throttled snapshot. |

Why SQLite (`new_sqlite_classes`) and not classic DOs: SQLite is the
only Durable Object storage backend available on the Free plan, and it
is the backend the free row-write/row-read limits in § Cost are quoted
for. The room only ever stores one small snapshot row per team, so
SQLite is more than enough — and a future per-team table (if ever
needed) is already available.

## Protocol (frozen — the web client and native service build against this)

- **Connect:** `wss://<worker-domain>/room/<teamId>?token=<firebase-id-token>`
  Token in the query string (a browser WebSocket cannot set headers).
  The Worker verifies the token **before** returning the 101 upgrade.
  `teamId` is the team owner's Firebase uid (`teams/{ownerUid}`).
- **Client → server:**
  - `{"t":"loc","lat":41.89,"lng":12.50,"spd":8.2,"hdg":137,"acc":12,"ts":1796550000123}`
    (`ts` = GPS timestamp in ms; `spd` m/s, `hdg` degrees, `acc` metres — all optional except `lat`/`lng`.)
  - `{"t":"ping"}` heartbeat → server replies `{"t":"pong","ts":<server ms>}`.
- **Server → client:**
  - On join: `{"t":"state","riders":[{"uid":"...","lat":..,"lng":..,"spd":..,"hdg":..,"acc":..,"ts":..}, ...]}`
    (latest per *currently connected* rider)
  - Per broadcast: `{"t":"loc","uid":"...","lat":..,"lng":..,"spd":..,"hdg":..,"acc":..,"ts":..}`
    to all **other** sockets in the room (never back to the sender)
  - Presence: `{"t":"join","uid":"..."}` / `{"t":"leave","uid":"..."}`
  - Error: `{"t":"err","code":401,"msg":"..."}` then close (pre-upgrade failures come back as HTTP JSON instead — the socket never opens).
- **Rate limit:** loc messages arriving <500 ms after the previous one
  from the same socket are dropped (target 1 Hz per rider).
- Messages are compact JSON with the short keys above.

### Trust rules

- The DO never trusts a client-supplied uid/teamId. The Worker passes
  the verified uid + URL teamId in `X-Rider-Uid` / `X-Team-Id` headers;
  the room keys everything off those and the per-socket attachment.
- Malformed / unknown messages are dropped silently — they never crash
  the room and never change state.

### Storage rule (load-bearing — read before changing)

Latest locations live in **memory only**. They are **not** written to
DO storage on every message: one row-write per incoming loc would be
864,000 row-writes/day at 30 riders × 1 Hz × 8 h, over the 100,000/day
free row-write limit (see § Cost). Instead the room writes **one
throttled snapshot** (the whole latest-per-rider map, one row) at most
every 30 s while state changed, plus one on a disconnect that changed
state — ≤ ~960 writes/day at 8 h of activity. The snapshot only makes
a hibernation wake / eviction restore a recent picture instantly; it
is **not** the source of truth. The clients are: every client re-sends
its loc at ~1 Hz, so after an eviction with an empty or stale snapshot
the room rebuilds full state from re-sent locs within ~1 s. Presence
is derived from live sockets, never from storage, so a disconnected
rider can never linger as a ghost.

## Deploy

Prerequisites: a Cloudflare account, `wrangler` (devDependency here —
`npm install` inside `workers/`), and the two credentials below. **Do
not deploy from a background run and do not commit any credential.**

### 1. Service account (Firebase) — for the membership check only

The Worker reads Firestore (read-only) to check `users/{uid}` +
`teams/{teamId}.members`. It needs a Google access token, minted from
a service-account key stored as a Worker **secret** (never in the repo).

1. Firebase console → project `rider-team-app` → **Project settings →
   Service accounts** → **Generate new private key** → download the JSON.
   (This creates/uses the Firebase Admin SDK service account.)
2. Give that service account the minimal role it needs: in Google Cloud
   console → IAM, grant it **Firestore Viewer** (`roles/datastore.viewer`)
   — read-only on Firestore, nothing else. If the generated account
   already carries a broader role, prefer creating a dedicated service
   account with only `roles/datastore.viewer` and generating its key
   instead.
3. Set the secret (paste the **entire** JSON file contents when prompted):

```bash
cd workers
npx wrangler secret put CF_SERVICE_ACCOUNT_JSON
```

Verify it is set (name only, never the value): `npx wrangler secret list`.
Rotate by re-running the command; delete with
`npx wrangler secret delete CF_SERVICE_ACCOUNT_JSON`.

### 2. Cloudflare login

```bash
npx wrangler login
```

That opens a browser OAuth flow (no token to copy by hand). For CI /
non-interactive deploys, use an API token instead: Cloudflare dashboard
→ **My Profile → API Tokens → Create Token → Edit Cloudflare Workers
template** (its key permission is **Workers Scripts:Edit**, which
covers the Worker and its Durable Object), then
`export CLOUDFLARE_API_TOKEN=<token>` — wrangler picks it up. If a
deploy fails with a permissions error, wrangler names the missing
scope; add it and retry. Never paste the token into chat or the repo.

### 3. Deploy

```bash
cd workers
npm install
npx wrangler deploy
```

Expected output: the Worker URL, e.g.
`https://rider-team-live.<your-subdomain>.workers.dev`. The deploy
creates the `TeamRoom` Durable Object (migrations tag `v1`).

Dry-run validation (no credentials, no deploy):

```bash
npx wrangler deploy --dry-run
```

### 4. Point the app at the Worker

In `public/live-config.js`, set the Worker base URL (one line; an empty
string keeps the WS path disabled and the app on Firestore):

```js
export const LIVE_WS_URL = 'wss://rider-team-live.<your-subdomain>.workers.dev';
```

The client opens `LIVE_WS_URL + '/room/' + teamId + '?token=' + idToken`
(the Firebase ID token from `auth.currentUser.getIdToken()`), where
`teamId` is the team owner's uid. No other app change is needed for
the URL itself; the client keeps Firestore for everything except the
live broadcast.

### 5. Watch it live

```bash
npx wrangler tail
```

Shows Worker/DO logs and errors in real time. `GET /health` should
return `{"ok":true}`:

```bash
curl https://rider-team-live.<your-subdomain>.workers.dev/health
```

## Cost (verified against the official Cloudflare docs, 2026-12-06)

Sources: `developers.cloudflare.com/durable-objects/platform/pricing/`
and `/workers/platform/pricing/`. These are the numbers this design is
built on — the earlier "$5/month is the realistic one / Free won't
cover it" claim was wrong for the 8-hour case and is superseded by
this section.

Billing facts:

- **Incoming WebSocket messages bill at 20:1** — 100 incoming = 5
  billable requests (billing-only; metrics show actual usage).
  **Outgoing WS messages are FREE. Incoming protocol pings are FREE.**
  Creating a WS connection = 1 request (Worker Upgrade = 1 Worker
  request; WS messages routed through a Worker do **not** count as
  Worker requests).
- **DO requests:** Free 100,000/day; Paid 1,000,000/month included,
  then $0.15/million.
- **DO duration:** Free 13,000 GB-s/day; Paid 400,000 GB-s/month
  included, then $12.50/million GB-s. Duration is wall-clock while
  actively running or idle in memory but unable to hibernate, billed
  at 128 MB per active object regardless of actual memory. **Objects
  using the WebSocket Hibernation API are NOT billed for duration
  while hibernating.** Without hibernation, calling `accept()` on a
  WebSocket bills duration for the entire time it is connected — this
  is why hibernation is mandatory in this design.
- **Workers Paid is a $5/month minimum per account**, including the DO
  allowances above. Billable usage rounds **up** to the next billable
  unit (e.g. 500,000 GB-s rounds to 1,000,000).
- **DO storage, SQLite backend** (the only backend Free can use):
  rows written 100,000/day free; rows read 5M/day free; stored data
  5 GB total free. Paid: 50M rows written/month included.

Recomputed for this app (30 riders, 1 Hz):

- **Free, 8 h/day:** 30 × 1 Hz × 8 h = 864,000 incoming/day ÷ 20 =
  **43,200 billable requests/day → UNDER the 100,000/day free limit.**
- **Paid, 24 h/day:** 30 × 1 Hz × 24 h = 2,592,000/day ÷ 20 = 129,600
  billable/day → over free. Monthly: 129,600 × 30 = 3,888,000 −
  1,000,000 included = 2,888,000 billable × $0.15/million = **$0.43
  unrounded, $0.45 after the round-up rule** (on top of the $5/month
  Paid minimum, if Paid is needed at all).
- **Duration** depends on the MEASURED handler time per message `T`
  (the load test measures it — no guess is given here; the formula
  is): active seconds/day (8 h) = 864,000 × T; GB-s/day = that ×
  0.125 GB (128 MB). At T=10 ms → 1,080 GB-s/day (free, under 13,000).
  At T=50 ms → 5,400 GB-s/day (free). At T=100 ms → 10,800 GB-s/day
  (free, close). At T=150 ms → 16,200 GB-s/day (OVER free). **Free at
  8 h/day holds as long as per-message handler time stays ≲120 ms.**
- **Storage:** the throttled snapshot (≤1 write/30 s while active) is
  ≤ ~960 row-writes/day at 8 h — far under 100,000/day. A per-message
  write would have been 864,000/day and is exactly what the design
  avoids. Snapshot restores are one row-read per DO wake — negligible
  against 5M/day free.

The full cost table (Free 8 h, Paid 24 h, multi-room 2/5/10 rooms,
reconnection overhead) is computed from the load test's MEASURED
handler time. **The load test is a gate before any deployment — no
deployment happens until those numbers exist.**

## Tests

```bash
node scripts/test-workers.mjs
```

Node only, no network: token verification (valid / expired / wrong
aud / wrong iss / bad signature / unknown key), membership allow/deny
(including cross-team denial and team-not-found), rate-limit drop
(<500 ms) vs accept, broadcast to all other sockets but not the sender,
join `state` snapshot, leave broadcast + presence removal, hibernation
serialize/deserialize round-trip, malformed messages rejected without
crashing the room, and the storage rule (no per-message storage write;
state rebuilds from re-sent locs after an eviction).

Also run before any deploy:

```bash
node --check workers/src/index.js
node --check workers/src/firebase-auth.js
node --check workers/src/firestore.js
node --check workers/src/team-room.js
npx wrangler deploy --dry-run   # inside workers/
```

## What cannot be tested without a real deployment

- The real 101 upgrade through Cloudflare's edge (JWKS fetch, DO
  routing, `idFromName`, hibernation wake on a real isolate).
- Real Firebase ID tokens (tests use locally generated RS256 tokens
  against a mock JWKS) and the real service-account token minting
  (tests use a locally generated key + mocked token endpoint).
- Real Firestore membership reads (tests use mocked REST responses).
- Real handler time `T` per message (needed for the duration math) —
  only the load test against the deployed Worker measures it.
- Reconnection / multi-phone behaviour, and the 20–30-rider room
  under real network conditions.
- `wrangler deploy --dry-run` validates config + bundling only; it
  proves nothing about runtime behaviour.

## Troubleshooting

- `401 invalid token` on connect: the Firebase ID token is expired
  (they last 1 h) — the client must refresh it (`getIdToken(true)`)
  before opening the socket. The Worker never accepts a token it
  cannot verify.
- `403 not a team member`: the rider's uid is not in
  `teams/{teamId}.members` — check the join/approve flow in Firestore.
- `404 team not found`: `teamId` is not an existing team owner's uid.
- `503 membership check unavailable`: the service-account secret is
  missing/malformed or the token endpoint failed — check
  `wrangler secret list` and re-run `wrangler secret put
  CF_SERVICE_ACCOUNT_JSON`.
- No `state` snapshot on join: the DO did not accept the socket — check
  `wrangler tail` for the room's errors.
