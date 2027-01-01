import { describe, expect, it } from 'vitest';
// @ts-expect-error plain .mjs collector
import { areaAnchor, bbox, inArea, indoorKind, indoorSelection, isLinear, MAX_SPAN } from './indoor.mjs';
// @ts-expect-error plain .mjs collector
import { OPTIONAL_FILES, THEMES } from './osm-themes.mjs';

const box = (x: number, y: number, w: number) => [[x, y], [x + w, y], [x + w, y + w], [x, y + w], [x, y]];
const f = (type: string, id: number, geometry: object, tags: object) => ({ type: 'Feature', geometry, properties: { '@type': type, '@id': id, ...tags } });
const polygon = (x: number, y: number, w: number) => ({ type: 'Polygon', coordinates: [box(x, y, w)] });
const line = (...coordinates: number[][]) => ({ type: 'LineString', coordinates });
const point = (x: number, y: number) => ({ type: 'Point', coordinates: [x, y] });

describe('indoor objects', () => {
  it('level, indoor and repeat_on always count, what the app reads without them only near a place', () => {
    expect(indoorKind({ '@type': 'node', level: '0', shop: 'bakery' })).toBe('core');
    expect(indoorKind({ '@type': 'way', indoor: 'room' })).toBe('core');
    expect(indoorKind({ '@type': 'relation', repeat_on: '1-3' })).toBe('core');
    expect(indoorKind({ '@type': 'way', highway: 'steps' })).toBe('context');
    expect(indoorKind({ '@type': 'way', railway: 'platform_edge' })).toBe('context');
    expect(indoorKind({ '@type': 'node', door: 'hinged' })).toBe('context');
    expect(indoorKind({ '@type': 'node', entrance: 'yes' })).toBe('context');
    expect(indoorKind({ '@type': 'node', railway: 'subway_entrance' })).toBe('context');
    expect(indoorKind({ '@type': 'way', building: 'column' })).toBe('context');
    // carried along by the filter: a node of a way, a member of a relation
    expect(indoorKind({ '@type': 'node', barrier: 'gate' })).toBeNull();
    expect(indoorKind({ '@type': 'way', highway: 'footway' })).toBeNull();
  });

  it('a closed way is a line or an area', () => {
    for (const t of [{ highway: 'steps', indoor: 'yes' }, { railway: 'subway' }, { railway: 'platform_edge' }, { highway: 'footway', level: '1' }, { barrier: 'fence', level: '0' }, { indoor: 'room', area: 'no' }]) expect(isLinear(t), JSON.stringify(t)).toBe(true);
    for (const t of [{ indoor: 'room' }, { indoor: 'wall' }, { highway: 'corridor', indoor: 'yes' }, { highway: 'footway', area: 'yes' }, { public_transport: 'platform', highway: 'platform' }, { railway: 'platform' }, { building: 'roof', level: '1' }, { level: '0', shop: 'books' }]) expect(isLinear(t), JSON.stringify(t)).toBe(false);
  });

  it('anchor and containment as the app has them', () => {
    expect(areaAnchor(polygon(8, 50, 2))).toEqual([9, 51]);
    const holed = { type: 'MultiPolygon', coordinates: [[box(0, 0, 10), box(4, 4, 2)]] };
    expect(inArea(holed, 1, 1)).toBe(true);
    expect(inArea(holed, 5, 5)).toBe(false);
    expect(inArea(holed, 11, 1)).toBe(false);
    expect(bbox(holed)).toEqual([0, 0, 10, 10]);
  });

  it('is an optional z15 file of its own group', () => {
    expect(THEMES.indoor).toMatchObject({ file: 'indoor', layer: 'indoor', group: 'indoor', zoom: [15, 15] });
    expect(OPTIONAL_FILES).toEqual(['roads', 'parken', 'indoor']);
  });
});

describe('indoor selection', () => {
  const select = (objects: ReturnType<typeof f>[], buildings: ReturnType<typeof f>[]) => {
    const s = indoorSelection();
    objects.forEach((o) => s.seen(o));
    const verdicts = objects.map((o) => [o, s.object(o)] as const);
    const built = buildings.map((b) => [b, s.building(b)] as const);
    const all = [...verdicts, ...built];
    const out = all.filter(([, v]) => v === 'write').map(([o]) => o);
    out.push(...all.filter(([o, v]) => v === 'roof' && s.roof(o)).map(([o]) => o));
    out.push(...all.filter(([o, v]) => v === 'context' && s.context(o)).map(([o]) => o));
    return out.map((o) => `${o.properties['@type']}/${o.properties['@id']}:${o.geometry.type}`).sort();
  };

  it('keeps one geometry of a closed way', () => {
    const ring = box(8, 50, 0.0001);
    expect(select([
      f('way', 1, line(...ring), { indoor: 'room', level: '0' }),
      f('way', 1, { type: 'MultiPolygon', coordinates: [[ring]] }, { indoor: 'room', level: '0' }),
      f('way', 2, line(...ring), { highway: 'steps', level: '0;1' }),
      f('way', 2, { type: 'MultiPolygon', coordinates: [[ring]] }, { highway: 'steps', level: '0;1' }),
      // no area came out of this closed way: the line is all there is
      f('way', 3, line(...ring), { indoor: 'wall' }),
    ], [])).toEqual(['way/1:MultiPolygon', 'way/2:LineString', 'way/3:LineString']);
  });

  it('takes the buildings round indoor areas, their roofs and what stands near', () => {
    const room = f('way', 1, polygon(8.0001, 50.0001, 0.0001), { indoor: 'room', level: '0' });
    const kept = select([
      room,
      f('node', 2, point(8.0002, 50.0002), { door: 'yes' }),
      f('node', 3, point(8.5, 50), { entrance: 'yes' }),
      f('way', 4, line([8.001, 50], [8.0012, 50]), { highway: 'steps' }),
      f('way', 5, line([9, 50], [9.001, 50]), { highway: 'steps' }),
    ], [
      f('way', 10, polygon(8, 50, 0.001), { building: 'train_station' }),
      f('way', 11, polygon(8.01, 50, 0.001), { building: 'yes' }),
      // a corner in the station, no room under it
      f('way', 12, polygon(8.0009, 50.0009, 0.001), { building: 'roof' }),
      f('way', 13, polygon(8.02, 50, 0.001), { building: 'roof' }),
    ]);
    expect(kept).toEqual(['node/2:Point', 'way/10:Polygon', 'way/12:Polygon', 'way/1:Polygon', 'way/4:LineString']);
  });

  it('a building with a level of its own is written once, an object kilometres wide not at all', () => {
    const station = f('way', 10, polygon(8, 50, 0.001), { building: 'yes', level: '0' });
    const kept = select([
      f('way', 1, polygon(8.0001, 50.0001, 0.0001), { indoor: 'room' }),
      station,
      f('relation', 2, polygon(8, 50, MAX_SPAN * 2), { level: '1' }),
    ], [station]);
    expect(kept).toEqual(['way/10:Polygon', 'way/1:Polygon']);
  });
});
