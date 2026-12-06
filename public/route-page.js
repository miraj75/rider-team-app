/**
 * Rider Team — route-page helpers (pure, no DOM at import time).
 *
 * Why this file exists: the route page had three bugs that all came
 * from unguarded logic in app.js —
 *  1. a straight line for a winding ride: snapToRoads() drew whatever
 *     OSRM match returned, with no check that it follows the recorded
 *     GPS fixes. The public OSRM match endpoint returns TooBig/NoMatch
 *     for this app's sparse 60-second fixes in Rome's dense street grid
 *     (verified live 2026-12-06: 12 real on-road points ~250 m apart
 *     along one straight road → TooBig), and when it does return a
 *     geometry it can be a shortcut/partial match. The recorded points
 *     are the source of truth; a matched geometry is used only if it
 *     provably follows them (chooseRouteGeometry).
 *  2. the line vanishing: loadHistory cleared the line first and then
 *     waited on the OSRM round trip, and setRouteData silently dropped
 *     the draw while a style reload was in flight.
 *  3. the map flipping to the old (bright) style: the style-failure
 *     watchdog was a bare 12 s timer with no memory of a successful
 *     load — it could flip styles after the custom style had already
 *     loaded, and toggleMapStyle re-armed it, so a slow load could
 *     flip the style back again.
 * The pure decisions live here so they can be unit-tested in Node with
 * a fake MapLibre map (scripts/test-route-page.mjs); app.js keeps the
 * DOM/marker work and delegates to these.
 */
'use strict';

export const EMPTY_LINE = { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: [] } };

const EARTH_R_M = 6371000;
const toRad = (d) => (d * Math.PI) / 180;

/* [lat, lng] pairs, like the rest of the app. */
export function haversineKm(a, b) {
  const dLat = toRad(b[0] - a[0]);
  const dLng = toRad(b[1] - a[1]);
  const s = Math.sin(dLat / 2) ** 2
    + Math.cos(toRad(a[0])) * Math.cos(toRad(b[0])) * Math.sin(dLng / 2) ** 2;
  return (2 * EARTH_R_M * Math.asin(Math.sqrt(s))) / 1000;
}

export function pathLengthKm(latlngs) {
  let total = 0;
  for (let i = 1; i < latlngs.length; i++) total += haversineKm(latlngs[i - 1], latlngs[i]);
  return total;
}

/* Distance (m) from a point to one segment, equirectangular approx —
 * plenty accurate over the few-hundred-metre segments here. */
function pointToSegmentM(p, a, b) {
  const lat0 = toRad((a[0] + b[0]) / 2);
  const px = toRad(p[1]) * Math.cos(lat0) * EARTH_R_M;
  const py = toRad(p[0]) * EARTH_R_M;
  const ax = toRad(a[1]) * Math.cos(lat0) * EARTH_R_M;
  const ay = toRad(a[0]) * EARTH_R_M;
  const bx = toRad(b[1]) * Math.cos(lat0) * EARTH_R_M;
  const by = toRad(b[0]) * EARTH_R_M;
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
  const cx = ax + t * dx, cy = ay + t * dy;
  return Math.hypot(px - cx, py - cy);
}

export function pointToPolylineM(point, polyline) {
  if (!polyline || polyline.length === 0) return Infinity;
  if (polyline.length === 1) return haversineKm(point, polyline[0]) * 1000;
  let best = Infinity;
  for (let i = 0; i < polyline.length - 1; i++) {
    best = Math.min(best, pointToSegmentM(point, polyline[i], polyline[i + 1]));
  }
  return best;
}

/* Furthest either geometry strays from the other (symmetric: a bare
 * start→end chord has both its vertices ON the raw path, so a
 * one-way check would miss it — the raw vertices far from the chord
 * are what expose it). */
export function maxDeviationM(matched, raw) {
  let worst = 0;
  for (const p of matched) worst = Math.max(worst, pointToPolylineM(p, raw));
  for (const p of raw) worst = Math.max(worst, pointToPolylineM(p, matched));
  return worst;
}

/* A matched (road-snapped) geometry may only replace the recorded
 * path if it provably IS that path, snapped to roads. Anything else —
 * a shortcut, a partial match, a collapse to a near-straight chord —
 * is rejected and the caller falls back to the raw GPS polyline.
 * Thresholds: length within 80–150% of the raw path (a straightened
 * shortcut is much shorter); vertex count not collapsed (a chord has
 * ~2 vertices for a winding 12+ point track); every matched vertex
 * within 150 m of the recorded path; endpoints near the recorded
 * start/end. Returns { geometry, source: 'matched' | 'raw' }. */
export function chooseRouteGeometry(raw, matched) {
  const fallback = { geometry: raw, source: 'raw' };
  if (!raw || raw.length < 2 || !matched || matched.length < 2) return fallback;
  const rawLen = pathLengthKm(raw);
  const matchedLen = pathLengthKm(matched);
  if (rawLen <= 0) return fallback;
  if (matchedLen < 0.8 * rawLen || matchedLen > 1.5 * rawLen) return fallback;
  if (raw.length >= 8 && matched.length < Math.max(2, Math.floor(0.25 * raw.length))) return fallback;
  if (maxDeviationM(matched, raw) > 150) return fallback;
  if (haversineKm(matched[0], raw[0]) * 1000 > 150) return fallback;
  if (haversineKm(matched[matched.length - 1], raw[raw.length - 1]) * 1000 > 150) return fallback;
  return { geometry: matched, source: 'matched' };
}

/* Style-failure guard: one object per map. The watchdog may flip the
 * style ONLY while no style has ever loaded successfully on this map
 * and it has never flipped before — i.e. at most once, ever, and
 * never after the custom style (or any style) has loaded. Once a
 * style has loaded, the map stays on it; a later slow load is the
 * user's own toggle to undo, not an automatic flip. Toggling
 * deliberately still works (the user chose it), and a toggle to a
 * style that already loaded once does not re-arm the watchdog. */
export function createStyleGuard() {
  return {
    current: 'custom',
    loadedStyles: new Set(),
    flipped: false,
    timer: null,
    markLoaded() { this.loadedStyles.add(this.current); },
    mayWatchdogFlip(isStyleLoaded) {
      return !isStyleLoaded && !this.flipped && this.loadedStyles.size === 0;
    },
  };
}

/* Route line overlays, map-agnostic: works with a real MapLibre map
 * and with the fake map in scripts/test-route-page.mjs. Paints are
 * the route line's established look (white casing, light-blue
 * underlay, #1A73E8 core) — unchanged by this round. */
const ROUTE_LAYER_DEFS = [
  { kind: 'casing', paint: { 'line-color': '#ffffff', 'line-width': 13, 'line-opacity': 0.95 } },
  { kind: 'underlay', paint: { 'line-color': '#7fb3ff', 'line-width': 10, 'line-opacity': 0.9 } },
  { kind: 'core', paint: { 'line-color': '#1a73e8', 'line-width': 6 } },
];

export function ensureRouteLayersOn(map, prefix) {
  if (!map || !map.isStyleLoaded()) return false;
  if (!map.getSource(prefix + '-route')) {
    map.addSource(prefix + '-route', { type: 'geojson', data: EMPTY_LINE });
    for (const { kind, paint } of ROUTE_LAYER_DEFS) {
      map.addLayer({
        id: prefix + '-route-' + kind, type: 'line', source: prefix + '-route',
        layout: { 'line-cap': 'round', 'line-join': 'round' }, paint,
      });
    }
  }
  return true;
}

/* Set a route's data. Returns false (without throwing or dropping the
 * caller's coords — the caller keeps them in S) when the style is not
 * loaded yet; the style.load handler re-applies them then. */
export function setRouteDataOn(map, prefix, latlngs) {
  if (!map || !map.isStyleLoaded()) return false;
  if (!map.getSource(prefix + '-route')) ensureRouteLayersOn(map, prefix);
  if (!map.getSource(prefix + '-route')) return false;
  map.getSource(prefix + '-route').setData({
    type: 'Feature', properties: {},
    geometry: { type: 'LineString', coordinates: (latlngs || []).map(([lat, lng]) => [lng, lat]) },
  });
  return true;
}
