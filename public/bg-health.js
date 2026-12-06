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
