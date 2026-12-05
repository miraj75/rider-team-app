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
`.github/workflows/build-apk.yml`: it installs Node 20 + JDK 17 +
Android SDK 34, regenerates the Capacitor Android project, runs
`./gradlew assembleDebug`, and commits the APK to
`releases/RiderTeamApp-debug.apk` (with `[skip ci]` so it does not loop).

Download it (no login needed for a public repo):

https://github.com/miraj75/rider-team-app/raw/main/releases/RiderTeamApp-debug.apk

Install on Android: download the file → tap it → allow "Install unknown
apps" for the browser/files app if asked → Install. It is a **debug**
(unsigned) APK: fine for sideloading and testing. A signed release build
for the Play Store needs signing keys set up later.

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
