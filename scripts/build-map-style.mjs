/**
 * Build the Rider Team custom light map style from OpenFreeMap's Positron.
 *
 * Fetches https://tiles.openfreemap.org/styles/positron, restyles its
 * vector layers to a Google-Maps-like light hierarchy (real paint
 * properties — never a CSS filter), and writes public/positron-custom.json.
 *
 * ROAD HIERARCHY (verified against a real Torpignattara z14 tile:
 * transportation classes are motorway/trunk/primary/secondary/tertiary/
 * minor/service/track/path; residential + living-street + pedestrian are
 * class "minor" with a subclass; footway/cycleway are class "path"):
 *   motorway + trunk : muted yellow-orange #F9AB00 (widest)
 *   primary          : soft pale yellow #FDE293
 *   secondary        : very pale grey #EDEFF1 with a clear #DADCE0 outline
 *   tertiary/minor/service/track : WHITE #FFFFFF with #DADCE0 outlines
 *   path/footway     : thin light grey
 * Only major roads look yellow. Widths are zoom-scaled (interpolate):
 *   z10-11 city + major roads · z12-13 main roads + neighbourhoods
 *   z14-15 local + residential streets · z16-18 buildings + small streets
 *
 * Colour table (user spec, 2026-12-06):
 *   background #F8F9FA · road outlines #DADCE0 · buildings #F1F3F4
 *   parks #DDF3E2 (soft mint) · forests #C8EFD2 · grass #DDF3E2
 *   water #AECBFA · road labels #3C4043 · secondary labels #70757A
 *
 * Usage: node scripts/build-map-style.mjs
 */
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'public', 'positron-custom.json');
const SOURCE_URL = 'https://tiles.openfreemap.org/styles/positron';

const C = {
  background: '#F8F9FA',
  localRoad: '#FFFFFF',
  roadOutline: '#DADCE0',
  residential: '#F8F9FA',
  mainRoad: '#FDE293',
  highway: '#F9AB00',
  secondary: '#EDEFF1',
  building: '#F1F3F4',
  park: '#DDF3E2',
  forest: '#C8EFD2',
  grass: '#DDF3E2',
  water: '#AECBFA',
  roadLabel: '#3C4043',
  secondaryLabel: '#70757A',
};

/** Per-class road styling. Widths are [zoom, px] stops; the casing is
 * always #DADCE0 and slightly wider than its fill, drawn directly under
 * it, so intersections and roundabouts look natural. */
const ROAD = {
  motorway: {
    classes: ['motorway'], color: C.highway, minzoom: 6,
    inner: [[6, 1.5], [10, 3], [14, 6], [18, 11], [20, 14]],
    casing: [[6, 3], [10, 5], [14, 8], [18, 13], [20, 16]],
  },
  trunk: {
    classes: ['trunk'], color: C.highway, minzoom: 10, subtleMaxzoom: 10,
    inner: [[10, 2], [13, 4], [16, 7], [20, 11]],
    casing: [[10, 4], [13, 6], [16, 9], [20, 13]],
  },
  primary: {
    classes: ['primary'], color: C.mainRoad, minzoom: 10, subtleMaxzoom: 10,
    inner: [[10, 2], [13, 3.5], [16, 6], [20, 10]],
    casing: [[10, 4], [13, 5.5], [16, 8], [20, 12]],
  },
  secondary: {
    classes: ['secondary'], color: C.secondary, minzoom: 11,
    inner: [[11, 1.5], [14, 3], [17, 5.5], [20, 8]],
    casing: [[11, 3.5], [14, 5], [17, 7.5], [20, 10]],
  },
  tertiary: {
    classes: ['tertiary'], color: C.localRoad, minzoom: 12.5,
    inner: [[12.5, 1.2], [15, 2.5], [18, 5], [20, 7]],
    casing: [[12.5, 3], [15, 4.5], [18, 7], [20, 9]],
  },
  minor: { // residential, living street, pedestrian, service, track
    classes: ['minor', 'service', 'track'], color: C.localRoad, minzoom: 13.5,
    inner: [[13.5, 1], [15, 2], [17, 4], [20, 7]],
    casing: [[13.5, 3], [15, 4], [17, 6], [20, 9]],
  },
};

const widthExpr = (stops) => ['interpolate', ['exponential', 1.4], ['zoom'], ...stops.flat()];
const lineFilter = (classes) => ['all',
  ['match', ['geometry-type'], ['LineString', 'MultiLineString'], true, false],
  ['match', ['get', 'class'], classes, true, false]];

function roadLayer(id, classes, minzoom, maxzoom, paint) {
  const layer = {
    id, type: 'line', source: 'openmaptiles', 'source-layer': 'transportation',
    filter: lineFilter(classes), paint,
  };
  if (minzoom != null) layer.minzoom = minzoom;
  if (maxzoom != null) layer.maxzoom = maxzoom;
  return layer;
}

/** Simple recolour / width rules keyed by layer id. */
const PAINT_RULES = {
  background: { 'background-color': C.background },
  park: { 'fill-color': C.park },
  water: { 'fill-color': C.water },
  waterway: { 'line-color': C.water },
  landcover_wood: { 'fill-color': C.forest },
  landuse_residential: { 'fill-color': C.residential },
  building: { 'fill-color': C.building, 'fill-outline-color': C.roadOutline },
  highway_path: {
    'line-width': widthExpr([[14, 1], [20, 3.5]]),
  },
  highway_motorway_casing: { 'line-color': C.roadOutline, 'line-width': widthExpr(ROAD.motorway.casing) },
  highway_motorway_inner: { 'line-color': C.highway, 'line-width': widthExpr(ROAD.motorway.inner) },
  highway_motorway_subtle: { 'line-color': C.highway, 'line-width': widthExpr([[4, 2], [6, 1.3]]) },
  highway_motorway_bridge_casing: { 'line-color': C.roadOutline, 'line-width': widthExpr([[6, 5], [10, 7], [14, 10], [18, 15], [20, 18]]) },
  highway_motorway_bridge_inner: { 'line-color': C.highway, 'line-width': widthExpr(ROAD.motorway.inner) },
  tunnel_motorway_casing: { 'line-color': C.roadOutline, 'line-width': widthExpr(ROAD.motorway.casing) },
  tunnel_motorway_inner: { 'line-color': C.highway, 'line-opacity': 0.75, 'line-width': widthExpr(ROAD.motorway.inner) },
  'highway-name-major': { 'text-color': C.roadLabel },
  'highway-name-minor': { 'text-color': C.roadLabel },
  'highway-name-path': { 'text-color': C.secondaryLabel },
  waterway_line_label: { 'text-color': C.secondaryLabel },
  water_name_point_label: { 'text-color': C.secondaryLabel },
  water_name_line_label: { 'text-color': C.secondaryLabel },
  label_city: { 'text-color': C.roadLabel },
  label_city_capital: { 'text-color': C.roadLabel },
  label_town: { 'text-color': C.roadLabel },
  label_village: { 'text-color': C.secondaryLabel },
  label_state: { 'text-color': C.secondaryLabel },
  label_country_1: { 'text-color': C.secondaryLabel },
  label_country_2: { 'text-color': C.secondaryLabel },
  label_country_3: { 'text-color': C.secondaryLabel },
  label_other: { 'text-color': C.secondaryLabel },
  airport: { 'text-color': C.secondaryLabel },
};

function build(style) {
  if (style.version !== 8) throw new Error('unexpected style version ' + style.version);
  const layers = style.layers;
  const byId = new Map(layers.map((l) => [l.id, l]));
  const need = (id) => {
    const l = byId.get(id);
    if (!l) throw new Error('base style is missing layer: ' + id);
    return l;
  };

  // 1. Recolour / resize existing layers (paint properties only).
  let recoloured = 0;
  for (const [id, paint] of Object.entries(PAINT_RULES)) {
    const layer = need(id);
    layer.paint = { ...(layer.paint || {}), ...paint };
    recoloured += 1;
  }

  // 2. Minor roads (residential/service/track): white with a grey casing,
  //    appearing only from z13.5 (the base style drew minor roads from
  //    z8 with no casing, which hazed the map at city zoom).
  const minor = need('highway_minor');
  minor.minzoom = ROAD.minor.minzoom;
  minor.paint['line-color'] = C.localRoad;
  minor.paint['line-width'] = widthExpr(ROAD.minor.inner);
  // The casing layer does not exist in the base style — the previous
  // builder added it; (re)create it directly under highway_minor.
  let minorCasing = byId.get('highway_minor_casing');
  if (!minorCasing) {
    minorCasing = roadLayer('highway_minor_casing', ROAD.minor.classes, ROAD.minor.minzoom, undefined,
      { 'line-color': C.roadOutline, 'line-opacity': 0.9, 'line-width': widthExpr(ROAD.minor.casing) });
    layers.splice(layers.indexOf(minor), 0, minorCasing);
    byId.set('highway_minor_casing', minorCasing);
  } else {
    minorCasing.minzoom = ROAD.minor.minzoom;
    minorCasing.paint['line-color'] = C.roadOutline;
    minorCasing.paint['line-width'] = widthExpr(ROAD.minor.casing);
  }

  // 3. Replace the single yellow "highway_major" pair (which painted
  //    primary AND secondary AND tertiary yellow) with one casing+inner
  //    pair per class, in hierarchy order (tertiary at the bottom,
  //    trunk just under the motorway layers).
  const majorIdx = layers.indexOf(need('highway_major_casing'));
  if (need('highway_major_inner') !== layers[majorIdx + 1] || need('highway_major_subtle') !== layers[majorIdx + 2]) {
    throw new Error('highway_major layers are not consecutive in the base style');
  }
  const split = [];
  for (const name of ['tertiary', 'secondary', 'primary', 'trunk']) {
    const r = ROAD[name];
    split.push(roadLayer('highway_' + name + '_casing', r.classes, r.minzoom, undefined,
      { 'line-color': C.roadOutline, 'line-width': widthExpr(r.casing) }));
    split.push(roadLayer('highway_' + name + '_inner', r.classes, r.minzoom, undefined,
      { 'line-color': r.color, 'line-width': widthExpr(r.inner) }));
    if (r.subtleMaxzoom != null) {
      split.push(roadLayer('highway_' + name + '_subtle', r.classes, undefined, r.subtleMaxzoom,
        { 'line-color': r.color, 'line-width': 2 }));
    }
  }
  layers.splice(majorIdx, 3, ...split);
  // Refresh the id map after the splice.
  byId.clear();
  for (const l of layers) byId.set(l.id, l);

  // 4. Paths (footway/cycleway): thin, only from z14.
  need('highway_path').minzoom = 14;

  // 5. Grass layers the base style lacks (landcover + landuse grass).
  const wood = need('landcover_wood');
  layers.splice(layers.indexOf(wood) + 1, 0, {
    id: 'landcover_grass',
    type: 'fill',
    source: 'openmaptiles',
    'source-layer': 'landcover',
    filter: ['all',
      ['match', ['geometry-type'], ['MultiPolygon', 'Polygon'], true, false],
      ['==', ['get', 'class'], 'grass']],
    paint: { 'fill-color': C.grass },
  });
  const residential = need('landuse_residential');
  layers.splice(layers.indexOf(residential) + 1, 0, {
    id: 'landuse_grass',
    type: 'fill',
    source: 'openmaptiles',
    'source-layer': 'landuse',
    filter: ['all',
      ['match', ['geometry-type'], ['MultiPolygon', 'Polygon'], true, false],
      ['match', ['get', 'class'], ['grass', 'meadow', 'village_green', 'recreation_ground'], true, false]],
    paint: { 'fill-color': C.grass },
  });
  byId.clear();
  for (const l of layers) byId.set(l.id, l);

  // 6. Labels — road-name hierarchy, stations + neighbourhood names.
  // Road names: major roads (motorway/primary/trunk) from z11, secondary/
  // tertiary from z12, minor streets from z14 — so big road names are
  // readable a zoom earlier than the base style showed them.
  const nameField = need('label_town').layout['text-field'];
  const majorName = need('highway-name-major');
  majorName.filter = ['match', ['get', 'class'], ['motorway', 'primary', 'trunk'], true, false];
  majorName.minzoom = 11;
  majorName.layout = {
    ...majorName.layout,
    'symbol-spacing': 250,
    'text-size': ['interpolate', ['linear'], ['zoom'], 11, 11, 16, 13],
  };
  const majorIdx2 = layers.indexOf(majorName);
  layers.splice(majorIdx2 + 1, 0, {
    id: 'highway-name-secondary',
    type: 'symbol',
    source: 'openmaptiles',
    'source-layer': 'transportation_name',
    minzoom: 12,
    filter: ['match', ['get', 'class'], ['secondary', 'tertiary'], true, false],
    layout: {
      ...majorName.layout,
      'text-size': ['interpolate', ['linear'], ['zoom'], 12, 11, 16, 12.5],
    },
    paint: { 'text-color': C.roadLabel, 'text-halo-blur': 0.5, 'text-halo-width': 1 },
  });
  const minorName = need('highway-name-minor');
  minorName.minzoom = 14;
  minorName.layout = {
    ...minorName.layout,
    'symbol-spacing': 200,
    'text-size': ['interpolate', ['linear'], ['zoom'], 14, 11, 17, 13],
  };
  const pathName = need('highway-name-path');
  pathName.minzoom = 15;
  pathName.layout = {
    ...pathName.layout,
    'symbol-spacing': 200,
    'text-size': ['interpolate', ['linear'], ['zoom'], 14, 11, 17, 12],
  };
  // Neighbourhood names (suburb / quarter / neighbourhood): the base
  // style only labelled them via the uppercase-italic "label_other".
  const other = need('label_other');
  other.filter = ['all',
    ['match', ['get', 'class'], ['city', 'continent', 'country', 'state', 'town', 'village'], false, true],
    ['match', ['get', 'class'], ['suburb', 'quarter', 'neighbourhood'], false, true]];
  // Stations + big-area names — verified against REAL OpenFreeMap Rome
  // tiles (z11–z14, decoded 2026-12-06):
  //   * stations live in source-layer "poi", class "railway", with
  //     subclass "subway" (metro: Termini, Spagna, Colosseo, Lodi,
  //     Pigneto…), "station" (Roma Termini rank 1, Roma Tiburtina,
  //     Roma Nomentana…) or "halt" (Due Ponti, Fidene…). Tram stops
  //     (subclass "tram_stop", 26 in one z14 tile) are deliberately
  //     excluded — too noisy. The z11 tile has NO poi layer at all, so
  //     stations can first appear at z12.
  //   * neighbourhoods live in source-layer "place", classes
  //     suburb/quarter/neighbourhood. Ranks vary WILDLY by zoom: the
  //     same suburb is rank 13 at z11 and rank 11 at z12 (Centocelle),
  //     or rank 23 at z11 and 11 at z12 (Alessandrino), or rank 21 at
  //     z11 and 13 at z12 (Cinecittà). At z11 the Rome tile holds
  //     suburbs ranked 11–24 (Don Bosco 12, Centocelle 13, EUR 17,
  //     Tor Vergata 20, Cinecittà 21, Torre Maura 22, Alessandrino 23,
  //     Torre Spaccata 24) — so label_suburb_early must allow rank
  //     ≤ 24, with symbol-sort-key = rank so the most important names
  //     win the collision fight. Torpignattara itself is class
  //     "quarter", rank 19, and only exists in the tiles from z14 —
  //     it is covered by label_neighbourhood, never by the z11 layer.
  //     Vatican City is place class "country" (rank 3) and suburb
  //     (rank 11), named "Civitas Vaticana - Città del Vaticano".
  //   * the station NAME uses the local "name" field, not the
  //     name:en-first coalesce the base style uses — that would label
  //     Roma Termini station as just "Rome".
  // Icons are plain circles + a "M" text (no sprite dependency).
  const stationFilter = (subclasses) => ['all',
    ['==', ['get', 'class'], 'railway'],
    ['match', ['get', 'subclass'], subclasses, true, false],
    ['has', 'name']];
  const stationLayers = [
    {
      id: 'station-metro-icon',
      type: 'circle',
      source: 'openmaptiles',
      'source-layer': 'poi',
      minzoom: 12,
      filter: stationFilter(['subway']),
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 12, 6.5, 16, 8.5],
        'circle-color': '#1A73E8',
        'circle-stroke-color': '#FFFFFF',
        'circle-stroke-width': 2,
      },
    },
    {
      id: 'station-metro-m',
      type: 'symbol',
      source: 'openmaptiles',
      'source-layer': 'poi',
      minzoom: 12,
      filter: stationFilter(['subway']),
      layout: {
        'text-field': 'M',
        'text-font': ['Noto Sans Bold'],
        'text-size': ['interpolate', ['linear'], ['zoom'], 12, 9, 16, 11],
        'text-anchor': 'center',
        'text-allow-overlap': true,
        'text-ignore-placement': true,
      },
      paint: { 'text-color': '#FFFFFF' },
    },
    {
      id: 'station-rail-icon',
      type: 'circle',
      source: 'openmaptiles',
      'source-layer': 'poi',
      minzoom: 13,
      filter: stationFilter(['station', 'halt']),
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 13, 5.5, 16, 7.5],
        'circle-color': '#FFFFFF',
        'circle-stroke-color': '#1A73E8',
        'circle-stroke-width': 2,
      },
    },
    {
      id: 'station-label',
      type: 'symbol',
      source: 'openmaptiles',
      'source-layer': 'poi',
      minzoom: 12,
      filter: stationFilter(['subway', 'station', 'halt']),
      layout: {
        'text-field': ['get', 'name'],
        'text-font': ['Noto Sans Regular'],
        'text-max-width': 8,
        'text-size': ['interpolate', ['linear'], ['zoom'], 12, 11, 16, 12.5],
        'text-offset': [1.1, 0],
        'text-anchor': 'left',
        'symbol-sort-key': ['get', 'rank'],
      },
      paint: { 'text-color': C.roadLabel, 'text-halo-color': C.background, 'text-halo-width': 1, 'text-halo-blur': 0.5 },
    },
    {
      // Big districts one zoom earlier (z11): suburbs ranked ≤ 24 —
      // the z11 Rome tile holds suburbs ranked 11–24 (Centocelle 13,
      // EUR 17, Tor Vergata 20, Cinecittà 21, Alessandrino 23…), and
      // the old ≤ 12 cutoff showed only Don Bosco + Vatican. The
      // symbol-sort-key lets the most important names win collisions,
      // so the map stays readable. label_neighbourhood takes over at z12.
      id: 'label_suburb_early',
      type: 'symbol',
      source: 'openmaptiles',
      'source-layer': 'place',
      minzoom: 11,
      maxzoom: 12,
      filter: ['all',
        ['match', ['get', 'class'], ['suburb', 'quarter'], true, false],
        ['<=', ['get', 'rank'], 24],
        ['has', 'name']],
      layout: {
        'text-field': nameField,
        'text-font': ['Noto Sans Regular'],
        'text-max-width': 8,
        'text-size': 13,
        'symbol-sort-key': ['get', 'rank'],
      },
      paint: { 'text-color': C.roadLabel, 'text-halo-color': C.background, 'text-halo-width': 1 },
    },
  ];
  layers.splice(layers.indexOf(other), 0,
    ...stationLayers,
    {
      id: 'label_neighbourhood',
      type: 'symbol',
      source: 'openmaptiles',
      'source-layer': 'place',
      minzoom: 12,
      filter: ['match', ['get', 'class'], ['suburb', 'quarter', 'neighbourhood'], true, false],
      layout: {
        'text-field': nameField,
        'text-font': ['Noto Sans Regular'],
        'text-max-width': 8,
        'text-size': ['interpolate', ['linear'], ['zoom'], 12, 11, 16, 13],
        'symbol-sort-key': ['get', 'rank'],
      },
      paint: { 'text-color': C.secondaryLabel, 'text-halo-color': C.background, 'text-halo-width': 1 },
    });

  // 7. Drop the unused low-zoom raster source (no layer references it) and
  // make attribution explicit so MapLibre shows it in the corner control.
  delete style.sources.ne2_shaded;
  style.sources.openmaptiles.attribution = '© OpenMapTiles © OpenStreetMap contributors';
  style.name = 'Rider Team Positron (custom light)';
  return { style, recoloured };
}

async function main() {
  const res = await fetch(SOURCE_URL);
  if (!res.ok) throw new Error('fetch ' + SOURCE_URL + ' failed: HTTP ' + res.status);
  const style = await res.json();
  const { style: out, recoloured } = build(style);
  writeFileSync(OUT, JSON.stringify(out, null, 2) + '\n');
  console.log('wrote ' + OUT + ' (' + out.layers.length + ' layers, ' + recoloured + ' recoloured)');
}

main().catch((e) => { console.error(e); process.exit(1); });
