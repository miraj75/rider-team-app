# DEPLOY — Rider Team on Firebase (free Spark plan)

Everything below is free on Firebase's free (Spark) plan. No card needed
for Auth, Firestore, or Hosting. The app has no backend server and no
Cloud Functions — the frontend talks to Firebase Auth + Firestore directly
through the Web SDK, and Firestore rules enforce who can read/write what.

## 0. Prerequisites

- GitHub repo: https://github.com/miraj75/rider-team-app (public)
- Google account: mirajxlx28@gmail.com (the user's account)
- This code, tested locally (34/34 checks — see BUILD_NOTES.md)

## 1. Create the Firebase project (phone — Firebase console)

1. Open https://console.firebase.google.com and sign in as
   **mirajxlx28@gmail.com**.
2. **Add project** → project name **`rider-team-app`** → Continue.
   (Google Analytics: turn it OFF — the app does not use it.)
3. **Build → Authentication → Get started → Sign-in method →
   Email/Password → Enable → Save.**
   (Users sign in with a username, never an email — the app maps
   `username` to a synthetic email `username@riderteam.app` internally.)
4. **Build → Firestore Database → Create database → Start in
   production mode → location `eur3` (Europe) → Enable.**
   (The repo's `firestore.rules` will replace the default rules on deploy.)
5. **Build → Hosting → Get started.** (Nothing to configure here yet.)

## 2. Copy the web app config into the code (one-time)

1. Firebase console → **Project settings (gear) → General →
   Your apps → Web app (`</>`)** → nickname `Rider Team` → Register app.
2. Copy the `firebaseConfig` values shown.
3. Open `public/firebase-config.js` in the repo and replace the
   `PASTE_YOUR_...` placeholders with the real values
   (`apiKey`, `authDomain`, `projectId`, `storageBucket`,
   `messagingSenderId`, `appId`). Commit that change to `main`.
   These are public client identifiers, not secrets — security comes
   from Firestore rules + Firebase Auth. Never put a service-account
   key or Admin SDK credential in the repo.

If the project id ends up different from `rider-team-app`, also update:
- `capacitor/capacitor.config.json` → `server.url`
- `capacitor/www/index.html` → the redirect URL
- `.firebaserc` → `projects.default`

## 3. Deploy (needs `firebase login` — do it from the agent/browser)

From the repo root, after signing in with `firebase login`
(as mirajxlx28@gmail.com):

```bash
firebase deploy
```

That deploys Hosting (`public/`) and Firestore rules (`firestore.rules`)
together. Or deploy only one part:

```bash
firebase deploy --only hosting
firebase deploy --only firestore:rules
```

## 4. Confirm the live URL

Expected URL (project id `rider-team-app`):

**https://rider-team-app.web.app**

- Open it in a browser: the Rider Team signup screen must load.
- Smoke test:
  1. Sign up two accounts (e.g. `miraj` and `sakib`).
  2. `sakib` sends a join request to `miraj` by username.
  3. `miraj` approves it in the Team tab.
  4. `sakib` turns delivery ON and the app posts a location.
  5. `miraj` sees `sakib` live on the map; History shows the route + km.

## 5. APK (automatic, once the code is on `main`)

Every push to `main` triggers the GitHub Actions workflow
`.github/workflows/build-apk.yml`: it installs Node 20 + JDK 21 +
Android SDK 34, regenerates the Capacitor Android project, runs
`./gradlew assembleDebug`, and commits the APK to
`releases/RiderTeamApp-debug.apk` (with `[skip ci]` so it does not loop).

Download it (no login needed for a public repo):

https://github.com/miraj75/rider-team-app/raw/main/releases/RiderTeamApp-debug.apk

Install on Android: download the file → tap it → allow "Install unknown
apps" for the browser/files app if asked → Install. It is a **debug**
(unsigned) APK: fine for sideloading and testing. A signed release build
for the Play Store needs signing keys set up later.

## 6. Background location (app closed / phone locked)

The APK's WebView stops running JavaScript when the app is
backgrounded, so the foreground engine in `public/app.js` cannot keep
sharing. A **local Capacitor plugin** (`plugins/rider-background-location/`,
wired through `capacitor/package.json` as a `file:` dependency) runs a
native Android foreground service that sends fixes itself:

- **Plugin** (`RiderBackgroundLocationPlugin.java`): `start/stop/
  isRunning`, runtime-permission requests (fine, then background), and
  the two Settings screens Android requires (see §7).
- **Service** (`RiderLocationService.java`): `START_STICKY`, persistent
  Bengali notification ("Rider Team — লোকেশন শেয়ার চালু আছে", with a
  Stop action), restarts after a reboot (`BootReceiver`, params kept in
  app-private `SharedPreferences`).
- **Fixes** (`FirestoreRest.java`): `FusedLocationProviderClient`,
  60 s interval / 30 s fastest / 25 m displacement, high accuracy.
  Each fix PATCHes `locations/{uid}` and appends a track point to
  `tracks/{uid_YYYY-MM-DD}` through the Firestore REST API with the
  user's own ID token (refreshed via the Secure Token API on expiry),
  recomputing `sharedWith` fresh every fix — the same shapes and the
  same ≥10 m / ≥45 s track gate as the web `updateLocation`. It also
  sends the same `nearby` notification items as the web client when a
  teammate comes within the alert radius (5-minute cooldown per
  teammate). No `firestore.rules` change was needed: the service writes
  only the user's own docs, exactly as the rules allow.
- **JS wiring** (`public/app.js` + `public/firebase-adapter.js`):
  turning Delivery ON requests fine location, then background
  location, then battery-optimisation exemption, then starts the
  service with the user's tokens (from `auth.currentUser`). Turning it
  OFF stops the service (best-effort final write sets
  `deliveryOn=false`). On login, if the server location doc says
  Delivery was ON (or a service was persisted as running), the toggle
  is restored and the service restarts. If the plugin is absent
  (plain web / desktop), the app works exactly as before,
  foreground-only, with zero errors.
- **Battery:** the service only runs while Delivery is ON. 60 s /
  25 m updates cost roughly ~1–2%/hour in practice (one GPS fix +
  a few small HTTPS requests per minute); the foreground engine is
  unchanged and may also send while the app is open — a small, bounded
  duplication.
- **Build:** `npx cap sync` picks the plugin up automatically
  (verified locally: `capacitor.settings.gradle` includes
  `:rider-background-location`, `capacitor.plugins.json` lists the
  plugin class). The workflow's manifest step also injects
  `ACCESS_BACKGROUND_LOCATION`, `FOREGROUND_SERVICE`,
  `FOREGROUND_SERVICE_LOCATION`, `RECEIVE_BOOT_COMPLETED` and
  `REQUEST_IGNORE_BATTERY_OPTIMIZATIONS`. The Java was **not**
  compiled on the dev VM (no JDK/Android SDK there) — the CI
  `assembleDebug` run is the compile gate; check it before handing
  the APK to riders.

## 7. Phone-side steps (each rider, once)

Background sharing needs two Android permissions that no dialog can
grant on its own:

1. **Location → "Allow all the time":** turn Delivery ON → allow the
   location dialog → when the app opens Settings, choose
   **Location → Allow all the time** ("সবসময় অনুমতি দিন"), then come
   back to the app — it retries the start automatically. (Android 10
   shows the choice in a dialog; Android 11+ only in Settings.)
2. **Battery optimisation off:** the app opens the system prompt
   ("Allow app to always run in background?") — tap **Allow**. Without
   this, Android may kill the service while the phone is idle.
3. Keep Delivery ON. The notification "Rider Team — লোকেশন শেয়ার
   চালু আছে" in the status bar means background sharing is running;
   its "বন্ধ করুন" action stops it.

## Notes / honest limits

- **Accounts do not carry over** from the Cloudflare/Space versions
  (neither was ever deployed with live users) — everyone signs up fresh
  on the Firebase URL. Passwords are hashed by Firebase Auth itself.
- **No Cloud Functions on the free plan.** The join/approve flow is
  enforced by the client API + Firestore rules (only a team owner can
  write their team doc; locations/tracks are readable only by the owner
  or teammates listed in `sharedWith`). Full server-side enforcement
  (e.g. "members may only be added after an approved request") needs
  Cloud Functions, which needs the Blaze (pay-as-you-go) plan — a
  future hardening step, not a free-plan feature.
- The day boundary uses UTC, same as the earlier versions. History
  dates are shown in the phone's local time.
- Firestore free limits (50k reads / 20k writes / 20k deletes per day)
  are far above a small rider team.
- **Emulator note:** on this particular VM the Firebase emulators'
  Firestore transport is broken (JS SDK `RST_STREAM`, REST `500 http2
  exception` on every request, while the Auth emulator works fine).
  The logic was therefore verified with the in-memory mock test
  (`npm test`, 34/34). `scripts/test-emulator.mjs` is included so the
  same flow can be re-run against real emulators on a normal machine.
