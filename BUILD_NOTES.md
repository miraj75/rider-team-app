# BUILD NOTES — Rider Team

Built 2026-12-05. Code only: no GitHub repo created, nothing pushed,
nothing deployed, no credentials/tokens used. All tests below ran locally.

## What was built

- Static frontend (`index.html`, `app.js`, `style.css`) — Bengali, mobile-first,
  4 tabs (লাইভ ম্যাপ / টিম / আজকের রুট / প্রোফাইল), Leaflet + OSM, OSRM routing.
- Node serverless API under `api/` — 9 files, 14 operations, scrypt password
  hashing, 32-byte hex session tokens, storage abstraction in `api/_store.js`
  (Vercel Blob when `BLOB_READ_WRITE_TOKEN` is set, else local JSON files
  under `/tmp/rider-team-data` for dev/tests only).
- Capacitor 7 wrapper in `capacitor/` — app id `com.ciaoitaly.riderteam`,
  name "Rider Team", `server.url = https://rider-team-app.vercel.app`,
  foreground location permissions only (fine + coarse, NO background
  location). Generated `android/` project is committed so CI can build it.
- GitHub Actions workflow `.github/workflows/build-apk.yml` — push to main
  or manual dispatch; Node 20, JDK 17, Android SDK (android-34,
  build-tools 34.0.0), `npx cap sync android`, `./gradlew assembleDebug`,
  artifact `RiderTeamApp-debug-apk`. No signing, no secrets.

## Test results (local, no credentials)

- `node --check` on every `api/*.js`, `app.js`, `scripts/*.mjs`: all OK.
- `node scripts/test-api.mjs`: **29 passed, 0 failed.** Full flow verified:
  signup miraj + sakib, duplicate username rejected (409), wrong password
  rejected (401), login + getsession OK, B requests join by username "miraj",
  A sees 1 pending request, B NOT visible before approval, A approves,
  B is a member (both sides), B posts 5 locations (delivery on), A sees B
  live with todayKm ≈ 0.44 km, history returns matching km + ≥5 route points,
  stop-detector unit check (5-min cluster within 50 m = 1 stop), A removes B,
  B no longer visible / no longer lists the team, stored user record contains
  no plaintext password.
- Static frontend served locally (`node scripts/serve.mjs`): `/` → 200,
  `app.js` → 200, `style.css` → 200; Leaflet 1.9.4 CDN + OSM tiles + OSRM
  references present.
- NOT verified here (needs deploy / CI): live Vercel URL, Blob backend in
  production, Gradle APK build (no JDK/Android SDK on this machine — CI
  provides them), GPS behaviour on a real phone.

## Expected public URL

https://rider-team-app.vercel.app

## DEPLOY checklist (for the parent agent)

1. Create the GitHub repo and push this directory as-is (root of the repo).
2. Vercel → Add New Project → import the repo.
   - Framework preset: **Other** (static, no build step).
   - Build command: none. Output directory: none (repo root).
   - No env vars to type by hand.
3. Vercel → Storage → Create Blob store → link it to this project.
   Vercel sets `BLOB_READ_WRITE_TOKEN` automatically — verify it appears
   in Project Settings → Environment Variables.
4. Deploy. Confirm the URL is https://rider-team-app.vercel.app
   (if Vercel assigns a different name, update
   `capacitor/capacitor.config.json` → `server.url`, run
   `npx cap sync android` in `capacitor/`, commit, push).
5. Push to `main` → Actions tab → "Build APK" run → download the
   `RiderTeamApp-debug-apk` artifact (debug APK, unsigned — fine for
   sideloading/testing; a release build needs signing setup later).
6. Smoke-test on the live URL: sign up two accounts, join by username,
   approve, turn delivery on, check the map, history, and the APK install.


## Note (2026-12-05): android/ is NOT committed
`capacitor/android/` contains binary assets (icons, splash PNGs, gradle-wrapper.jar)
that cannot be pushed through the GitHub connector, so it is git-ignored. The
CI workflow runs `npx cap add android` (if missing) + `npx cap sync android`
to regenerate it, builds the debug APK, and commits the finished APK to
`releases/RiderTeamApp-debug.apk` (with `[skip ci]`) so it can be downloaded
straight from GitHub: https://github.com/miraj75/rider-team-app/raw/main/releases/RiderTeamApp-debug.apk
