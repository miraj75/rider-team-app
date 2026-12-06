/**
 * Rider Team — route-history batching (pure, no DOM, no Firebase).
 *
 * The WS live path sends fixes at 1 Hz, but the route history must
 * NOT become one Firestore write per second: points are collected
 * locally and flushed in batches — every 50 points or every 45 s,
 * whichever comes first. Order is preserved (points are appended in
 * arrival order), and the >=10 m / >=45 s gate semantics live in
 * firebase-api.js appendTrackPoints(), which the flush calls — the
 * batcher itself never drops or reorders a point.
 *
 * While the app runs on the Firestore fallback path, updateLocation()
 * already appends track points on every send, so app.js only feeds
 * this batcher while the WS path is active (see sendLocation).
 */
'use strict';

/** Flush after this many buffered points. */
export const TRACK_BATCH_MAX_POINTS = 50;
/** Flush after this long with unflushed points (30–60 s window). */
export const TRACK_BATCH_FLUSH_MS = 45000;

function validPoint(p) {
  return p && typeof p === 'object'
    && Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lng))
    && Number(p.lat) >= -90 && Number(p.lat) <= 90
    && Number(p.lng) >= -180 && Number(p.lng) <= 180;
}

/**
 * @param {object} opts - { onFlush(points), maxPoints, flushIntervalMs,
 *   now, timers }. onFlush receives the batch in arrival order; its
 *   return value (promise or not) is returned by flush().
 */
export function createTrackBatcher(opts) {
  const o = opts || {};
  const onFlush = o.onFlush;
  const maxPoints = o.maxPoints || TRACK_BATCH_MAX_POINTS;
  const flushIntervalMs = o.flushIntervalMs || TRACK_BATCH_FLUSH_MS;
  const nowFn = o.now || (() => Date.now());
  const timers = o.timers || {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
  };
  let points = [];
  let timer = null;

  function clearTimer() {
    if (timer != null) { timers.clearTimeout(timer); timer = null; }
  }
  function armTimer() {
    if (timer != null || !points.length) return;
    timer = timers.setTimeout(() => { timer = null; flush(); }, flushIntervalMs);
  }
  function flush() {
    if (!points.length) { clearTimer(); return undefined; }
    const batch = points;
    points = [];
    clearTimer();
    if (typeof onFlush !== 'function') return undefined;
    return onFlush(batch);
  }
  function add(point) {
    if (!validPoint(point)) return false;
    points.push({
      lat: Number(point.lat), lng: Number(point.lng),
      ts: Number.isFinite(Number(point.ts)) ? Number(point.ts) : nowFn(),
      speed: Number.isFinite(Number(point.speed)) ? Number(point.speed) : null,
    });
    if (points.length >= maxPoints) flush();
    else armTimer();
    return true;
  }
  return {
    add,
    flush,
    size() { return points.length; },
    pending() { return points.map((p) => ({ ...p })); },
  };
}
