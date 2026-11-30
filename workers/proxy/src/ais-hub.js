// Live ships for ALL visitors over ONE connection to aisstream.io (Durable Object, one instance).
//
// aisstream.io allows 3 connections per account and none from browsers. The hub subscribes to the areas of all visitors
// together, and each visitor gets only the messages of their own area. New visitors first get the last known ships there.
//
// Free plan (per day): 13,000 GB-s – one object that never sleeps needs ~11,000 – and 100,000 requests, where 20 incoming
// WebSocket messages count as one. Whether messages of a connection the object opened itself count is not documented, so
// the hub assumes they do: it stops at DAILY_MESSAGES and goes on at 00:00 UTC, when the free limits start anew.
//
// Protocol (as before): the visitor sends {"BoundingBoxes": [[[lat, lng], [lat, lng]], …]} (empty list: nothing),
// the hub sends aisstream's ship messages (JSON) as text, CONFIRMED once the connection works, or {"error": "…"}.

const UPSTREAM = 'https://stream.aisstream.io/v0/stream';
const TYPES = ['PositionReport', 'StandardClassBPositionReport', 'ShipStaticData', 'StaticDataReport'];

/**
 * Incoming messages per day (upstream and visitors). The free plan allows 2 million for the whole account, and the game
 * rooms (worker games-rooms) need some of them too: 40 % stay free.
 */
export const DAILY_MESSAGES = 1_200_000;
/** the counter is stored every so many messages (a restart loses at most that many) */
const SAVE_EVERY = 5000;
export const MAX_VISITORS = 200;
/** boxes per visitor and in the subscription */
export const MAX_VISITOR_BOXES = 4;
export const MAX_BOXES = 20;
const MAX_REQUEST_CHARS = 2000;
/** aisstream closes the connection when the subscription changes more than once per second */
const SUBSCRIBE_MS = 2000;
/** the upstream connection stays open this long without visitors (reloads, short breaks): opening one took 15 s (November 2026) */
const IDLE_MS = 60_000;
/** an attempt to connect that takes longer has failed */
const CONNECT_MS = 45_000;
// not aisstream's own confirmation: it answers the hub's request, which carries the key
export const CONFIRMED = '{"MessageType":"SubscriptionConfirmation"}';
const RETRY_MIN_MS = 2000;
const RETRY_MAX_MS = 60_000;
/** ships kept in memory for new visitors, and how many of them one gets at once */
const MAX_SHIPS = 10_000;
const MAX_REPLAY = 2000;
const SHIP_MAX_AGE_MS = 30 * 60_000;

export const dayOf = (now) => new Date(now).toISOString().slice(0, 10);
const nextDay = (now) => (Math.floor(now / 86_400_000) + 1) * 86_400_000;

/** A visitor's request → boxes [south, west, north, east], or null when it is not valid. */
export function parseBoxes(text) {
  if (typeof text !== 'string' || text.length > MAX_REQUEST_CHARS) return null;
  let list;
  try {
    list = JSON.parse(text)?.BoundingBoxes;
  } catch {
    return null;
  }
  if (!Array.isArray(list) || list.length > MAX_VISITOR_BOXES) return null;
  const out = [];
  for (const box of list) {
    if (!Array.isArray(box) || box.length !== 2 || !box.every((p) => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite))) return null;
    const [[lat1, lng1], [lat2, lng2]] = box;
    if (Math.max(Math.abs(lat1), Math.abs(lat2)) > 90 || Math.max(Math.abs(lng1), Math.abs(lng2)) > 180) return null;
    out.push([Math.min(lat1, lat2), Math.min(lng1, lng2), Math.max(lat1, lat2), Math.max(lng1, lng2)]);
  }
  return out;
}

export const inBoxes = (boxes, lat, lng) => boxes.some(([s, w, n, e]) => lat >= s && lat <= n && lng >= w && lng <= e);

const covers = (a, b) => a[0] <= b[0] && a[1] <= b[1] && a[2] >= b[2] && a[3] >= b[3];
const union = (a, b) => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
const area = (a) => (a[2] - a[0]) * (a[3] - a[1]);

/** The areas of all visitors as at most `max` boxes on whole degrees (small moves then need no new subscription). */
export function mergeBoxes(boxes, max = MAX_BOXES) {
  let out = [];
  for (const b of boxes) {
    const box = [Math.max(-90, Math.floor(b[0])), Math.max(-180, Math.floor(b[1])), Math.min(90, Math.ceil(b[2])), Math.min(180, Math.ceil(b[3]))];
    if (out.some((o) => covers(o, box))) continue;
    out = out.filter((o) => !covers(box, o));
    out.push(box);
    if (out.length <= max) continue;
    // one too many: join the two boxes that grow the least
    let best = null;
    for (let i = 0; i < out.length; i++) {
      for (let j = i + 1; j < out.length; j++) {
        const grow = area(union(out[i], out[j])) - area(out[i]) - area(out[j]);
        if (!best || grow < best.grow) best = { grow, i, j };
      }
    }
    const joined = union(out[best.i], out[best.j]);
    out = out.filter((o, k) => k !== best.i && k !== best.j && !covers(joined, o));
    out.push(joined);
  }
  return out.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || a[3] - b[3]);
}

const textOf = (data) =>
  typeof data === 'string' ? data : data instanceof ArrayBuffer || ArrayBuffer.isView(data) ? new TextDecoder().decode(data) : data.text();

export class AisHub {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    /** visitor's WebSocket → boxes */
    this.visitors = new Map();
    /** MMSI → { lat, lng, at, pos, fix }: last position and static message as text; oldest first */
    this.ships = new Map();
    this.upstream = null;
    this.connecting = false;
    this.confirmed = false;
    this.subscribed = ''; // boxes the upstream connection has
    this.subscribedAt = 0;
    this.retry = 0;
    this.timers = {};
    this.day = '';
    this.count = 0;
    state.blockConcurrencyWhile(async () => {
      const usage = await state.storage.get('usage');
      if (usage) ({ day: this.day, count: this.count } = usage);
    });
  }

  async fetch(request) {
    if (request.headers.get('Upgrade') !== 'websocket') return new Response('Expected WebSocket', { status: 426 });
    if (this.visitors.size >= MAX_VISITORS) return new Response('Too many visitors', { status: 503 });
    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    this.addVisitor(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  addVisitor(ws) {
    this.visitors.set(ws, []);
    ws.addEventListener('message', (ev) => {
      this.countMessage();
      const boxes = parseBoxes(ev.data);
      if (!boxes) return; // ignore malformed subscriptions
      const before = this.visitors.get(ws);
      if (!before) return;
      this.visitors.set(ws, boxes);
      this.replay(ws, boxes, before);
      if (boxes.length && this.full()) this.send(ws, this.fullMessage());
      else if (boxes.length && this.confirmed) this.send(ws, CONFIRMED);
      this.sync();
    });
    const gone = () => {
      if (!this.visitors.delete(ws)) return;
      try { ws.close(1000); } catch { /* already closed */ }
      this.sync();
    };
    ws.addEventListener('close', gone);
    ws.addEventListener('error', gone);
  }

  send(ws, text) {
    try {
      ws.send(text);
    } catch {
      this.visitors.delete(ws);
    }
  }

  broadcast(text) {
    for (const [ws, boxes] of this.visitors) if (boxes.length) this.send(ws, text);
  }

  /** The known ships in a visitor's new area, without those of the area before. */
  replay(ws, boxes, before) {
    if (!boxes.length) return;
    const oldest = Date.now() - SHIP_MAX_AGE_MS;
    let left = MAX_REPLAY;
    for (const ship of [...this.ships.values()].reverse()) {
      if (ship.at < oldest || left === 0) break;
      if (!inBoxes(boxes, ship.lat, ship.lng) || inBoxes(before, ship.lat, ship.lng)) continue;
      left--;
      if (ship.fix) this.send(ws, ship.fix);
      if (ship.pos) this.send(ws, ship.pos);
    }
  }

  // --- daily limit ---

  countMessage() {
    const today = dayOf(Date.now());
    if (this.day !== today) {
      this.day = today;
      this.count = 0;
    }
    this.count++;
    if (this.count % SAVE_EVERY === 0) this.save();
  }

  save() {
    if (this.day) this.state.storage.put('usage', { day: this.day, count: this.count });
  }

  full() {
    return this.day === dayOf(Date.now()) && this.count >= DAILY_MESSAGES;
  }

  fullMessage() {
    return JSON.stringify({ error: 'Tageslimit für weltweite Schiffe erreicht, weiter ab 0 Uhr UTC' });
  }

  // --- upstream ---

  after(name, ms, run) {
    if (this.timers[name]) return;
    this.timers[name] = setTimeout(() => {
      delete this.timers[name];
      run();
    }, ms);
  }

  cancel(name) {
    clearTimeout(this.timers[name]);
    delete this.timers[name];
  }

  /** Brings the upstream connection in line with what the visitors look at. */
  sync() {
    const boxes = mergeBoxes([...this.visitors.values()].flat());
    if (!boxes.length) {
      // a running retry pause goes on, so that reloading visitors do not shorten it
      this.cancel('day');
      this.cancel('subscribe');
      if (this.upstream) this.after('idle', IDLE_MS, () => this.disconnect());
      return;
    }
    this.cancel('idle');
    if (this.full()) {
      this.disconnect();
      this.after('day', nextDay(Date.now()) - Date.now() + 1000, () => this.sync());
      return;
    }
    if (!this.upstream) {
      if (!this.connecting && !this.timers.retry) void this.connect();
      return;
    }
    if (JSON.stringify(boxes) === this.subscribed) return;
    const wait = this.subscribedAt + SUBSCRIBE_MS - Date.now();
    if (wait > 0) this.after('subscribe', wait, () => this.sync());
    else this.subscribe(boxes);
  }

  subscribe(boxes) {
    this.subscribed = JSON.stringify(boxes);
    this.subscribedAt = Date.now();
    try {
      this.upstream.send(
        JSON.stringify({ APIKey: this.env.AISSTREAM_KEY, BoundingBoxes: boxes.map(([s, w, n, e]) => [[s, w], [n, e]]), FilterMessageTypes: TYPES }),
      );
    } catch {
      /* the connection is ending: its close event starts the next one */
    }
  }

  async connect() {
    this.connecting = true;
    // without compression aisstream limits the bandwidth and drops messages
    const opening = fetch(this.env.AISSTREAM_URL || UPSTREAM, { headers: { Upgrade: 'websocket', 'Sec-WebSocket-Extensions': 'permessage-deflate' } })
      .then((res) => res.webSocket ?? null)
      .catch(() => null);
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(resolve, CONNECT_MS); });
    const ws = await Promise.race([opening, timeout]);
    clearTimeout(timer);
    // too late: close it when it does open, so that it does not use up one of the three connections
    if (ws === undefined) {
      opening.then((late) => {
        late?.accept();
        late?.close(1000);
      });
    }
    this.connecting = false;
    if (!ws) {
      this.lost();
      return;
    }
    ws.accept();
    this.upstream = ws;
    this.subscribed = '';
    this.subscribedAt = 0;
    const lost = () => {
      if (this.upstream !== ws) return;
      this.upstream = null;
      this.confirmed = false;
      try { ws.close(1000); } catch { /* already closed */ }
      this.cancel('subscribe');
      this.cancel('idle');
      this.save();
      this.lost();
    };
    ws.addEventListener('close', lost);
    ws.addEventListener('error', lost);
    ws.addEventListener('message', async (ev) => {
      this.countMessage();
      const text = await textOf(ev.data);
      if (this.upstream !== ws) return;
      this.receive(text);
      if (this.full() && this.upstream) {
        this.save();
        this.broadcast(this.fullMessage());
        this.sync();
      }
    });
    this.sync(); // subscribes (aisstream waits 3 s for that), or closes again when everybody left meanwhile
  }

  disconnect() {
    const ws = this.upstream;
    if (!ws) return;
    this.upstream = null;
    this.confirmed = false;
    this.cancel('subscribe');
    this.save();
    try { ws.close(1000); } catch { /* already closed */ }
  }

  /** The connection failed or ended: again after a pause that doubles (with some chance, so retries spread out). */
  lost() {
    if (![...this.visitors.values()].some((boxes) => boxes.length)) return;
    this.broadcast(JSON.stringify({ error: 'Verbindung zu aisstream.io unterbrochen' }));
    const ms = Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** this.retry++);
    this.after('retry', ms * (0.75 + Math.random() / 2), () => this.sync());
  }

  receive(text) {
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (msg.error) {
      // e.g. a wrong key: visitors get no details; aisstream closes the connection itself
      console.error('aisstream.io:', String(msg.error).replaceAll(this.env.AISSTREAM_KEY, '***'));
      return;
    }
    if (msg.MessageType === 'SubscriptionConfirmation') {
      this.confirmed = true;
      this.broadcast(CONFIRMED);
      return;
    }
    const { MMSI: mmsi, latitude: lat, longitude: lng } = msg.MetaData ?? {};
    if (typeof mmsi !== 'number' || !Number.isFinite(lat) || !Number.isFinite(lng)) return;
    this.retry = 0; // real data: the connection works
    const ship = this.ships.get(mmsi) ?? {};
    this.ships.delete(mmsi); // newest last
    ship.lat = lat;
    ship.lng = lng;
    ship.at = Date.now();
    // class B sends its static data in two parts, so only the complete message of class A is kept
    if (msg.MessageType === 'ShipStaticData') ship.fix = text;
    else if (msg.MessageType !== 'StaticDataReport') ship.pos = text;
    this.ships.set(mmsi, ship);
    if (this.ships.size > MAX_SHIPS) this.ships.delete(this.ships.keys().next().value);
    for (const [ws, boxes] of this.visitors) if (inBoxes(boxes, lat, lng)) this.send(ws, text);
  }
}
