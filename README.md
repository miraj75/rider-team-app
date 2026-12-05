# Rider Team — রাইডার টিম

Bengali, mobile-first live-map app for delivery rider teams. Riders sign up,
form teams by username, share live location only with teammates while delivery
mode is on, get alerts when a teammate comes close, navigate to each other on
real roads, and review each day's route and stops.

**No demo/fake riders.** The app starts empty — only real accounts exist.

**Host: Cloudflare Pages (free, no card, no API key).**
Public URL: **https://rider-team-app.pages.dev**
Backend: `_worker.js` (Pages advanced-mode Worker) + one Workers KV
namespace (`RIDER_TEAM_KV`). No Vercel, no Google Maps key.

## Features (বৈশিষ্ট্য)

- **Auth** — sign up with name + unique username + password; log in with
  username + password. Session token in `localStorage`. Passwords are hashed
  server-side with PBKDF2-SHA256 via WebCrypto (100,000 iterations, random
  salt); plaintext is never stored or logged. Session tokens are random
  32-byte hex, server-side, 30-day expiry.
- **Teams** — signing up auto-creates your own team. Team tab: rename your
  team, copy-username button (`@username` শেয়ার করুন), member list, incoming
  join requests with Approve / Reject, remove-member (owner only), leave-team,
  outgoing requests with status (অপেক্ষমাণ / অনুমোদিত / প্রত্যাখ্যাত).
- **Join by username** — enter another rider's username → join request →
  that team owner approves → you become a member. No approval = no
  membership, no location visibility.
- **Live map** — Leaflet + OpenStreetMap tiles (free, no API key, no Google
  Maps). Markers with rider names, live distance from me, moving/stopped
  status, alert-radius circle (slider 200–1000 m, default 500 m). When two
  teammates come within the radius, BOTH get an alert
  ("সাকিব তোমার কাছে আছে") — in-app toast + bell badge + notification list.
  Delivery-mode ON/OFF toggle: OFF = my location is not shared.
- **Navigation** — tap a rider's profile → Navigate → the real road route
  from you to them is drawn on the map (free OSRM routing, no key), with
  distance + ETA, plus a link to open the route in Google Maps.
- **Daily history** — per rider, per day: total km, route polyline on the
  map, stop timeline (stayed ≥3 min within 50 m = 1 stop). Date picker.
- **Battery saver** — adaptive location engine: still = updates almost stop,
  moving = every 25 m / 45 s; delivery off = tracking fully off. Live panel
  shows mode, next-update countdown and estimated battery use per hour.

## Files

```
index.html / app.js / style.css   static frontend (no build step)
_worker.js                        whole backend: 9 routes, 14 operations
capacitor/                        Android wrapper (Capacitor 7)
  capacitor.config.json           server.url = https://rider-team-app.pages.dev
  www/index.html                  fallback redirect to the live URL
.github/workflows/build-apk.yml   CI: builds debug APK on every push to main
scripts/test-worker.mjs           end-to-end test (30 checks, no credentials)
DEPLOY.md                         exact deploy steps (Cloudflare Pages + KV)
```

## API (all under /api/*, same origin)

| Route | Operations |
|---|---|
| `/api/signup` | signup |
| `/api/login` | login |
| `/api/logout` | logout |
| `/api/session` | getsession |
| `/api/team` | getteamstate, renameteam, removemember, leaveteam |
| `/api/join` | requestjoinbyusername, respondtorequest |
| `/api/location` | updatelocation, getliveteam |
| `/api/history` | getdayhistory |
| `/api/notifications` | getnotifications, markread |

## Local test (no account, no network)

```
npm test        # node scripts/test-worker.mjs — 30 checks
```

Local dev server (needs wrangler, no login needed for local mode):

```
npx wrangler pages dev . --port 8788 --kv RIDER_TEAM_KV
```

## Deploy

See [DEPLOY.md](DEPLOY.md). In short: create the KV namespace, create a
Cloudflare Pages project named `rider-team-app` connected to this repo, bind
the KV namespace as `RIDER_TEAM_KV`, deploy. The live URL is
https://rider-team-app.pages.dev. Every push to `main` then triggers the
GitHub Actions workflow, which builds the debug APK and commits it to
`releases/RiderTeamApp-debug.apk` — downloadable straight from GitHub:
https://github.com/miraj75/rider-team-app/raw/main/releases/RiderTeamApp-debug.apk
