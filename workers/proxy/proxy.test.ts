import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error – plain JS worker files, deployed on their own
import { AisHub, CONFIRMED, DAILY_MESSAGES, inBoxes, mergeBoxes, parseBoxes } from './src/ais-hub.js';
// @ts-expect-error – see above
import { blockSeconds } from './src/limits.js';

type Box = [number, number, number, number];
const KEY = 'geheimer-schluessel';

/** One end of a WebSocket: records what was sent to it, `emit` plays the other side. */
class FakeSocket {
  sent: string[] = [];
  closed = false;
  private on = new Map<string, ((ev: { data?: unknown }) => void)[]>();
  accept() {}
  addEventListener(type: string, f: (ev: { data?: unknown }) => void) { this.on.set(type, [...(this.on.get(type) ?? []), f]); }
  send(text: string) { this.sent.push(text); }
  close() { this.closed = true; }
  emit(type: string, data?: unknown) { for (const f of this.on.get(type) ?? []) f({ data }); }
}

const ask = (...boxes: Box[]) => JSON.stringify({ BoundingBoxes: boxes.map(([s, w, n, e]) => [[s, w], [n, e]]) });
const position = (mmsi: number, latitude: number, longitude: number) =>
  JSON.stringify({ MessageType: 'PositionReport', MetaData: { MMSI: mmsi, latitude, longitude }, Message: {} });
const HAMBURG: Box = [53, 9, 54, 11];
const TOKYO: Box = [35, 139, 36, 140];

describe('parseBoxes', () => {
  it('sorts the corners and accepts an empty list', () => {
    expect(parseBoxes('{"BoundingBoxes":[[[54,11],[53,9]]]}')).toEqual([HAMBURG]);
    expect(parseBoxes('{"BoundingBoxes":[]}')).toEqual([]);
  });
  it('rejects everything else', () => {
    const bad = ['', 'x', '{}', 'null', '{"BoundingBoxes":[[[1,2]]]}', '{"BoundingBoxes":[[[1,"2"],[3,4]]]}', '{"BoundingBoxes":[[[91,0],[92,1]]]}', ask(HAMBURG, HAMBURG, HAMBURG, HAMBURG, HAMBURG), ' '.repeat(3000)];
    for (const text of bad) expect(parseBoxes(text), text.slice(0, 40)).toBeNull();
    expect(parseBoxes(new ArrayBuffer(4))).toBeNull();
  });
});

describe('mergeBoxes', () => {
  it('drops covered boxes and ignores small moves', () => {
    expect(mergeBoxes([[53.2, 9.1, 53.9, 10.8], [53.4, 9.5, 53.6, 9.9]])).toEqual([HAMBURG]);
    expect(mergeBoxes([[53.3, 9.2, 53.8, 10.9]])).toEqual(mergeBoxes([[53.2, 9.1, 53.9, 10.8]]));
  });
  it('covers every visitor with a limited number of boxes', () => {
    const boxes: Box[] = [];
    for (let i = 0; i < 150; i++) boxes.push([((i * 37) % 160) - 80, ((i * 71) % 350) - 175, ((i * 37) % 160) - 79.5, ((i * 71) % 350) - 174]);
    const merged = mergeBoxes(boxes, 20) as Box[];
    expect(merged.length).toBeLessThanOrEqual(20);
    for (const [s, w, n, e] of boxes) expect(merged.some((m) => m[0] <= s && m[1] <= w && m[2] >= n && m[3] >= e)).toBe(true);
  });
  it('keeps distant areas apart', () => {
    expect(inBoxes(mergeBoxes([HAMBURG, TOKYO]), 45, 70)).toBe(false);
  });
});

describe('AisHub', () => {
  let upstreams: FakeSocket[];
  let store: Map<string, unknown>;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers({ now: Date.UTC(2026, 10, 30, 20) });
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    upstreams = [];
    store = new Map();
    fetchMock = vi.fn(async () => {
      const ws = new FakeSocket();
      upstreams.push(ws);
      return { webSocket: ws };
    });
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  const hubWith = async () => {
    const state = {
      storage: { get: async (k: string) => store.get(k), put: async (k: string, v: unknown) => { store.set(k, v); } },
      blockConcurrencyWhile: (f: () => Promise<void>) => f(),
    };
    const hub = new AisHub(state, { AISSTREAM_KEY: KEY });
    await vi.advanceTimersByTimeAsync(0);
    return hub;
  };
  const visit = async (hub: { addVisitor(ws: unknown): void }, ...boxes: Box[]) => {
    const ws = new FakeSocket();
    hub.addVisitor(ws);
    ws.emit('message', ask(...boxes));
    await vi.advanceTimersByTimeAsync(0);
    return ws;
  };
  const receive = async (ws: FakeSocket, text: string) => {
    ws.emit('message', new TextEncoder().encode(text).buffer);
    await vi.advanceTimersByTimeAsync(0);
  };

  it('serves many visitors over one compressed connection, each with their own area', async () => {
    const hub = await hubWith();
    const a = await visit(hub, HAMBURG);
    const b = await visit(hub, TOKYO);
    for (let i = 0; i < 10; i++) await visit(hub, HAMBURG);
    await vi.advanceTimersByTimeAsync(3000);
    expect(upstreams).toHaveLength(1);
    expect(fetchMock.mock.calls[0]![1].headers['Sec-WebSocket-Extensions']).toBe('permessage-deflate');
    const up = upstreams[0]!;
    expect(up.sent).toHaveLength(2); // the first visitor, then everybody together
    expect(JSON.parse(up.sent[1]!)).toMatchObject({ APIKey: KEY, BoundingBoxes: [[[35, 139], [36, 140]], [[53, 9], [54, 11]]] });
    const ship = position(211000000, 53.5, 10);
    await receive(up, ship);
    expect(a.sent).toEqual([ship]);
    expect(b.sent).toEqual([]);
  });

  it('never changes the subscription more than once per second', async () => {
    const hub = await hubWith();
    const a = await visit(hub, HAMBURG);
    const up = upstreams[0]!;
    const times: number[] = [];
    up.send = (text) => { up.sent.push(text); times.push(Date.now()); };
    for (let i = 0; i < 20; i++) {
      a.emit('message', ask([i, i, i + 1, i + 1]));
      await vi.advanceTimersByTimeAsync(300);
    }
    await vi.advanceTimersByTimeAsync(5000);
    for (let i = 1; i < times.length; i++) expect(times[i]! - times[i - 1]!).toBeGreaterThan(1000);
    expect(JSON.parse(up.sent.at(-1)!).BoundingBoxes).toEqual([[[19, 19], [20, 20]]]);
  });

  it('gives new visitors the known ships of their area, and never the key', async () => {
    const hub = await hubWith();
    const a = await visit(hub, HAMBURG, TOKYO);
    const up = upstreams[0]!;
    await receive(up, JSON.stringify({ MessageType: 'SubscriptionConfirmation', Message: { APIKey: KEY } }));
    await receive(up, position(1, 53.5, 10));
    await receive(up, position(2, 35.5, 139.5));
    await receive(up, position(1, 53.6, 10));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const b = await visit(hub, HAMBURG);
    expect(b.sent).toEqual([position(1, 53.6, 10), CONFIRMED]);
    b.emit('message', ask(HAMBURG, TOKYO));
    expect(b.sent.filter((t) => t.includes('"MMSI":1'))).toHaveLength(1); // not again
    expect(b.sent).toContain(position(2, 35.5, 139.5));
    await receive(up, JSON.stringify({ error: `Api Key ${KEY} Is Not Valid` }));
    expect([...a.sent, ...b.sent].join()).not.toContain(KEY);
    expect(log).toHaveBeenCalledWith('aisstream.io:', 'Api Key *** Is Not Valid');
  });

  it('closes the connection soon after the last visitor, but survives a reload', async () => {
    const hub = await hubWith();
    const a = await visit(hub, HAMBURG);
    a.emit('close');
    expect(a.closed).toBe(true);
    await vi.advanceTimersByTimeAsync(30_000);
    const b = await visit(hub, HAMBURG);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(upstreams).toHaveLength(1);
    expect(upstreams[0]!.closed).toBe(false);
    b.emit('message', ask()); // nothing in view any more
    await vi.advanceTimersByTimeAsync(61_000);
    expect(upstreams[0]!.closed).toBe(true);
  });

  it('gives up on an attempt that hangs, tries again and closes the late connection', async () => {
    let open!: (res: unknown) => void;
    fetchMock.mockImplementationOnce(() => new Promise((resolve) => { open = resolve; }));
    const hub = await hubWith();
    const a = await visit(hub, HAMBURG);
    await vi.advanceTimersByTimeAsync(40_000);
    await visit(hub, TOKYO);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(8000);
    expect(upstreams).toHaveLength(1);
    const late = new FakeSocket();
    open({ webSocket: late });
    await vi.advanceTimersByTimeAsync(0);
    expect(late.closed).toBe(true);
    await receive(upstreams[0]!, position(1, 53.5, 10));
    expect(a.sent.at(-1)).toContain('"MMSI":1');
  });

  it('reconnects with growing pauses, also when visitors reload', async () => {
    const hub = await hubWith();
    const a = await visit(hub, HAMBURG);
    upstreams[0]!.emit('close');
    expect(a.sent.at(-1)).toContain('unterbrochen');
    a.emit('close');
    await visit(hub, HAMBURG);
    expect(upstreams).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2100);
    expect(upstreams).toHaveLength(2);
    upstreams[1]!.emit('close');
    await vi.advanceTimersByTimeAsync(3000);
    expect(upstreams).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1100);
    expect(upstreams).toHaveLength(3);
  });

  it('stops at the daily limit, also after a restart, and goes on the next day', async () => {
    store.set('usage', { day: '2026-11-30', count: DAILY_MESSAGES - 3 });
    let hub = await hubWith();
    const a = await visit(hub, HAMBURG); // counts as one
    await receive(upstreams[0]!, position(1, 53.5, 10));
    expect(upstreams[0]!.closed).toBe(false);
    await receive(upstreams[0]!, position(2, 53.5, 10));
    expect(upstreams[0]!.closed).toBe(true);
    expect(a.sent.at(-1)).toContain('Tageslimit');
    hub = await hubWith();
    const b = await visit(hub, HAMBURG);
    expect(b.sent.at(-1)).toContain('Tageslimit');
    expect(upstreams).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(4 * 3_600_000 + 2000);
    expect(upstreams.length).toBeGreaterThan(1);
    await receive(upstreams.at(-1)!, position(3, 53.5, 10));
    expect(upstreams.at(-1)!.closed).toBe(false);
  });
});

describe('blockSeconds', () => {
  it('reads seconds and dates within its limits', () => {
    const now = Date.UTC(2026, 10, 30);
    expect(blockSeconds('120', now)).toBe(120);
    expect(blockSeconds(new Date(now + 90_000).toUTCString(), now)).toBe(90);
    expect(blockSeconds('0', now)).toBe(1);
    expect(blockSeconds('86400', now)).toBe(1800);
    expect(blockSeconds(null, now)).toBe(60);
    expect(blockSeconds('soon', now)).toBe(60);
  });
});
