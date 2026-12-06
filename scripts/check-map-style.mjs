/**
 * Scripted check for public/positron-custom.json: validates it is a
 * well-formed MapLibre style (v8) and that the road hierarchy, colours
 * and labels match the user's Google-Maps-like spec (real vector paint,
 * not a filter).
 *
 * Hierarchy rules enforced:
 *  - Only motorway / trunk / primary use a yellow-family fill.
 *  - Secondary is very pale grey, tertiary / minor / service / track
 *    are white, all with #DADCE0 casings.
 *  - Parks #DDF3E2, forests #C8EFD2.
 *  - Every casing sits directly under its fill, in hierarchy order
 *    (tertiary < secondary < primary < trunk < motorway).
 *  - Labels: major road names from z11, secondary from z12, minor
 *    street names from z14, neighbourhood layer exists, big districts
 *    from z11 (label_suburb_early), metro/railway station layers exist
 *    with filters matching the real tile data (poi / railway /
 *    subway|station|halt — verified by decoding Rome tiles).
 *
 * Usage: node scripts/check-map-style.mjs
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'positron-custom.json');

// Yellow-family fills are allowed ONLY on these layers.
const YELLOW_LAYERS = new Set([
  'highway_motorway_inner', 'highway_motorway_subtle',
  'highway_motorway_bridge_inner', 'tunnel_motorway_inner',
  'highway_trunk_inner', 'highway_trunk_subtle',
  'highway_primary_inner', 'highway_primary_subtle',
]);

const EXPECT = {
  background: { 'background-color': '#F8F9FA' },
  park: { 'fill-color': '#DDF3E2' },
  water: { 'fill-color': '#AECBFA' },
  waterway: { 'line-color': '#AECBFA' },
  landcover_wood: { 'fill-color': '#C8EFD2' },
  landcover_grass: { 'fill-color': '#DDF3E2' },
  landuse_grass: { 'fill-color': '#DDF3E2' },
  landuse_residential: { 'fill-color': '#F8F9FA' },
  building: { 'fill-color': '#F1F3F4' },
  highway_minor: { 'line-color': '#FFFFFF' },
  highway_minor_casing: { 'line-color': '#DADCE0' },
  highway_motorway_inner: { 'line-color': '#F9AB00' },
  highway_motorway_bridge_inner: { 'line-color': '#F9AB00' },
  tunnel_motorway_inner: { 'line-color': '#F9AB00' },
  highway_trunk_inner: { 'line-color': '#F9AB00' },
  highway_primary_inner: { 'line-color': '#FDE293' },
  highway_secondary_inner: { 'line-color': '#EDEFF1' },
  highway_secondary_casing: { 'line-color': '#DADCE0' },
  highway_tertiary_inner: { 'line-color': '#FFFFFF' },
  highway_tertiary_casing: { 'line-color': '#DADCE0' },
  'highway-name-major': { 'text-color': '#3C4043' },
  'highway-name-secondary': { 'text-color': '#3C4043' },
  'highway-name-minor': { 'text-color': '#3C4043' },
  'highway-name-path': { 'text-color': '#70757A' },
  'station-label': { 'text-color': '#3C4043' },
  'station-metro-m': { 'text-color': '#FFFFFF' },
  label_suburb_early: { 'text-color': '#3C4043' },
  label_neighbourhood: { 'text-color': '#70757A' },
  label_city: { 'text-color': '#3C4043' },
  label_town: { 'text-color': '#3C4043' },
  label_village: { 'text-color': '#70757A' },
  label_country_1: { 'text-color': '#70757A' },
};

const style = JSON.parse(readFileSync(PATH, 'utf8'));
const failures = [];
const check = (cond, msg) => { if (!cond) failures.push(msg); };

check(style.version === 8, 'style version is not 8');
check(Array.isArray(style.layers) && style.layers.length > 0, 'no layers');
check(style.sources && style.sources.openmaptiles, 'missing openmaptiles source');
check(style.sources.openmaptiles.url === 'https://tiles.openfreemap.org/planet', 'openmaptiles source URL is not the OpenFreeMap planet tiles');
check(!style.sources.ne2_shaded, 'unused ne2_shaded raster source still present');
check(!JSON.stringify(style).includes('cartocdn') && !JSON.stringify(style).includes('arcgisonline'), 'style still references a raster provider');
const byId = new Map(style.layers.map((l) => [l.id, l]));
// No duplicate layer ids; every layer references an existing source.
const ids = new Set();
for (const l of style.layers) {
  check(!ids.has(l.id), 'duplicate layer id: ' + l.id);
  ids.add(l.id);
  if (l.source) check(style.sources[l.source], 'layer ' + l.id + ' references missing source ' + l.source);
}
// The old single yellow "major" layers must be gone.
for (const gone of ['highway_major_casing', 'highway_major_inner', 'highway_major_subtle']) {
  check(!byId.has(gone), 'old layer still present: ' + gone);
}
for (const [id, paint] of Object.entries(EXPECT)) {
  const layer = byId.get(id);
  check(!!layer, 'missing layer: ' + id);
  if (!layer) continue;
  for (const [key, value] of Object.entries(paint)) {
    check(layer.paint && layer.paint[key] === value,
      id + ' paint ' + key + ' is ' + (layer.paint && layer.paint[key]) + ', expected ' + value);
  }
}
// No yellow-family line colour anywhere except the allowed set.
for (const l of style.layers) {
  const c = l.paint && l.paint['line-color'];
  if (typeof c === 'string' && (c === '#FDE293' || c === '#F9AB00')) {
    check(YELLOW_LAYERS.has(l.id), 'yellow fill on unexpected layer: ' + l.id);
  }
}
// Hierarchy order: casing directly under its fill, classes bottom-to-top.
const order = style.layers.map((l) => l.id);
const idx = (id) => order.indexOf(id);
for (const name of ['tertiary', 'secondary', 'primary', 'trunk']) {
  check(idx('highway_' + name + '_casing') === idx('highway_' + name + '_inner') - 1,
    'highway_' + name + '_casing is not directly under highway_' + name + '_inner');
}
check(idx('highway_minor_casing') === idx('highway_minor') - 1, 'highway_minor_casing is not directly under highway_minor');
check(idx('highway_tertiary_inner') < idx('highway_secondary_inner'), 'tertiary is not below secondary');
check(idx('highway_secondary_inner') < idx('highway_primary_inner'), 'secondary is not below primary');
check(idx('highway_primary_inner') < idx('highway_trunk_inner'), 'primary is not below trunk');
check(idx('highway_trunk_inner') < idx('highway_motorway_inner'), 'trunk is not below motorway');
// Zoom bands: minor streets only from z13.5; motorway from z6.
check(byId.get('highway_minor').minzoom === 13.5, 'highway_minor minzoom is ' + byId.get('highway_minor').minzoom + ', expected 13.5');
check(byId.get('highway_minor_casing').minzoom === 13.5, 'highway_minor_casing minzoom is not 13.5');
check(byId.get('highway_tertiary_inner').minzoom === 12.5, 'highway_tertiary_inner minzoom is not 12.5');
check(byId.get('highway_secondary_inner').minzoom === 11, 'highway_secondary_inner minzoom is not 11');
check(byId.get('highway_motorway_inner').minzoom === 6, 'highway_motorway_inner minzoom is not 6');
// Labels.
check(byId.get('highway-name-minor').minzoom <= 14, 'highway-name-minor minzoom is ' + byId.get('highway-name-minor').minzoom + ', expected <= 14');
check(byId.get('highway-name-major').minzoom <= 11, 'highway-name-major minzoom is ' + byId.get('highway-name-major').minzoom + ', expected <= 11');
check(JSON.stringify(byId.get('highway-name-major').filter).includes('motorway'), 'highway-name-major filter does not include motorway');
check(byId.get('highway-name-secondary').minzoom <= 12, 'highway-name-secondary minzoom is ' + byId.get('highway-name-secondary').minzoom + ', expected <= 12');
check(!!byId.get('label_neighbourhood'), 'missing label_neighbourhood layer');
check(JSON.stringify(byId.get('label_other').filter).includes('neighbourhood'), 'label_other still covers neighbourhood classes');
// Stations — verified against real Rome tiles: poi / class railway /
// subclasses subway|station|halt (tram_stop deliberately excluded).
for (const id of ['station-metro-icon', 'station-metro-m', 'station-rail-icon', 'station-label']) {
  const l = byId.get(id);
  check(!!l, 'missing station layer: ' + id);
  if (!l) continue;
  check(l['source-layer'] === 'poi', id + ' source-layer is ' + l['source-layer'] + ', expected poi');
  check(JSON.stringify(l.filter).includes('railway'), id + ' filter does not match class railway');
}
check(JSON.stringify(byId.get('station-metro-icon').filter).includes('subway'), 'station-metro-icon filter does not match subclass subway');
check(JSON.stringify(byId.get('station-rail-icon').filter).includes('station'), 'station-rail-icon filter does not match subclass station');
check(JSON.stringify(byId.get('station-label').filter).includes('halt'), 'station-label filter does not match subclass halt');
check(byId.get('station-metro-icon').minzoom === 12, 'station-metro-icon minzoom is not 12');
check(byId.get('station-label').minzoom === 12, 'station-label minzoom is not 12');
// Big districts one zoom earlier than the neighbourhood layer.
// Verified against real Rome tiles: at z11 the suburbs that matter are
// ranked 11–24 (Centocelle 13, EUR 17, Tor Vergata 20, Cinecittà 21,
// Alessandrino 23), so the cutoff must be 24 — the old ≤ 12 showed
// only Don Bosco + Vatican. Sort key = rank so important names win.
check(!!byId.get('label_suburb_early'), 'missing label_suburb_early layer');
check(byId.get('label_suburb_early').minzoom === 11, 'label_suburb_early minzoom is not 11');
check(byId.get('label_suburb_early').maxzoom === 12, 'label_suburb_early maxzoom is not 12');
check(JSON.stringify(byId.get('label_suburb_early').filter).includes('suburb'), 'label_suburb_early filter does not match suburb');
check(JSON.stringify(byId.get('label_suburb_early').filter).includes('24'), 'label_suburb_early rank cutoff is not 24');
check(JSON.stringify(byId.get('label_suburb_early').layout?.['symbol-sort-key']) === JSON.stringify(['get', 'rank']), 'label_suburb_early has no rank sort key');
check(JSON.stringify(byId.get('label_neighbourhood').layout?.['symbol-sort-key']) === JSON.stringify(['get', 'rank']), 'label_neighbourhood has no rank sort key');
for (const l of style.layers) {
  if (l.type === 'symbol') {
    // Exception: station-metro-m is a single-letter "M" icon glyph drawn
    // on top of its own blue circle (not a label) — it must always show.
    check(l.id === 'station-metro-m' || l.layout?.['text-allow-overlap'] !== true, 'label layer allows overlap: ' + l.id);
  }
}
check(idx('landcover_grass') > idx('landcover_wood'), 'landcover_grass is not after landcover_wood');

if (failures.length) {
  console.error('style check FAILED (' + failures.length + '):');
  for (const f of failures) console.error(' - ' + f);
  process.exit(1);
}
console.log('style check OK: ' + style.layers.length + ' layers, ' + Object.keys(EXPECT).length + ' colour assertions passed');
