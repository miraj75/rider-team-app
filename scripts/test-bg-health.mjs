/**
 * Regression tests for the background-recording fix (2026-12-06 11:26 CET).
 *
 * Live evidence that drove this round: today's track doc held 98 points
 * but only ONE travel leg (Scalo San Lorenzo 01:24 CET → Torpignattara
 * 01:36 CET, 2.77 km in 754 s) and the rest was stationary GPS jitter
 * around one spot, with a 5-hour overnight blackout. The route page
 * drew that data faithfully — straight — because the native background
 * service delivered no fixes while the app was backgrounded/locked.
 * A second, independent cause: firebase.json cached JS/CSS for
 * max-age=3600, so the phone's WebView was still running the pre-fix
 * code 2 minutes after the 11:21 deploy.
 *
 * What this suite guards:
 *  1. the quiet self-heal decision (public/bg-health.js) — restart
 *     only when Delivery is ON, the plugin exists, a start succeeded
 *     at least once, and the throttle window has passed;
 *  2. the Profile-tab background status text for every state;
 *  3. the Hosting cache headers — index.html must never be stored,
 *     JS/CSS must revalidate on every load (no max-age=3600);
 *  4. the native service records densely enough to draw a winding
 *     route (20 s / 10 s fastest / 15 m, not 60 s / 30 s / 25 m);
 *  5. isRunning() reports the service alive RIGHT NOW, not a merely
 *     persisted start (a persisted-but-dead service must read dead,
 *     or the self-heal never fires).
 *
 * Usage: node scripts/test-bg-health.mjs
 */
import fs from 'fs';
import {
  BG_ENSURE_INTERVAL_MS,
  backgroundStatusText,
  formatBridgeDiag,
  shouldEnsureBackground,
} from '../public/bg-health.js';

let passed = 0, failed = 0;
const results = [];
function check(name, cond, extra) {
  if (cond) { passed++; results.push('ok - ' + name); }
  else { failed++; results.push('FAIL - ' + name + (extra !== undefined ? ' :: ' + extra : '')); }
}

const NOW = 1796552900000; // 2026-12-06 ~11:30 CET
const base = {
  deliveryOn: true, hasPlugin: true, everStarted: true,
  lastEnsureAt: 0, now: NOW,
};

/* --- 1. shouldEnsureBackground: throttle + guards --- */
check('ensure: due when never checked', shouldEnsureBackground(base));
check('ensure: throttled inside 5 min',
  !shouldEnsureBackground({ ...base, lastEnsureAt: NOW - 60 * 1000 }));
check('ensure: due again after 5 min',
  shouldEnsureBackground({ ...base, lastEnsureAt: NOW - BG_ENSURE_INTERVAL_MS }));
check('ensure: 1 ms inside the window is still throttled',
  !shouldEnsureBackground({ ...base, lastEnsureAt: NOW - BG_ENSURE_INTERVAL_MS + 1 }));
check('ensure: no when Delivery is OFF',
  !shouldEnsureBackground({ ...base, deliveryOn: false }));
check('ensure: no on web (no plugin)',
  !shouldEnsureBackground({ ...base, hasPlugin: false }));
check('ensure: no when never started (permissions not done)',
  !shouldEnsureBackground({ ...base, everStarted: false }));
check('ensure: interval constant is 5 min',
  BG_ENSURE_INTERVAL_MS === 5 * 60 * 1000);

/* --- 2. backgroundStatusText --- */
check('status: web has no background service',
  backgroundStatusText({ hasPlugin: false, deliveryOn: true, liveRunning: false, everStarted: false })
  === 'ব্যাকগ্রাউন্ড: এই ডিভাইসে নেই (ওয়েব)');
check('status: Delivery OFF means background off',
  backgroundStatusText({ hasPlugin: true, deliveryOn: false, liveRunning: false, everStarted: true })
  === 'ব্যাকগ্রাউন্ড: বন্ধ (ডেলিভারি বন্ধ)');
check('status: live service reads running',
  backgroundStatusText({ hasPlugin: true, deliveryOn: true, liveRunning: true, everStarted: true })
  === 'ব্যাকগ্রাউন্ড: চালু আছে');
check('status: never started reads not-started',
  backgroundStatusText({ hasPlugin: true, deliveryOn: true, liveRunning: false, everStarted: false })
  === 'ব্যাকগ্রাউন্ড: এখনো চালু হয়নি — অনুমতি দিন');
check('status: started-once but dead reads dead',
  backgroundStatusText({ hasPlugin: true, deliveryOn: true, liveRunning: false, everStarted: true })
  === 'ব্যাকগ্রাউন্ড: বন্ধ — অ্যাপ বন্ধ থাকলে রুট রেকর্ড হবে না');

/* --- 3. Hosting cache headers (firebase.json) --- */
const fb = JSON.parse(fs.readFileSync(new URL('../firebase.json', import.meta.url), 'utf8'));
const headers = (fb.hosting && fb.hosting.headers) || [];
const jsRule = headers.find((h) => h.source === '**/*.@(js|css)');
const htmlRule = headers.find((h) => h.source === '**/index.html');
const headerVal = (rule) => {
  const hit = (rule.headers || []).find((x) => x.key.toLowerCase() === 'cache-control');
  return hit ? hit.value : '';
};
check('headers: a JS/CSS rule exists', !!jsRule);
check('headers: JS/CSS must revalidate (no-cache)',
  !!jsRule && headerVal(jsRule).includes('no-cache'), headerVal(jsRule));
check('headers: JS/CSS must NOT carry max-age=3600',
  !!jsRule && !headerVal(jsRule).includes('max-age=3600'), headerVal(jsRule));
check('headers: an index.html rule exists', !!htmlRule);
check('headers: a root (/) rule exists — the app loads the bare path, not /index.html',
  headers.some((h) => h.source === '/' || h.source === '**'));
check('headers: index.html must never be stored (no-store)',
  !!htmlRule && headerVal(htmlRule).includes('no-store'), headerVal(htmlRule));
check('headers: index.html must revalidate (no-cache)',
  !!htmlRule && headerVal(htmlRule).includes('no-cache'), headerVal(htmlRule));

/* --- 4. Native service density (RiderLocationService.java) --- */
/* Re-baselined 2026-12-06 for the Cloudflare DO migration: live GPS is now
   1 Hz over the WebSocket (was 20 s in the v5 APK). */
const svc = fs.readFileSync(
  new URL('../plugins/rider-background-location/android/src/main/java/com/ciaoitaly/riderteam/bg/RiderLocationService.java', import.meta.url), 'utf8');
check('native: interval is 1 s (1 Hz live GPS for the DO room)',
  svc.includes('LOCATION_INTERVAL_MS = 1_000')
  && svc.includes('Priority.PRIORITY_HIGH_ACCURACY, LOCATION_INTERVAL_MS'));
check('native: old 20 s interval is gone',
  !svc.includes('20_000'));
check('native: fastest interval is 1 s',
  svc.includes('LOCATION_FASTEST_MS = 1_000')
  && svc.includes('setMinUpdateIntervalMillis(LOCATION_FASTEST_MS)'));
check('native: old 10 s fastest is gone',
  !svc.includes('LOCATION_FASTEST_MS = 10_000'));
/* NOTE: the literal 10_000 still appears once, as the heartbeat
   interval (HEARTBEAT_INTERVAL_MS) added by FEATURE 2 — the check
   above is scoped to the location constant so it does not trip on it. */
check('native: min displacement is 5 m',
  svc.includes('LOCATION_MIN_DISTANCE_M = 5f')
  && svc.includes('setMinUpdateDistanceMeters(LOCATION_MIN_DISTANCE_M)'));
check('native: old 15 m displacement is gone',
  !svc.includes('15f'));

/* --- 5. isRunning() reports the live service (plugin) --- */
/* Re-baselined 2026-12-06 for FEATURE 2 (separate :bg process): Java
   statics do NOT cross processes, so the old sRunning read always saw
   false from the main-process plugin once the service moved to :bg.
   Liveness is now a SharedPreferences heartbeat the service writes
   every 10 s, read with a 30 s staleness threshold (isServiceAlive). */
const plugin = fs.readFileSync(
  new URL('../plugins/rider-background-location/android/src/main/java/com/ciaoitaly/riderteam/bg/RiderBackgroundLocationPlugin.java', import.meta.url), 'utf8');
check('native: isRunning returns the heartbeat-proven live state',
  plugin.includes('ret.put("running", isServiceAlive());'));
check('native: isRunning no longer reads the static sRunning flag',
  !plugin.includes('RiderLocationService.sRunning'));
check('native: isRunning no longer ORs in the persisted flag',
  !plugin.includes('sRunning || persisted'));
check('native: isRunning still reports persisted separately',
  plugin.includes('ret.put("persisted", persisted);'));
check('native: isServiceAlive requires the persisted start flag',
  plugin.includes('prefs().getBoolean(KEY_RUNNING, false)'));
check('native: isServiceAlive applies the heartbeat staleness threshold',
  plugin.includes('RiderLocationService.HEARTBEAT_STALE_MS'));

/* --- 6. Bridge diagnostic line (formatBridgeDiag) --- */
/* 2026-12-06, v7.1 phone evidence: Profile showed "প্ল্যাটফর্ম: নেটিভ
   অ্যাপ (APK)" AND "ব্যাকগ্রাউন্ড: এই ডিভাইসে নেই (ওয়েব)" in the same
   refresh — the probe must name the exact failing step, in Bengali,
   short enough for a screenshot. */
check('diag: no Capacitor reads as web',
  formatBridgeDiag({}) === 'ব্রিজ: নেই (ওয়েব)');
check('diag: Capacitor without registerPlugin is named',
  formatBridgeDiag({ capPresent: true }) === 'ব্রিজ: আছে, registerPlugin নেই');
check('diag: a register throw is shown with its message',
  formatBridgeDiag({ capPresent: true, registerFn: true, registerError: 'boom' }).startsWith('ব্রিজ: রেজিস্টার হয়নি — boom'));
check('diag: missing native header is named',
  formatBridgeDiag({ capPresent: true, registerFn: true, registered: true, headerFound: false }) === 'ব্রিজ: প্লাগইন হেডার নেই (নেটিভে নেই)');
check('diag: live service reads running',
  formatBridgeDiag({ capPresent: true, registerFn: true, registered: true, headerFound: true, isRunning: true }) === 'ব্রিজ: ঠিক আছে • প্লাগইন: আছে • সার্ভিস: চালু');
check('diag: dead service reads stopped',
  formatBridgeDiag({ capPresent: true, registerFn: true, registered: true, headerFound: true, isRunning: false }) === 'ব্রিজ: ঠিক আছে • প্লাগইন: আছে • সার্ভিস: বন্ধ');
check('diag: an isRunning throw is shown with its message',
  formatBridgeDiag({ capPresent: true, registerFn: true, registered: true, headerFound: true, isRunningError: 'UNIMPLEMENTED' }).startsWith('ব্রিজ: ঠিক আছে • isRunning: UNIMPLEMENTED'));
check('diag: registered without a readable header still reads registered',
  formatBridgeDiag({ capPresent: true, registerFn: true, registered: true }) === 'ব্রিজ: ঠিক আছে • প্লাগইন: রেজিস্টার হয়েছে');
check('diag: app.js wires the probe into refreshBgStatus',
  fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8').includes("dg.textContent = formatBridgeDiag({ ...(S._bridgeDiag || {}), isRunning, isRunningError });"));
check('diag: the Profile battery card has the bridgeDiag line',
  fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8').includes('id="bridgeDiag"'));

console.log(results.join('\n'));
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
