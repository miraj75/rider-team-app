/**
 * Regression tests for FEATURE 2 (2026-12-06): the background service
 * survives the app being swiped away from recents.
 *
 * What this suite guards (all by reading the native sources — there is
 * no javac on this VM, so nothing here compiles the Java):
 *  1. the service runs in its own process (android:process=":bg" in
 *     the plugin manifest, which the manifest merger carries into the
 *     app manifest);
 *  2. onStartCommand returns START_STICKY (OS restarts the service
 *     after an OS kill) and the explicit-stop path stays NOT_STICKY;
 *  3. BootReceiver restarts the service after reboot, quick-boot and
 *     app update (BOOT_COMPLETED + QUICKBOOT_POWERON +
 *     MY_PACKAGE_REPLACED);
 *  4. cross-process liveness: the plugin NEVER reads a Java static on
 *     the service (statics do not cross processes — the old sRunning
 *     read always saw false from the main process once the service
 *     moved to :bg). Instead the service writes a SharedPreferences
 *     heartbeat every 10 s and the plugin reads it with a 30 s
 *     staleness threshold; getLiveStatus takes all of its fields from
 *     prefs/heartbeat, and stop() clears the heartbeat;
 *  5. the CI workflow's manifest-injection step cannot strip the
 *     :bg declaration — it only inserts <uses-permission> lines;
 *  6. start/stop address the :bg service with explicit intents, and
 *     refreshLiveToken persists the token to prefs instead of calling
 *     across processes.
 *
 * NOT verifiable by this file (needs the CI Android build / a real
 * phone — the parent verifies those): that the manifest merger
 * actually keeps android:process=":bg", that the Java compiles, that
 * the :bg process really survives a recents-swipe, and that the
 * heartbeat file is reloaded across processes at runtime
 * (SharedPreferences reloads from disk when the file changes, and the
 * 30 s threshold absorbs reload lag — but only a device run proves
 * it). A user FORCE-STOP is not survivable by any app, including
 * Google Maps — Android blocks all components until the user reopens
 * the app; the code says so in its comments and no test here claims
 * otherwise.
 *
 * Usage: node scripts/test-bg-service.mjs
 */
import fs from 'node:fs';

let passed = 0, failed = 0;
const results = [];
function check(name, cond, extra) {
  if (cond) { passed++; results.push('ok - ' + name); }
  else { failed++; results.push('FAIL - ' + name + (extra !== undefined ? ' :: ' + extra : '')); }
}

const read = (rel) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8');

const manifest = read('../plugins/rider-background-location/android/src/main/AndroidManifest.xml');
const svc = read('../plugins/rider-background-location/android/src/main/java/com/ciaoitaly/riderteam/bg/RiderLocationService.java');
const plugin = read('../plugins/rider-background-location/android/src/main/java/com/ciaoitaly/riderteam/bg/RiderBackgroundLocationPlugin.java');
const boot = read('../plugins/rider-background-location/android/src/main/java/com/ciaoitaly/riderteam/bg/BootReceiver.java');
const workflow = read('../.github/workflows/build-apk.yml');

/* --- 1. Separate :bg process --- */
const serviceDecl = manifest.match(/<service[\s\S]*?\/>/);
check('manifest: a <service> declaration exists', !!serviceDecl);
check('manifest: service runs in its own process (:bg)',
  !!serviceDecl && serviceDecl[0].includes('android:process=":bg"'),
  serviceDecl ? serviceDecl[0] : 'no service block');
check('manifest: service keeps foregroundServiceType="location"',
  !!serviceDecl && serviceDecl[0].includes('android:foregroundServiceType="location"'));
check('manifest: service stays non-exported',
  !!serviceDecl && serviceDecl[0].includes('android:exported="false"'));
check('manifest: force-stop limit is documented honestly',
  manifest.includes('FORCE-STOP') && manifest.includes('not force-stop'));

/* --- 2. START_STICKY --- */
check('service: onStartCommand returns START_STICKY',
  svc.includes('return START_STICKY;'));
check('service: explicit-stop path returns START_NOT_STICKY, not STICKY',
  svc.includes('return START_NOT_STICKY;'));
check('service: START_STICKY is the normal path, not only a fallback',
  (svc.match(/return START_STICKY;/g) || []).length >= 1
  && svc.indexOf('return START_STICKY;') > svc.indexOf('startLocationUpdates();'));

/* --- 3. Boot / quick-boot / package-replaced receivers --- */
for (const action of ['BOOT_COMPLETED', 'QUICKBOOT_POWERON', 'MY_PACKAGE_REPLACED']) {
  check(`manifest: BootReceiver listens for ${action}`,
    manifest.includes(`android.intent.action.${action}`));
  check(`receiver: BootReceiver handles ${action}`,
    boot.includes(action === 'BOOT_COMPLETED'
      ? 'Intent.ACTION_BOOT_COMPLETED'
      : action === 'MY_PACKAGE_REPLACED'
        ? 'Intent.ACTION_MY_PACKAGE_REPLACED'
        : `"android.intent.action.${action}"`));
}
check('receiver: restart is still gated on the persisted running flag',
  boot.includes('KEY_RUNNING'));

/* --- 4. Cross-process liveness: heartbeat, not statics --- */
check('service: heartbeat prefs file is defined',
  svc.includes('HEARTBEAT_PREFS = "rider-team-bg-heartbeat"'));
check('service: heartbeat interval is 10 s',
  svc.includes('HEARTBEAT_INTERVAL_MS = 10_000'));
check('service: heartbeat staleness threshold is 30 s',
  svc.includes('HEARTBEAT_STALE_MS = 30_000'));
check('service: heartbeat is written on a repeating tick',
  svc.includes('heartbeatHandler.post(heartbeatTick)')
  && svc.includes('postDelayed(this, HEARTBEAT_INTERVAL_MS)'));
check('service: heartbeat starts in onCreate (before the first fix)',
  svc.indexOf('heartbeatHandler.post(heartbeatTick)') > svc.indexOf('public void onCreate()')
  && svc.indexOf('heartbeatHandler.post(heartbeatTick)') < svc.indexOf('public int onStartCommand('));
check('service: heartbeat is cleared in onDestroy (clean stop reads dead at once)',
  svc.includes('clearHeartbeat();') && svc.includes('removeCallbacks(heartbeatTick)'));
check('service: heartbeat carries live-socket + queue + teammates state',
  svc.includes('KEY_HEARTBEAT_LIVE_CONNECTED')
  && svc.includes('KEY_HEARTBEAT_QUEUED_POINTS')
  && svc.includes('KEY_HEARTBEAT_TEAMMATES_JSON'));
check('service: no static running flag survives (would lie across processes)',
  !svc.includes('sRunning') || svc.includes('sRunning / sInstance would always read unset'),
  'sRunning must be gone except in the explanatory comment');
check('service: no static service instance survives',
  !svc.includes('sInstance =') && !svc.includes('private static volatile RiderLocationService sInstance'));
check('service: no static LiveEventSink survives (a main-process sink is invisible in :bg)',
  !svc.includes('sLiveEventSink') || svc.includes('The old static LiveEventSink is gone'));
check('service: no static snapshot accessors survive',
  !svc.includes('public static boolean isLiveConfigured()')
  && !svc.includes('public static boolean isLiveConnected()')
  && !svc.includes('public static int getQueuedPointCount()')
  && !svc.includes('public static List<JSONObject> getLatestTeammates()'));
check('plugin: isRunning uses the heartbeat check, not a static',
  plugin.includes('ret.put("running", isServiceAlive());')
  && !plugin.includes('RiderLocationService.sRunning'));
check('plugin: isServiceAlive requires persisted start + fresh heartbeat',
  plugin.includes('isServiceAlive()')
  && plugin.includes('RiderLocationService.HEARTBEAT_STALE_MS')
  && plugin.includes('KEY_HEARTBEAT_MS'));
check('plugin: heartbeat lives in its own prefs file (no cross-process write contention)',
  plugin.includes('RiderLocationService.HEARTBEAT_PREFS'));
check('plugin: getLiveStatus reads live state from the heartbeat file',
  plugin.includes('KEY_HEARTBEAT_LIVE_CONNECTED')
  && plugin.includes('KEY_HEARTBEAT_QUEUED_POINTS')
  && plugin.includes('KEY_HEARTBEAT_TEAMMATES_JSON'));
check('plugin: getLiveStatus reports the heartbeat age for diagnostics',
  plugin.includes('heartbeatAgeMs'));
check('plugin: stop() clears the heartbeat so the service reads dead at once',
  plugin.includes('heartbeatPrefs().edit().clear().apply();'));
check('plugin: refreshLiveToken persists the token to prefs (no cross-process static call)',
  plugin.includes('prefs().edit().putString("idToken", idToken).apply();')
  && !plugin.includes('RiderLocationService.refreshLiveToken'));

/* --- 5. CI workflow cannot strip the :bg declaration --- */
const injectStep = workflow.match(/Add location permissions to AndroidManifest[\s\S]*?p\.write_text\(s\)/);
check('workflow: the manifest-injection step exists', !!injectStep);
check('workflow: injection only inserts <uses-permission> lines',
  !!injectStep && injectStep[0].includes('<uses-permission')
  && !injectStep[0].includes('<service') && !injectStep[0].includes('android:process'));
check('workflow: injection only touches the app manifest, never the plugin manifest',
  !!injectStep && injectStep[0].includes("android/app/src/main/AndroidManifest.xml")
  && !injectStep[0].includes('plugins/rider-background-location'));

/* --- 6. Explicit intents + self-contained service --- */
check('plugin: start() uses an explicit intent (routed to :bg by Android)',
  plugin.includes('new Intent(getContext(), RiderLocationService.class)')
  && plugin.includes('startForegroundService(intent)'));
check('plugin: stop() uses an explicit intent to stop the :bg service',
  plugin.includes('getContext().stopService(new Intent(getContext(), RiderLocationService.class))'));
check('service: params come from SharedPreferences (survive the process split)',
  svc.includes('getSharedPreferences(RiderBackgroundLocationPlugin.PREFS, MODE_PRIVATE)'));
check('service: location still comes from FusedLocationProvider, Firestore via REST, live via WebSocket',
  svc.includes('FusedLocationProviderClient') && svc.includes('FirestoreRest') && svc.includes('LiveSocket'));

/* Code-level check (comments stripped): the service must not touch the
   WebView or the Capacitor bridge — those live in the main process. */
const svcCode = svc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
check('service: no WebView / Capacitor bridge dependency',
  !svcCode.includes('WebView') && !svcCode.includes('getBridge') && !svcCode.includes('Capacitor'));

console.log(results.join('\n'));
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
