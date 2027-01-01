import { describe, expect, it } from 'vitest';
// @ts-expect-error plain .mjs collector
import { carParkFeature, OPTIONAL_FILES, FIELDS, LINES, lineFeature, lineFeatureOf, bridgeLineRecord, bridgeLineFeature, bridgeArea, stepsRecord, stepsFeature, inclineOf, handrailOf, isBridgeLine, isStepsLine, metres, parseNode, parseWay, parseRelation, parseEnforcement, simplify, toFeature, treeLineRecord, treeRecord, SET_ZOOM, SETS, FILES, GROUPS, THEMES, FORMAT, retireVersions, roofFeature, retryAfterSeconds, backoffMs, download, downloadFirst, MirrorUnreachable, publish, PLANET_MIRRORS, parkingRecord, parkingArea, ringCentre, parkingKeys, clusterPoints, orteCategory, orteRecord, orteArea, orteFilter, isOrt, ORTE_FIELDS } from './osm-tiles.mjs';
import { cycleOn, parkingOn, roadFeature } from './osm-themes.mjs';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('trees set', () => {
  it('parses metre values and drops junk', () => {
    expect(metres('12', 150, 1)).toBe(12);
    expect(metres('12,55 m', 150, 1)).toBe(12.6);
    expect(metres('1.234', 30, 2)).toBe(1.23);
    expect(metres('0', 150, 1)).toBe('');
    expect(metres('tall', 150, 1)).toBe('');
    expect(metres('5000', 150, 1)).toBe('');
    expect(metres(undefined, 150, 1)).toBe('');
  });

  it('keeps only tagged values in the feature', () => {
    const node = parseNode('n42 v1 x8.68123456 y50.11 Tnatural=tree,species=Quercus%20%robur,height=18,leaf_type=broadleaved,leaf_cycle=bogus');
    const f = toFeature('trees', treeRecord(node));
    expect(f.geometry.coordinates).toEqual([8.68123, 50.11]);
    expect(f.properties).toEqual({ species: 'Quercus robur', height: 18, leaf_type: 'broadleaved' });
  });

  it('a bare tree has no properties at all (no id, no genus)', () => {
    const f = toFeature('trees', treeRecord(parseNode('n7 x1 y2 Tnatural=tree,genus=Quercus')));
    expect(f.properties).toEqual({});
    expect(FIELDS.trees).not.toContain('id');
    expect(FIELDS.trees).not.toContain('genus');
  });

  it('is built for zoom 15', () => {
    expect(SET_ZOOM.trees).toEqual([15, 15]);
  });
});

describe('tree_lines layer', () => {
  it('parses a way line of OPL', () => {
    const w = parseWay('w9 v1 dV c1 t2020 i1 uu Tnatural=tree_row,species=Tilia Nn1,n2,n3');
    expect(w).toEqual({ id: '9', tags: { natural: 'tree_row', species: 'Tilia' }, refs: ['1', '2', '3'] });
    expect(parseWay('n1 x1 y2')).toBeNull();
  });

  it('tree row: kind, species and height, no ids', () => {
    const rec = treeLineRecord({ natural: 'tree_row', species: 'Tilia cordata', height: '12,5 m', leaf_type: 'broadleaved', leaf_cycle: 'x' }, [[8.1234567, 50.1], [8.2, 50.1]]);
    expect(lineFeature(rec!)).toEqual({
      type: 'Feature',
      geometry: { type: 'LineString', coordinates: [[8.12346, 50.1], [8.2, 50.1]] },
      properties: { kind: 'row', species: 'Tilia cordata', height: 12.5, leaf_type: 'broadleaved' },
    });
  });

  it('hedge: no species, only kind when nothing else is tagged', () => {
    const rec = treeLineRecord({ barrier: 'hedge', species: 'Carpinus' }, [[1, 2], [1.001, 2]]);
    expect(lineFeature(rec!).properties).toEqual({ kind: 'hedge' });
  });

  it('other ways and degenerate lines are dropped', () => {
    expect(treeLineRecord({ highway: 'path' }, [[1, 2], [3, 4]])).toBeNull();
    expect(treeLineRecord({ barrier: 'hedge' }, [[1, 2], [1.000001, 2.000001]])).toBeNull();
  });

  it('simplifies to ~1 m and keeps the ends (also of closed rings)', () => {
    const dLat = (m: number) => m / 110574;
    expect(simplify([[8, 50], [8.0005, 50 + dLat(0.5)], [8.001, 50]])).toEqual([[8, 50], [8.001, 50]]);
    const bent = [[8, 50], [8.0005, 50 + dLat(5)], [8.001, 50]];
    expect(simplify(bent)).toEqual(bent);
    const ring = [[8, 50], [8.001, 50], [8.001, 50.001], [8, 50]];
    expect(simplify(ring)).toEqual(ring);
  });

  it('has its own layer and intermediate in the trees file', () => {
    expect(LINES).toMatchObject({ set: 'trees', layer: 'tree_lines' });
  });
});

describe('registry', () => {
  it('keeps the files, layers and fields the client reads', () => {
    expect(SETS).toEqual(['cctv', 'blitzer', 'alpr', 'webcam', 'wind', 'resource', 'fahrradparken', 'orte', 'trees']);
    expect(FILES).toEqual([...SETS, 'brunnel', 'roads', 'roofs', 'parken', 'indoor', 'netz-region', 'netz-stadt', 'netz-stadt-tram']);
    expect(THEMES['netz_stadt-tram_stations']).toMatchObject({ file: 'netz-stadt-tram', layer: 'stations' });
    expect(FIELDS.cctv).toEqual(['dir', 'surveillance', 'ctype', 'mount', 'guard', 'operator', 'id']);
    expect(FIELDS.blitzer).toEqual(['dir', 'kind', 'speed', 'operator', 'ref', 'id']);
    expect(FIELDS.resource).toEqual(['name', 'kind', 'words', 'resource', 'operator', 'id']);
    expect(THEMES.trees.layer).toBe('trees');
    expect(THEMES.tree_lines).toMatchObject({ file: 'trees', layer: 'tree_lines' });
  });

  it('every source has what its geometry needs', () => {
    for (const [id, s] of Object.entries(THEMES)) {
      expect(s.file && s.layer && s.group && s.filter?.length && s.zoom, id).toBeTruthy();
      if (s.geometry === 'point') expect(typeof s.match === 'function' && typeof s.record === 'function' && s.fields?.length, id).toBeTruthy();
      if (s.geometry === 'line') expect(typeof s.lineRecord === 'function' && typeof s.match === 'function', id).toBeTruthy();
      if (s.geometry === 'netz') expect(s.variant, id).toBeTruthy();
      if (s.geometry === 'polygon') expect(typeof s.polygonFeature === 'function', id).toBeTruthy();
      if (s.geometry === 'way') expect(typeof s.wayFeature === 'function', id).toBeTruthy();
    }
  });

  it('roofs and trees are z15 only, orte z14 only, the groups are the units of the jobs', () => {
    expect(THEMES.roofs.zoom).toEqual([15, 15]);
    expect(THEMES.orte.zoom).toEqual([14, 14]);
    expect(GROUPS).toEqual({ points: ['cctv', 'blitzer', 'alpr', 'webcam', 'wind', 'resource', 'fahrradparken'], orte: ['orte'], brunnel: ['brunnel'], trees: ['trees'], roads: ['roads'], roofs: ['roofs'], parken: ['parken'], indoor: ['indoor'], netz: ['netz-region', 'netz-stadt', 'netz-stadt-tram'] });
  });
});

describe('fahrradparken', () => {
  it('node: typed fields, junk and missing values left out', () => {
    const node = parseNode('n42 x8.681234 y50.11 Tamenity=bicycle_parking,bicycle_parking=stands,capacity=12,covered=yes,fee=maybe,capacity:cargo_bike=2');
    expect(toFeature('fahrradparken', parkingRecord(node)).properties).toEqual({ type: 'stands', capacity: 12, covered: 'yes', cargo: 1, id: 42 });
    const bare = parseNode('n7 x1 y2 Tamenity=bicycle_parking,capacity=ca.%20%10');
    expect(toFeature('fahrradparken', parkingRecord(bare)).properties).toEqual({ id: 7 });
  });

  it('area: a point in the centre and the outline at zoom 14', () => {
    const ring = [[8, 50], [8.002, 50], [8.002, 50.001], [8, 50.001], [8, 50]];
    const [point, outline] = parkingArea({ properties: { '@type': 'way', '@id': 5, amenity: 'bicycle_parking', covered: 'no' }, geometry: { type: 'Polygon', coordinates: [ring] } })!;
    expect(point).toEqual({ type: 'Feature', geometry: { type: 'Point', coordinates: [8.001, 50.0005] }, properties: { covered: 'no', osm: 'w', id: 5 } });
    expect(outline).toMatchObject({ tippecanoe: { layer: 'fahrradparken_flaechen', minzoom: 14 }, geometry: { type: 'Polygon', coordinates: [ring] }, properties: point.properties });
  });

  it('keeps only bicycle parkings (osmium also exports what a relation refers to)', () => {
    expect(parkingArea({ properties: { building: 'yes' }, geometry: { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] } })).toBeNull();
  });

  it('counts a parking under every filter combination it passes', () => {
    expect(parkingKeys({})).toEqual(['n', 'np']);
    expect(parkingKeys({ access: 'private' })).toEqual(['n']);
    expect(parkingKeys({ type: 'shed', capacity: 12 })).toEqual(['n', 'n5', 'n10', 'np', 'np5', 'np10', 'nc', 'nc5', 'nc10', 'ncp', 'ncp5', 'ncp10']);
    expect(parkingKeys({ type: 'shed', covered: 'no', access: 'customers' })).toEqual(['n']);
  });

  it('clusters points per grid cell and zoom, outlines are not counted', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'osm-cluster-'));
    const point = (x: number, y: number, properties = {}) => JSON.stringify({ type: 'Feature', geometry: { type: 'Point', coordinates: [x, y] }, properties });
    writeFileSync(join(dir, 'in.geojsonl'), [point(8, 50, { covered: 'yes' }), point(8.01, 50), point(-70, -30, { access: 'no' }),
      JSON.stringify({ type: 'Feature', geometry: { type: 'Polygon', coordinates: [[[8, 50], [8.1, 50], [8, 50.1], [8, 50]]] }, properties: {} })].join('\n'));
    const counts = await clusterPoints([join(dir, 'in.geojsonl')], join(dir, 'out.geojsonl'), { cells: 6, keys: parkingKeys }, 2);
    expect(counts).toEqual([2, 2]);
    const made = readFileSync(join(dir, 'out.geojsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const europe = made.find((f) => f.tippecanoe.minzoom === 0 && f.geometry.coordinates[0] > 0);
    expect(europe.properties).toEqual({ cluster: true, n: 2, np: 2, nc: 1, ncp: 1 });
    expect(europe.geometry.coordinates).toEqual([8.005, 50]);
    expect(made.find((f) => f.geometry.coordinates[0] < 0).properties).toEqual({ cluster: true, n: 1 });
  });

  it('centre of a degenerate ring is the mean of its corners', () => {
    expect(ringCentre([[1, 1], [2, 2], [3, 3], [1, 1]])).toEqual([2, 2]);
  });
});

describe('relations', () => {
  it('parses the members of a relation line of OPL', () => {
    const line = 'r5 v1 dV c1 t2020 i1 uu Ttype=route,route=tram,ref=1 Mn1@stop,w2@,n3@platform';
    expect(parseRelation(line)).toEqual({
      id: '5', tags: { type: 'route', route: 'tram', ref: '1' },
      members: [{ type: 'n', ref: '1', role: 'stop' }, { type: 'w', ref: '2', role: '' }, { type: 'n', ref: '3', role: 'platform' }],
    });
    expect(parseEnforcement(line)).toBeNull();
    expect(parseEnforcement('r6 Ttype=enforcement Mn7@device,w8@from')).toEqual({ tags: { type: 'enforcement' }, members: [{ ref: '7', role: 'device' }] });
    expect(parseRelation('n1 x1 y2')).toBeNull();
  });
});

describe('car parks', () => {
  const ring = [[13.1, 52.1], [13.2, 52.1], [13.2, 52.2], [13.1, 52.1]];
  const make = (properties: object, geometry: object = { type: 'Polygon', coordinates: [ring] }) => carParkFeature({ type: 'Feature', properties, geometry });
  it('lots and spaces, with what the map draws differently', () => {
    expect(make({ amenity: 'parking', surface: 'asphalt', name: 'P1' })).toEqual({ type: 'Feature', geometry: { type: 'MultiPolygon', coordinates: [[ring]] }, properties: { k: 'lot' } });
    expect(make({ amenity: 'parking', surface: 'gravel', parking_space: 'disabled' })!.properties).toEqual({ k: 'lot', unpaved: 1 });
    expect(make({ amenity: 'parking_space', parking_space: 'disabled', level: '0' })!.properties).toEqual({ k: 'space', kind: 'disabled' });
    expect(make({ amenity: 'parking_space', parking_space: 'normal', layer: '1' })!.properties).toEqual({ k: 'space' });
  });
  it('drops garages, what is inside or below ground, and other things', () => {
    for (const t of [{ parking: 'underground' }, { parking: 'multi-storey' }, { building: 'yes' }, { indoor: 'yes' }, { level: '-1' }, { level: '2' }, { layer: '-1' }, { covered: 'yes' }, { amenity: 'bicycle_parking' }])
      expect(make({ amenity: 'parking', ...t }), JSON.stringify(t)).toBeNull();
    expect(make({ amenity: 'parking' }, { type: 'Point', coordinates: [1, 2] })).toBeNull();
  });
  it('a failed job does not stop the other themes', () => expect(OPTIONAL_FILES).toContain('parken'));
});

describe('roofs theme', () => {
  const poly = [[[8, 50], [8.0001, 50], [8.0001, 50.0001], [8, 50]]];
  it('keeps the tags the 3D model reads, under the OSM keys, and nothing else', () => {
    const f = roofFeature({ type: 'Feature', geometry: { type: 'Polygon', coordinates: poly }, properties: { building: 'house', 'roof:shape': ' Gabled ', 'roof:height': '3.5', 'addr:city': 'X', name: 'Y', height: '9' } });
    expect(f!.properties).toEqual({ building: 'house', 'roof:shape': 'gabled', 'roof:height': '3.5', height: '9' });
    expect(f!.geometry.type).toBe('MultiPolygon');
  });

  it('drops buildings and parts without a roof tag, and roof tags without a building', () => {
    expect(roofFeature({ type: 'Feature', geometry: { type: 'Polygon', coordinates: poly }, properties: { building: 'house', height: '9' } })).toBeNull();
    expect(roofFeature({ type: 'Feature', geometry: { type: 'Polygon', coordinates: poly }, properties: { 'building:part': 'yes', 'building:levels': '3' } })).toBeNull();
    expect(roofFeature({ type: 'Feature', geometry: { type: 'Polygon', coordinates: poly }, properties: { amenity: 'shelter', 'roof:shape': 'flat' } })).toBeNull();
    expect(roofFeature({ type: 'Feature', geometry: { type: 'Polygon', coordinates: poly }, properties: { 'building:part': 'yes', 'roof:levels': '1' } })).not.toBeNull();
  });
});

describe('retired versions', () => {
  const files = { cctv: 'cctv-2026-12-02.pmtiles', roofs: 'roofs-2026-12-02.pmtiles' };
  const t0 = Date.parse('2026-12-02T03:00:00Z');
  const H = 3600e3;

  it('a replaced version waits for the cache time, then it is deleted', () => {
    const prev = { files: { cctv: 'cctv-2026-12-01.pmtiles', roofs: 'roofs-2026-12-01.pmtiles' }, retired: [] };
    const first = retireVersions(prev, files, t0);
    expect(first.deletable).toEqual([]);
    expect(first.retired.map((r) => r.file)).toEqual(['cctv-2026-12-01.pmtiles', 'roofs-2026-12-01.pmtiles']);
    const second = retireVersions({ files, retired: first.retired }, { cctv: 'cctv-2026-12-03.pmtiles', roofs: 'roofs-2026-12-03.pmtiles' }, t0 + 25 * H);
    expect(second.deletable.sort()).toEqual(['cctv-2026-12-01.pmtiles', 'roofs-2026-12-01.pmtiles']);
    expect(second.retired.map((r) => r.file).sort()).toEqual(['cctv-2026-12-02.pmtiles', 'roofs-2026-12-02.pmtiles']);
  });

  it('the same version again is not retired; the unversioned names of the old layout are', () => {
    expect(retireVersions({ files, retired: [] }, files, t0)).toEqual({ retired: [], deletable: [] });
    expect(retireVersions({ sets: { cctv: {}, trees: {} } }, files, t0).retired.map((r) => r.file)).toEqual(['cctv.pmtiles', 'trees.pmtiles']);
    expect(retireVersions(null, files, t0)).toEqual({ retired: [], deletable: [] });
  });
});

describe('download pauses', () => {
  it('Retry-After as seconds or date', () => {
    expect(retryAfterSeconds('120')).toBe(120);
    expect(retryAfterSeconds('Wed, 21 Oct 2026 07:28:00 GMT', Date.parse('2026-10-21T07:26:00Z'))).toBe(120);
    expect(retryAfterSeconds(null)).toBeNull();
    expect(retryAfterSeconds('soon')).toBeNull();
  });

  it('the server\'s pause is respected, else growing up to 10 minutes (plus at most 25 % jitter)', () => {
    expect(backoffMs(1, 120)).toBeGreaterThanOrEqual(120_000);
    expect(backoffMs(1, 120)).toBeLessThanOrEqual(150_000);
    expect(backoffMs(1)).toBeGreaterThanOrEqual(30_000);
    expect(backoffMs(3)).toBeGreaterThanOrEqual(120_000);
    expect(backoffMs(20)).toBeLessThanOrEqual(750_000);
  });
});

describe('download without a connection', () => {
  // a fake curl first on the PATH: counts its calls and fails like curl does when the TCP connection is refused (exit 7)
  const withFakeCurl = async (script: string, fn: (dir: string) => Promise<void>) => {
    const dir = mkdtempSync(join(tmpdir(), 'osm-curl-'));
    writeFileSync(join(dir, 'curl'), `#!/bin/bash\necho x >> "${dir}/calls"\n${script}\n`);
    chmodSync(join(dir, 'curl'), 0o755);
    const path = process.env.PATH;
    process.env.PATH = `${dir}:${path}`;
    try {
      await fn(dir);
    } finally {
      process.env.PATH = path;
    }
  };
  const calls = (dir: string) => readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n').length;

  it('curl exit 7: gives up after 3 tries with MirrorUnreachable (downloadFirst then takes the next mirror)', async () => {
    await withFakeCurl('exit 7', async (dir) => {
      await expect(download('https://planet.example/x.osm.pbf', join(dir, 'x.pbf'), 8, { connectPauseMs: [0] })).rejects.toBeInstanceOf(MirrorUnreachable);
      expect(calls(dir)).toBe(3);
    });
  });

  it('an HTTP answer (429 with Retry-After) is not "unreachable": it retries with the pause and then succeeds', async () => {
    // 1st call: 429 + exit 22 (--fail); 2nd call: 200 and a file
    const script = `n=$(wc -l < "$(dirname "$0")/calls")
hdr=""; out=""; while [ $# -gt 0 ]; do case "$1" in -D) hdr=$2; shift;; -o) out=$2; shift;; esac; shift; done
if [ "$n" -lt 2 ]; then printf 'HTTP/2 429\r\nretry-after: 0\r\n\r\n' > "$hdr"; exit 22; fi
printf 'HTTP/2 200\r\n\r\n' > "$hdr"; echo data > "$out"`;
    await withFakeCurl(script, async (dir) => {
      await download('https://planet.example/x.osm.pbf', join(dir, 'x.pbf'), 8, { connectPauseMs: [0] });
      expect(calls(dir)).toBe(2);
      expect(readFileSync(join(dir, 'x.pbf'), 'utf8')).toBe('data\n');
    });
  });
});

describe('mirrors', () => {
  it('the first mirror that works is used; a partial file of a failed one is removed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'osm-mirror-'));
    const file = join(dir, 'planet.pbf');
    const seen: string[] = [];
    const used = await downloadFirst(['https://a/', 'https://b/', 'https://c/'], file, async (url: string, f: string) => {
      seen.push(`${url}:${existsSync(f)}`);
      if (url === 'https://a/') {
        writeFileSync(f, 'partial');
        throw new Error('stalled');
      }
      writeFileSync(f, 'planet');
    });
    expect(used).toBe('https://b/');
    expect(seen).toEqual(['https://a/:false', 'https://b/:false']); // b did not resume the file of a
    expect(readFileSync(file, 'utf8')).toBe('planet');
  });

  it('all mirrors failing throws the last error', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'osm-mirror-'));
    await expect(downloadFirst(['https://a/', 'https://b/'], join(dir, 'p'), async (url: string) => { throw new Error(`down ${url}`); })).rejects.toThrow('down https://b/');
  });

  it('gwdg is first (fastest measured), the planet server is among the fallbacks', () => {
    expect(PLANET_MIRRORS[0]).toContain('gwdg');
    expect(PLANET_MIRRORS.some((u) => u.includes('planet.openstreetmap.org/pbf'))).toBe(true);
  });
});

describe('publish', () => {
  const t0 = Date.parse('2026-12-02T03:00:00Z');
  const write = (dir: string, name: string, part: object) => writeFileSync(join(dir, name), JSON.stringify(part));
  const parts = () => {
    const dir = mkdtempSync(join(tmpdir(), 'osm-parts-'));
    write(dir, 'nodes.json', { groups: ['points', 'trees', 'netz', 'brunnel'], dataAt: t0 - 3600e3, files: { cctv: 'cctv-2026-12-02.pmtiles', trees: 'trees-2026-12-02.pmtiles' }, sets: { cctv: { bytes: 5, features: 2 }, trees: { bytes: 7, features: 3 } }, heatCells: { cctv: 4 } });
    write(dir, 'roofs.json', { groups: ['roofs'], dataAt: t0 - 7200e3, files: { roofs: 'roofs-2026-12-02.pmtiles' }, sets: { roofs: { bytes: 9, features: 1 } } });
    write(dir, 'orte.json', { groups: ['orte'], dataAt: t0 - 5400e3, files: { orte: 'orte-2026-12-02.pmtiles' }, sets: { orte: { bytes: 11, features: 6 } } });
    return dir;
  };

  it('joins the parts of all jobs to one meta.json', () => {
    const out = mkdtempSync(join(tmpdir(), 'osm-dist-'));
    const meta = publish(parts(), out, { date: '2026-12-02', now: t0 });
    expect(Object.keys(meta.files).sort()).toEqual(['cctv', 'orte', 'roofs', 'trees']);
    expect(meta.sets.roofs.bytes).toBe(9);
    expect(meta.heatCells).toBe(4);
    expect(meta.oldest).toBe(t0 - 7200e3);
    expect(meta.newest).toBe(t0 - 3600e3);
    expect(JSON.parse(readFileSync(join(out, 'meta.json'), 'utf8')).version).toBe('2026-12-02');
    expect(existsSync(join(out, 'LICENSE.txt'))).toBe(true);
  });

  it('refuses to publish when a job delivered nothing (its files would vanish from meta.json)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'osm-parts-'));
    write(dir, 'roofs.json', { groups: ['roofs'], files: { roofs: 'roofs-2026-12-02.pmtiles' }, sets: {} });
    expect(() => publish(dir, mkdtempSync(join(tmpdir(), 'osm-dist-')), { now: t0 })).toThrow(/points/);
  });

  it('refuses to publish without the places job: the public files would lose `orte`', () => {
    const dir = parts();
    rmSync(join(dir, 'orte.json'));
    expect(() => publish(dir, mkdtempSync(join(tmpdir(), 'osm-dist-')), { now: t0 })).toThrow(/orte/);
  });

  it('the optional indoor file stays as it is live when its job delivered nothing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'osm-keep-'));
    const prev = join(dir, 'prev.json'), manifest = join(dir, 'manifest.json');
    const entry = { updated: 'then', bytes: 13, source: 's', license: 'l' };
    writeFileSync(prev, JSON.stringify({ files: { indoor: 'indoor-2026-11-01.pmtiles' }, sets: { indoor: { bytes: 13, features: 8 } } }));
    writeFileSync(manifest, JSON.stringify({ 'indoor-2026-11-01.pmtiles': entry }));
    const meta = publish(parts(), join(dir, 'dist'), { prev, manifest, now: t0 });
    expect(meta.files.indoor).toBe('indoor-2026-11-01.pmtiles');
    expect(meta.sets.indoor).toEqual({ bytes: 13, features: 8 });
    expect(meta.retired).toEqual([]);
    expect(JSON.parse(readFileSync(manifest, 'utf8'))['indoor-2026-11-01.pmtiles']).toEqual(entry);
  });

  it('a new indoor file replaces the live one', () => {
    const dir = parts();
    write(dir, 'indoor.json', { groups: ['indoor'], files: { indoor: 'indoor-2026-12-02.pmtiles' }, sets: { indoor: { bytes: 15, features: 9 } } });
    const prev = join(mkdtempSync(join(tmpdir(), 'osm-prev-')), 'meta.json');
    writeFileSync(prev, JSON.stringify({ files: { indoor: 'indoor-2026-11-01.pmtiles' }, sets: { indoor: { bytes: 13, features: 8 } } }));
    const meta = publish(dir, mkdtempSync(join(tmpdir(), 'osm-dist-')), { prev, now: t0 });
    expect(meta.files.indoor).toBe('indoor-2026-12-02.pmtiles');
    expect(meta.retired.map((r: { file: string }) => r.file)).toEqual(['indoor-2026-11-01.pmtiles']);
  });

  it('the superseded versions are retired, deleted after the cache time', () => {
    const prev = join(mkdtempSync(join(tmpdir(), 'osm-prev-')), 'meta.json');
    writeFileSync(prev, JSON.stringify({ files: { cctv: 'cctv-2026-11-02.pmtiles' }, retired: [{ file: 'old.pmtiles', at: t0 - 48 * 3600e3 }] }));
    const out = mkdtempSync(join(tmpdir(), 'osm-dist-'));
    const list = join(out, 'delete.txt');
    const meta = publish(parts(), out, { prev, deleteList: list, now: t0 });
    expect(meta.retired.map((r: { file: string }) => r.file)).toEqual(['cctv-2026-11-02.pmtiles']);
    expect(readFileSync(list, 'utf8')).toBe('old.pmtiles\n');
  });

  it('updates the bucket manifest: new files in (with source and licence), deleted ones out, the rest stays', () => {
    const dir = mkdtempSync(join(tmpdir(), 'osm-man-'));
    const manifest = join(dir, 'manifest.json');
    writeFileSync(manifest, JSON.stringify({ 'other.json': { updated: 'x', bytes: 1, source: 's', license: 'l' }, 'old.pmtiles': { updated: 'x', bytes: 2, source: '', license: '' } }));
    const prev = join(dir, 'prev.json');
    writeFileSync(prev, JSON.stringify({ files: {}, retired: [{ file: 'old.pmtiles', at: t0 - 48 * 3600e3 }] }));
    publish(parts(), join(dir, 'dist'), { prev, manifest, now: t0 });
    const m = JSON.parse(readFileSync(manifest, 'utf8'));
    expect(Object.keys(m)).toEqual(expect.arrayContaining(['cctv-2026-12-02.pmtiles', 'roofs-2026-12-02.pmtiles', 'meta.json', 'LICENSE.txt', 'other.json']));
    expect(m['roofs-2026-12-02.pmtiles']).toMatchObject({ bytes: 9, license: expect.stringContaining('ODbL') });
    expect(m['old.pmtiles']).toBeUndefined();
  });
});

describe('orte', () => {
  const node = (opl: string) => parseNode(opl)!;

  it('takes the first category in the list; unknown objects and non-shops are no place', () => {
    expect(orteCategory({ amenity: 'pharmacy', healthcare: 'pharmacy' })?.id).toBe('apotheke');
    expect(orteCategory({ shop: 'bakery' })?.id).toBe('supermarkt'); // before the catch-all `shop`
    expect(orteCategory({ shop: 'shoes' })?.id).toBe('laden');
    expect(orteCategory({ shop: 'vacant' })).toBeNull();
    expect(orteCategory({ craft: 'carpenter' })?.id).toBe('dienst');
    expect(orteCategory({ office: 'government' })?.id).toBe('amt'); // before the catch-all `office`
    expect(orteCategory({ amenity: 'bench' })).toBeNull();
    expect(orteCategory({ amenity: 'restaurant', shop: 'no' })?.id).toBe('essen');
  });

  it('needs a name, except where the category makes sense without one', () => {
    expect(isOrt({ amenity: 'cafe' })).toBe(false);
    expect(isOrt({ amenity: 'cafe', brand: 'Starbucks' })).toBe(true); // brand stands in for the name
    expect(isOrt({ amenity: 'toilets' })).toBe(true);
    expect(isOrt({ amenity: 'atm' })).toBe(true);
  });

  it('node: typed fields, junk and missing values left out, no e-mail', () => {
    const n = node('n42 x8.681234 y50.11 Tamenity=restaurant,name=Aida,opening_hours=Mo-Sa%20%11:30-21:00,phone=+49%20%30%20%318%20%06%20%750;+49%201,website=https://aida.example/,email=a@b.de,contact:email=c@d.de,addr:street=Hauptstr.,addr:housenumber=5,addr:postcode=60311,addr:city=Frankfurt,wheelchair=maybe,cuisine=italian');
    const rec = orteRecord(n);
    expect(toFeature('orte', rec!).properties).toEqual({ cat: 'essen', name: 'Aida', hours: 'Mo-Sa 11:30-21:00', phone: '+49 30 318 06 750', website: 'https://aida.example/', addr: 'Hauptstr. 5, 60311 Frankfurt', cuisine: 'italian', kind: 'restaurant', id: 42 });
    expect(JSON.stringify(rec)).not.toMatch(/@/);
    expect(ORTE_FIELDS).toEqual(THEMES.orte.fields);
  });

  it('keeps no phone number of craft and office entries', () => {
    const rec = orteRecord(node('n7 x8 y50 Tcraft=carpenter,name=Schreinerei%20%Mayer,phone=+49%20%69%20%123456,website=https://mayer.example'));
    expect(toFeature('orte', rec!).properties).toEqual({ cat: 'dienst', name: 'Schreinerei Mayer', website: 'https://mayer.example', kind: 'carpenter', id: 7 });
    // doctors keep theirs
    expect(toFeature('orte', orteRecord(node('n8 x8 y50 Tamenity=doctors,name=Dr.%20%Lang,phone=+49%20%69%20%99999'))!).properties.phone).toBe('+49 69 99999');
  });

  it('drops values that are no phone number or web address, caps long hours', () => {
    const p = toFeature('orte', orteRecord(node('n9 x8 y50 Tshop=kiosk,name=Kiosk,phone=nach%20%Vereinbarung,website=siehe%20%Aushang,opening_hours=' + 'x'.repeat(301)))!).properties;
    expect(p).toEqual({ cat: 'supermarkt', name: 'Kiosk', kind: 'kiosk', id: 9 });
  });

  it('a brand that differs from the name is kept', () => {
    expect(toFeature('orte', orteRecord(node('n3 x8 y50 Tshop=supermarket,name=REWE%20%Müller,brand=REWE'))!).properties.brand).toBe('REWE');
    expect(toFeature('orte', orteRecord(node('n4 x8 y50 Tshop=supermarket,name=REWE,brand=REWE'))!).properties.brand).toBeUndefined();
  });

  it('area: one point in the middle, osm w/r, nothing for what osmium also exports', () => {
    const ring = [[8, 50], [8.002, 50], [8.002, 50.001], [8, 50.001], [8, 50]];
    const poly = (props: Record<string, string | number>) => ({ properties: props, geometry: { type: 'Polygon', coordinates: [ring] } });
    expect(orteArea(poly({ '@type': 'way', '@id': 5, amenity: 'cafe', name: 'Bar' }))).toEqual({ type: 'Feature', geometry: { type: 'Point', coordinates: [8.001, 50.0005] }, properties: { cat: 'cafe', name: 'Bar', kind: 'cafe', osm: 'w', id: 5 } });
    expect(orteArea(poly({ '@type': 'relation', '@id': 6, shop: 'mall', name: 'Center' }))!.properties.osm).toBe('r');
    expect(orteArea(poly({ building: 'yes' }))).toBeNull();
    expect(orteArea(poly({ amenity: 'cafe' }))).toBeNull(); // nameless
  });

  it('filters: all values of shop, craft and office, the listed values of the other keys; the same for nodes, ways and relations', () => {
    const n = orteFilter('n');
    expect(n).toContain('n/shop');
    expect(n).toContain('n/craft');
    expect(n).toContain('n/office');
    expect(n.find((f) => f.startsWith('n/amenity='))).toContain('restaurant');
    expect(n.find((f) => f.startsWith('n/amenity='))).not.toContain('bench');
    expect(orteFilter('w')).toEqual(n.map((f) => f.replace('n/', 'w/')));
    expect(THEMES.orte_areas.filter).toEqual([...orteFilter('w'), ...orteFilter('r')]);
  });

  it('both sources fill one layer of one file', () => {
    expect(THEMES.orte).toMatchObject({ file: 'orte', layer: 'orte', group: 'orte', geometry: 'point' });
    expect(THEMES.orte_areas).toMatchObject({ file: 'orte', layer: 'orte', group: 'orte', geometry: 'polygon', attributes: 'type,id' });
    // a dense city centre has far more places than a tile may hold by default: nothing may be dropped
    expect(THEMES.orte.tippecanoe).toEqual(expect.arrayContaining(['--no-tile-size-limit', '--no-feature-limit']));
    expect(THEMES.orte.tippecanoe).not.toContain('--drop-densest-as-needed');
  });
});


describe('brunnel (bridges and steps)', () => {
  const line = [[13.1, 52.1], [13.1, 52.1], [13.1000004, 52.1000004], [13.2, 52.2]];

  it('is one file of three layers, z14, in its own group of the node job', () => {
    expect(THEMES.bridge_lines).toMatchObject({ file: 'brunnel', layer: 'bridge_lines', group: 'brunnel', geometry: 'line', zoom: [14, 14] });
    expect(THEMES.bridge_areas).toMatchObject({ file: 'brunnel', layer: 'bridge_areas', group: 'brunnel', geometry: 'polygon', zoom: [14, 14], attributes: 'type,id' });
    expect(THEMES.steps).toMatchObject({ file: 'brunnel', layer: 'steps', group: 'brunnel', geometry: 'line', zoom: [14, 14] });
    expect(THEMES.steps.filter).toEqual(['w/highway=steps']);
    expect(THEMES.bridge_areas.filter).toEqual(['w/man_made=bridge', 'r/man_made=bridge']);
    expect(THEMES.bridge_lines.tippecanoe).toEqual(expect.arrayContaining(['-r1', '--no-feature-limit', '--no-tile-size-limit']));
  });

  it('bridge ways: only bridges with a hint', () => {
    expect(isBridgeLine({ bridge: 'yes', 'bridge:structure': 'arch' })).toBe(true);
    expect(isBridgeLine({ bridge: 'viaduct', 'seamark:bridge:clearance_height': '5' })).toBe(true);
    expect(isBridgeLine({ bridge: 'yes' })).toBe(false);
    expect(isBridgeLine({ bridge: 'no', 'bridge:structure': 'arch' })).toBe(false);
    expect(isBridgeLine({ 'bridge:structure': 'arch' })).toBe(false);
  });

  it('bridge line record: structure, clearances in metres, layer, kind; empty values left out', () => {
    const rec = bridgeLineRecord({ bridge: 'yes', 'bridge:structure': ' Suspension ', 'seamark:bridge:clearance_height': '4,5 m', 'seamark:bridge:clearance_height_closed': '1.25', layer: '1', highway: 'primary' }, line);
    expect(bridgeLineFeature(rec!)).toEqual({
      type: 'Feature',
      geometry: { type: 'LineString', coordinates: [[13.1, 52.1], [13.2, 52.2]] },
      properties: { structure: 'suspension', clearance: 4.5, clearance_closed: 1.25, layer: 1, kind: 'primary' },
    });
    expect(bridgeLineFeature(bridgeLineRecord({ bridge: 'yes', 'bridge:structure': 'beam', railway: 'rail' }, line)!).properties).toEqual({ structure: 'beam', kind: 'rail' });
  });

  it('bridge line record: bridge=no, junk values and short lines give nothing; junk is not kept', () => {
    expect(bridgeLineRecord({ bridge: 'no', 'bridge:structure': 'beam' }, line)).toBeNull();
    expect(bridgeLineRecord({ bridge: 'yes', 'seamark:bridge:clearance_height': '500' }, line)).toBeNull();
    expect(bridgeLineRecord({ bridge: 'yes', 'bridge:structure': 'beam' }, [[1, 2], [1, 2]])).toBeNull();
    expect(bridgeLineFeature(bridgeLineRecord({ bridge: 'yes', 'bridge:structure': 'beam', layer: 'x', highway: 'a'.repeat(30) }, line)!).properties).toEqual({ structure: 'beam' });
    expect(bridgeLineFeature(bridgeLineRecord({ bridge: 'yes', 'bridge:structure': 'beam', layer: '0' }, line)!).properties).toEqual({ structure: 'beam', layer: 0 });
  });

  it('keeps the direction and order of a line, with 6 decimals', () => {
    const rec = bridgeLineRecord({ bridge: 'yes', 'bridge:structure': 'beam' }, [[13.1234567, 52.7654321], [13.3, 52.5], [13.2, 52.9]]);
    expect(rec![0]).toEqual([[13.123457, 52.765432], [13.3, 52.5], [13.2, 52.9]]);
  });

  it('bridge areas: every outline is kept, tags optional', () => {
    const ring = [[13.1, 52.1], [13.2, 52.1], [13.2, 52.2], [13.1, 52.1]];
    const bare = bridgeArea({ type: 'Feature', properties: { man_made: 'bridge', '@type': 'way', '@id': '7' }, geometry: { type: 'Polygon', coordinates: [ring] } });
    expect(bare).toEqual({ type: 'Feature', geometry: { type: 'MultiPolygon', coordinates: [[ring]] }, properties: { osm: 'w', id: 7 } });
    const full = bridgeArea({
      type: 'Feature',
      properties: { man_made: 'bridge', height: '12,5', 'bridge:structure': 'Arch', 'bridge:support': 'Pier', layer: '2', '@type': 'relation', '@id': '9' },
      geometry: { type: 'MultiPolygon', coordinates: [[ring], [ring]] },
    });
    expect(full!.properties).toEqual({ height: 12.5, structure: 'arch', support: 'pier', layer: 2, osm: 'r', id: 9 });
    expect(full!.geometry.coordinates).toHaveLength(2);
  });

  it('bridge areas: other things and collapsed rings are dropped', () => {
    const g = { type: 'Polygon', coordinates: [[[1, 2], [1.000001, 2], [1, 2.0000001], [1, 2]]] };
    expect(bridgeArea({ type: 'Feature', properties: { man_made: 'bridge', '@type': 'way', '@id': '1' }, geometry: g })).toBeNull();
    expect(bridgeArea({ type: 'Feature', properties: { building: 'yes' }, geometry: { type: 'Polygon', coordinates: [[[1, 2], [2, 2], [2, 3], [1, 2]]] } })).toBeNull();
  });

  it('steps: only tagged ones', () => {
    expect(isStepsLine({ highway: 'steps' })).toBe(false);
    expect(isStepsLine({ highway: 'steps', name: 'x', layer: '1' })).toBe(false);
    expect(isStepsLine({ highway: 'steps', step_count: '5' })).toBe(true);
    expect(isStepsLine({ highway: 'steps', 'handrail:left': 'yes' })).toBe(true);
    expect(isStepsLine({ highway: 'steps', 'ramp:stroller': 'yes' })).toBe(true);
    expect(isStepsLine({ highway: 'footway', step_count: '5' })).toBe(false);
    expect(stepsRecord({ highway: 'steps' }, line)).toBeNull();
    expect(stepsRecord({ highway: 'steps', step_count: 'many', ramp: 'no', handrail: 'maybe' }, line)).toBeNull();
  });

  it('incline: up/down, signed percentages and degrees, nothing else', () => {
    expect(['up', 'down', ' UP ', '10%', '+12 %', '-8', '-12°', '3,5%', '0', '0%', 'yes', '', '10 m', undefined].map(inclineOf))
      .toEqual(['up', 'down', 'up', 'up', 'up', 'down', 'down', 'up', '', '', '', '', '', '']);
  });

  it('handrail: sides first, then the plain tag, then explicit no', () => {
    expect(handrailOf({ 'handrail:left': 'yes', 'handrail:right': 'yes' })).toBe('both');
    expect(handrailOf({ 'handrail:left': 'yes', handrail: 'no' })).toBe('left');
    expect(handrailOf({ 'handrail:right': 'yes' })).toBe('right');
    expect(handrailOf({ 'handrail:center': 'yes' })).toBe('center');
    expect(handrailOf({ 'handrail:left': 'yes', 'handrail:center': 'yes' })).toBe('left');
    expect(handrailOf({ handrail: 'Both' })).toBe('both');
    expect(handrailOf({ handrail: 'yes' })).toBe('yes');
    expect(handrailOf({ handrail: 'no' })).toBe('no');
    expect(handrailOf({ handrail: 'yes', 'handrail:left': 'no' })).toBe('yes');
    expect(handrailOf({ 'handrail:left': 'no', 'handrail:right': 'no' })).toBe('no');
    expect(handrailOf({ handrail: 'maybe' })).toBe('');
    expect(handrailOf({})).toBe('');
  });

  it('steps record: step_count 1..1000, incline, handrail, ramp, layer; order untouched', () => {
    const rec = stepsRecord({ highway: 'steps', step_count: '17', incline: 'down', handrail: 'yes', 'ramp:bicycle': 'yes', layer: '-1' }, [[13.3, 52.3], [13.2, 52.2], [13.1, 52.1]]);
    expect(stepsFeature(rec!)).toEqual({
      type: 'Feature',
      geometry: { type: 'LineString', coordinates: [[13.3, 52.3], [13.2, 52.2], [13.1, 52.1]] },
      properties: { step_count: 17, incline: 'down', handrail: 'yes', ramp: 1, layer: -1 },
    });
    expect(stepsFeature(stepsRecord({ highway: 'steps', step_count: '0', incline: 'up' }, line)!).properties).toEqual({ incline: 'up' });
    expect(stepsFeature(stepsRecord({ highway: 'steps', step_count: '1001', ramp: 'yes' }, line)!).properties).toEqual({ ramp: 1 });
    expect(stepsFeature(stepsRecord({ highway: 'steps', step_count: '1000' }, line)!).properties).toEqual({ step_count: 1000 });
    expect(stepsFeature(stepsRecord({ highway: 'steps', ramp: 'no', step_count: '3' }, line)!).properties).toEqual({ step_count: 3 });
  });

  it('tree line output is unchanged by the generalised line feature', () => {
    const rec = treeLineRecord({ natural: 'tree_row', species: 'Tilia', height: '8' }, [[8, 50], [8.001, 50]]);
    expect(lineFeature(rec!)).toEqual(lineFeatureOf(['kind', 'species', 'height', 'leaf_type', 'leaf_cycle'], ['kind'])(rec!));
    expect(lineFeature(rec!).properties).toEqual({ kind: 'row', species: 'Tilia', height: 8 });
    expect(lineFeature(treeLineRecord({ barrier: 'hedge' }, [[8, 50], [8.001, 50]])!).properties).toEqual({ kind: 'hedge' });
  });
});

describe('roads (widths and lanes)', () => {
  const line = { type: 'LineString', coordinates: [[13.1, 52.1], [13.2, 52.2]] };
  const road = (properties: Record<string, string>) => roadFeature({ properties, geometry: line });

  it('keeps what the base tiles do not hold, nothing else', () => {
    expect(road({ highway: 'secondary', 'width:carriageway': '12,5 m', lanes: '2', 'parking:both': 'lane', 'cycleway:right': 'lane', oneway: 'yes', name: 'x' })!.properties)
      .toEqual({ highway: 'secondary', width: 12.5, lanes: 2, park_l: 'lane', park_r: 'lane', cycle_r: 'lane', oneway: 1 });
    expect(road({ highway: 'residential', name: 'x', oneway: 'yes' })).toBeNull();
    expect(road({ highway: 'footway', width: '2' })).toBeNull();
    expect(road({ highway: 'service', width: 'narrow' })).toBeNull();
  });

  it('parking: only what takes room on the carriageway, old and new tags', () => {
    expect(parkingOn({ 'parking:right': 'lane', 'parking:right:orientation': 'diagonal' }, 'right')).toBe('diagonal');
    expect(parkingOn({ 'parking:both': 'half_on_kerb' }, 'left')).toBe('half');
    expect(parkingOn({ 'parking:left': 'street_side' }, 'left')).toBe('no');
    expect(parkingOn({ 'parking:lane:both': 'parallel' }, 'left')).toBe('lane');
    expect(parkingOn({ 'parking:lane:right': 'parallel', 'parking:lane:right:parallel': 'on_kerb' }, 'right')).toBe('no');
    expect(parkingOn({ 'parking:lane:right': 'no_stopping' }, 'right')).toBe('no');
    expect(parkingOn({}, 'left')).toBe('');
  });

  it('cycle lanes: a track beside the road takes nothing', () => {
    expect(cycleOn({ cycleway: 'lane' }, 'left')).toBe('lane');
    expect(cycleOn({ 'cycleway:right': 'track' }, 'right')).toBe('no');
    expect(cycleOn({}, 'right')).toBe('');
  });
});
