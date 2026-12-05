# BUILD NOTES — Rider Team, Cloudflare version (v1.1.0, 5 Dec 2026)

## What changed vs the Vercel version (v1.0.0)

- **Host: Cloudflare Pages instead of Vercel.** Public URL is now
  `https://rider-team-app.pages.dev` (deterministic: Pages project name
  `rider-team-app`). No Vercel Blob, no `vercel.json`, no `api/` folder.
- **Backend: one Worker file `_worker.js`** (Pages advanced mode) instead of
  9 Vercel serverless functions. Same 9 routes, same 14 operations, same
  request/response shapes — the frontend (`app.js`) is unchanged except for
  its header comment.
- **Storage: Workers KV** (one namespace, binding `RIDER_TEAM_KV`) instead of
  Vercel Blob. Same key scheme (`user:<u>`, `session:<t>`, `team:<o>`,
  `loc:<u>`, `track:<u>:<date>`, `notifs:<u>`).
- **Passwords: PBKDF2-SHA256 via WebCrypto** (100,000 iterations, random
  16-byte salt) instead of Node `crypto.scrypt`, which does not exist in the
  Workers runtime. Stored format: `pbkdf2:<saltHex>:<hashHex>`.
  Consequence: accounts from the Vercel draft do not carry over — but that
  draft was never deployed, so there were no live users.
- **Capacitor:** `server.url` is now `https://rider-team-app.pages.dev`
  (was `https://rider-team-app.vercel.app`). Same app id
  `com.ciaoitaly.riderteam`, same name "Rider Team".
- **Days use UTC** on the server (Workers run on UTC; the Vercel draft did
  too). History dates display in the phone's local time.

## Repo state found on GitHub (verified 5 Dec 2026, ~18:32 CET)

The user's upload to https://github.com/miraj75/rider-team-app is
**incomplete and flattened** — it is NOT the code that was prepared:

- Present at repo root (2 commits: "Initial commit" 17:12 UTC,
  "Add files via upload" 17:24 UTC): `README.md` (real) and `index.html`
  (596 bytes — only a redirect to the never-deployed Vercel URL, NOT the
  real 9,336-byte frontend), `style.css`, `BUILD_NOTES.md`, plus flattened
  Android asset files (`AndroidManifest.xml`, `MainActivity.java`,
  `ic_launcher*.png/xml`, `splash.png`, `strings.xml`, …) that belong in
  `capacitor/android/app/src/main/…`.
- **Missing entirely:** `app.js`, `api/` (all 9 files), `capacitor/`
  (config, package.json), `.github/workflows/build-apk.yml`,
  `package.json`, `vercel.json`, `scripts/`.
- Consequence: as uploaded, the repo cannot deploy (no backend) and the
  APK workflow never ran. The user must replace the repo contents with the
  zip in `workspace/goals/goal/files/rider-team-app-cloudflare.zip`, which
  preserves the folder structure. Upload it from a computer by dragging
  the extracted folder onto the repo page (GitHub preserves structure on
  desktop Chrome); phone "Upload files" flattened the folders last time.
  `capacitor/android/` is deliberately NOT in the zip — CI regenerates it.

## Test results (local, no credentials, no network)

- `node scripts/test-worker.mjs`: **30 passed, 0 failed.** Full flow:
  signup miraj + sakib, duplicate username 409, wrong password 401, login +
  getsession, join-by-username, pending count 1, NOT visible before
  approval, approve, member listed, 5 location posts (delivery on),
  todayKm 0.55 km, live view matches, history 5 points / 0.55 km / 0 stops,
  proximity alert fires both ways + notification created, remove member,
  no longer visible, logout kills the session (401), stored user has a
  PBKDF2 hash and no plaintext password. Static `/` and `/app.js` serve 200.
- `wrangler pages dev` (real runtime, local KV) + curl smoke test: GET /
  → 200, signup ×2, join, approve, 5 location posts → todayKm 0.554 km,
  getliveteam shows sakib at 0.55 km, history 5 points / 0.55 km. All pass.
- One test expectation was corrected during testing (my arithmetic, not a
  bug): 4 diagonal 0.001° hops are ~0.55 km, not ~0.44 km.
- NOT verified (needs the Cloudflare connection): live Pages deploy,
  production KV binding, Gradle APK build in GitHub Actions, GPS behaviour
  on a real phone.

## Still blocked (needs the user / parent agent)

1. **Cloudflare connector is `not_connected`.** Wrangler is also not
   logged in (`wrangler whoami` → "You are not authenticated"). Deploy
   needs the Cloudflare account connected once (one tap, connect URL is in
   the parent agent's report), then: create KV namespace `rider-team-kv`,
   create Pages project `rider-team-app` from the repo, bind KV as
   `RIDER_TEAM_KV`, deploy. Full steps: DEPLOY.md.
2. **GitHub push from here still fails 403** ("Resource not accessible by
   integration") even though the App is set to All repositories. Do not
   retry `push-files` blindly. The adapted code is delivered as
   `rider-team-app-cloudflare.zip` for the user to upload (see "Repo state"
   above for the flattening warning).
3. **APK build** can only run after (a) the full code is in the repo and
   (b) the Pages URL is live. The workflow then builds on push to `main`
   and commits the APK to `releases/RiderTeamApp-debug.apk`.
