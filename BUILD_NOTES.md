# BUILD_NOTES — Rider Team on Firebase (v2.0.0, 5 Dec 2026)

## What this is

Rebuild of the Rider Team app with **Firebase instead of Cloudflare**,
at the user's word ("firebase দিয়ে করো"). Same features and same
behaviour as the tested Cloudflare version (30/30), re-implemented on
Firebase Auth + Firestore + Hosting (all free Spark plan, no card).

## Architecture decisions (and why)

- **No backend server, no Cloud Functions.** The app is a static site
  (`public/`) that talks to Firestore directly through the Firebase Web
  SDK. This is the only design that fits the free Spark plan — Cloud
  Functions need the Blaze plan. Consequence, stated honestly in
  DEPLOY.md: the join/approve flow is enforced by the client API plus
  Firestore rules (owner-only team writes, `sharedWith` reads), not by
  a trusted server. A future Blaze-plan hardening step would move
  approve/remove/location-write checks into Functions.
- **Auth: Firebase Auth email/password, synthetic email.**
  The user only ever enters username + password. The app maps
  `username` → `username@riderteam.app` for Auth. Passwords are hashed
  by Firebase Auth (scrypt) — no password hash lives in Firestore at
  all (unlike the Cloudflare version, which stored PBKDF2 hashes).
  Sessions are Firebase Auth persistence, not localStorage tokens.
- **Username uniqueness:** a `usernames/{username}` claim doc, created
  inside a Firestore transaction at signup, plus a rules clause that
  forbids creating a claim that already exists (second layer).
- **Team-only visibility via `sharedWith`.** Every location/track write
  recomputes the writer's teammate uid list and stores it in the doc.
  Rules allow reads by the owner or by uids in `sharedWith`. The client
  API additionally only ever fetches teammates' docs.
- **Same business rules as the Cloudflare version:** track point kept
  only if moved ≥ 10 m or ≥ 45 s since the last point; live fix valid
  < 10 min; proximity alert cooldown 5 min; stops = ≥ 3 min within
  50 m; radius 200–1000 m (default 500); UTC day boundary.
- **Hosting URL:** `https://rider-team-app.web.app` (project id
  `rider-team-app`). This is the *expected* URL — it is only confirmed
  once the project is actually created. `capacitor.config.json` and
  `capacitor/www/index.html` already point there.
- **Capacitor `android/` is excluded** (`.gitignore` + workflow):
  CI regenerates it with `npx cap add android` + `cap sync`.

## Tests — what was verified, and what was not

- `npm test` (`scripts/test-firebase.mjs`, in-memory mock store):
  **34 passed, 0 failed.** Full flow: signup miraj + sakib →
  duplicate username 409 → wrong password 401 → login + session →
  join by username → pending → not visible before approval → approve
  → member → 5 location posts → todayKm ≈ 0.55 km → live view matches
  → history matches → nearby alert fires both ways + notification →
  non-teammate history 403 → remove → invisible → logout → session
  dead → no password stored in Firestore. Plus Firebase-specific
  checks: username claim doc, synthetic-email Auth account, team docs
  keyed by owner uid, `sharedWith` on location docs.
- `scripts/test-emulator.mjs` (real Auth + Firestore emulators, incl.
  rules checks: teammate read allowed, non-teammate/unauthenticated
  read denied) could **not** run on this VM: the Firestore emulator's
  transport is broken here — JS SDK gets `RST_STREAM` on every stream
  and the emulator REST API returns `500 http2 exception` on every
  request (the Auth emulator works fine; curl to the Firestore
  endpoint returns 200, so the emulator is up — its HTTP layer is
  what fails). This is an environment defect, not a code defect.
  The file is included so the same checks can run on a normal machine.
- Static checks passed: `node --check` on `firebase-api.js`,
  `firebase-adapter.js`, `firebase-config.js`, `app.js`; local HTTP
  serve returns 200 for `/`, `/app.js`, `/firebase-api.js`,
  `/firebase-adapter.js`, `/firebase-config.js`.
- **Not yet verified (needs the real project):** live Hosting URL,
  production Firestore + rules, real-phone GPS behaviour, the GitHub
  Actions Gradle APK build.

## Status at handover (5 Dec 2026, evening)

- ✅ Firebase code complete and tested (mock, 34/34) in
  `~/workspace/rider-team-app-firebase/` (+ zip in the goal's files).
- ❌ Firebase project NOT created — no Firebase connector exists and
  a subagent cannot use the browser. The user must create it on their
  phone (exact steps in DEPLOY.md §1–2) or the parent agent must do
  it via a browser task.
- ❌ NOT deployed to Firebase Hosting (needs the project + config).
- ❌ Code NOT in the GitHub repo yet (connector push still 403;
  needs the parent agent's browser upload route, as for the
  Cloudflare version) — so the Actions APK workflow has not run and
  **no APK exists yet**.
- Expected next steps, in order: (1) create Firebase project +
  enable Auth/Firestore, (2) paste web config into
  `public/firebase-config.js`, (3) upload the code to
  `miraj75/rider-team-app` (replacing the Cloudflare files, keeping
  the same structure), (4) `firebase deploy`, (5) live smoke test,
  (6) poll Actions for `releases/RiderTeamApp-debug.apk`.
