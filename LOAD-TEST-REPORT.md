# Load Test Report — Rider Team live GPS on Cloudflare Durable Objects

Date: 2026-12-06. Gate before ANY Cloudflare deployment. All numbers below
are MEASURED, not modelled from guesses — except where explicitly marked
as arithmetic on top of a measured input.

## Verdict: GO (from the load-test side)

- 30 riders × 1 Hz in one room: **zero message loss** across 874,800+
  in-process messages (1,800 + 864,000 + 9,000) and 10/10 over real
  Miniflare sockets.
- Measured handler time **T ≈ 0.006 ms/message** (mean 0.0058–0.0059 ms,
  p95 0.0061 ms). The Free plan's 8 h/day duration budget breaks only
  if T exceeds ~120 ms/message — the measured value is ~20,000× below
  that. Even at 100× slower on edge hardware (0.6 ms), duration would
  be ~63 GB-s/day vs 13,000 free.
- **Free plan covers 30 riders × 1 Hz × 8 h/day: $0/month.**
  Paid 24 h/day for one room: **$5.45/month** (the $5 minimum + $0.45
  requests; duration $0).
- This is a simulation gate, NOT a production reliability claim: no real
  edge, no real hibernation wake, no real phones were involved (see
  § Limits).

## Method

Two harnesses, both local, nothing deployed to Cloudflare:

1. **In-process harness** — `scripts/test-load.mjs`. Drives the REAL
   `TeamRoom` class (`workers/src/team-room.js`) with the same mock
   DO/WebSocket surfaces as `scripts/test-workers.mjs`. A virtual clock
   drives simulated 1 Hz timing (rate limiting + snapshot throttle use
   it); real `performance.now()` measures handler CPU time. Counting
   sockets (no message retention) keep the 8 h run memory-bounded.
   The 8-hour run executes 864,000 messages back-to-back (~6 s wall)
   — the per-message cost is constant, so no extrapolation is needed
   for T, loss, or storage writes; only wall-clock time is compressed.
2. **Miniflare real-socket smoke test** — `scripts/test-miniflare-smoke.mjs`
   (with `workers/test-entry.mjs` + `workers/wrangler.test.toml`,
   TEST-ONLY: the test entry bypasses Firebase auth via `?uid=`).
   Runs `wrangler dev --local`, opens REAL WebSocket connections from
   Node, and checks the real upgrade path, state snapshot, broadcast,
   10× 1 Hz delivery, and leave broadcast.

## Measured results

### Phase 1 — 60 s slice, 30 riders × 1 Hz (1,800 msgs, retaining sockets)
- Sent 1,800, accepted 1,800, expected receives 52,200, actual 52,200, **loss 0**.
- Handler: mean 0.0113 ms, p50 0.0062 ms, p95 0.0229 ms, max 1.10 ms
  (first-run JIT warm-up; steady-state phases are ~0.006 ms).
- Storage writes ≤ 3 (throttled snapshots only). Room holds 30 latest
  locations; presence = 30 live riders.

### Phase 2 — Burst, all 30 send at the same virtual ms
- All 30 accepted. Handler mean 0.0193 ms, max 0.1071 ms (< 50 ms bound).

### Phase 3 — Reconnect + partition + malformed input
- 5 riders close + rejoin: presence 25 → 30, no ghost locations.
- One rider silent 30 s: keeps last loc, resumes on first re-sent loc
  (resume handler 0.010 ms).
- 100 malformed messages: room keeps running, no crash.

### Phase 4 — 8-hour equivalent, 30 × 1 Hz × 8 h = 864,000 msgs
- Sent 864,000, accepted 864,000, **loss 0**. Storage puts **960**
  (exactly 28,800 s ÷ 30 s throttled snapshots — NOT one per message).
- Handler: **mean 0.0058 ms, p50 0.0054 ms, p95 0.0061 ms**,
  max 19.75 ms (single outlier, almost certainly GC; p95 unaffected).
- Wall 6.0 s, CPU 6.03 s (~144,000 msgs/s in-process), heap +38.8 MB
  (second run: +69.7 MB; both < 100 MB bound — the harness retains the
  864,000 handler-time samples, so most of this is the harness itself).

### Phase 5 — 300 s stability slice (9,000 msgs)
- Handler mean 0.0054–0.0056 ms, p95 0.0054–0.0055 ms, max 0.13–1.22 ms,
  loss 0. No drift over time.

### Miniflare smoke (real sockets, localhost)
- Server starts; joiner receives state snapshot listing the 2 earlier
  riders (after they sent locs — state lists riders WITH a location;
  presence alone is a `join` message).
- Broadcast reaches B and C; sender gets no echo; coordinates intact.
- 10 × 1 Hz locs: 10/10 delivered to B.
- Leave broadcast reaches B on close.
- Local socket round-trip is bounded by the 500 ms test wait; real
  delivery was within it (localhost RTT is ~1 ms — NOT an edge number).

## Cost, from MEASURED T (mean 0.0058 ms/msg; p95 0.0061 ms — same verdict)

Billing facts (verified against the official Cloudflare docs, 2026-12-06):
incoming WS messages bill 20:1; outgoing WS messages FREE; incoming
protocol pings FREE; creating a WS connection = 1 request; DO requests
Free 100,000/day, Paid 1M/month included then $0.15/million; DO duration
Free 13,000 GB-s/day, Paid 400,000 GB-s/month included then $12.50/million
GB-s, billed at 128 MB (0.125 GB) per active object; hibernating objects
are NOT billed for duration; Workers Paid is a $5/month minimum;
billable usage rounds UP to the next billable unit; DO storage (SQLite)
rows written 100,000/day free.

### Free plan — 30 riders, 8 h/day
- Requests: 864,000 incoming/day ÷ 20 = **43,200/day vs 100,000 free → UNDER**.
- Duration: 864,000 × 0.0000058 s × 0.125 GB = **0.63 GB-s/day vs 13,000 free → UNDER**.
- **Total: $0/month. Free covers it.**
- Break-even: duration breaks only if T > ~120 ms/message.

### Paid plan — 30 riders, 24 h/day (one room)
- Requests: 2,592,000/day ÷ 20 = 129,600/day → 3,888,000/month;
  billable 2,888,000 → rounded 3,000,000 × $0.15 = **$0.45**.
- Duration: 2,592,000 × 30 × 0.0000058 × 0.125 = **57 GB-s/month vs 400,000 included → $0.00**.
- **Total: $5.00 minimum + $0.45 + $0.00 = $5.45/month.**

### Monthly cost table (Paid, 24 h/day, mean T)

| Rooms (×30 riders) | Requests/month | Requests $ | Duration GB-s/month | Duration $ | Total/month |
|---|---|---|---|---|---|
| 1 | 3,888,000 | $0.45 | 57 | $0.00 | **$5.45** |
| 2 | 7,776,000 | $1.05 | 114 | $0.00 | **$6.05** |
| 5 | 19,440,000 | $2.85 | 286 | $0.00 | **$7.85** |
| 10 | 38,880,000 | $5.70 | 571 | $0.00 | **$10.70** |

(The 1M-request and 400,000 GB-s inclusions apply ONCE per account,
not per room. Duration stays $0 throughout because the handler is so
cheap; requests dominate.)

### Free plan, multiple rooms, 8 h/day
- Requests scale per room against the single 100,000/day limit:
  2 rooms = 86,400/day → UNDER (Free covers it);
  3 rooms = 129,600/day → OVER (needs Paid). Duration is negligible
  in all cases (0.63 GB-s/day per room).

### Reconnection overhead
- 2 reconnects/rider/day × 30 = 60 requests/day (negligible vs 43,200).
- Bad-network day, 20 reconnects/rider/day × 30 = 600 requests/day
  (negligible). Each reconnect re-sends the join state snapshot
  (outgoing, free). Storage is negligible for ephemeral state (960
  snapshot writes/day at 8 h; 5 GB free storage is effectively untouched).

## What this does NOT prove (honest limits)

- **No real edge.** T was measured on this VM's Node (fast server CPU),
  not on Cloudflare's isolates. Margin is ~20,000×, so this is very
  unlikely to change the verdict — but the first real deploy should
  check `wrangler tail` / analytics for actual handler time.
- **No real network RTT.** In-process "latency" is handler time
  (~0.006 ms). Real end-to-end = handler + edge network RTT, typically
  tens of ms on mobile data. Unmeasured here.
- **No real hibernation wake.** Miniflare simulates the runtime; a real
  isolate eviction + wake (snapshot restore) is untested. The design
  rebuilds state from re-sent locs within ~1 s, which the in-process
  eviction test covers logically, not on the edge.
- **No real phones / GPS.** 1 Hz sampling, battery cost, and real
  reconnect behaviour on Android are unmeasured.
- **No production reliability claim.** Simulation only. The first real
  deployment should run with 3 riders first, watch analytics, then
  scale to 20–30.

## Reproduce

```bash
node scripts/test-load.mjs            # in-process gate (~7 s)
node scripts/test-miniflare-smoke.mjs # real-socket smoke (~15 s, needs workers/node_modules)
npm test                              # full suite (includes test-load)
```
