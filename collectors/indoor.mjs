// Indoor plans (file indoor, orbis-map: src/features/indoor/): which OSM objects go into the tiles and in which geometry. Pure; the passes
// over the extract are in osm-tiles.mjs (extractIndoor). The features are `osmium export -a type,id` GeoJSON, all tags kept: the app reads
// them like its test export and removes the copies of neighbouring tiles by `@type`/`@id`.
//
// Two kinds of objects:
//   core     anything with `indoor`, `level` or `repeat_on`: always kept
//   context  what the app reads without those tags (steps, door and entrance nodes, platform edges, columns): only near an indoor area or a
//            kept building, elsewhere no plan would ever show it (worldwide millions of front doors and park steps)
// plus the outlines of the buildings that hold indoor areas, and the roofs over those areas or reaching into those buildings.
// Data © OpenStreetMap contributors (ODbL).

/** osmium tags-filter expressions of the objects (OR); the buildings come from a pass of their own */
export const INDOOR_FILTER = ['nwr/indoor', 'nwr/level', 'nwr/repeat_on', 'w/highway=steps', 'n/door', 'n/entrance', 'n/railway=subway_entrance,train_station_entrance', 'w/railway=platform_edge', 'nwr/building=column'];
export const BUILDING_FILTER = ['w/building', 'r/building'];

const ENTRANCE_RAILWAY = new Set(['subway_entrance', 'train_station_entrance']);
const TRACKS = new Set(['rail', 'light_rail', 'subway', 'tram', 'narrow_gauge', 'platform_edge']);

/** 'core' | 'context' | null (an object the filter only carried along, e.g. a tagged node of a way) */
export function indoorKind(t) {
  if (t.indoor !== undefined || t.level !== undefined || t.repeat_on !== undefined) return 'core';
  const type = t['@type'];
  if (t.building === 'column') return 'context';
  if (type === 'way') return t.highway === 'steps' || t.railway === 'platform_edge' ? 'context' : null;
  if (type === 'node') return t.door !== undefined || t.entrance !== undefined || ENTRANCE_RAILWAY.has(t.railway) ? 'context' : null;
  return null;
}

/** Whether a closed way is a line (a loop of steps, a track, a path round a hall) and not an area. */
export function isLinear(t) {
  if (t.area === 'yes') return false;
  if (t.area === 'no' || t.highway === 'steps' || TRACKS.has(t.railway)) return true;
  if (t.indoor !== undefined || t.building !== undefined || t['building:part'] !== undefined) return false;
  if (t.public_transport === 'platform' || t.railway === 'platform' || t.highway === 'platform' || t.highway === 'elevator') return false;
  return t.highway !== undefined || t.barrier !== undefined || t.railway !== undefined;
}

const isArea = (g) => g.type === 'Polygon' || g.type === 'MultiPolygon';
const polygonsOf = (g) => (g.type === 'Polygon' ? [g.coordinates] : g.coordinates);

/** every position of a geometry */
function* positions(c) {
  if (typeof c[0] === 'number') yield c;
  else for (const part of c) yield* positions(part);
}

export function bbox(g) {
  const b = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, y] of positions(g.coordinates)) {
    if (x < b[0]) b[0] = x;
    if (y < b[1]) b[1] = y;
    if (x > b[2]) b[2] = x;
    if (y > b[3]) b[3] = y;
  }
  return b;
}

/**
 * Objects wider or higher than this (degrees, several kilometres) are left out: tiles are not clipped, so a mistagged boundary or ferry line
 * would be stored whole in thousands of tiles. No indoor object is that large.
 */
export const MAX_SPAN = 0.1;
const tooLarge = (b) => b[2] - b[0] > MAX_SPAN || b[3] - b[1] > MAX_SPAN;

/** the point that places an indoor area in a building: the mean of the corners of its first outer ring (the app tests the same point) */
export function areaAnchor(g) {
  const ring = polygonsOf(g)[0][0].slice(0, -1);
  return [0, 1].map((d) => ring.reduce((sum, p) => sum + p[d], 0) / ring.length);
}

/** whether (x, y) lies in a Polygon/MultiPolygon (even-odd over the rings of each part, so holes are outside) */
export function inArea(g, x, y) {
  return polygonsOf(g).some((rings) => {
    let inside = false;
    for (const ring of rings) {
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const [ax, ay] = ring[i], [bx, by] = ring[j];
        if ((ay > y) !== (by > y) && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) inside = !inside;
      }
    }
    return inside;
  });
}

/** grid of the spatial lookups, degrees (~200 m): far wider than the 25 m the app reaches round a place */
const CELL = 0.002;
const col = (v) => Math.floor(v / CELL);
const cellKey = (ix, iy) => ix * 1_000_000 + iy;

/** calls `fn(key)` for the cells of a box, `grow` cells wider on every side; stops as soon as `fn` returns true (= the result) */
function someCell(b, fn, grow = 0) {
  for (let ix = col(b[0]) - grow; ix <= col(b[2]) + grow; ix++) {
    for (let iy = col(b[1]) - grow; iy <= col(b[3]) + grow; iy++) if (fn(cellKey(ix, iy))) return true;
  }
  return false;
}

const push = (map, key, ...values) => {
  const list = map.get(key);
  if (list) list.push(...values);
  else map.set(key, values);
};

const areaKey = (t) => `${t['@type']}/${t['@id']}`;

/**
 * What of the two exports goes into the file. The order matters:
 *   1. seen(f)      all objects once: which ways the export holds as an area
 *   2. object(f)    all objects again: 'write', 'context' (set aside until the buildings are through) or null
 *   3. building(f)  all buildings: 'write', 'roof' (set aside) or null
 *   4. roof(f), context(f)   whether a set-aside feature is written
 * Memory holds the anchor points of the indoor areas, the cells near them and the kept buildings, never the whole extract.
 */
export function indoorSelection() {
  /** closed ways that came out as an area */
  const areaWays = new Set();
  /** cell → [x, y, x, y, …] anchors of the indoor areas */
  const anchors = new Map();
  /** cells near an indoor area or a kept building */
  const near = new Set();
  /** cell → kept buildings whose box touches it */
  const buildings = new Map();
  /** buildings that are in the objects already */
  const written = new Set();
  const stats = { anchors: 0, buildings: 0, roofs: 0, context: 0, tooLarge: 0 };

  const mark = (b) => someCell(b, (k) => { near.add(k); }, 1);

  const holdsAnchor = (g, b) => someCell(b, (k) => {
    const list = anchors.get(k);
    if (!list) return false;
    for (let i = 0; i < list.length; i += 2) {
      const x = list[i], y = list[i + 1];
      if (x >= b[0] && x <= b[2] && y >= b[1] && y <= b[3] && inArea(g, x, y)) return true;
    }
    return false;
  });

  const keepBuilding = (g, b) => {
    mark(b);
    someCell(b, (k) => push(buildings, k, g));
    stats.buildings++;
  };

  return {
    stats,
    seen(f) {
      if (f.properties['@type'] === 'way' && isArea(f.geometry)) areaWays.add(f.properties['@id']);
    },
    object(f) {
      const t = f.properties, g = f.geometry;
      const kind = indoorKind(t);
      if (!kind) return null;
      if (t['@type'] === 'way') {
        // a closed way comes as line and as area: one of the two is kept (a way that gave no area stays a line)
        if (isArea(g) ? isLinear(t) : !isLinear(t) && areaWays.has(t['@id'])) return null;
      }
      const b = bbox(g);
      if (tooLarge(b)) {
        stats.tooLarge++;
        return null;
      }
      if (kind === 'context') return 'context';
      if (t.building !== undefined) {
        if (isArea(g)) written.add(areaKey(t));
      } else if (isArea(g)) {
        const [x, y] = areaAnchor(g);
        push(anchors, cellKey(col(x), col(y)), x, y);
        mark(b);
        stats.anchors++;
      }
      return 'write';
    },
    building(f) {
      const t = f.properties, g = f.geometry;
      // columns are context objects of the first export
      if (!isArea(g) || t.building === undefined || t.building === 'no' || t.building === 'column') return null;
      const b = bbox(g);
      if (tooLarge(b)) return null;
      const done = written.has(areaKey(t));
      if (!holdsAnchor(g, b)) return t.building === 'roof' && !done ? 'roof' : null;
      keepBuilding(g, b);
      return done ? null : 'write';
    },
    /** a roof without an indoor area of its own, but with a corner in a kept building */
    roof(f) {
      for (const [x, y] of positions(f.geometry.coordinates)) {
        if (buildings.get(cellKey(col(x), col(y)))?.some((g) => inArea(g, x, y))) {
          mark(bbox(f.geometry));
          stats.roofs++;
          return true;
        }
      }
      return false;
    },
    context(f) {
      for (const [x, y] of positions(f.geometry.coordinates)) {
        if (near.has(cellKey(col(x), col(y)))) {
          stats.context++;
          return true;
        }
      }
      return false;
    },
  };
}
