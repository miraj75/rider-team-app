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

## 8. Google (Gmail) sign-in + one-time username (6 Dec 2026)

- Auth screen has a white "Gmail দিয়ে লগইন করুন" button above the
  username/password form. Android uses the native
  `@capacitor-firebase/authentication` 7.5.0 plugin (Capacitor 7):
  `skipNativeAuth: true` in `capacitor.config.json`, so the plugin
  returns the Google ID token WITHOUT signing into native Firebase
  Auth, and the WebView JS SDK signs in with
  `signInWithCredential(GoogleAuthProvider.credential(idToken))`.
  Web/desktop falls back to the JS SDK redirect flow.
- After ANY Google sign-in, if the `users/{uid}` profile does not
  exist, the app shows a username-setup screen (name prefilled from
  the Google display name; username 3–20 chars, lowercase a–z + 0–9
  only, live availability check). Entry is blocked until it is set.
  The profile is created by the same transaction as password signup
  (username claim + user doc + own team + notifications).
- USERNAME IS IMMUTABLE: no UI, no API and (via firestore.rules)
  no write can change `users/{uid}.username` afterwards.
  Password login (miraj28 / zahir28 / raj28) is untouched.
- Native requirements (CI): `capacitor/google-services.json`
  (from the Firebase console — register Android app
  `com.ciaoitaly.riderteam` with the SHA-1 of
  `capacitor/debug.keystore`) and the committed debug keystore
  itself. The workflow copies both into `android/app/`, sets
  `rgcfaIncludeGoogle = true` (the plugin's Google SDKs are
  compileOnly without it) and signs debug builds with the committed
  keystore so the SHA-1 matches the console registration. The
  workflow FAILS with a clear message if google-services.json is
  missing. The google-services gradle plugin + classpath are already
  in Capacitor 7's generated Gradle files.
- Debug keystore SHA-1: `53:2E:06:01:9A:4F:9C:55:D3:35:E7:43:37:67:A0:DC:AA:51:06:ED`
  (SHA-256: `BF:17:67:1B:2B:34:85:76:8E:0E:2E:42:E8:D6:36:87:62:67:F3:97:AE:66:07:72:1D:99:9F:A7:53:E6:88:25`).
  Keystore: PKCS12, alias `androiddebugkey`, storepass/keypass
  `android`, dname `CN=Rider Team, OU=Rider Team, O=Rider Team, C=IT`.
  Debug-only — never use it for a Play Store release.

## 9. Map tiles + battery saver (6 Dec 2026)

- CARTO Voyager is DEAD: it now requires an API key and renders
  "API KEY REQUIRED" watermarks. Default tiles are now the keyless
  Esri World Street Map
  (`.../World_Street_Map/MapServer/tile/{z}/{y}/{x}` — Esri uses
  z/y/x order), OSM standard is the layers-button toggle.
  Resilience: if the active layer errors on more than 3 tiles, the
  app switches to OSM once and toasts that the map style changed.
- The battery-saver panel moved from the live-map tab to the Profile
  tab (same element ids — the engine wiring is unchanged).

## 10. Big map + OSM.de tiles + two-layer route (6 Dec 2026)

- Tiles: default is now tile.openstreetmap.de (OSM Carto style,
  keyless). Tested live on a real Rome z15 tile: white background,
  green parks, pale buildings, yellow main roads — closest free
  style to the clean reference map. Esri was dropped (washed-out
  beige). CARTO fastly light_all returns blank white tiles,
  Wikimedia osm-intl is HTTP 403, OSM standard is 403-blocked from
  this VM (usage-policy block) but stays as the layers-toggle /
  tileerror fallback for phones. Google/Apple tiles need a key.
- Layout (the white-gap bug): the battery-saver move left the live
  tab at a fixed 56dvh map + an empty rider list below it. Now
  #mainView is a flex column (height 100dvh), the active tab fills
  the rest and scrolls internally, and .map-wrap is flex:1 — the
  map fills the tab. invalidateSize() runs on tab switch, on
  enterApp (+100ms) and on window resize.
- Radius pill is now a static bar at the bottom of the map tab,
  directly above the bottom nav (same ids). Rider list is a
  bottom-sheet overlay on the map (handle bar, scrollable,
  max-height 32dvh) — same ids and row content.
- Route line (today's route + navigate): two-layer blue — #7fb3ff
  weight 9 underlay + #1a73e8 weight 5 core (drawRoute helper).
  OSRM road-snapping, raw fallback and direction arrows unchanged.

## 11. MapLibre GL JS migration (6 Dec 2026)

- Leaflet + raster tiles are GONE (no `leaflet` string left in the
  app). Map engine is now MapLibre GL JS **4.7.1** (v4 keeps WebGL1
  support for older Android WebViews; v5+ needs WebGL2), vendored
  locally at `public/vendor/maplibre-gl.js` + `maplibre-gl.css`
  (no CDN — the app must work in the Android WebView reliably).
  Installed via `npm install maplibre-gl@4` in the project root.
- Style: a real vector Style JSON, `public/positron-custom.json`,
  built from OpenFreeMap Positron by `scripts/build-map-style.mjs`
  (re-run it to rebuild from the live Positron style) with the
  user's exact light colour table — background #F8F9FA, local roads
  #FFFFFF with #DADCE0 outlines, residential #F8F9FA, main roads
  #FDE293, highways #F9AB00, buildings #F1F3F4, parks #C8EFD2,
  forests #B7E1C0, grass #DDF3E2, water #AECBFA, road labels
  #3C4043, secondary labels #70757A. No CSS filter — actual paint
  properties. Added a `highway_minor_casing` layer (white local
  roads with #DADCE0 outline) and `landcover_grass` /
  `landuse_grass` layers the base style lacks. LIGHT THEME ONLY —
  no dark mode. Verified by `scripts/check-map-style.mjs` (23
  colour assertions) and the official style-spec validator
  (@maplibre/maplibre-gl-style-spec, 0 errors).
- Provider is one constant per style in app.js (`MAP_STYLE_CUSTOM`
  = local positron-custom.json, `MAP_STYLE_BRIGHT` =
  https://tiles.openfreemap.org/styles/bright). The layers button
  toggles custom ↔ bright via `setStyle()`; custom sources/layers
  are re-applied on every `style.load` from S state. A 12 s
  watchdog switches to the other style once if a style fails to
  load, instead of a blank map. Attribution: OpenFreeMap + ©
  OpenStreetMap contributors (compact control).
- Both maps are MapLibre now (`initMap`, `initHistoryMap`):
  geofence is a 64-point GeoJSON circle polygon (fill 0.06 +
  outline), own position is a GeoJSON point with halo + core
  circle layers, rider name markers are HTML markers (same pills),
  routes are GeoJSON LineString sources with the two-layer blue
  (#7fb3ff width 9 underlay + #1A73E8 width 5 core), direction
  arrows are rotated HTML markers, start/end are default markers
  with popups. Original GPS coordinates are preserved in the
  stored track; OSRM road-snapping + raw fallback unchanged.
  `map.resize()` replaces Leaflet's `invalidateSize()` (tab
  switch, enterApp +100 ms, window resize).
- Layout unchanged (map flex:1, rider bottom-sheet, radius bar
  above the bottom nav, battery saver in Profile). No native /
  workflow changes — web-only, so installed apps pick this up on
  reload and no new APK is needed for the map swap.
- Unverified: real-phone WebGL rendering is the final gate — the
  user checks on his phone. If a very old phone has no WebGL at
  all, map creation shows a toast instead of crashing.

## 12. Map quality fix — road hierarchy + missing blue dot (6 Dec 2026)

### Road hierarchy (style rebuilt from the live Positron style)
- Verified against a REAL Torpignattara z14 vector tile (decoded
  20261122_124456_pt): transportation classes are motorway / trunk /
  primary / secondary / tertiary / minor / service / track / path;
  residential + living-street + pedestrian are class `minor` with a
  subclass; footway/cycleway are class `path`.
- The old style painted primary AND secondary AND tertiary all yellow
  (#FDE293) through one `highway_major` pair — in a dense Roman
  neighbourhood that made the whole map yellow. Now one casing+inner
  pair per class, in hierarchy order (tertiary < secondary < primary
  < trunk < motorway): motorway + trunk #F9AB00 (muted, narrower
  widths than before — old motorway inner went to 30 px at z20),
  primary #FDE293, secondary very pale grey #EDEFF1 with a clear
  #DADCE0 outline, tertiary / minor / service / track WHITE #FFFFFF
  with #DADCE0 outlines, path thin light grey. Only major roads look
  yellow. Widths are zoom-scaled (interpolate): z10-11 city + major
  roads, z12-13 main roads + neighbourhoods, z14-15 local + residential
  streets (minor appears only from z13.5), z16-18 buildings + small
  streets + detailed names.
- Parks #DDF3E2 (soft mint), forests #C8EFD2 (swapped from the
  previous round, per the new spec), grass #DDF3E2, water #AECBFA,
  buildings #F1F3F4, background #F8F9FA.
- Labels: `highway-name-major` now covers primary + trunk only
  (z12+); new `highway-name-secondary` for secondary + tertiary
  (z13+); minor street names from z14.5 (was z15), path names z15;
  new `label_neighbourhood` layer (suburb / quarter / neighbourhood,
  z12+, #70757A) — the base style only labelled those via the
  uppercase-italic `label_other`. Text sizes grow with zoom;
  `text-allow-overlap` stays false everywhere (MapLibre collision
  handling). Verified by `scripts/check-map-style.mjs` (29 colour +
  hierarchy assertions, 67 layers) and `validateStyleMin` (0 errors;
  note: the full `validate()` in style-spec 27.1.0 throws an internal
  TypeError on the UPSTREAM base Positron style too — a validator
  issue, not a style issue).

### Missing blue dot — ROOT CAUSE (found by code inspection)
- The dot's code was correct in isolation: source update path
  (watch fix → renderRiders → refreshMyDot; style.load → re-add),
  [lng, lat] order, layer order (dot above geofence) and style-load
  survival were all verified OK. The dot was empty because `S.myPos`
  was null — the dot source is created empty and only filled when a
  fix exists, while the geofence fell back to a hardcoded Rome
  [41.9, 12.5] centre, which is exactly the state the user saw
  (blue outlined circle, no dot).
- `S.myPos` had only ONE source: `navigator.geolocation.watchPosition`
  in the WebView (no @capacitor/geolocation plugin is installed), and
  nothing fed the native background service's real GPS fixes back
  into the map — even though the service posts fixes to Firestore
  every 60 s and `getliveteam` already returns them as `myLocation`.
- Fixes (web-only, live via Hosting): (1) `refreshLive` now uses the
  server's fresh copy of my location (<10 min old) for the dot +
  geofence when the WebView GPS has no fix; (2) last-known position
  is persisted to localStorage on every fix and restores the dot /
  camera / geofence on cold start; (3) the dot is now glow + white
  ring + #1A73E8 core, with a SEPARATE accuracy circle (from GPS
  accuracy) and a SEPARATE geofence circle — all moved to the top of
  the layer stack after every style load; (4) heading arrow (rotated
  triangle) while moving with a heading; (5) a "no location" banner
  with a retry action (native permission request + watch restart)
  instead of a fake location — shown when no real position exists
  at all; (6) NO hardcoded Rome coordinates anywhere in production
  (map centres on the last-known real position, else a world view
  [0, 0] z2 until a fix arrives).
- Follow mode: the camera follows the rider (easeTo, zoom preserved,
  min z15); a manual drag turns following off; the My Location
  button re-enables it and flies to the real position (zoom 16).
- Recommended follow-up (needs a native build, blocked on the pending
  google-services.json + APK rebuild): install @capacitor/geolocation
  as the primary foreground GPS source, so the dot no longer depends
  on the WebView geolocation prompt at all.
- Unverified: real-phone GPS fix, dot visibility on the phone, My
  Location button, and zoom behaviour on a device — the VM has no
  Android device or headless browser; the user checks on his phone.

## 12. Blue dot as a DOM marker + station / district labels (6 Dec, ~03:20)

- ROOT CAUSE of the still-missing blue dot (03:09 screenshot, Delivery
  OFF): the position pipeline was NOT broken — `startGeoWatch()` runs at
  `enterApp()` regardless of delivery, and `bestPos()` falls back live
  fix → server copy (<10 min) → last-known position in localStorage
  (<24 h). Proof: the geofence circle (drawn from the SAME `bestPos()`
  in the SAME `ensureLiveOverlays`/`renderRiders` call chain) WAS
  visible. The dot existed ONLY as WebGL canvas circle layers
  (`my-dot` GeoJSON source), dropped on every style reload and
  re-created only from the `style.load` handler — on the real phone it
  never rendered across two implementations, with no fallback and no
  error. Fix: the dot is now a DOM `Marker` (white ring + #1A73E8 core
  + glow, `.my-dot-marker` in style.css) — DOM markers sit above the
  canvas and survive style changes, the same mechanism as the rider
  name pills, which DO render on this phone. Canvas `my-dot` layers
  removed; accuracy + geofence stay separate canvas circles.
  `refreshMyDot` is now also called directly in the watch callback
  (not only via renderRiders), and overlays are re-asserted on the map
  `load` event as well as `style.load`.
- LABELS (real OpenFreeMap Rome tiles z11–z14 decoded with
  @mapbox/vector-tile): stations live in source-layer `poi`,
  class `railway`, subclasses `subway` (metro: Termini rank 1, Spagna,
  Colosseo, Lodi, Pigneto…), `station` (Roma Termini rank 1, Roma
  Tiburtina, Roma Nomentana…), `halt` (Due Ponti, Fidene…); tram stops
  excluded (26 in one z14 tile — too noisy); the z11 tile has NO poi
  layer, so stations first appear at z12. New layers: blue circle +
  white "M" for metro (z12), white circle + blue outline for railway
  stations (z13), station name label (z12, rank-sorted so Termini
  wins collisions; local `name` field — the base style's name:en-first
  coalesce would label Roma Termini as just "Rome"). Neighbourhoods
  are `place` suburb/quarter/neighbourhood (z12); big districts now
  from z11 (`label_suburb_early`, rank ≤ 12: Centocelle, Alessandrino,
  EUR, Cinecittà, Vatican suburb…); Vatican City is `place` country
  rank 3 + suburb rank 11, named "Civitas Vaticana - Città del
  Vaticano" in the tiles. Road names one zoom earlier: major
  (motorway/primary/trunk) z11, secondary/tertiary z12, minor z14.
- Road hierarchy unchanged (only motorway/trunk/primary yellow-family;
  secondary #EDEFF1; local white; parks #DDF3E2; forests #C8EFD2).
- Unverified: real-phone GPS fix with Delivery off/on, dot visibility,
  station/district labels on the phone — the VM has no Android device
  or headless browser; the user checks on his phone.

## §13 — Home cleanup + district labels at z11 + collapsible route page + visible route line (2026-12-06 03:35)
- HOME PAGE: the layers-toggle button (top-left) and the rider bottom-sheet bar are REMOVED from the live-map tab (user request). Rider markers on the map (tap opens the rider card) still work; the full members list lives in the Team tab. The map stays on the custom Positron style permanently (the style-failure watchdog can still fall back to bright if the custom style fails to load, instead of a blank map).
- AREA NAMES AT ZOOM-OUT (real tile data re-decoded): at z11 the Rome tile's suburbs are ranked 11–24 (Centocelle 13, EUR 17, Tor Vergata 20, Cinecittà 21, Alessandrino 23) — the old rank ≤ 12 cutoff showed only Don Bosco + Vatican, which is exactly what the user's screenshot showed. `label_suburb_early` now allows rank ≤ 24 with `symbol-sort-key` = rank; `label_neighbourhood` also sorts by rank. Torpignattara is class `quarter`, rank 19, and only exists in the tiles from z14 — it is covered by `label_neighbourhood`, never by the z11 layer (the tiles simply do not contain it at z11).
- ROUTE PAGE: the map now fills the whole page; the summary is ONE compact line overlaid at the bottom of the map (date • rider • km • stops • minutes + ▴); tapping it expands the full details sheet (date + rider pickers, দেখুন button, stats, stops list). Collapsed by default. All existing ids kept.
- ROUTE LINE ROOT CAUSE: the history route overlays were created ONLY on the history map's `style.load` event — a single trigger, unlike the live map which re-asserts overlays on `load`, on every renderRiders() (every 15 s + every GPS fix). `setRouteData` silently early-returned whenever the style/source was not ready at the exact moment loadHistory ran, and nothing retried it — so the stats, DOM pins and direction arrows rendered (they don't depend on the style) while the line never appeared. A second defect: `fitBounds` ran while the history tab was hidden (0-size container) in the enterApp loadHistory, producing a garbage camera (start pin at the screen edge). Fix: `setRouteData` is self-healing (recreates the layers if the source is missing); overlays are re-asserted in loadHistory before setting the route, on the map `load` event, and on tab switch (with an immediate re-fit to the last route); `fitBounds` only runs when the tab is visible and sized; OSRM match now has a 15 s timeout so a hung request can't block later loads; line is now white casing (13) + light-blue underlay (10) + #1A73E8 core (6). OSRM snapping + raw fallback, start/end markers, direction arrows unchanged; never a straight line.
- Unverified: route-line visibility, label density at z11–12, and the collapsible summary on a real phone — the VM has no Android device or headless browser; the user checks on his phone.

## §14 — Proximity alerts as real phone notifications with road + direction (2026-12-06 03:53)
- USER ASK: the proximity alert must come to the PHONE (system notification shade), sound ONCE, and show more than the name — which road the teammate is on and which direction they are going.
- ENRICHED TEXT (one builder, used by web engine, native service and the Firestore bell item): `formatNearbyAlert(name, distanceM, road, speed, heading)` in public/firebase-api.js — e.g. "Raj তোমার কাছে আছে (৩০৬ মি) • Via Casilina-তে • উত্তর দিকে যাচ্ছে". Road = Nominatim reverse-geocode (free, no key, 5 s timeout, 5-min cache by rounded coords; any failure degrades to name + distance, never breaks/delays the alert). Direction = GPS heading -> Bengali 8-point compass; speed < 0.5 m/s or no heading -> "দাঁড়িয়ে আছে". `heading` is now stored in locations/{uid} on both sides (web: pos.coords.heading; native: Location.getBearing()).
- NOTIFICATION ID: `proximityNotifId(uid)` — Java String.hashCode-compatible, `3000 + ((h & 0x7fffffff) % 100000)` — the SAME id per teammate on the web side (@capacitor/local-notifications schedule) and the native side (NotificationManager.notify), so the two engines can never stack two notifications or two sounds for the same teammate.
- WEB SIDE (app open): @capacitor/local-notifications@7.0.7 installed in capacitor/ (cap sync finds all 3 plugins). app.js posts the system notification on every enriched proximity event (sendLocation nearby + refreshLive path) with a client-side 5-min per-teammate cooldown (sound once); the server-side 5-min cooldown gates the Firestore text too (nearby[].text is null while cooling down, so the client toasts/sounds at most once per window). Falls back to toast only when the plugin is absent or permission denied — never crashes.
- NATIVE SIDE (background/locked): FirestoreRest gained a ProximityListener; on each proximity event it (1) writes the enriched Firestore item FOR the teammate (about me: my road + my direction) and (2) calls the listener with the enriched text ABOUT the teammate (their road + their direction, from their location doc) — RiderLocationService posts it via NotificationManager on a dedicated channel `rider_proximity` (IMPORTANCE_DEFAULT, sound on), setOnlyAlertOnce(true), auto-cancel on tap, PendingIntent opens the app. The foreground service's own persistent notification stays on its IMPORTANCE_LOW silent channel. Android 13+: POST_NOTIFICATIONS is now in the workflow manifest injection + requested at runtime when Delivery turns on (local-notifications requestPermissions); a denial only means toasts, never blocks tracking; the native post also guards the permission + catches SecurityException.
- PERMISSION: POST_NOTIFICATIONS added to .github/workflows/build-apk.yml manifest step.
- TESTS: 76 passed (48 + 28 new: compass 0/45/90/135/180/225/270/315/359/22/23, direction stationary/moving, format with/without road, notif-id stability/range, Nominatim stub incl. cache + failure paths, enriched updateLocation flow, cooldown suppression, failing-geocoder fallback, stationary teammate).
- BLOCKER (native part): the background system notification only ships in a NEW APK — CI is still blocked on the missing capacitor/google-services.json (user has not sent it yet). The web part (enriched toast + bell + local notification while the app is open) is live via Hosting.
- Unverified: system notification appearance + sound, the POST_NOTIFICATIONS prompt, and background delivery on a real Android device — the VM has no device; the user checks on his phone.

## §15 — Cancel a sent join request (withdraw outgoing request) (2026-12-06 04:35)
- USER ASK: "if I want, can I decline an invitation I sent?" — withdraw an OUTGOING join request (e.g. his still-pending request to join Zahir's team). Incoming requests could already be approved/rejected; outgoing ones could not be withdrawn.
- API: `cancelJoinRequest(ownerUsername)` in public/firebase-api.js. It finds the caller's OWN pending request (fromUid == my uid) in teams/{ownerUid}.requests and removes it; removes the matching pending entry from my users/{uid}.outgoing; best-effort removes the join_request notification from the owner's notifications doc via arrayRemove with the exact entry (the entry is stored in my outgoing record when the request is sent, so no read of the owner's doc is needed — the rules forbid that read). Cancelling a non-existent request is a clear 404; cancelling someone else's request is impossible (lookup is by my uid) and also 404s. The users-doc write keeps `username` unchanged, so the immutability rule still passes.
- RULES: teams update gains a cancel branch — only `requests` changes, size decreases by exactly 1, and the new list is a subset of the old list (nothing added or modified). Honest limit: the rules language cannot iterate a list of maps to bind the removed element to the caller, so the rule guarantees the shape of the change and the API guarantees whose request it is. Approve/reject and leave flows untouched.
- UI: Team tab "আমার পাঠানো অনুরোধ" card — each PENDING outgoing row now shows the request time plus a red "বাতিল করুন" button; tapping it calls the API, toasts "অনুরোধ বাতিল করা হয়েছে।" and refreshes the Team tab; failures toast the error. Decided (approved/rejected) rows have no button. No index.html change was needed (the card already existed); no existing id changed.
- ADAPTER: `db.removeFromArray` added (arrayRemove) in public/firebase-adapter.js; the mock in scripts/test-firebase.mjs mirrors it (deep-equality removal, missing doc/value = no-op).
- TESTS: 89 passed (76 + 13 new: K requests + outgoing stores the notif, A got the join notification, A sees K pending, K cancels, K outgoing clean, cancel-again 404, team no longer has K pending, notification removed from A, N signs up, a different user (B) cannot cancel N's request (404), N still pending).
- Unverified: the cancel button flow on a real phone — the VM has no Android device; the user checks on his phone.

## §16 — Route page: winding line, line survives zoom, no style flip (2026-12-06 11:09)
- USER ASK (screenshot 11:04 CET): (1) the route shows as a STRAIGHT line although he rode Via dello Scalo San Lorenzo → Porta Maggiore → Via Prenestina → Via Circonvallazione Casilina → Via Casilina → Via Torpignattara; (2) zooming in/out makes the line disappear; (3) zooming in/out changes the map mood and the OLD map comes back.
- ROOT CAUSE 1 (straight line): snapToRoads() drew whatever OSRM match returned with NO check that it follows the recorded points (only matchings[0], no radiuses, no length/vertex/deviation check). Live probes of the public match endpoint with realistic sparse traces returned TooBig/NoMatch repeatedly — even 12 real on-road points ~250 m apart along ONE straight road (Via Prenestina) → TooBig — so the snap step is unreliable for this app's 60-second fixes; and when a match does return, it can be a shortcut/partial geometry. The stats (6.08 km) are computed from the raw points, so a straight line + real distance is the signature of a degenerate match being drawn.
- FIX 1: the recorded points are the source of truth. loadHistory draws the raw polyline IMMEDIATELY (no network wait), then runs the snap in the background and upgrades the line only if chooseRouteGeometry() (new public/route-page.js, pure + tested) proves the matched geometry follows the ride: length 80–150% of raw, vertex count not collapsed, max SYMMETRIC deviation ≤150 m, endpoints near the recorded start/end. snapToRoads now sends radiuses=50 m per point and concatenates all matchings in trace order before guarding. A failed/deviating match leaves the raw winding line in place. Never an OSRM directions route between start and end.
- ROOT CAUSE 2 (line disappears): loadHistory cleared the line FIRST (clearHistoryRoute → S.histCoords=null) and then awaited OSRM (up to 15 s/chunk, often failing slowly) — during that window there was no line, exactly when the user zooms to inspect after opening the tab; and setRouteData silently dropped the draw if a style reload was in flight then, with nothing re-triggering it until the next tab switch.
- FIX 2: raw-first drawing (above) + a load-sequence guard (a stale snap never overwrites a newer load) + the style.load handler re-asserts the route source/layers/data from S.histCoords on every style load (now always set promptly).
- ROOT CAUSE 3 (old map returns): the style-failure watchdog was a bare 12 s timer with no memory of a successful load — it could call setStyle(bright) after the custom style had already loaded, and toggleMapStyle re-armed it, so a slow load could flip the style back again. Bright IS the "old map" (pre-custom style).
- FIX 3: createStyleGuard() (route-page.js) — the watchdog may flip ONLY while NO style has ever loaded on that map and only once, ever. Once the custom style loads, the map stays on it; toggling deliberately still works, and a toggle to an already-loaded style does not re-arm the watchdog. The style.load handler marks the current style loaded.
- TESTS: 118 passed (89 existing + 29 new in scripts/test-route-page.mjs): his winding ride vs chord/shortcut/parallel/half matches (all rejected → raw, line passes the Prenestina bend), good snapped geometry accepted, FakeMap style-reload survival (source + 3 layers + identical data after two reloads), StyleGuard never flips after a successful load / after one flip. `npm test` runs both suites.
- Unverified: the winding line + zoom behaviour on a real Android device — the VM has no device; the user must reload the app and re-check the route tab.

## §17 — Straight route STILL: the ride was never recorded + phone cache (2026-12-06 11:26)
- USER ASK (screenshot 11:23 CET + example image): the route is STILL a straight line; he wants it like the example — a winding line following the streets he rode, with start/end pins.
- LIVE EVIDENCE (read from Firestore via the CLI token, not the console): served app.js / route-page.js md5-identical to local (deploy 11:21 DID go out). Track doc tracks/9tQOtcl9TuZ4Job5jiz9V7ZR6tu1_2026-12-06: 98 points, totalKm 6.459. Point 0 = Scalo San Lorenzo 01:24 CET; point 1 = Torpignattara 01:36 CET — a single 2,771 m leg in 754 s, the ONLY travel leg. Points 2–97 are all within ~200 m of (41.875, 12.5435): stationary GPS jitter (median step 26.5 m, sum 3.7 km) — NO points along Via Prenestina / Casilina / Torpignattara. Plus a 5-hour blackout (05:12–10:15 CET) with zero fixes. CONCLUSION: the renderer was drawing the data faithfully — the ride's intermediate fixes were never recorded. The foreground engine only records while the app is open; the native background service delivered nothing while the app was backgrounded/locked (not started — "Allow all the time" / battery-optimisation not done — killed by the OS, or an older APK at ride time; the phone cannot be inspected from here, so the code now self-heals and shows its status).
- SECOND CAUSE (phone cache): firebase.json cached JS/CSS for max-age=3600 — deploy 11:21, screenshot 11:23, so the WebView was still running the pre-fix code. FIX: index.html → `Cache-Control: no-cache, no-store, must-revalidate`; **/*.@(js|css) → `no-cache, must-revalidate` (ETag revalidation). Future deploys reach the phone on its next launch. The user must still fully close + reopen the app ONCE to drop the currently cached old app.js.
- FIX (web, live via Hosting): new pure module public/bg-health.js (shouldEnsureBackground throttle/guards + backgroundStatusText) + app.js wiring: startBackgroundService({quiet}) — quiet restarts never pop toasts or Settings screens; ensureBackgroundServiceQuiet() runs on foreground return + the 1 s engine tick (throttled to 5 min) and restarts a dead service when Delivery is ON and a start succeeded at least once; restoreBackgroundService now restarts quietly on launch; Profile tab gains a "ব্যাকগ্রাউন্ড: …" status line (#bgStatus, in the battery-saver card) refreshed on enterApp + Profile open + every ensure.
- FIX (native, needs a NEW APK — CI builds on the parent's GitHub upload): RiderLocationService interval 60 s → 20 s, fastest 30 s → 10 s, min displacement 25 m → 15 m (dense enough to draw street-level winding; battery cost rises modestly, still high-accuracy like navigation); isRunning() now returns the service alive RIGHT NOW (RiderLocationService.sRunning) instead of `sRunning || persisted` — a persisted-but-dead service used to read as running, so the self-heal never fired.
- KNOWN LIMITS (honest): today's 01:24 ride cannot be redrawn winding — its intermediate fixes were never recorded and cannot be recovered; the NEXT ride will record densely and draw winding. totalKm still includes stationary GPS jitter (the 45 s clause appends jitter points while stopped for hours) — a future round can add an accuracy gate; not changed here.
- TESTS: 146 passed (89 + 29 + 28 new in scripts/test-bg-health.mjs: ensure throttle/guards matrix, status text for all 5 states, firebase.json header assertions, native interval/fastest/displacement assertions, isRunning live-state assertions). `npm test` runs all three suites. Style check OK (73 layers, 34 colour assertions); id cross-check clean (89 ids, none missing).
- Unverified: winding line on a real ride + the Profile background-status line + the new APK's denser fixes — the VM has no Android device; the user checks on his phone after reinstalling the new APK.

## §18 — Live GPS migrates to Cloudflare Durable Objects + WebSockets (2026-12-06 12:00)

- USER ASK (11:54 CET): location must update every millisecond, icon changing every millisecond, other riders seeing it live with NO latency. HONEST ANSWER GIVEN: millisecond updates are impossible — GPS hardware delivers a new fix at most ~once per second, and the network adds a fraction of a second; no app (Google Maps, WhatsApp, Uber) updates in milliseconds. The fastest REAL live mode is 1 Hz + smooth marker animation. The user then sent a full migration spec (Cloudflare Workers + Durable Objects + WebSocket Hibernation, 20–30 riders, 1 Hz).
- ARCHITECTURE (vanilla JS + Capacitor 7 kept — NOT React/Vite; the spec said "React + Vite" but the real app is vanilla JS, no rewrite): Firebase Auth stays the identity provider; Firestore keeps profiles, teams, membership, join requests, route history/summaries. NEW: one Durable Object room per team (TeamRoom, id `team:<teamId>`, teamId = team owner uid) handles live broadcast, connections, presence, delivery status, latest team state. Never a Firestore write per GPS sample.
- PROTOCOL (frozen; all three sides built against it): WS endpoint `wss://<worker-domain>/room/<teamId>?token=<firebase-id-token>` (token in query — browsers can't set WS headers). Client → `{"t":"loc","lat","lng","spd","hdg","acc","ts"}` (ts = GPS ms) + `{"t":"ping"}` heartbeat every 20 s. Server → `{"t":"state","riders":[...]}` on join, `{"t":"loc","uid",...}` broadcasts to all OTHER sockets, `{"t":"join"/"leave","uid"}` presence, `{"t":"err","code":401}` then close. Rate limit: drop locs <500 ms after the previous one from the same socket. Compact JSON.
- WORKER + DO (`workers/`): `wrangler.toml` (Worker `rider-team-live`, DO binding TEAM_ROOM, `new_sqlite_classes = ["TeamRoom"]` — SQLite is the only DO backend Free can use; `FIREBASE_PROJECT_ID` public var, no secrets). `src/index.js` — `/health`, `/room/<teamId>` verifies token → membership → forwards to the DO with `X-Rider-Uid`/`X-Team-Id` headers; exports TeamRoom (wrangler requires it). `src/firebase-auth.js` — Firebase ID-token verification via Google JWKS (RS256, WebCrypto, 1 h key cache; iss/aud/exp checks; no service account). `src/firestore.js` — membership via Firestore REST: reads users/{uid} then teams/{teamId}; access token minted with WebCrypto RS256 JWT → OAuth2 endpoint (scope datastore). The service-account JSON is a Worker SECRET (`wrangler secret put CF_SERVICE_ACCOUNT_JSON`) — NEVER in the repo. `src/team-room.js` — Hibernation API (`acceptWebSocket` + `serializeAttachment({uid, teamId, lastLocAt})`), 500 ms rate limit, broadcast to others, state snapshot on join, join/leave presence, ping→pong, malformed dropped silently. STORAGE RULE (load-bearing): latest locations live in MEMORY ONLY; DO storage gets at most one throttled snapshot (whole map, one row) per 30 s while state changed + one on disconnect — no per-message write (one write per message would be 864,000 row-writes/day vs the 100,000/day free limit). State rebuilds from clients re-sending at ~1 Hz. `workers/README.md` — full deploy doc. Tests: `scripts/test-workers.mjs` 67 passed (token, SA minting, membership allow/cross-team deny, rate limit, broadcast, join/leave, hibernation round-trip, storage rule, routing). `npx wrangler deploy --dry-run` PASSES (19.37 KiB upload, bindings verified), no auth needed.
- MEMBERSHIP IS BY UID, NOT USERNAME (correction to the original brief): the brief said teams/{ownerUid}.members holds usernames; the actual code (`firebase-api.js` createProfileDocs, `firestore.rules`) stores member UIDs. The Worker checks UID membership (authoritative per code + rules). Web/native do no membership checks, so nothing else needed aligning.
- WEB CLIENT: `public/live-config.js` — `LIVE_WS_URL = ''` (EMPTY by default: WS DISABLED, app works exactly as today). `public/live-socket.js` — pure DOM-free WS client: 1 Hz send throttle (≥900 ms), exponential-backoff reconnect (1/2/4/8… cap 60 s + jitter), 401 → one immediate token-refresh retry per episode then backoff, 20 s heartbeat, validated parsing (malformed ignored, never crashes), injectable WebSocket/clock/timers; `MarkerGlider` (glides markers toward the latest fix over 1 s, clamped, never overshoots). `public/track-batch.js` — route-history batcher (flush every 50 points / 45 s, order preserved). `public/app.js` wiring: `liveMode()` = WS only when URL set AND socket connected; Delivery ON joins the own-team room, OFF flushes the batcher + closes the socket (final delivery-off update goes via Firestore on purpose); WS sends carry no Firestore write; `refreshLive()` keeps running on both paths but never overwrites fresher WS positions; presence via `S._liveOnline` (green dot on name pills) + new `#liveModeBadge` (`লাইভ: Firestore` / `⚡ লাইভ: WS`); markers + blue dot glide via rAF loop that never touches the camera. `public/firebase-api.js` — `appendTrackPoints(points)` (same ≥10 m / ≥45 s gate, one Firestore write per batch; fed ONLY on the WS path). `route-page.js` untouched. Tests: `scripts/test-live-socket.mjs` 62 passed. ONE-LINE ENABLE (after the Worker is deployed): set `LIVE_WS_URL` in `public/live-config.js` to `wss://rider-team-live.<subdomain>.workers.dev`, redeploy Hosting; if the Worker is down the app silently stays on Firestore.
- NATIVE ANDROID (v6 APK): OkHttp was NOT on the Capacitor classpath (zero hits in any *.gradle) — declared explicitly in the plugin's `android/build.gradle` (`com.squareup.okhttp3:okhttp:4.12.0`, no vendored jar). NEW `LiveSocket.java` — OkHttp WS client, 1 Hz sends with GPS timestamps preserved, 20 s ping, backoff 1 s→60 s + jitter, 401 → token refresh → reconnect, defensive parsing. `RiderLocationService.java` — sampling 20 s/10 s/15 m → **1 s/1 s/5 m**, high accuracy kept; noise filter (drop accuracy > ~50 m, implied speed > 200 km/h, duplicate/out-of-order timestamps); WS active ONLY when `wsUrl`+`teamId` configured, otherwise the v5 Firestore path runs untouched; route history batched (50 points / 45 s) via `FirestoreRest.uploadTrackBatch()` with a local queue (memory + SharedPreferences JSON backup, cap 2000). `FirestoreRest.java` — `refreshIdToken()` (Secure Token API), `getSharedWith()`, `TrackPoint`, `uploadTrackBatch()`. `RiderBackgroundLocationPlugin.java` — `start()` accepts optional `wsUrl`+`teamId` (both-or-neither), `refreshLiveToken()`, `getLiveStatus()`, broadcasts forwarded as `liveLocation`/`liveState`/`liveJoin`/`liveLeave`/`liveError`. DEVIATION (flagged): token refresh is primarily service-side (Secure Token API, stored refresh token) — a JS bridge call cannot be primary because the WebView JS is paused when the phone is locked; `refreshLiveToken()` is the proactive JS top-up while open. NOT compiled here (no Android SDK on the VM) — CI `assembleDebug` is the gate. Battery: 1 Hz high-accuracy will drain noticeably faster than v5's 20 s — watch the first real ride.
- COORDINATOR INTEGRATION FIXES: (1) the 3 `test-bg-health.mjs` failures from the concurrent native change — re-baselined to the migration constants (`LOCATION_INTERVAL_MS = 1_000`, `LOCATION_FASTEST_MS = 1_000`, `LOCATION_MIN_DISTANCE_M = 5f`); (2) `app.js` now passes `{wsUrl: LIVE_WS_URL, teamId: S.user.uid}` in the native `start()` call when the URL is set (both-or-neither, so WS stays off while disabled) + web-fallback stubs for `refreshLiveToken`/`getLiveStatus`; (3) `workers/README.md` corrected — `LIVE_WS_URL` lives in `public/live-config.js`, not `firebase-config.js`; (4) `package.json` test script now runs all six suites. DELIBERATE OMISSION: no `liveLocation` subscription in app.js — the foreground `live-socket.js` already covers the open-app case, and JS is paused when locked; native broadcasts are for the locked case.
- KNOWN CAVEAT (dual engines): with Delivery ON and the app OPEN, both the foreground engine (live-socket.js) and the native service send the rider's loc at ~1 Hz over separate sockets — the room sees ~2 msgs/s for that rider (last loc wins per uid; harmless for display, but it doubles that rider's request count — the cost model below assumes 1 msg/s/rider; at 2/s the Free 8 h figure becomes 86,400 billable/day, still under 100,000).
- COST (VERIFIED against the official Cloudflare docs, 2026-12-06 — the coordinator's earlier "$5/month is the realistic one / Free won't cover it" claim was WRONG for the 8 h case): incoming WS messages bill 20:1; outgoing FREE; protocol pings FREE; WS connect = 1 request; DO requests Free 100,000/day, Paid 1M/month + $0.15/M; DO duration Free 13,000 GB-s/day, Paid 400,000 GB-s/month + $12.50/M GB-s at 128 MB per active object; hibernating objects NOT billed for duration; Workers Paid is a $5/month minimum; billable usage rounds UP; DO storage rows written 100,000/day free. LOAD-TEST numbers (see LOAD-TEST-REPORT.md): measured handler time T ≈ 0.006 ms/message (mean 0.0058, p95 0.0061). Free, 30 riders, 8 h/day: requests 43,200/day (UNDER 100k) + duration 0.63 GB-s/day (UNDER 13k) = **$0**. Paid, 30 riders, 24 h/day: requests $0.45 + duration $0.00 = **$5.45/month** total. Multi-room Paid 24 h: 2 rooms $6.05, 5 rooms $7.85, 10 rooms $10.70. Free 8 h multi-room: 2 rooms UNDER (86,400/day), 3 rooms OVER (129,600/day). Reconnects negligible (60/day normal, 600/day bad-network). Duration breaks only if T > ~120 ms/message — measured T is ~20,000× below that.
- LOAD TEST (gate, `scripts/test-load.mjs` + `LOAD-TEST-REPORT.md`): in-process harness driving the real TeamRoom class (virtual clock, real CPU timing) + Miniflare real-socket smoke test (`scripts/test-miniflare-smoke.mjs`, test-only entry `workers/test-entry.mjs` + `wrangler.test.toml` that bypasses auth — NEVER deploy those). Results: 864,000 msgs (8 h equiv) with ZERO loss, all accepted; handler mean 0.0058 ms / p95 0.0061 ms / max 19.75 ms (single GC outlier); storage puts exactly 960 (throttled snapshots); burst max 0.11 ms; reconnect/partition/no-ghost/malformed all pass; 300 s stability slice zero loss. Miniflare: real upgrade, state snapshot, broadcast to B+C, 10/10 1 Hz delivery, leave broadcast. VERDICT: GO from the load-test side. NOT proven: real edge RTT, real hibernation wake, real phones/GPS, production reliability — simulation only.
- TESTS: full `npm test` green — 89 firebase + 29 route-page + 29 bg-health + 62 live-socket + 67 workers + load gate = 276 unit tests + load test, 0 failed. `node --check` clean; style validator OK (73 layers, 34 colour assertions); id cross-check clean (91 ids, 0 missing); no secrets in the tree (only the public Firebase apiKey/config identifiers and the CF_SERVICE_ACCOUNT_JSON secret NAME).
- STILL NEEDED (nothing deployed to Cloudflare, no credentials created): (1) Cloudflare login — `wrangler login` (browser OAuth) or an API token from the Edit Cloudflare Workers template (Workers Scripts:Edit) via CLOUDFLARE_API_TOKEN. (2) Service account — Firebase console → project rider-team-app → Project settings → Service accounts → Generate new private key; grant Firestore Viewer (`roles/datastore.viewer`, read-only minimal); then `wrangler secret put CF_SERVICE_ACCOUNT_JSON` (paste the whole JSON; never commit it). (3) Deploy — `cd workers && npm install && npx wrangler deploy`; then set LIVE_WS_URL in `public/live-config.js` and redeploy Hosting. (4) v6 APK — GitHub upload of the native files, CI `assembleDebug` gate, then hand to the user. (5) First real run: 3 riders first, watch `wrangler tail` + analytics for real handler time, then scale to 20–30.
- Unverified: real 101 upgrade through the edge, real JWKS fetch, real service-account minting, real Firestore membership reads, measured edge handler time, multi-phone behaviour, 1 Hz battery cost on real phones, v6 APK compile.

## §18 addendum — Worker DEPLOYED 6 Dec 13:46 CET
- Cloudflare connected via Muse connector (mirajxlx28@gmail.com). Deploy via connector `execute` (PUT /accounts/{id}/workers/scripts/rider-team-live, multipart: metadata + esbuild bundle `/tmp/rider-team-live.bundle.mjs` 18.6 KiB, built with `npx esbuild src/index.js --bundle --format=esm --platform=neutral`). Deployment id ce8cae29ce8d466885557772270764b5, handlers fetch + TeamRoom class.
- workers.dev subdomain did NOT exist (error 10063/10007). Created via API: PUT /accounts/{id}/workers/subdomain {"subdomain": "miraj75"} → rider-team-live.miraj75.workers.dev. Dashboard sign-in was blocked by Turnstile in the cloud browser (tried 2 browsers, multiple reloads) — the API route bypassed it entirely. Closed the dashboard browser task afterwards (no longer needed).
- GOTCHA: API-uploaded scripts have workers.dev DISABLED by default. GET .../scripts/rider-team-live/subdomain returned enabled:false — that is why /health returned empty/404 at first. Fix: POST .../scripts/rider-team-live/subdomain {"enabled": true}. After that: GET /health → {"ok":true} 200. GET /room/<teamId> (no Upgrade header) → 400 "websocket upgrade required" (handler checks upgrade before auth). A curl WS-handshake probe from this VM timed out (15 s) — inconclusive, likely the egress proxy; re-test with a real WS client once the secret is set.
- STILL NEEDED: CF_SERVICE_ACCOUNT_JSON secret (browser task running — user completed Google phone verification 62 at 13:46 CET; key generation in progress) → set via connector execute (PUT .../workers/scripts/rider-team-live/secrets) → set LIVE_WS_URL to wss://rider-team-live.miraj75.workers.dev in public/live-config.js → redeploy Hosting → v6 APK (GitHub upload + CI) → 3-rider first run.

## §18 addendum 2 — secret set, WS verified live, app switched on (6 Dec 13:51–13:57 CET)
- Service account: rider-team-live-reader@rider-team-app.iam.gserviceaccount.com, ONLY roles/datastore.viewer (verified on IAM page; Firebase Admin SDK account untouched). Browser task created the account + key; the JSON was attached to the task result, used ONCE via the Cloudflare connector (PUT .../scripts/rider-team-live/secrets, type secret_text — first attempt without `type` failed 400 error 100145, retry with type succeeded), verified in the secrets list (names only), then the local copies were shredded/deleted. The key file never entered chat or memory.
- LIVE WS PROBE (real edge, Node 24 native WebSocket + raw https upgrade): a throwaway Firebase user (created via Identity Toolkit REST, deleted afterwards) with a REAL ID token got **HTTP 403 {"error":"not a team member"}** — token verification (Google JWKS) AND the service-account Firestore membership read both work on the real edge. /health → {"ok":true} 200. A real member's 101 join is still untested — that is the 3-rider first run.
- LIVE_WS_URL enabled: public/live-config.js now 'wss://rider-team-live.miraj75.workers.dev'; Hosting redeployed 13:57 CET and the served file verified. The web app now connects WS when open (Firestore fallback intact). v5 APK's WebView loads the live site, so foreground live mode works on v5 already; v6 APK is needed for the 1 Hz BACKGROUND service.
- v6 APK: GitHub upload of the 34 migration files started 13:57 CET (browser task, same route as §17). Zip rebuilt (64 entries; note: the first rebuild accidentally included capacitor/android + workers/.wrangler state — excluded on rebuild; the second rebuild wrongly excluded plugins/*/android — fixed, 64 entries with all 6 plugin Java files incl. LiveSocket.java).
- NEXT: verify the v6 CI run on final HEAD → parent binary verification → hand the APK to the user → 3-rider first run (Miraj, Zahir, Raj) watching wrangler tail + analytics for real handler time.

## §18 addendum 3 — CI #73 failed, one-line fix (6 Dec 14:08–14:15 CET)
- GitHub upload DONE (browser task, 8 commits, HEAD f20452c2; 31 files; 3 skipped as identical: AndroidManifest.xml, BootReceiver.java, plugins package.json). CI run #73 on final HEAD FAILED: LiveSocket.java:125 — `new JSONObject(...)` in getLatestTeammates() throws checked JSONException, uncaught. It was the ONLY compile error (FirestoreRest helpers declare throws Exception; RiderLocationService JSON is inside try/catch; the plugin uses Capacitor JSObject, no checked exception).
- FIX (local, 14:15 CET): wrapped the copy in try/catch (Exception) — on failure keep the stored object. No import needed (file already catches Exception elsewhere). Zip rebuilt (64 entries). Re-uploading LiveSocket.java only, then CI re-runs.

## §18 addendum 4 — v6 APK BUILT + VERIFIED + DELIVERED (6 Dec 14:24 CET)
- Fix commit 3e2e3fe (via temp branch fix-ci-73 + PR #2 squash-merge, branch deleted) → CI run #74 SUCCEEDED (2m 14s). Workflow then committed the APK to releases/ (bot commit 7284b51, "Release debug APK [skip ci]").
- v6 APK (from raw/main/releases/RiderTeamApp-debug.apk): **8,765,002 bytes, md5 cc22d7d033eee61c50d2039591562179, sha256 1c9e703b938fcb715e849a012f686856e611d11c514de8cacfdd8ea5489ef9a6**. (The CI artifact's 7.46 MB / sha256 32bfaf6e... is the ZIPPED artifact, not the APK — do not compare them.)
- Parent binary verification: 561 zip entries; classes.dex + classes2-5.dex; LiveSocket 17 / RiderLocationService 21 / FirebaseAuthenticationPlugin 37 / BootReceiver 3 / getLatestTeammates 1 in dex; all 6 permissions in the manifest (incl. ACCESS_BACKGROUND_LOCATION, FOREGROUND_SERVICE_LOCATION, POST_NOTIFICATIONS, REQUEST_IGNORE_BATTERY_OPTIMIZATIONS); google-services config in resources.arsc (project 1059692505162, Android appId f54c5ee2, web client ID). Dex diff vs TRUE v5 (bfa20a67 — the copy in goals/goal/files): classes.dex/3/4 SAME, classes2/5 DIFF (the background-service dexes); LiveSocket 0 in v5 → 17 in v6. (Note: downloading releases/ at source commit 3edc322 gives the V4 binary 99e6aa11 — the release commit always trails the source HEAD; always diff against the goals copy or the bot release commit.)
- Copied to workspace/goals/goal/files/RiderTeamApp.apk (replaces v5). Handed to the user 14:24 CET with install-over-old instructions.
- NEXT: 3-rider first run (Miraj, Zahir, Raj — Zahir + Raj install v6 too). Watch `wrangler tail` + Cloudflare analytics for real handler time/latency; then scale toward 20–30. Still untested on real phones: Gmail sign-in end-to-end, background system notifications, Profile "ব্যাকগ্রাউন্ড: …" line, winding route on a real ride recorded with v6, WS join as a real member (101) — the 3-rider run covers these.

## §19 — Battery saver checkbox → radio অন/অফ (6 Dec 14:36–14:45 CET)
- User asked: the battery-saver control should be a RADIO type so a tap makes it obvious whether battery saver is on or off. Changed (web only, no APK needed): Profile tab Battery Saver card now has two big pill radios — অন (green when selected) and অফ (grey when selected) — with a filled radio dot, instead of the small checkbox. Behaviour identical: S.batterySaver drives the same engine (stationary + saver = paused); default off.
- Files: public/index.html (radio group #batterySaverGroup, name batterySaverMode), public/app.js (syncSaverRadios() toggles .selected; change listener sets S.batterySaver + startEngine()), public/style.css (.saver-radio/.saver-opt/.saver-hint; old .saver-row removed). No leftover $('batterySaver') refs.
- Tests: full suite green (89+29+29+62+67, load test passed). One stale assertion fixed on the way: test-live-socket expected LIVE_WS_URL to be empty by default — updated to assert the deployed Worker URL (it was failing only because the WS path is now live, not because of this change).
- Deployed Hosting 14:45 CET; served index.html/style.css/app.js verified (radios present, off checked by default, syncSaverRadios in served app.js).
- STILL OPEN (from 14:33): on his v6 APK the Profile line reads "ব্যাকগ্রাউন্ড: এই ডিভাইসে নেই (ওয়েব)" = window.Capacitor is undefined in that WebView (bgPlugin() returns null). The plugin IS registered in the v6 binary (capacitor.plugins.json lists rider-background-location; dex has the classes), so the open question is whether he is opening the real APK or the home-screen web shortcut (created 5 Dec) — or the bridge genuinely does not inject for server.url. Capacitor 7 Bridge.java was being read when the user interrupted with this radio request.

## §20 — Deliveroo leg proves the straight line (6 Dec 14:53–15:00 CET)
- User rode a Deliveroo order (screenshot: customer Pasquale Silvestre, Via Michele di Lando 114, 41.914161, 12.527615) while Rider Team was in the background; the route page still drew a straight line. Track doc read live (139 pts, totalKm 13.2248 = screenshot's 13.22 km): the leg 14:52:53 (41.90949, 12.52154) → 14:58:48 (41.91415, 12.52759 = the customer, exact match) is 721 m in 355 s with ZERO intermediate points. Same shape as the two earlier travel gaps (12:46→13:27, 1,874 m; 13:51→14:27, 2,475 m). Conclusion stands: the line only connects recorded points; Deliveroo in the foreground + dead background service = no recording during the ride.
- Profile still reads "ব্যাকগ্রাউন্ড: এই ডিভাইসে নেই (ওয়েব)" on v6 = window.Capacitor undefined in that WebView (bgPlugin() null). Code-side check done: MainActivity is standard BridgeActivity; firebase.json sets no CSP; Capacitor 7 Bridge.java injects the bridge at document start for the server.url origin (appUrl = getServerUrl(); DOCUMENT_START_SCRIPT path, fallback injector only serves local assets). So in the REAL APK the bridge should exist — the remaining question is whether he opens the APK or the home-screen web shortcut (created 5 Dec). Added a plain "প্ল্যাটফর্ম: নেটিভ অ্যাপ (APK) / ওয়েব (ব্রাউজার)" line (#platformStatus, isNativeApp() via Capacitor.isNativePlatform()) to the Profile battery card, updated by refreshBgStatus; deployed Hosting 15:0x CET, served index.html/app.js verified. Next screenshot of Profile settles APK-vs-browser.
- Radio buttons confirmed working from his 14:59 screenshot (অফ filled dark grey, অন outline).
- Firebase CLI token had expired again (401 on REST read); a CLI command refreshed it (firestore:databases:list) — expect re-login needs before future deploys.

## §21 — v7: bundle the app INSIDE the APK (6 Dec 15:05 CET)
- Root cause found: the real APK (App info screenshot 15:03 CET confirms it is the installed Rider Team app, NOT a browser shortcut) still shows "ব্যাকগ্রাউন্ড: এই ডিভাইসে নেই (ওয়েব)" = window.Capacitor undefined. Verified from the v6 binary: bundled capacitor.config.json HAS server.url (correct), androidx.webkit is 1.12.1 (modern), MainActivity is standard BridgeActivity, firebase.json sets no CSP. So the DOCUMENT_START_SCRIPT bridge injection for a remote page fails on this phone, and Capacitor's fallback injector only serves local pages — the native layer (background service, Gmail login, system notifications) never existed in v3–v6, even though the plugin classes are in the dex.
- Fix: capacitor.config.json drops server.url and sets webDir "../public" — cap sync now bundles public/ into the APK and the WebView loads https://localhost, where bridge injection is the standard always-working path. Pre-checked: the Firebase web API key accepts Origin: https://localhost (Identity Toolkit signUp returned 400 INVALID_EMAIL, not 403), so Auth/Firestore work from the bundled origin. capacitor/www/ was stale (1 file vs public/'s 14) and the workflow never copied public/ → www/ — webDir ../public makes public/ the single source of truth.
- Trade-off (told to the user): web fixes no longer reach installed apps instantly — each one needs a new APK build + reinstall.
- Phone-side findings from the same App info screenshot (user must fix now): Notifications OFF (proximity alerts can never appear until turned on), Permissions shows Location (must be "Allow all the time"), "Manage app if unused" toggle looks ON (turn off so Android does not auto-strip permissions).

## §21 addendum — v7 commit + CI (6 Dec 15:06–15:18 CET)
- Browser upload landed ONE commit on main: 87130d0 "v7: bundle app inside APK so the native bridge exists (no server.url) (DEPLOY.md §21)", parent 7284b51, via temp branch + PR #3 squash-merge (same pattern as PR #2). Verified from raw.githubusercontent: main's capacitor.config.json now has no server block and webDir "../public".
- Worker note claimed the old file had url http://192.168.1.8:5173 — MISREAD. Checked the parent commit directly: it had server.url https://rider-team-app.web.app (matching the v6 APK binary), so the pipeline was consistent; only the new config differs.
- CI run #75 triggered (https://github.com/miraj75/rider-team-app/actions/runs/47659905778, head 87130d0, created 15:16:57 CET); in_progress at 15:18 CET. APK not yet built — verify the v7 binary (bundled public/ assets, no server.url in its capacitor.config.json, bridge classes) before handing over.

## §22 — v7 build SUCCEEDED but the bundled web app is stale/broken — DO NOT SHIP (6 Dec 15:34 CET)
- CI run #75 SUCCEEDED (head 87130d0); release commit 7cc0022; APK 9,829,912 bytes, md5 0ee4610d57025e2f5af80cc861c10731. Parent verification caught a defect BEFORE handover: the APK bundles the repo's OLD public/ snapshot, not the current local one.
- Proof: bundled app.js 95,192 bytes (local 100,321) — MISSING syncSaverRadios, platformStatus, isNativeApp; bundled index.html 15,277 (local 18,372) — MISSING batterySaverGroup, platformStatus; route-page.js ABSENT from the bundle although bundled app.js does `import {...} from './route-page.js'` (module import of a missing file = the app cannot start); bundled index.html loads vendor/maplibre-gl.js but the bundle only has maplibre-gl.js at assets/public/ ROOT (no vendor/ dir) = the map cannot load. Manifest permissions all OK (UTF-16 decode), dex strings OK, google-services OK, bundled capacitor.config.json correct (no server.url, webDir ../public), live-config.js current (wss URL).
- Root cause: the repo's public/ was never updated with the 11:21 route-page round (route-page.js never uploaded), the 14:45 radio change, the 15:00 platform line, or the vendor/ dir (repo still has the old root-level maplibre copies). Hosting deploys kept the live site current; the repo fell behind.
- Fix: upload the CURRENT local public/ files (app.js, index.html, style.css, route-page.js, positron-custom.json, firebase-adapter.js, vendor/maplibre-gl.js, vendor/maplibre-gl.css) + this DEPLOY.md to the repo; the next CI run builds the corrected v7. The stale root-level maplibre copies in the repo are left in place (unused, harmless).
- The user was told v7 is NOT ready yet and why; the broken APK was not handed over.

## §22 addendum — v7.1 VERIFIED + DELIVERED (6 Dec 15:36–15:48 CET)
- Upload landed ONE commit 56dee50 (PR #4 squash-merge, temp branch deleted): 9 files, +369/−8. CI run #76 SUCCEEDED (2m 7s; only Node 20 / setup-java deprecation warnings). Release commit 7540e81.
- v7.1 APK parent-verified: 10,100,500 bytes, md5 24322b7e7958121090a4b731ebeeb05b, sha256 a74428a3273b0e550bf2a492f2955873550f2ced639468a1d976405832654d6b. ALL 12 public files + both vendor files byte-identical (md5) to local; bundled app.js has syncSaverRadios/platformStatus/isNativeApp; bundled config has no server.url; dex LiveSocket 17 / RiderLocationService 21 / plugin 5 / FirebaseAuth 37 / BootReceiver 3; all 6 manifest permissions; google-services in resources.arsc. (The "wss:// URL missing from app.js" check is a non-issue: the URL lives in live-config.js, which is identical and current.)
- Delivered 15:48 CET as chat attachment + GitHub raw link, install-over-old. The real-phone proof still to come: Profile "প্ল্যাটফর্ম: নেটিভ অ্যাপ (APK)" + "ব্যাকগ্রাউন্ড: চালু আছে", and a background-recorded ride while Deliveroo is in the foreground.

## §23 — miraj28 password reset (6 Dec 15:52 CET)
- User forgot the miraj28 password. A Firebase reset email cannot work: the account email is the synthetic miraj28@riderteam.app, not a real mailbox. Fixed via the Identity Toolkit Admin API with the project-owner CLI OAuth token (v1 accounts:lookup confirmed uid 9tQOtcl9...; v1 accounts:update set a fresh 16-char temp password; verified by a successful signInWithPassword, token discarded). No data touched — same uid, team, history intact. The temp password value was given to the user only in chat and is NOT recorded anywhere (not in this file, not in memory). If he wants his own password, add a change-password screen to the app (needs a new APK, since v7 bundles locally) or set another one for him via the same API.

## §24 — v7.2: admin approval for new accounts + :bg background process + bridge diagnostic (6 Dec 16:19–16:35 CET)
Built by a coordinator + 2 child agents; integrated, tested and deployed here. No GitHub upload yet — parent does that (suggested commit message at the end of this section).

### Feature 1 — admin approval for new accounts (user's ask)
- New signups (password AND Gmail paths) create the Auth user + profile docs with `approved: false` and a pending `signupRequests/{uid}` doc {uid, username, displayName, createdAt, status:'pending'}; the admin's notifications/{adminUid} gets a `signup_request` notification. No passwords are ever stored in Firestore.
- Entry gate after sign-in: `profile.approved === false` shows a waiting screen ("অ্যাডমিনের অনুমোদনের অপেক্ষায়" + requested username + refresh/cancel/logout) and never enters the main app. A MISSING `approved` field means approved — the 3 existing users (miraj28, zahir28, raj28) are grandfathered and unaffected. Cancel deletes the user's OWN docs/request + own Auth account best-effort + signs out (Auth delete can fail on a stale session with `auth/requires-recent-login`; docs are still deleted and the user is signed out — edge consequence: that username stays bricked until the admin deletes the orphaned Auth user in the Firebase console).
- Admin UI: Team tab section visible ONLY when the signed-in uid is ADMIN_UID (9tQOtcl9TuZ4Job5jiz9V7ZR6tu1, constant in firebase-api.js) listing pending requests (username + display name + time) with Approve / Reject. Approve sets users/{uid}.approved=true + request approved + notification to the requester. Reject sets status rejected (requester sees it on the waiting screen; account stays unusable; the client never deletes another user's Auth account).
- Rules: users create requires `approved == false`; owner updates can never touch `approved`; only the admin may set approved=true (and only that field); signupRequests create by requester (own uid, pending), read by requester+admin, update by admin only (pending → approved/rejected), delete by requester while pending. Cancel needed delete allowances on usernames/users/teams/notifications gated strictly on the account still being unapproved (missing field defaults to approved), so approved accounts stay permanent. Existing rules kept passing (mock suite).
- Honest limit: enforcement is the UI gate + rules on the approval fields. An unapproved user's location/track writes are NOT blocked by rules (that would need per-collection approval checks — out of scope here). Rules behavior was NOT verified against the live emulator (no firebase CLI/Java in the child VM); the deploy below validated the rules release server-side.
- Tests: scripts/test-signup-approval.mjs (47 passed): signup-creates-pending + admin notification (both paths), entry blocked while pending, approve unblocks, reject keeps blocked + visible, non-admin list/approve 403, cancel deletes Auth + docs + frees username, approved user cannot cancel (400), legacy users enter, duplicate username 409, no passwords in docs.

### Feature 2 — background service survives recents-swipe (:bg process)
- RiderLocationService now runs in its own process (android:process=":bg" in the plugin manifest; the workflow's manifest step only inserts <uses-permission> lines, verified by reading it, so :bg survives the build). START_STICKY kept; BootReceiver now also handles QUICKBOOT_POWERON + MY_PACKAGE_REPLACED (restart after app update, which kills the :bg process without a START_STICKY restart).
- Cross-process liveness (the crux): Java statics do NOT cross processes, so the old sRunning/isRunning read always saw false from the main-process plugin. The service now writes a 10 s heartbeat (timestamp + live-socket state + queued points + latest teammates) into a dedicated `rider-team-bg-heartbeat` prefs file; the plugin's isServiceAlive() requires the persisted start flag AND a heartbeat fresher than 30 s. refreshLiveToken() persists the token to prefs instead of a cross-process static call. The old LiveEventSink was removed (a main-process sink is invisible in :bg; nothing lost — the web side owns its own room connection while open, and there is no JS to forward to when closed). Service verified self-contained (SharedPreferences params, Firestore REST, OkHttp WS; no WebView/Capacitor use).
- Honest limit (in code comments too): a user FORCE-STOP (App info → Force stop) cannot be survived by any app including Google Maps — Android blocks all components until the user reopens the app. :bg + START_STICKY covers recents-swipe and OS kills, not force-stop.
- Tests: scripts/test-bg-service.mjs (41 passed): manifest declares :bg, START_STICKY, receivers; heartbeat/self-containment assertions. Java was NOT compiled (no javac on this VM) — the CI build is the check; no phone verification claimed.

### Feature 3 — bridge diagnostic line (v7.1 phone evidence, 16:20 CET)
- Evidence: Profile showed "প্ল্যাটফর্ম: নেটিভ অ্যাপ (APK)" (window.Capacitor exists) AND "ব্যাকগ্রাউন্ড: এই ডিভাইসে নেই (ওয়েব)" (bgPlugin() null) in the SAME refresh. On paper Cap.registerPlugin() never returns null (double-register returns the existing proxy), so the failure must be one recorded step.
- New Profile battery-card line #bridgeDiag, set by refreshBgStatus(). Pure helper formatBridgeDiag() in public/bg-health.js (testable): reports, in short Bengali, window.Capacitor present? / registerPlugin a function? / registerPlugin result or thrown message / Cap.PluginHeaders (the native-injected plugin list, verified real in @capacitor/core 7.6.11 source) contains RiderBackgroundLocation? / isRunning result or thrown message. app.js probeBridgeDiag() records each step without ever throwing (bgPlugin() now uses it; the web fallback extracted to bgWebFallback()); refreshBgStatus() calls isRunning directly so a thrown error is recorded instead of swallowed by bgCall. 10 new checks in test-bg-health.mjs §6.
- Version checks (this round): capacitor/package.json pins @capacitor/android, @capacitor/cli, @capacitor/core ALL at ^7.6.11 — no mismatch. v7.1 APK verified to contain assets/native-bridge.js AND assets/capacitor.plugins.json listing rider-background-location → com.ciaoitaly.riderteam.bg.RiderBackgroundLocationPlugin. So the bridge JS asset and the plugin registration are present in the APK; the diagnostic line will show on the next phone screenshot exactly which step fails at runtime.
- Phone setting still open (from the user's 16:20 permissions screenshot): Location "Allowed all the time" ✓, Notifications Allowed ✓, but "Manage app if unused" is STILL ON — he still needs to turn it off (system setting, cannot be changed from code).

### Tests + deploy (this round)
- Full `npm test`: 89 (firebase) + 29 (route-page) + 42 (bg-health, incl. 10 new diag checks) + 62 (live-socket) + 67 (workers) + 47 (signup-approval, new) + 41 (bg-service, new) = 377 checks, 0 failed; load test passed. New suites wired into package.json `test` script. Id cross-check: 102 ids referenced in app.js, none missing from index.html. node --check clean on app.js + bg-health.js.
- Deployed 16:3x CET: `firebase deploy --only hosting,firestore:rules` — release complete. Served files verified md5-identical to local: app.js, bg-health.js, index.html, firebase-api.js, style.css (served app.js contains bridgeDiag/probeBridgeDiag/gateToApp/approveSignup; served index.html contains bridgeDiag/waitingView/adminSignupCard).
- Trade-off reminder: v7 bundles public/ locally, so these web changes reach phones ONLY via a new APK build (v7.2).

### Files changed (v7.2)
public/firebase-api.js, public/app.js, public/index.html, public/style.css, public/bg-health.js, firestore.rules, scripts/test-signup-approval.mjs (new), scripts/test-bg-service.mjs (new), scripts/test-bg-health.mjs, plugins/rider-background-location/android/src/main/AndroidManifest.xml, plugins/rider-background-location/android/src/main/java/com/ciaoitaly/riderteam/bg/RiderLocationService.java, plugins/rider-background-location/android/src/main/java/com/ciaoitaly/riderteam/bg/RiderBackgroundLocationPlugin.java, plugins/rider-background-location/android/src/main/java/com/ciaoitaly/riderteam/bg/BootReceiver.java, package.json, DEPLOY.md.

### Suggested commit message for the parent's GitHub upload
"v7.2: admin approval for new accounts + :bg background process + bridge diagnostic (DEPLOY.md §24)"

### §24 addendum 5 — GitHub upload + CI #77 + v7.2 APK delivered (6 Dec 16:32–16:41 CET)
- Browser task (device browser, 9 min): all 15 files uploaded in 5 web-UI batches, temp branch temp-v7.2 + PR #5 squash-merge, branch deleted. Main HEAD **d9f6740** ("v7.2: admin approval for new accounts + :bg background process + bridge diagnostic (DEPLOY.md §24)", +1432/−151, 15 files). Every file size on main matches the granted bytes exactly.
- CI run **#77 SUCCEEDED** (2m 14s; only Node 20 / setup-java deprecation warnings). Release commit followed with the APK.
- **v7.2 APK — parent-verified + delivered 16:41 CET: 10,108,671 bytes, md5 7734da0e99fea4f0700f023543c0b0f9, sha256 df2ad6fd7c8b8ab447bf1ac00a9bf478793e6d2adc081ff6585198d8b5d5b185**, 577 entries. ALL 12 public files + both vendor files byte-identical to local (incl. bridgeDiag/approveSignup markers: 10 in bundled app.js, 29 "approved" in firebase-api.js). Bundled config: no server block, webDir ../public. Dex: LiveSocket 17, RiderLocationService 19, plugin 3, FirebaseAuth 37, BootReceiver 3. Manifest (UTF-16): all 6 permissions + **android:process=":bg" present** + service + BootReceiver. google-services in resources.arsc (project ×3, Android appId ×1). capacitor.plugins.json lists all 3 plugins.
- Evan account: user asked 16:38 CET to create username evan / pass 123456. Found an orphan Auth user evan@riderteam.app (uid j5IVtIB0R4XXNkhadQnGRGjt9tN2) created 16:34 CET (4 min earlier — a signup attempt whose profile docs never landed); completed it instead of duplicating: password set to 123456 via Admin API + all 5 Firestore docs written (approved=true, admin-ordered) + sign-in verified (first attempt failed on propagation delay, retry OK). Password 123456 is weak — user told to change it.

## §25 — "everyone sees everyone": joined teams now visible (6 Dec 18:22–18:35 CET)
- **Bug (verified from live Firestore 18:20 CET):** Miraj's team had 4 members (miraj28, zahir28, raj28, evan), but Raj's team was [raj28] only, Zahir's [zahir28], Evan's [evan]. `myTeamUids(user)` only read teams the user OWNS (`user.teams` + own uid) — never teams the user is a MEMBER of. So Raj/Zahir/Evan could never see Miraj or each other even when everyone was live. User's words: everyone in a team sees everyone in that team, just with mobile data on.
- **Fix, Firestore path (public/firebase-api.js):** `myTeamUids` now unions `user.teams` + own uid with the owners of every team whose `members` array contains my uid, via `db.query('teams', [{field:'members', op:'array-contains', value: user.uid}])` (new `myTeamOwnerUids`, owners deduped in a Set; shaped docs carry `ownerUid`, falling back to doc `id`). One function feeds `getLiveTeam`, proximity alerts (`updateLocation`), `appendTrackPoints` (`sharedWith`) and the `getHistory` permission check — all four now cover joined teams with no logic change in any of them. New exported `getMyTeamOwnerUids()` (owner uids incl. my own) is the contract the WS side uses for room membership.
- **Design choice — query vs `teams` array:** membership is read live from the team docs (`members array-contains my uid`) instead of trusting the denormalized `teams` array on the user doc, which can go stale (a member added before the bookkeeping existed, or an interrupted write) while the team doc's `members` is correct. The `teams` array is still unioned in as a fallback. No cross-user writes, no backfill migration. Cost: one extra query (one read per team I'm a member of) per `updateLocation` / `getLiveTeam` / `appendTrackPoints` / `getHistory` call — negligible, teams are few per rider.
- **Rules: NOT changed.** Teams read is already `allow read: if signedIn()` (firestore.rules line 138), which permits the array-contains query; a single-field `array-contains` needs no composite index.
- **Fix, WS path — multi-room on BOTH sides (no Firestore-only case left, except all-sockets-down fallback):**
  - Web (`public/live-socket.js` + `public/app.js`): one socket per team room (`S._liveSockets` map), each with the same handlers, merging into one rider set via new pure helpers `createMultiRoomStore()` (a room's `state` replaces only that room's rows; a fresher fix is never clobbered by an older snapshot; stale rows dropped; `leave`/`dropRoom` drops a rider only when no other room still reports them) and `mergeLiveRiders()` (fresher `updatedAt` wins per uid; Firestore-only riders added). `ensureLiveSocket()` is now async, reads `API.getMyTeamOwnerUids()`, opens one socket per room, closes rooms no longer wanted; re-derived on Delivery ON, foreground return and team change (no polling loop). `sendLocation()` fans out to every connected room socket (each throttles at 1 Hz inside live-socket.js). `refreshLive()` always merges WS store rows + fresh Firestore rows, so a joined-team room whose socket is down falls back to Firestore instead of vanishing, and a stale doc can never clobber a live WS fix. `S._liveSocket` stays the own-team socket alias, so `liveMode()` still keys off the own-team socket exactly as before. `startBackgroundService()` passes `teamIds` (plus legacy `teamId`) to native.
  - Native (`RiderLocationService.java`, `RiderBackgroundLocationPlugin.java`; `LiveSocket.java` unchanged — already a self-contained per-room client): single `liveSocket` → `List<LiveSocket> liveSockets`, one per team. Reads `teamIds` (comma-joined pref) with fallback to legacy single `teamId` (prefs written by v7.2 still join the own room after upgrade). Each fix goes to every room; heartbeat reports connected-when-any-room-up, teammates as the deduped union across rooms. Plugin `start()` accepts `teamIds` (JS array via `call.getArray`) with legacy `teamId` fallback; persists both for backward compat. `dist/index.d.ts` + `dist/index.js` updated. 1 Hz sampling, Firestore batched route history, `:bg` process, heartbeat liveness untouched.
  - Leaving/removal: web closes un-wanted rooms + `dropRoom()`s them (triggered by `loadTeam()` after leave/remove/approve and by foreground return); native re-derives the room list on every (re)start.
  - Behaviour note: `liveMode()` still reports WS-live off the own-team socket only. If the own socket is down but a joined-team socket is up, the badge reads "Firestore" while joined-room WS fixes still flow in via the store merge — riders are never hidden, only the badge is conservative.
- **Tests: 414 passed, 0 failed** (was 377 at the start of the round; +15 in test-firebase §11e/§11f/§13 — joined-team visibility, proximity alert for a joined member, leave/remove disappearance on both sides — +22 in test-live-socket §12/§13/§14 — multi-room store, mergeLiveRiders, two sockets at 1 Hz each). Load test passed. `node --check` clean. Constraints intact: LIVE_MAX_AGE_MS still 10 min; admin-approval (`approved`) untouched; `:bg` + bridge diagnostic untouched.
- **Deploy:** `firebase deploy --only hosting` (rules unchanged) — release complete; served app.js / firebase-api.js / live-socket.js verified md5-identical to local, with the new markers present in the served code. No GitHub upload done here — parent does it.
- **Files changed (9):** public/firebase-api.js, public/app.js, public/live-socket.js, scripts/test-firebase.mjs, scripts/test-live-socket.mjs, plugins/rider-background-location/android/src/main/java/com/ciaoitaly/riderteam/bg/RiderLocationService.java, plugins/rider-background-location/android/src/main/java/com/ciaoitaly/riderteam/bg/RiderBackgroundLocationPlugin.java, plugins/rider-background-location/dist/index.d.ts, plugins/rider-background-location/dist/index.js.
- **Caveat:** Java was never compiled on this VM (no javac) — CI `assembleDebug` is the gate for the two Java files.
