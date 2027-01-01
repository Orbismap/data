// Registry of the OSM themes of the osm-planet pipeline (collectors/osm-tiles.mjs). A new theme is ONE entry in THEMES below:
// no new workflow, no new build code.
//
// An entry (a "source") says what is taken from OSM and how it is stored:
//   file      name of the world PMTiles it goes into (<file>-<date>.pmtiles in the bucket); several sources may share a file
//             (trees: layers `trees` and `tree_lines`)
//   layer     layer name inside the file
//   group     which job builds it (osm-planet.yml): points + trees + netz + brunnel = the node job, roofs = the roofs job (its filter takes so
//             much disk that it has a runner of its own), roads = the roads job, parken = the car park job, indoor = the indoor job (a Europe extract instead of the planet)
//   geometry  'point' (OSM nodes, streamed once), 'line' (ways: node refs from the stream, positions fetched in a second pass),
//             'polygon' (buildings etc.: osmium export builds the areas), 'way' (very many ways: osmium export builds the lines) or 'indoor' (objects of all kinds plus the buildings round
//             them, collectors/indoor.mjs)
//   optional  the file may be missing from a run: publish then keeps the version that is live
//   filter    osmium tags-filter expressions of the first pass (OR); polygons optionally `require` (AND, second filter)
//   match     (tags) => boolean, which of the filtered objects belong to the theme (points, lines)
//   record / lineRecord / polygonFeature / wayFeature   tags (+ geometry) -> record / GeoJSON feature (polygonFeature: one or an array;
//             `attributes`: object attributes osmium export adds to the properties, e.g. 'type,id')
//   fields    property names of a point record after [lon, lat] (FIELDS)
//   zoom      [min, max] of the pmtiles; low: below LOW_ZOOM_END only an attribute-free layer `<layer>_lo` (see lowZoomPoints);
//             clusters ({ cells, keys }): below `min` a layer `<layer>_cluster` with counted points (see clusterPoints)
//   tippecanoe  extra tippecanoe arguments of the source's layer
// Data © OpenStreetMap contributors (ODbL).

import { INDOOR_FILTER } from './indoor.mjs';
import { NET_LAYERS, NET_VARIANTS } from './netzplan.mjs';

/** OPL escapes unsafe characters as %hex% */
const unescapeOpl = (v) => v.replace(/%([0-9a-f]+)%/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)));

function parseTags(raw) {
  const tags = {};
  for (const kv of raw.split(',')) {
    const i = kv.indexOf('=');
    if (i > 0) tags[unescapeOpl(kv.slice(0, i))] = unescapeOpl(kv.slice(i + 1));
  }
  return tags;
}

/** One OPL line of a node → { id, x, y, tags } or null (not a node, no position). */
export function parseNode(line) {
  if (line.charCodeAt(0) !== 110 /* n */) return null;
  let id, x, y, raw = '';
  for (const f of line.split(' ')) {
    if (f[0] === 'n' && id === undefined) id = f.slice(1);
    else if (f[0] === 'x') x = parseFloat(f.slice(1));
    else if (f[0] === 'y') y = parseFloat(f.slice(1));
    else if (f[0] === 'T') raw = f.slice(1);
  }
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { id, x, y, tags: parseTags(raw) };
}

/** Like parseNode, but only for CCTV cameras: man_made=surveillance without ALPR and webcams with a link. */
export function parseOpl(line) {
  const p = parseNode(line);
  return p && isCctv(p.tags) ? p : null;
}

export const isCctv = (t) => t.man_made === 'surveillance' && t['surveillance:type'] !== 'ALPR' && !t.webcam && !t['contact:webcam'];

/** One OPL line of a relation → { id, tags, members: [{ type: 'n'|'w'|'r', ref, role }] } or null */
export function parseRelation(line) {
  if (line.charCodeAt(0) !== 114 /* r */) return null;
  let id, raw = '', mem = '';
  for (const f of line.split(' ')) {
    if (f[0] === 'r' && id === undefined) id = f.slice(1);
    else if (f[0] === 'T') raw = f.slice(1);
    else if (f[0] === 'M') mem = f.slice(1);
  }
  const members = [];
  for (const m of mem.split(',')) {
    const at = m.indexOf('@');
    if (at > 1) members.push({ type: m[0], ref: m.slice(1, at), role: unescapeOpl(m.slice(at + 1)) });
  }
  return { id, tags: parseTags(raw), members };
}

/** One OPL line of an enforcement relation → { tags, members: [{ ref, role }] } or null. Only node members are kept. */
export function parseEnforcement(line) {
  const rel = parseRelation(line);
  if (rel?.tags.type !== 'enforcement') return null;
  return { tags: rel.tags, members: rel.members.filter((m) => m.type === 'n').map(({ ref, role }) => ({ ref, role })) };
}

/** One OPL line of a way → { id, tags, refs: node id strings } or null */
export function parseWay(line) {
  if (line.charCodeAt(0) !== 119 /* w */) return null;
  let id, raw = '', nds = '';
  for (const f of line.split(' ')) {
    if (f[0] === 'w' && id === undefined) id = f.slice(1);
    else if (f[0] === 'T') raw = f.slice(1);
    else if (f[0] === 'N') nds = f.slice(1);
  }
  return { id, tags: parseTags(raw), refs: nds ? nds.split(',').map((n) => n.slice(1)) : [] };
}

const r5 = (v) => Math.round(v * 1e5) / 1e5;
const r6 = (v) => Math.round(v * 1e6) / 1e6;

/** default of a field (left out of the file): direction -1, flags 0, everything else '' (id, where a set has one, is always present) */
export const fieldDefault = (f) => (f === 'dir' ? -1 : f === 'guard' || f === 'flock' || f === 'panning' || f === 'cargo' ? 0 : '');

/** a record [lon, lat, …fields] as GeoJSON point feature (numbers stay numbers; '' = not tagged = left out) */
export function recordFeature(fields, rec) {
  const props = {};
  fields.forEach((f, i) => {
    const v = rec[i + 2];
    if (f === 'id' || v !== fieldDefault(f)) props[f] = v;
  });
  return { type: 'Feature', geometry: { type: 'Point', coordinates: [rec[0], rec[1]] }, properties: props };
}

/** Blitzer tile record: [lon, lat, direction°|-1, kind 'cam'|'section'|'signals', maxspeed, operator, ref, OSM node id] */
export function speedRecord({ id, x, y, tags }) {
  const dir = parseFloat((tags.direction ?? tags['camera:direction'] ?? '').split(';')[0]);
  const kind = tags.enforcement === 'traffic_signals' ? 'signals' : 'cam';
  return [r5(x), r5(y), Number.isFinite(dir) ? Math.round(dir) : -1, kind, tags.maxspeed ?? '', tags.operator ?? '', tags.ref ?? '', Number(id)];
}

/** Tile record: [lon, lat, direction°|-1, surveillance, camera:type, camera:mount, guard 0|1, operator, OSM node id] */
export function record({ id, x, y, tags }) {
  const dir = parseFloat((tags['camera:direction'] ?? tags.direction ?? '').split(';')[0]);
  return [r5(x), r5(y), Number.isFinite(dir) ? Math.round(dir) : -1, tags.surveillance ?? '', tags['camera:type'] ?? '', tags['camera:mount'] ?? '', tags['surveillance:type'] === 'guard' ? 1 : 0, tags.operator ?? '', Number(id)];
}

const dirOf = (t) => {
  const d = parseFloat((t['camera:direction'] ?? t.direction ?? '').split(';')[0]);
  return Number.isFinite(d) ? Math.round(d) : -1;
};

/** ALPR record: [lon, lat, direction°|-1, brand, flock 0|1, mount, operator, zone, since, ref, OSM node id] */
export function alprRecord({ id, x, y, tags: t }) {
  const brand = t.manufacturer ?? t.brand ?? t['manufacturer:wikidata'] ?? '';
  const flock = /flock/i.test(brand) || t['manufacturer:wikidata'] === 'Q108485435' ? 1 : 0;
  return [r5(x), r5(y), dirOf(t), brand, flock, t['camera:mount'] ?? '', t.operator ?? '', t['surveillance:zone'] ?? '', t.start_date ?? '', t.ref ?? '', Number(id)];
}

/** the link of an OSM webcam, or '' (the layer shows webcams that have one) */
const webcamLink = (t) => {
  if (!(t.webcam || t['contact:webcam'] || t.surveillance === 'webcam')) return '';
  const link = t.webcam ?? t['contact:webcam'] ?? t.url ?? t.website ?? t['contact:website'];
  return link && /^https?:\/\//.test(link) ? link : '';
};

/** webcam record: [lon, lat, direction°|-1, name, operator, panning 0|1, link, OSM node id] */
export function webcamRecord({ id, x, y, tags: t }, link) {
  return [r5(x), r5(y), dirOf(t), t.name ?? t.description ?? '', t.operator ?? '', t['camera:type'] === 'panning' ? 1 : 0, link, Number(id)];
}

/** wind turbine record: [lon, lat, name, operator, manufacturer, model, output, OSM node id] */
export function windRecord({ id, x, y, tags: t }) {
  return [r5(x), r5(y), t.name ?? '', t.operator ?? '', t.manufacturer ?? '', t['generator:model'] ?? t.model ?? '', t['generator:output:electricity'] ?? '', Number(id)];
}

/** resource record: [lon, lat, name, kind label, resource words, resource tag, operator, OSM node id] – kind/words as the layer expects them */
export function resourceRecord({ id, x, y, tags: t }) {
  const kind =
    t.man_made === 'petroleum_well' || t.man_made === 'pumpjack' ? 'Bohrloch' : t.landuse === 'quarry' ? 'Steinbruch/Tagebau' : t.man_made === 'mineshaft' ? 'Schacht' : t.man_made === 'adit' ? 'Stollen' : t.industrial === 'refinery' ? 'Raffinerie' : 'Bergwerk';
  const words = [t.resource, t['resource:type'], t.product, t.substance, t.industrial === 'oil' ? 'oil' : '', t.industrial === 'gas' ? 'gas' : '', t.man_made === 'petroleum_well' ? 'oil' : ''].filter(Boolean).join(' ');
  return [r5(x), r5(y), t.name ?? '', kind, words, t.resource ?? '', t.operator ?? '', Number(id)];
}

/** OSM number in metres ("12", "12.5", "12 m", "12,5") → rounded number, or '' when missing/unusable (0 < v <= max) */
export function metres(raw, max, digits) {
  if (raw === undefined) return '';
  const m = /^\s*(\d+(?:[.,]\d+)?)\s*(?:m)?\s*$/i.exec(raw);
  if (!m) return '';
  const v = parseFloat(m[1].replace(',', '.'));
  if (!(v > 0 && v <= max)) return '';
  const k = 10 ** digits;
  return Math.round(v * k) / k;
}

const LEAF_TYPES = ['broadleaved', 'needleleaved', 'mixed', 'leafless'];
const LEAF_CYCLES = ['deciduous', 'evergreen', 'semi_deciduous', 'semi_evergreen'];
/** a value of a fixed vocabulary, else '' (junk values would only bloat the tiles) */
const oneOf = (v, list) => (v !== undefined && list.includes(v.trim().toLowerCase()) ? v.trim().toLowerCase() : '');

/** tree record: [lon, lat, species, height m, circumference m, leaf_type, leaf_cycle]; missing values stay '' (left out, the renderer picks defaults) */
export function treeRecord({ x, y, tags: t }) {
  return [r5(x), r5(y), t.species ?? '', metres(t.height, 150, 1), metres(t.circumference, 30, 2), oneOf(t.leaf_type, LEAF_TYPES), oneOf(t.leaf_cycle, LEAF_CYCLES)];
}

/** Douglas-Peucker tolerance of the lines (m) */
export const LINE_TOLERANCE = 1;

/** metres between two lon/lat points, planar approximation around latitude `lat0` (good enough for 1 m tolerances) */
const planar = (c, lat0) => [c[0] * 111320 * Math.cos((lat0 * Math.PI) / 180), c[1] * 110574];

/** Douglas-Peucker: the points of `coords` ([lon, lat][]) that remain with tolerance `tol` metres; first and last always stay (so closed rings stay closed) */
export function simplify(coords, tol = LINE_TOLERANCE) {
  if (coords.length < 3) return coords;
  const lat0 = coords[0][1];
  const pts = coords.map((c) => planar(c, lat0));
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const [ax, ay] = pts[a], [bx, by] = pts[b];
    const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
    let worst = -1, wi = -1;
    for (let i = a + 1; i < b; i++) {
      const [px, py] = pts[i];
      let d;
      if (len2 === 0) d = Math.hypot(px - ax, py - ay);
      else {
        const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
        d = Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
      }
      if (d > worst) { worst = d; wi = i; }
    }
    if (worst > tol) {
      keep[wi] = 1;
      stack.push([a, wi], [wi, b]);
    }
  }
  return coords.filter((_, i) => keep[i]);
}

/** property names of a tree_lines feature (after the geometry) */
export const LINE_FIELDS = ['kind', 'species', 'height', 'leaf_type', 'leaf_cycle'];

/**
 * Line record of a way: [coords [lon, lat][], kind 'row'|'hedge', species (rows only), height m, leaf_type, leaf_cycle], or null
 * (neither tree_row nor hedge, or fewer than 2 distinct points left). Coordinates: ≤ 5 decimals, simplified to ~1 m.
 */
export function treeLineRecord(tags, coords) {
  const kind = tags.natural === 'tree_row' ? 'row' : tags.barrier === 'hedge' ? 'hedge' : null;
  if (!kind) return null;
  const pts = [];
  for (const [x, y] of coords) {
    const p = [r5(x), r5(y)];
    const last = pts[pts.length - 1];
    if (!last || last[0] !== p[0] || last[1] !== p[1]) pts.push(p);
  }
  const line = simplify(pts);
  if (line.length < 2) return null;
  return [line, kind, kind === 'row' ? tags.species ?? '' : '', metres(tags.height, kind === 'row' ? 150 : 30, 1), oneOf(tags.leaf_type, LEAF_TYPES), oneOf(tags.leaf_cycle, LEAF_CYCLES)];
}

/**
 * A function that makes a GeoJSON LineString feature from a line record [coords, ...values] of the given property names (empty values
 * '' left out; the names in `always` are kept even when empty). Each line source brings its own fields, tree lines and brunnel alike.
 */
export const lineFeatureOf = (fields, always = []) => (rec) => {
  const props = {};
  fields.forEach((f, i) => {
    const v = rec[i + 1];
    if (always.includes(f) || v !== '') props[f] = v;
  });
  return { type: 'Feature', geometry: { type: 'LineString', coordinates: rec[0] }, properties: props };
};

/** a tree_lines record as GeoJSON LineString feature (empty values left out; `kind` is always there) */
export const lineFeature = lineFeatureOf(LINE_FIELDS, ['kind']);

/** coordinates of a polygon ring: ≤ 6 decimals, identical consecutive points dropped; null when fewer than 4 points remain */
const roundRing = (r) => {
  const out = [];
  for (const [x, y] of r) {
    const p = [r6(x), r6(y)];
    const last = out[out.length - 1];
    if (!last || last[0] !== p[0] || last[1] !== p[1]) out.push(p);
  }
  return out.length >= 4 ? out : null;
};

/** the polygons of a Polygon/MultiPolygon geometry as [outer, ...holes][] with rounded rings (rings that collapse are dropped; a polygon without outer ring too) */
const roundPolygons = (g) => {
  const polys = [];
  for (const poly of g.type === 'Polygon' ? [g.coordinates] : g.coordinates) {
    const outer = roundRing(poly[0]);
    if (!outer) continue;
    polys.push([outer, ...poly.slice(1).map(roundRing).filter(Boolean)]);
  }
  return polys;
};

// --- roofs ---------------------------------------------------------------------------------------------------------------

/** A building or building part is a roof record when it carries one of these (a part without them stays with the base map's buildings). */
export const ROOF_TAGS = ['roof:shape', 'roof:height', 'roof:levels', 'roof:colour', 'roof:material', 'roof:angle'];
/**
 * Tags of the roofs layer = what the app's 3D model reads (src/pro/gebaeude/roofs.ts, data/parsers/gebaeude.ts): walls from the
 * heights/levels, roof from roof:*, colours/materials for the look. Property names ARE the OSM keys, values stay strings
 * (the app passes them on as `tags`).
 */
export const ROOF_KEEP = [
  'building', 'building:part', 'height', 'building:height', 'min_height', 'building:levels', 'building:min_level', 'roof:levels',
  'roof:shape', 'roof:height', 'roof:direction', 'roof:orientation', 'roof:angle', 'roof:colour', 'roof:material',
  'building:colour', 'colour', 'building:material', 'material',
];
const ROOF_MAX_VALUE = 40;

/** GeoJSON feature (MultiPolygon, ≤ 6 decimals) of a roof from an `osmium export` polygon, or null (no roof tag, no area, not a building) */
export function roofFeature(f) {
  const t = f.properties ?? {};
  if (!ROOF_TAGS.some((k) => t[k] !== undefined && t[k] !== '')) return null;
  if (t.building === 'no' || t['building:part'] === 'no' || (t.building === undefined && t['building:part'] === undefined)) return null;
  const props = {};
  for (const k of ROOF_KEEP) {
    const v = t[k];
    if (typeof v !== 'string') continue;
    const s = (k === 'roof:shape' ? v.trim().toLowerCase() : v.trim());
    if (s && s.length <= ROOF_MAX_VALUE) props[k] = s;
  }
  const g = f.geometry;
  if (!g || (g.type !== 'Polygon' && g.type !== 'MultiPolygon')) return null;
  const polys = roundPolygons(g);
  if (!polys.length) return null;
  return { type: 'Feature', geometry: { type: 'MultiPolygon', coordinates: polys }, properties: props };
}

// --- bicycle parking -----------------------------------------------------------------------------------------------------

export const PARKING_FIELDS = ['type', 'capacity', 'covered', 'access', 'fee', 'lit', 'cargo', 'operator', 'name', 'osm', 'id'];
/** layer of the outlines in fahrradparken.pmtiles (the points are in the layer `fahrradparken`) */
export const PARKING_AREA_LAYER = 'fahrradparken_flaechen';

/** free text of a tag, '' when missing or longer than `max` */
const short = (v, max = 40) => (v !== undefined && v.trim().length <= max ? v.trim() : '');

/**
 * bicycle parking record: [lon, lat, type (bicycle_parking=*), capacity, covered, access, fee, lit, cargo 0|1, operator, name,
 * osm ''|'w'|'r' ('' = node), OSM id]
 */
export function parkingRecord({ id, x, y, tags: t }, osm = '') {
  const capacity = /^\d{1,5}$/.test(t.capacity ?? '') ? Number(t.capacity) : 0;
  const cargo = Number(t['capacity:cargo_bike']) > 0 || t['capacity:cargo_bike'] === 'yes' || ['yes', 'designated'].includes(t.cargo_bike) ? 1 : 0;
  return [r5(x), r5(y), short(t.bicycle_parking), capacity || '', oneOf(t.covered, ['yes', 'no', 'partial']), short(t.access),
    oneOf(t.fee, ['yes', 'no']), oneOf(t.lit, ['yes', 'no']), cargo, short(t.operator, 80), short(t.name, 80), osm, Number(id)];
}

/** `bicycle_parking` types that are roofed by their nature (covered unless `covered` says otherwise) */
const ROOFED = ['building', 'shed', 'lockers'];
/** `access` values (and none) with which anybody may park */
const PUBLIC_ACCESS = ['yes', 'public', 'permissive', 'designated'];
/** the minimum numbers of places the app offers as a filter */
export const PARKING_STEPS = [5, 10, 20, 50];

/**
 * The counters of a cluster a parking (properties of its point feature) counts for: `n` = all, `c` = covered, `p` = public, a number
 * = at least that many places, combined in this order (`n`, `nc`, `ncp10` …). One counter per combination of the app's filters, so
 * a filtered map shows exact numbers. The app has the same rules (orbis-map, src/data/bikeparking.ts): change both together.
 */
export function parkingKeys({ type, capacity, covered, access }) {
  const roofed = covered === 'yes' || (covered === undefined && ROOFED.includes(type));
  const open = access === undefined || PUBLIC_ACCESS.includes(access);
  const keys = [];
  for (const c of roofed ? ['', 'c'] : ['']) {
    for (const p of open ? ['', 'p'] : ['']) {
      for (const step of ['', ...PARKING_STEPS.filter((s) => capacity >= s)]) keys.push(`n${c}${p}${step}`);
    }
  }
  return keys;
}

/** area-weighted centre of a closed ring [lon, lat][]; the mean of its corners when it has no area */
export function ringCentre(ring) {
  const [x0, y0] = ring[0];
  let area = 0, cx = 0, cy = 0;
  for (let i = 0; i < ring.length - 1; i++) {
    const ax = ring[i][0] - x0, ay = ring[i][1] - y0, bx = ring[i + 1][0] - x0, by = ring[i + 1][1] - y0;
    const k = ax * by - bx * ay;
    area += k;
    cx += (ax + bx) * k;
    cy += (ay + by) * k;
  }
  if (Math.abs(area) > 1e-14) return [x0 + cx / (3 * area), y0 + cy / (3 * area)];
  const corners = ring.slice(0, -1);
  return [0, 1].map((d) => corners.reduce((sum, c) => sum + c[d], 0) / corners.length);
}

/**
 * A bicycle parking mapped as an area (`osmium export -a type,id`): [point, outline], both with the same properties, or null. The
 * point goes into the same layer as the parkings mapped as nodes (so the app reads one layer for all), the outline (zoom 14 only)
 * into PARKING_AREA_LAYER. A multipolygon with several parts gets its point in the first one.
 */
export function parkingArea(f) {
  const t = f.properties ?? {}, g = f.geometry;
  if (t.amenity !== 'bicycle_parking' || (g?.type !== 'Polygon' && g?.type !== 'MultiPolygon')) return null;
  const [x, y] = ringCentre((g.type === 'Polygon' ? g.coordinates : g.coordinates[0])[0]);
  const point = recordFeature(PARKING_FIELDS, parkingRecord({ id: t['@id'], x, y, tags: t }, t['@type'] === 'relation' ? 'r' : 'w'));
  const round = (c) => (typeof c[0] === 'number' ? [r6(c[0]), r6(c[1])] : c.map(round));
  const outline = { type: 'Feature', tippecanoe: { layer: PARKING_AREA_LAYER, minzoom: 14 }, geometry: { type: g.type, coordinates: round(g.coordinates) }, properties: point.properties };
  return [point, outline];
}

// --- car parks -----------------------------------------------------------------------------------------------------------

/** `parking` values that are not an open area on the ground */
const PARKING_COVERED = ['underground', 'multi-storey', 'rooftop', 'garage', 'garages', 'garage_boxes', 'carports', 'sheds'];
const UNPAVED = ['unpaved', 'gravel', 'fine_gravel', 'compacted', 'pebblestone', 'ground', 'dirt', 'earth', 'grass', 'grass_paver', 'sand', 'mud', 'woodchips'];

/**
 * A car park or a single parking space as a polygon from `osmium export`, or null. Only what lies open on the ground: the spaces inside a
 * garage seldom say so themselves, so a level, `indoor`, a covering or a layer below 0 drops them too. Properties: `k` 'lot' | 'space',
 * `unpaved` 1 (surface), `kind` 'disabled' | 'charging' (spaces).
 */
export function carParkFeature(f) {
  const t = f.properties ?? {}, g = f.geometry;
  if ((t.amenity !== 'parking' && t.amenity !== 'parking_space') || (g?.type !== 'Polygon' && g?.type !== 'MultiPolygon')) return null;
  if (PARKING_COVERED.includes(t.parking) || t.location === 'underground' || t.tunnel === 'yes' || t.covered === 'yes') return null;
  if ((t.indoor && t.indoor !== 'no') || (t.building && t.building !== 'no') || (t.level && t.level !== '0') || Number(t.layer) < 0) return null;
  const polys = roundPolygons(g);
  if (!polys.length) return null;
  const space = t.amenity === 'parking_space', props = { k: space ? 'space' : 'lot' };
  if (UNPAVED.includes(t.surface)) props.unpaved = 1;
  const kind = space ? oneOf(t.parking_space, ['disabled', 'charging']) : '';
  if (kind) props.kind = kind;
  return { type: 'Feature', geometry: { type: 'MultiPolygon', coordinates: polys }, properties: props };
}

// --- places (shops, cafés, pharmacies …) ---------------------------------------------------------------------------------

/**
 * Categories of the places layer, in priority order: the first category that matches a tag of the object wins. `match` lists
 * `key=value` (a value of '' = any value of that key). `noName`: sensible without a name (toilets, cash machines …).
 * `noPhone`: no phone number (craft and office entries are often sole traders: the number stays in OpenStreetMap, not in our file).
 * The ids are what the app's quick filters ("Apotheke") and symbols are keyed by (orbis-map, src/data/orte.ts).
 */
export const ORTE_CATEGORIES = [
  { id: 'essen', match: ['amenity=restaurant', 'amenity=fast_food', 'amenity=food_court'] },
  { id: 'cafe', match: ['amenity=cafe', 'amenity=ice_cream'] },
  { id: 'bar', match: ['amenity=bar', 'amenity=pub', 'amenity=biergarten', 'amenity=nightclub'] },
  { id: 'supermarkt', match: ['shop=supermarket', 'shop=convenience', 'shop=bakery', 'shop=butcher', 'shop=greengrocer', 'shop=beverages', 'shop=kiosk', 'shop=deli', 'shop=health_food'] },
  { id: 'apotheke', match: ['amenity=pharmacy', 'healthcare=pharmacy'] },
  { id: 'arzt', match: ['amenity=doctors', 'amenity=dentist', 'amenity=clinic', 'amenity=hospital', 'healthcare=doctor', 'healthcare=dentist', 'healthcare=clinic', 'healthcare=hospital', 'healthcare=physiotherapist', 'healthcare=optometrist'] },
  { id: 'tanken', noName: true, match: ['amenity=fuel', 'amenity=charging_station'] },
  { id: 'geld', noName: true, match: ['amenity=bank', 'amenity=atm'] },
  { id: 'wc', noName: true, match: ['amenity=toilets'] },
  { id: 'unterkunft', match: ['tourism=hotel', 'tourism=hostel', 'tourism=guest_house', 'tourism=motel', 'tourism=apartment', 'tourism=camp_site'] },
  { id: 'sehenswert', match: ['tourism=attraction', 'tourism=museum', 'tourism=gallery', 'tourism=viewpoint', 'tourism=zoo', 'tourism=theme_park', 'tourism=aquarium'] },
  { id: 'post', noName: true, match: ['amenity=post_office', 'amenity=parcel_locker'] },
  { id: 'bildung', match: ['amenity=library', 'amenity=school', 'amenity=kindergarten', 'amenity=university', 'amenity=college', 'amenity=theatre', 'amenity=cinema', 'amenity=arts_centre'] },
  { id: 'amt', match: ['amenity=townhall', 'amenity=police', 'amenity=fire_station', 'office=government', 'amenity=courthouse'] },
  { id: 'sport', match: ['leisure=fitness_centre', 'leisure=sports_centre', 'leisure=swimming_pool', 'leisure=playground', 'leisure=park', 'leisure=garden'] },
  { id: 'laden', match: ['shop='] },
  { id: 'dienst', noPhone: true, match: ['craft=', 'office=', 'amenity=car_rental', 'amenity=car_wash', 'amenity=bicycle_rental', 'amenity=laundry'] },
];

/** values of `shop` that are no shop */
const NOT_A_SHOP = new Set(['vacant', 'no', 'yes']);
const NO_VALUE = new Set(['no', 'none']);
/** `key=value` → index of its category; `key` → index of the category that takes any value of the key */
const ORTE_VALUE = new Map();
const ORTE_ANY = new Map();
ORTE_CATEGORIES.forEach((c, i) => {
  for (const m of c.match) {
    const [k, v] = m.split('=');
    if (v === '') ORTE_ANY.set(k, Math.min(i, ORTE_ANY.get(k) ?? Infinity));
    else ORTE_VALUE.set(m, Math.min(i, ORTE_VALUE.get(m) ?? Infinity));
  }
});
/** the OSM keys that can make an object a place */
export const ORTE_KEYS = [...new Set(ORTE_CATEGORIES.flatMap((c) => c.match.map((m) => m.split('=')[0])))];

/** the category of an object (its tags) or null; the first in the list that any tag matches */
export function orteCategory(t) {
  let best = Infinity;
  for (const k of ORTE_KEYS) {
    const v = t[k];
    if (!v || NO_VALUE.has(v)) continue;
    const a = ORTE_VALUE.get(`${k}=${v}`);
    if (a !== undefined && a < best) best = a;
    const b = ORTE_ANY.get(k);
    if (b !== undefined && b < best && !(k === 'shop' && NOT_A_SHOP.has(v))) best = b;
  }
  return best === Infinity ? null : ORTE_CATEGORIES[best];
}

const ORTE_NAME_MAX = 100;
/** name of a place: its name, else brand or operator; '' when it has none */
const orteName = (t) => short(t.name ?? t.brand ?? t.operator ?? '', ORTE_NAME_MAX);
/** a place is kept when it has a name, or its category makes sense without one */
export const isOrt = (t) => {
  const c = orteCategory(t);
  return !!c && (c.noName || orteName(t) !== '');
};

/** a phone number: the first of several, digits and the usual separators only */
const phoneOf = (v) => {
  const first = (v ?? '').split(';')[0].trim();
  return first.length <= 30 && /^\+?[\d\s()./-]{5,}$/.test(first) ? first : '';
};
/** a web address: the first of several, no spaces */
const webOf = (v) => {
  const first = (v ?? '').split(';')[0].trim();
  return first.length <= 120 && /^(https?:\/\/)?[^\s/]+\.[^\s/]+/i.test(first) ? first : '';
};

export const ORTE_FIELDS = ['cat', 'name', 'hours', 'phone', 'website', 'addr', 'brand', 'wheelchair', 'cuisine', 'kind', 'osm', 'id'];

/**
 * place record: [lon, lat, category, name, opening_hours, phone, website, address, brand, wheelchair yes|limited|no, cuisine, kind,
 * osm ''|'w'|'r' ('' = node), OSM id] – or null (no place, or nameless where a name is needed). No e-mail addresses at all; no phone
 * numbers for craft and office entries.
 */
export function orteRecord({ id, x, y, tags: t }, osm = '') {
  const c = orteCategory(t);
  if (!c) return null;
  const name = orteName(t);
  if (!name && !c.noName) return null;
  const street = [t['addr:street'], t['addr:housenumber']].filter(Boolean).join(' ');
  const town = [t['addr:postcode'], t['addr:city']].filter(Boolean).join(' ');
  const brand = short(t.brand ?? '', 60);
  const hours = (t.opening_hours ?? '').trim();
  return [
    r5(x), r5(y), c.id, name, hours.length <= 300 ? hours : '', c.noPhone ? '' : phoneOf(t.phone ?? t['contact:phone']), webOf(t.website ?? t['contact:website']),
    short([street, town].filter(Boolean).join(', '), 120), brand !== name ? brand : '', oneOf(t.wheelchair, ['yes', 'limited', 'no']), short(t.cuisine ?? '', 60),
    short(t.amenity ?? t.shop ?? t.tourism ?? t.healthcare ?? t.leisure ?? t.craft ?? t.office ?? '', 40), osm, Number(id),
  ];
}

/** A place mapped as an area (`osmium export -a type,id`): one point in the middle of it, or null. A multipolygon with several parts gets its point in the first. */
export function orteArea(f) {
  const t = f.properties ?? {}, g = f.geometry;
  if (!isOrt(t) || (g?.type !== 'Polygon' && g?.type !== 'MultiPolygon')) return null;
  const [x, y] = ringCentre((g.type === 'Polygon' ? g.coordinates : g.coordinates[0])[0]);
  const rec = orteRecord({ id: t['@id'], x, y, tags: t }, t['@type'] === 'relation' ? 'r' : 'w');
  return rec && recordFeature(ORTE_FIELDS, rec);
}

/** osmium tags-filter expressions of the places for the objects of one type prefix (`n`, `w`, `r`): `shop`, `craft`, `office` with any value, the others with their values */
export function orteFilter(prefix) {
  const byKey = new Map();
  for (const c of ORTE_CATEGORIES) {
    for (const m of c.match) {
      const [k, v] = m.split('=');
      const cur = byKey.get(k) ?? new Set();
      if (v === '') cur.add('*');
      else cur.add(v);
      byKey.set(k, cur);
    }
  }
  return [...byKey].map(([k, vs]) => (vs.has('*') ? `${prefix}/${k}` : `${prefix}/${k}=${[...vs].join(',')}`));
}

// --- bridges and steps (file brunnel) ----------------------------------------------------------------------------------------

/** the app's base tiles (OpenMapTiles) know bridges, tunnels, layers and steps but no OSM ids and none of the tags below: this file adds them, matched by geometry */

/** `layer=*` as an integer (−99..99), '' when not one */
const layerOf = (v) => (/^\s*[-+]?\d{1,2}\s*$/.test(v ?? '') ? parseInt(v, 10) : '');
/** a lower-case token of at most 24 characters (bridge:structure, bridge:support …), '' when missing or longer */
const token = (v) => short((v ?? '').toLowerCase(), 24);
/** a bridge way is a record when it is a bridge and says how it is built or how high its clearance is */
const BRIDGE_HINTS = ['bridge:structure', 'seamark:bridge:clearance_height', 'seamark:bridge:clearance_height_closed'];
const isBridge = (t) => t.bridge !== undefined && t.bridge !== '' && t.bridge !== 'no';
export const isBridgeLine = (t) => isBridge(t) && BRIDGE_HINTS.some((k) => t[k] !== undefined && t[k] !== '');

/** coordinates as ≤ 6 decimals, identical consecutive points dropped, order and direction kept, nothing simplified; null with fewer than 2 points */
const keepLine = (coords) => {
  const pts = [];
  for (const [x, y] of coords) {
    const p = [r6(x), r6(y)];
    const last = pts[pts.length - 1];
    if (!last || last[0] !== p[0] || last[1] !== p[1]) pts.push(p);
  }
  return pts.length >= 2 ? pts : null;
};

/** property names of a bridge_lines feature (after the geometry) */
export const BRIDGE_LINE_FIELDS = ['structure', 'clearance', 'clearance_closed', 'layer', 'kind'];
export const bridgeLineFeature = lineFeatureOf(BRIDGE_LINE_FIELDS);

/**
 * Line record of a bridge way: [coords, structure, clearance m, clearance (closed) m, layer, kind (highway/railway value)], or null (no
 * bridge, bridge=no, none of the hints, or nothing usable in them). Only the hints count: `layer` and `kind` alone are in the base tiles.
 */
export function bridgeLineRecord(t, coords) {
  if (!isBridgeLine(t)) return null;
  const structure = token(t['bridge:structure']);
  const clearance = metres(t['seamark:bridge:clearance_height'], 100, 2);
  const closed = metres(t['seamark:bridge:clearance_height_closed'], 100, 2);
  if (!structure && !clearance && !closed) return null;
  const line = keepLine(coords);
  return line && [line, structure, clearance, closed, layerOf(t.layer), token(t.highway ?? t.railway)];
}

/** property names of a bridge_areas feature */
export const BRIDGE_AREA_FIELDS = ['height', 'structure', 'support', 'layer', 'osm', 'id'];

/** a man_made=bridge outline (`osmium export -a type,id`, way or multipolygon relation) as MultiPolygon feature; every outline is kept, the tags are optional */
export function bridgeArea(f) {
  const t = f.properties ?? {}, g = f.geometry;
  if (t.man_made !== 'bridge' || (g?.type !== 'Polygon' && g?.type !== 'MultiPolygon')) return null;
  const polys = roundPolygons(g);
  if (!polys.length) return null;
  const values = [metres(t.height, 300, 1), token(t['bridge:structure']), token(t['bridge:support']), layerOf(t.layer), t['@type'] === 'relation' ? 'r' : 'w', Number(t['@id'])];
  const props = {};
  BRIDGE_AREA_FIELDS.forEach((k, i) => {
    if (values[i] !== '' && !Number.isNaN(values[i])) props[k] = values[i];
  });
  return { type: 'Feature', geometry: { type: 'MultiPolygon', coordinates: polys }, properties: props };
}

/** tags that make steps worth a record (the base tiles have the untagged ones) */
export const STEPS_HINTS = ['step_count', 'incline', 'handrail', 'handrail:left', 'handrail:right', 'handrail:center', 'ramp:bicycle', 'ramp:stroller', 'ramp:wheelchair', 'ramp'];
export const isStepsLine = (t) => t.highway === 'steps' && STEPS_HINTS.some((k) => t[k] !== undefined && t[k] !== '');

/** `incline=*` as 'up' | 'down' (the direction of the way): up/down, a positive/negative percentage or angle ("10%", "-12°", "8"); '' for anything else (0, "yes", text) */
export function inclineOf(v) {
  const x = (v ?? '').trim().toLowerCase();
  if (x === 'up' || x === 'down') return x;
  const m = /^([+-]?\d+(?:[.,]\d+)?)\s*(?:%|°|deg)?$/.exec(x);
  const n = m ? parseFloat(m[1].replace(',', '.')) : 0;
  return n > 0 ? 'up' : n < 0 ? 'down' : '';
}

/**
 * Handrail of steps as 'both' | 'left' | 'right' | 'center' | 'yes' | 'no' | '' (unknown). The sides rule: `handrail:left/right/center=yes`
 * (left and right together = both; with only a centre rail 'center'), else `handrail` itself when it is one of those words, else 'no'
 * when only sides are tagged and all say no. Left/right are as seen walking in the direction of the way.
 */
export function handrailOf(t) {
  const yes = (k) => t[k]?.trim().toLowerCase() === 'yes';
  const L = yes('handrail:left'), R = yes('handrail:right'), C = yes('handrail:center');
  if (L && R) return 'both';
  if (L) return 'left';
  if (R) return 'right';
  if (C) return 'center';
  const h = oneOf(t.handrail, ['both', 'left', 'right', 'center', 'yes', 'no']);
  if (h) return h;
  return ['handrail:left', 'handrail:right', 'handrail:center'].some((k) => t[k]?.trim().toLowerCase() === 'no') ? 'no' : '';
}

/** property names of a steps feature (after the geometry) */
export const STEPS_FIELDS = ['step_count', 'incline', 'handrail', 'ramp', 'layer'];

export const stepsFeature = lineFeatureOf(STEPS_FIELDS);

/**
 * Line record of tagged steps: [coords, step_count 1..1000, incline up|down, handrail, ramp 1, layer], or null (not steps, none of the
 * hints usable). Coordinates ≤ 6 decimals, order and direction untouched (`incline` refers to it), not simplified.
 */
export function stepsRecord(t, coords) {
  if (!isStepsLine(t)) return null;
  const n = /^\s*\d{1,4}\s*$/.test(t.step_count ?? '') ? parseInt(t.step_count, 10) : 0;
  const count = n >= 1 && n <= 1000 ? n : '';
  const incline = inclineOf(t.incline);
  const handrail = handrailOf(t);
  const ramp = ['ramp', 'ramp:bicycle', 'ramp:stroller', 'ramp:wheelchair'].some((k) => t[k]?.trim().toLowerCase() === 'yes') ? 1 : '';
  if (count === '' && !incline && !handrail && !ramp) return null;
  const line = keepLine(coords);
  return line && [line, count, incline, handrail, ramp, layerOf(t.layer)];
}

// --- roads (file roads) ------------------------------------------------------------------------------------------------------

/**
 * What the app's base tiles (OpenMapTiles) leave out of a street: widths, lanes, what takes room on the carriageway. The app matches the
 * lines to its own by geometry (orbis-map, src/features/strassen/). Values are stored as read, the app decides how wide that makes a road.
 */
export const ROAD_HIGHWAYS = ['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'motorway_link', 'trunk_link', 'primary_link', 'secondary_link',
  'tertiary_link', 'unclassified', 'residential', 'living_street', 'service', 'road', 'busway'];
/** the keys that can make a street worth a record (osmium expressions: a trailing * takes every key that starts like that) */
const ROAD_KEYS = ['width', 'width:*', 'est_width', 'lanes', 'lanes:*', 'turn:lanes', 'turn:lanes:*', 'parking:*', 'cycleway', 'cycleway:*', 'lane_markings'];

const first = (t, ...keys) => keys.map((k) => t[k]?.trim().toLowerCase()).find((v) => v);
const count = (v) => (/^\s*\d{1,2}\s*$/.test(v ?? '') && Number(v) > 0 ? Number(v) : '');

/**
 * Parking on one side as far as it takes room on the carriageway: 'lane' (parallel), 'diagonal', 'perpendicular', 'half' (half on the
 * kerb), 'no' (none there: forbidden, in bays beside it, on the kerb), '' (not said). Both tagging schemes, old and new.
 */
export function parkingOn(t, side) {
  const where = first(t, `parking:${side}`, 'parking:both');
  const old = first(t, `parking:lane:${side}`, 'parking:lane:both');
  const how = first(t, `parking:${side}:orientation`, 'parking:both:orientation') ?? old;
  const oriented = how === 'diagonal' || how === 'perpendicular' ? how : 'lane';
  if (where === 'lane' || where === 'yes') return oriented;
  if (where === 'half_on_kerb') return 'half';
  if (['no', 'separate', 'street_side', 'on_kerb', 'shoulder'].includes(where)) return 'no';
  if (['parallel', 'diagonal', 'perpendicular'].includes(old)) {
    const on = first(t, `parking:lane:${side}:${old}`, `parking:lane:both:${old}`);
    return on === 'half_on_kerb' ? 'half' : ['on_kerb', 'street_side', 'painted_area_only'].includes(on) ? 'no' : oriented;
  }
  return ['no', 'no_parking', 'no_stopping', 'fire_lane', 'separate'].includes(old) ? 'no' : '';
}

/** a cycle lane on that side of the carriageway: 'lane', 'no' (none there, or a track beside it), '' (not said) */
export function cycleOn(t, side) {
  const v = first(t, `cycleway:${side}`, 'cycleway:both', 'cycleway');
  if (v === 'lane' || v === 'opposite_lane') return 'lane';
  return v ? 'no' : '';
}

export const ROAD_FIELDS = ['highway', 'width', 'lanes', 'lanes_f', 'lanes_b', 'width_lanes', 'turn', 'turn_f', 'turn_b', 'park_l', 'park_r',
  'cycle_l', 'cycle_r', 'sidewalk', 'markings', 'placement', 'oneway', 'layer'];

/** a street with at least one of these says something the base tiles do not */
const ROAD_SAYS = ['width', 'lanes', 'lanes_f', 'lanes_b', 'width_lanes', 'turn', 'turn_f', 'turn_b', 'park_l', 'park_r', 'cycle_l', 'cycle_r', 'markings'];

/** GeoJSON LineString feature of a street from an `osmium export` line, or null (no street, or nothing to add to the base tiles) */
export function roadFeature(f) {
  const t = f.properties ?? {}, g = f.geometry;
  if (g?.type !== 'LineString' || !ROAD_HIGHWAYS.includes(t.highway) || t.area === 'yes') return null;
  const values = {
    highway: t.highway,
    width: metres(t['width:carriageway'] ?? t.width ?? t.est_width, 60, 1),
    lanes: count(t.lanes),
    lanes_f: count(t['lanes:forward']),
    lanes_b: count(t['lanes:backward']),
    width_lanes: short(t['width:lanes'], 80),
    turn: short(t['turn:lanes'], 120),
    turn_f: short(t['turn:lanes:forward'], 120),
    turn_b: short(t['turn:lanes:backward'], 120),
    park_l: parkingOn(t, 'left'),
    park_r: parkingOn(t, 'right'),
    cycle_l: cycleOn(t, 'left'),
    cycle_r: cycleOn(t, 'right'),
    sidewalk: oneOf(t.sidewalk, ['both', 'left', 'right', 'no', 'none', 'separate']),
    markings: t.lane_markings === 'no' ? 'no' : '',
    placement: short(t.placement, 24),
    oneway: t.oneway === '-1' ? -1 : t.oneway === 'yes' || t.junction === 'roundabout' ? 1 : '',
    layer: layerOf(t.layer),
  };
  if (!ROAD_SAYS.some((k) => values[k] !== '')) return null;
  const line = keepLine(g.coordinates);
  if (!line) return null;
  const props = {};
  for (const k of ROAD_FIELDS) if (values[k] !== '') props[k] = values[k];
  return { type: 'Feature', geometry: { type: 'LineString', coordinates: line }, properties: props };
}

// --- the registry --------------------------------------------------------------------------------------------------------

/** refines the kind of speed cameras by their enforcement relations (relations come after all nodes in the stream) */
export function refineEnforcement(rel, byId) {
  // positions of relations are not available when streaming (-R), so use their device nodes:
  // red-light relation → its devices are red-light cameras; several devices of a speed relation → monitored stretch
  const devices = rel.members.map((m) => byId.get(m.ref)).filter(Boolean);
  if (rel.tags.enforcement === 'traffic_signals') for (const d of devices) d[3] = 'signals';
  else if (rel.tags.enforcement === 'maxspeed' && devices.length > 1) for (const d of devices) if (d[3] === 'cam') d[3] = 'section';
}

const POINT_RES = { geometry: 'point', zoom: [0, 14], tippecanoe: ['--drop-densest-as-needed', '-M', '1000000', '-O', '250000', '-r1', '-b', '0'] };
const RESOURCE_MAN_MADE = ['petroleum_well', 'pumpjack', 'mineshaft', 'adit'];
const RESOURCE_INDUSTRIAL = ['mine', 'oil', 'gas', 'refinery'];

/**
 * bicycle parking: single objects from zoom 10 (all of a million racks in the world view would double the file), below that clusters
 * (a grid of 6 x 6 cells per tile); outlines are neither clipped nor reduced
 */
const PARKING_RES = { zoom: [10, 14], tippecanoe: [...POINT_RES.tippecanoe, '--no-clipping', '--no-tiny-polygon-reduction'], clusters: { cells: 6, keys: parkingKeys } };

const BRUNNEL_TIPPECANOE = ['-r1', '-b', '0', '--no-tile-size-limit', '--no-feature-limit', '--no-line-simplification', '--no-tiny-polygon-reduction'];

/** the themes (see the head of the file); the key is the source id = name of its intermediate <id>.geojsonl */
export const THEMES = {
  cctv: { ...POINT_RES, file: 'cctv', layer: 'cctv', group: 'points', low: true, heat: true, filter: ['n/man_made=surveillance'], match: isCctv, record, fields: ['dir', 'surveillance', 'ctype', 'mount', 'guard', 'operator', 'id'] },
  blitzer: { ...POINT_RES, file: 'blitzer', layer: 'blitzer', group: 'points', low: true, filter: ['n/highway=speed_camera', 'r/type=enforcement'], match: (t) => t.highway === 'speed_camera', record: speedRecord, refine: refineEnforcement, fields: ['dir', 'kind', 'speed', 'operator', 'ref', 'id'] },
  alpr: { ...POINT_RES, file: 'alpr', layer: 'alpr', group: 'points', low: true, filter: ['n/surveillance:type=ALPR'], match: (t) => t['surveillance:type'] === 'ALPR', record: alprRecord, fields: ['dir', 'brand', 'flock', 'mount', 'operator', 'zone', 'since', 'ref', 'id'] },
  webcam: { ...POINT_RES, file: 'webcam', layer: 'webcam', group: 'points', low: true, filter: ['n/webcam', 'n/contact:webcam'], match: (t) => !!webcamLink(t), record: (p) => webcamRecord(p, webcamLink(p.tags)), fields: ['dir', 'name', 'operator', 'panning', 'link', 'id'] },
  wind: { ...POINT_RES, file: 'wind', layer: 'wind', group: 'points', filter: ['n/generator:source=wind'], match: (t) => t.power === 'generator' && t['generator:source'] === 'wind', record: windRecord, fields: ['name', 'operator', 'manufacturer', 'model', 'output', 'id'] },
  resource: {
    ...POINT_RES, file: 'resource', layer: 'resource', group: 'points',
    filter: [`n/man_made=${RESOURCE_MAN_MADE.join(',')}`, `n/industrial=${RESOURCE_INDUSTRIAL.join(',')}`, 'n/landuse=quarry'],
    match: (t) => RESOURCE_MAN_MADE.includes(t.man_made) || RESOURCE_INDUSTRIAL.includes(t.industrial) || t.landuse === 'quarry',
    record: resourceRecord, fields: ['name', 'kind', 'words', 'resource', 'operator', 'id'],
  },
  // bicycle parking: nodes from the stream, areas (ways and multipolygons) through osmium export; both in the layer `fahrradparken`
  fahrradparken: { ...POINT_RES, ...PARKING_RES, file: 'fahrradparken', layer: 'fahrradparken', group: 'points', filter: ['n/amenity=bicycle_parking'], match: (t) => t.amenity === 'bicycle_parking', record: parkingRecord, fields: PARKING_FIELDS },
  fahrradparken_areas: { ...PARKING_RES, geometry: 'polygon', file: 'fahrradparken', layer: 'fahrradparken', group: 'points', filter: ['w/amenity=bicycle_parking', 'r/amenity=bicycle_parking'], attributes: 'type,id', polygonFeature: parkingArea },
  // places: nodes from the stream, areas (ways and multipolygons) through osmium export, one point each, both in the layer `orte`. Z14 only (the app
  // reads that tile; the map overzooms it). Nothing is dropped (a dense city centre has tens of thousands), so no -M/-O/--drop-densest-as-needed
  orte: { geometry: 'point', zoom: [14, 14], tippecanoe: ['-r1', '-b', '0', '--no-tile-size-limit', '--no-feature-limit'], file: 'orte', layer: 'orte', group: 'orte', filter: orteFilter('n'), match: isOrt, record: orteRecord, fields: ORTE_FIELDS },
  orte_areas: { geometry: 'polygon', zoom: [14, 14], tippecanoe: ['-r1', '-b', '0', '--no-tile-size-limit', '--no-feature-limit'], file: 'orte', layer: 'orte', group: 'orte', filter: [...orteFilter('w'), ...orteFilter('r')], attributes: 'type,id', polygonFeature: orteArea },
  // single trees for the 3D view, z15 only (the map overzooms it; z16 would store every tree twice); no id (the position is enough), no genus (the app derives it from species)
  trees: { ...POINT_RES, zoom: [15, 15], file: 'trees', layer: 'trees', group: 'trees', filter: ['n/natural=tree'], match: (t) => t.natural === 'tree', record: treeRecord, fields: ['species', 'height', 'circumference', 'leaf_type', 'leaf_cycle'] },
  // second layer of trees.pmtiles: rows of trees and hedges as lines
  tree_lines: { geometry: 'line', zoom: [15, 15], file: 'trees', layer: 'tree_lines', group: 'trees', filter: ['w/natural=tree_row', 'w/barrier=hedge'], match: (t) => t.natural === 'tree_row' || t.barrier === 'hedge', lineRecord: treeLineRecord, lineFeature, tippecanoe: ['--drop-densest-as-needed', '-M', '1000000', '-O', '250000', '-r1', '-b', '0'] },
  // bridges and steps for the 3D view, z14 only (the map overzooms it), three layers of brunnel.pmtiles. Geometry and direction stay as mapped, nothing is dropped
  // (-r1, no limits); the app matches the features to its base tiles by geometry
  bridge_lines: { geometry: 'line', zoom: [14, 14], file: 'brunnel', layer: 'bridge_lines', group: 'brunnel', filter: BRIDGE_HINTS.map((k) => `w/${k}`), match: isBridgeLine, lineRecord: bridgeLineRecord, lineFeature: bridgeLineFeature, tippecanoe: BRUNNEL_TIPPECANOE },
  bridge_areas: { geometry: 'polygon', zoom: [14, 14], file: 'brunnel', layer: 'bridge_areas', group: 'brunnel', filter: ['w/man_made=bridge', 'r/man_made=bridge'], attributes: 'type,id', polygonFeature: bridgeArea, tippecanoe: BRUNNEL_TIPPECANOE },
  steps: { geometry: 'line', zoom: [14, 14], file: 'brunnel', layer: 'steps', group: 'brunnel', filter: ['w/highway=steps'], match: isStepsLine, lineRecord: stepsRecord, lineFeature: stepsFeature, tippecanoe: BRUNNEL_TIPPECANOE },
  // streets: width, lanes, parking and cycle lanes for the 3D view, z14 only. Millions of ways, so through osmium export (locations on
  // disk) like the polygons, not through the in-memory second pass of `line`. Europe first (osm-planet.yml)
  roads: {
    geometry: 'way', zoom: [14, 14], file: 'roads', layer: 'roads', group: 'roads', optional: true,
    filter: [`w/highway=${ROAD_HIGHWAYS.join(',')}`], require: ROAD_KEYS.map((k) => `w/${k}`), wayFeature: roadFeature,
    tippecanoe: ['-r1', '-b', '0', '--no-tile-size-limit', '--no-feature-limit', '--no-tile-stats'],
  },
  // roof shapes (buildings and building parts with a roof tag), z15 only; whole buildings, each in exactly ONE tile (no clipping: the app lays the roof planes over the bounding rectangle of the outline)
  roofs: {
    geometry: 'polygon', zoom: [15, 15], file: 'roofs', layer: 'roofs', group: 'roofs',
    filter: ROOF_TAGS.flatMap((k) => [`w/${k}`, `r/${k}`]), require: ['w/building', 'w/building:part', 'r/building', 'r/building:part'],
    polygonFeature: roofFeature, tippecanoe: ['--no-clipping', '--no-duplication', '--no-tile-size-limit', '--no-feature-limit'],
  },
  // car parks and single spaces, z15 only (the map overzooms it). Clipped at the tile edge with the default buffer (the app draws outlines: without
  // a buffer the cut would show), nothing dropped or simplified: a space is 2.5 m wide. Optional, so that a failed job does not hold up the other themes
  parken: {
    geometry: 'polygon', zoom: [15, 15], file: 'parken', layer: 'parken', group: 'parken', optional: true,
    filter: ['w/amenity=parking,parking_space', 'r/amenity=parking,parking_space'], polygonFeature: carParkFeature,
    tippecanoe: ['--no-line-simplification', '--no-tiny-polygon-reduction', '--no-tile-size-limit', '--no-feature-limit', '--no-tile-stats'],
  },
  // indoor plans: z15 only, every object whole in each tile it touches (a clipped room would grow walls along the tile edge), nothing dropped or
  // simplified, all OSM tags. Detail 14 (16384 units per tile, ~5 cm): door nodes must stay on their walls. Europe first (osm-planet.yml)
  indoor: {
    geometry: 'indoor', zoom: [15, 15], file: 'indoor', layer: 'indoor', group: 'indoor', optional: true, filter: INDOOR_FILTER,
    tippecanoe: ['-r1', '-b', '0', '--full-detail=14', '--no-clipping', '--no-line-simplification', '--no-tiny-polygon-reduction', '--no-feature-limit', '--no-tile-size-limit', '--no-tile-stats'],
  },
};

// Network plans (collectors/netzplan.mjs): one file per variant (netz-<variant>) with the layers lines, labels and stations. All nine
// sources are computed together from the rail route relations of the first pass and the stop nodes of a second pass.
for (const variant of Object.keys(NET_VARIANTS)) {
  for (const layer of NET_LAYERS) {
    THEMES[`netz_${variant}_${layer}`] = {
      file: `netz-${variant}`, layer, variant, group: 'netz', geometry: 'netz', zoom: [6, 12],
      filter: ['r/route=train,subway,light_rail,tram,monorail'],
      // nothing is dropped: a missing line or station would tear a plan apart, and the rail network is thin enough
      tippecanoe: ['-r1', '--no-feature-limit', '--no-tile-size-limit'],
    };
  }
}

/** the sources of one world file */
export const sourcesOf = (file) => Object.entries(THEMES).filter(([, s]) => s.file === file).map(([id, s]) => ({ id, ...s }));
/** the world files (= data sets the client reads), in registry order */
export const FILES = [...new Set(Object.values(THEMES).map((s) => s.file))];
/** files that a run may leave out */
export const OPTIONAL_FILES = FILES.filter((f) => sourcesOf(f).every((s) => s.optional));
/** release groups: group → files */
export const GROUPS = Object.fromEntries([...new Set(Object.values(THEMES).map((s) => s.group))].map((g) => [g, [...new Set(Object.values(THEMES).filter((s) => s.group === g).map((s) => s.file))]]));
