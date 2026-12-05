# Rider Team — রাইডার টিম

Food-delivery rider team app for friends. Bengali UI, mobile-first,
no build step. Free map, free backend, free hosting — no Google Maps
key, no card.

## Features

- **Accounts:** sign up / log in with a name + unique username + password.
  Firebase Auth hashes the password; the app never sees or stores it.
  (The username is mapped internally to `username@riderteam.app` —
  users never type an email.)
- **Teams:** every rider gets their own team. Others join by typing the
  owner's username; the owner approves (or rejects) in the Team tab.
  Members can be removed; members can leave a team.
- **Live map:** approved teammates see each other on a Leaflet +
  OpenStreetMap map (free, no API key), with live distance and
  moving/stopped status. Only teammates see you, only while Delivery
  mode is ON and your fix is fresh (< 10 min).
- **Proximity alerts:** when two teammates come within the radius
  (200–1000 m, default 500 m), both get a notification —
  e.g. "সাকিব তোমার কাছে আছে".
- **Navigation:** tap a rider → Navigate draws the real road route
  (free OSRM routing) with distance + ETA, plus a Google Maps link.
- **Daily history:** per rider, per day — total km, route drawn on the
  map, stops (≥ 3 min within 50 m), date picker.
- **Battery saver:** adaptive tracking — still: update every 5 min
  (or paused with saver on); moving: every 25 m / 45 s; far away:
  low-accuracy, every 60 s. Delivery OFF stops tracking completely.

## Tech

- Frontend: `public/` — plain JS (ES modules), Leaflet + OSM, OSRM.
- Backend: Firebase Auth (email/password) + Firestore. No server code,
  no Cloud Functions. All logic lives in `public/firebase-api.js`
  (pure functions over a small store interface); `public/firebase-adapter.js`
  implements that interface with the real Firebase Web SDK.
- Firestore rules (`firestore.rules`): signed-in only; own docs only;
  team docs writable only by the owner; locations/tracks readable only
  by the owner or teammates listed in `sharedWith`.
- Hosting: Firebase Hosting (`firebase.json`, `public/`).
- Android: Capacitor wrapper (`capacitor/`, app id
  `com.ciaoitaly.riderteam`) pointing at the Hosting URL. GitHub
  Actions (`.github/workflows/build-apk.yml`) builds a debug APK on
  every push to `main` and commits it to `releases/`.

## Layout

```
public/                  static site (Firebase Hosting)
  index.html             app shell (Bengali UI)
  app.js                 UI + map + GPS watch (imports the API below)
  firebase-api.js        all 14 operations (signup/login/teams/join/
                         location/history/notifications) — no Firebase imports
  firebase-adapter.js    store interface implemented with the Firebase SDK
  firebase-config.js     project config — FILL IN after creating the project
  style.css
firestore.rules          security rules
firebase.json            hosting + firestore + emulator config
capacitor/               Capacitor Android wrapper
.github/workflows/       build-apk.yml (debug APK on push to main)
scripts/
  test-firebase.mjs      logic test, in-memory mock store (npm test)
  test-emulator.mjs      same flow vs real emulators (needs Java + a normal machine)
```

## Run the tests

```bash
npm test    # node scripts/test-firebase.mjs — 34 checks, no credentials needed
```

## Deploy

See [DEPLOY.md](DEPLOY.md) — create the Firebase project
(`rider-team-app`, free Spark plan), enable Email/Password Auth and
Firestore, paste the web config into `public/firebase-config.js`,
then `firebase deploy`.
