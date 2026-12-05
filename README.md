# Rider Team — রাইডার টিম

Bengali, mobile-first live-map app for delivery rider teams. Riders sign up,
form teams by username, share live location only with teammates while delivery
mode is on, get alerts when a teammate comes close, navigate to each other on
real roads, and review each day's route and stops.

**No demo/fake riders.** The app starts empty — only real accounts exist.

## Features (বৈশিষ্ট্য)

- **Auth** — sign up with name + unique username + password; log in with
  username + password. Session token in `localStorage`. Passwords are hashed
  server-side with Node `crypto.scrypt` (salted); plaintext is never stored
  or logged. Session tokens are random 32-byte hex, server-side, 30-day expiry.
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
- **Navigation** — tap a marker or rider row → profile card with live
  distance → "Navigate" → real road route from the free OSRM API
  (`router.project-osrm.org`, no key), blue polyline, distance + ETA banner,
  re-routes as you move, "পৌঁছে গেছো" within 80 m, "শেষ করো" ends it.
  "Open in Google Maps" link included. OSRM failure → straight-line fallback.
- **History (আজকের রুট)** — date picker; per rider per day: total km, stop
  count, stop timeline, and the day's route drawn on the map. Stops =
  stayed ≥ 3 min within 50 m.
- **Battery saver** — adaptive updates: stationary every 5 min (or fully
  paused when Battery Saver is on); moving every 25 m / 45 s; teammate
  nearby every 5 s high-accuracy; far every 60 s low-accuracy; delivery off
  = tracking fully off. Live engine panel shows mode, interval, countdown
  to next update, and estimated battery use (%/hour).

## Repo layout

```
index.html  app.js  style.css   Static frontend (no build step)
api/                        Vercel serverless functions (Node, CommonJS)
  _store.js                 Storage abstraction (Vercel Blob | local JSON files)
  _lib.js                   Auth, scrypt hashing, haversine, notifications
  signup.js  login.js  session.js  logout.js
  team.js                   getteamstate, renameteam, removemember, leaveteam
  join.js                   requestjoinbyusername, respondtorequest
  location.js               updatelocation, getliveteam
  history.js                getdayhistory
  notifications.js          getnotifications, markread
capacitor/                  Capacitor Android wrapper (loads the live web app)
  capacitor.config.json     server.url = https://rider-team-app.vercel.app
  android/                  Generated native project (committed for CI)
  www/                      Minimal fallback page (redirects to the live app)
.github/workflows/build-apk.yml   CI: builds the debug APK on push to main
scripts/test-api.mjs        End-to-end API test (local file store, no network)
scripts/serve.mjs           Tiny static server for local frontend checks
```

## API operations (14)

`signup`, `login`, `getsession`, `requestjoinbyusername`, `respondtorequest`,
`updatelocation`, `getliveteam`, `getdayhistory`, `getteamstate`,
`removemember`, `leaveteam`, `renameteam`, `logout`, `getnotifications`.

Server-enforced location rules: `updatelocation` stores the latest fix and
appends to today's track only if moved ≥ 10 m or ≥ 45 s since the last point.
`getliveteam` returns only riders who share a team with me AND have delivery
mode on AND a fix within the last 10 minutes, plus today's km per rider and
my pending-request count. History km = haversine over consecutive points.

## Storage

`api/_store.js` — when `BLOB_READ_WRITE_TOKEN` is set, data lives in Vercel
Blob, one blob per entity (no shared file, so no write conflicts):
`user:<username>`, `session:<token>`, `team:<ownerUsername>`,
`loc:<username>`, `track:<username>:<YYYY-MM-DD>`, `notifs:<username>`.
When it is NOT set, a local JSON-file store under `/tmp/rider-team-data`
(local dev / tests only — never committed).

## Run locally

```bash
npm install
npm test            # end-to-end API test (29 checks, local file store)
npm run dev         # static frontend on http://localhost:8080
# API functions locally need Vercel CLI:  npx vercel dev
```

No secrets, no API keys anywhere in the repo. The Blob token comes only
from the `BLOB_READ_WRITE_TOKEN` env var at deploy time.

## Deploy (Vercel)

1. Push this repo to GitHub, import it in Vercel.
2. Framework preset: **Other** (static — no build step). No build command,
   no output directory override.
3. Create a Blob store in Vercel (Storage → Blob) and link it to the project
   — Vercel sets `BLOB_READ_WRITE_TOKEN` automatically.
4. Deploy. Expected public URL: **https://rider-team-app.vercel.app**
   (the Capacitor wrapper already points at this URL; if Vercel gives a
   different URL, update `capacitor/capacitor.config.json` → `server.url`
   and re-run `npx cap sync android`).
5. Push to `main` → GitHub Actions builds the debug APK → download it from
   the workflow run's **RiderTeamApp-debug-apk** artifact.

## Android wrapper

`capacitor/` is a Capacitor 7 project, app id `com.ciaoitaly.riderteam`,
app name "Rider Team". It loads the public web app URL (no bundled web app
beyond a tiny redirect fallback). Location permissions: fine + coarse,
foreground only — **no background location**. Build locally (needs JDK 17 +
Android SDK):

```bash
cd capacitor && npm ci && npx cap sync android && cd android && ./gradlew assembleDebug
```

---

# Rider Team — রাইডার টিম (বাংলা)

ডেলিভারি রাইডারদের টিমের জন্য বাংলা লাইভ-ম্যাপ অ্যাপ। সাইন আপ করুন, ইউজারনেম
দিয়ে টিমে যোগ দিন, ডেলিভারি চালু থাকলে শুধু টিমের সদস্যরাই আপনার লাইভ
অবস্থান দেখতে পাবে, কাছাকাছি এলে সতর্কতা পাবেন, একে অপরের কাছে রাস্তা ধরে
নেভিগেট করতে পারবেন, আর প্রতিদিনের রুট ও থামার ইতিহাস দেখতে পারবেন।

কোনো ডেমো রাইডার নেই — শুধু আসল অ্যাকাউন্ট। পাসওয়ার্ড সার্ভারে হ্যাশ করে
রাখা হয়, কখনো খোলা অবস্থায় সংরক্ষণ করা হয় না। ম্যাপে OpenStreetMap
ব্যবহার করা হয়েছে — কোনো API কী লাগে না।
