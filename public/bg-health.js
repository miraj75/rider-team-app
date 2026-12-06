/**
 * Rider Team — background-service health helpers (pure, no DOM).
 *
 * Why this file exists: on 2026-12-06 the route page kept drawing a
 * straight line for a winding ride, and the live evidence showed the
 * cause was NOT the renderer — today's track doc held 98 points but
 * only ONE travel leg (Scalo San Lorenzo 01:24 CET → Torpignattara
 * 01:36 CET, 2.77 km in 754 s) and the rest was stationary GPS jitter
 * around one spot, with a 5-hour blackout overnight. The native
 * background service was not delivering fixes while the app was
 * backgrounded/locked, so the ride was never recorded. The foreground
 * engine only records while the app is open.
 *
 * Two defences live here (tested in scripts/test-bg-health.mjs):
 *  - shouldEnsureBackground(): the app re-checks the service on a
 *    throttle (foreground return + every 5 min while Delivery is ON)
 *    and restarts it when it is dead — a service killed by the OS or
 *    never started after a permission grant heals itself the next time
 *    the user opens the app, instead of silently recording nothing.
 *  - backgroundStatusText(): a plain-language status line shown in
 *    the Profile tab, so the rider (and a screenshot) can tell at a
 *    glance whether background recording is actually running.
 */
'use strict';

/** Throttle between background-service ensure attempts (5 min). */
export const BG_ENSURE_INTERVAL_MS = 5 * 60 * 1000;

/**
 * Should the app re-check the background service now? Pure throttle +
 * guards — the caller then refreshes the live state (isRunning) and
 * restarts the service only if it is dead.
 * - deliveryOn: Delivery must be ON (the service only runs then).
 * - hasPlugin: the native plugin must exist (Android APK, not web).
 * - everStarted: a previous start must have succeeded at least once —
 *   if permissions were never granted, the manual Delivery-ON flow
 *   owns the Settings prompts; a quiet retry must never pop dialogs.
 * - lastEnsureAt / now: at most one check per interval.
 * Note the live state is deliberately NOT an input here: it goes stale
 * (a service alive at start can be killed later), so every check
 * refreshes it from the native side before deciding a restart.
 */
export function shouldEnsureBackground({ deliveryOn, hasPlugin, everStarted, lastEnsureAt, now }) {
  if (!deliveryOn || !hasPlugin || !everStarted) return false;
  return (now || Date.now()) - (lastEnsureAt || 0) >= BG_ENSURE_INTERVAL_MS;
}

/**
 * Plain-language background status for the Profile tab.
 * - hasPlugin false: plain web, no native service exists.
 * - deliveryOn false: the service is intentionally off.
 * - liveRunning true: the service reports itself alive.
 * - everStarted false: it was never started (permissions not done).
 * - otherwise: it was started once but is dead now — the next ensure
 *   will restart it, and until then the route is not being recorded
 *   while the app is closed.
 */
export function backgroundStatusText({ hasPlugin, deliveryOn, liveRunning, everStarted }) {
  if (!hasPlugin) return 'ব্যাকগ্রাউন্ড: এই ডিভাইসে নেই (ওয়েব)';
  if (!deliveryOn) return 'ব্যাকগ্রাউন্ড: বন্ধ (ডেলিভারি বন্ধ)';
  if (liveRunning) return 'ব্যাকগ্রাউন্ড: চালু আছে';
  if (!everStarted) return 'ব্যাকগ্রাউন্ড: এখনো চালু হয়নি — অনুমতি দিন';
  return 'ব্যাকগ্রাউন্ড: বন্ধ — অ্যাপ বন্ধ থাকলে রুট রেকর্ড হবে না';
}

/**
 * One-line Capacitor-bridge diagnostic for the Profile tab (2026-12-06,
 * v7.1 phone evidence). The Profile showed "প্ল্যাটফর্ম: নেটিভ অ্যাপ
 * (APK)" (window.Capacitor exists, isNativePlatform() true) AND
 * "ব্যাকগ্রাউন্ড: এই ডিভাইসে নেই (ওয়েব)" (bgPlugin() null) in the SAME
 * refresh — on paper Cap.registerPlugin() never returns null (it returns
 * the existing proxy on double-register), so the only way to find out
 * which step fails on the phone is to record each step and show it.
 * Input d (all optional, all safe to be missing):
 * - capPresent: window.Capacitor exists at all.
 * - registerFn: typeof Cap.registerPlugin === 'function'.
 * - registered: registerPlugin() returned a proxy.
 * - registerError: the message registerPlugin() threw (if it threw).
 * - headerFound: Cap.PluginHeaders (the native-injected plugin list)
 *   contains 'RiderBackgroundLocation' (true), does not (false), or
 *   could not be read (undefined).
 * - isRunning: the service's live state from the plugin (true/false),
 *   or null when the call never returned one.
 * - isRunningError: the message the isRunning call threw (if it threw).
 * The line is short on purpose: it must be readable in a screenshot.
 */
export function formatBridgeDiag(d) {
  d = d || {};
  if (!d.capPresent) return 'ব্রিজ: নেই (ওয়েব)';
  if (!d.registerFn) return 'ব্রিজ: আছে, registerPlugin নেই';
  if (d.registerError) return 'ব্রিজ: রেজিস্টার হয়নি — ' + String(d.registerError).slice(0, 50);
  if (d.headerFound === false) return 'ব্রিজ: প্লাগইন হেডার নেই (নেটিভে নেই)';
  if (d.isRunningError) return 'ব্রিজ: ঠিক আছে • isRunning: ' + String(d.isRunningError).slice(0, 50);
  if (d.isRunning === true) return 'ব্রিজ: ঠিক আছে • প্লাগইন: আছে • সার্ভিস: চালু';
  if (d.isRunning === false) return 'ব্রিজ: ঠিক আছে • প্লাগইন: আছে • সার্ভিস: বন্ধ';
  return 'ব্রিজ: ঠিক আছে • প্লাগইন: রেজিস্টার হয়েছে';
}
