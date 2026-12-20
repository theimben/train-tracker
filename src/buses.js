'use strict';

// Live bus positions from the Department for Transport's Bus Open Data
// Service (BODS): every local bus in England that reports its location, in
// SIRI-VM. Needs a free API key (BODS_API_KEY) from
// https://data.bus-data.dft.gov.uk/account/signup/.
//
// Only the routes someone has ticked are fetched, like trains only showing
// on ticked lines: each browser says which routes it wants, and every half
// minute the server asks BODS for TfL's buses in those routes' areas alone,
// dropping a route five minutes after the last ask. (TfL's buses carry
// internal codes as their LineRef, so they are picked out by the route
// number they display, PublishedLineName, not asked for by line.)

const FEED = 'https://data.bus-data.dft.gov.uk/api/v1/datafeed/';
const POLL_MS = Math.max(15, Number(process.env.BUS_POLL_S) || 30) * 1000;
const IDLE_MS = 5 * 60e3;          // stop fetching a route five minutes after the last look
const STALE_MS = 10 * 60e3;        // a bus not heard from for ten minutes is dropped
const OPERATOR = 'TFLO';           // London buses in BODS
const LONDON = [-0.56, 51.27, 0.34, 51.70];
const PER_ROUTE_MAX = 8;           // more routes than this: one London-wide fetch instead
const PARALLEL = 4;

// Every bus in view, for a map zoomed in to street level. The map is split
// into fixed squares (about 1.4 km); a browser asks for the squares it can
// see, everyone looking at the same place shares them, neighbouring squares
// are fetched as one area, and a square nobody has looked at for two
// minutes is dropped.
const CELL_W = 0.02, CELL_H = 0.0125;
const CELL_IDLE_MS = 2 * 60e3;
const MAX_VIEW_CELLS = 30;        // a view bigger than this: zoom in first
const MAX_CELLS = 400;            // squares wanted at once, across everyone
const MAX_AREA_FETCHES = 8;       // areas fetched per round
const cellKey = (lat, lon) => `${Math.floor(lon / CELL_W)}:${Math.floor(lat / CELL_H)}`;

// SIRI-VM occupancy, where an operator sends it, as a rough % of seats.
const OCC = { seatsAvailable: 40, standingAvailable: 90, full: 110 };

const tag = (x, name) => {
  const m = new RegExp(`<${name}>([^<]*)</${name}>`).exec(x);
  return m ? m[1].replace(/&amp;/g, '&').replace(/&apos;/g, "'").replace(/&quot;/g, '"').trim() : null;
};

// Every bus in a SIRI-VM answer.
function parse(xml, now) {
  const out = [];
  for (const part of xml.split('<VehicleActivity>').slice(1)) {
    const lat = Number(tag(part, 'Latitude')), lon = Number(tag(part, 'Longitude'));
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const op = tag(part, 'OperatorRef') || '';
    const veh = tag(part, 'VehicleRef') || tag(part, 'ItemIdentifier');
    if (!veh) continue;
    const t = Date.parse(tag(part, 'RecordedAtTime') || '') || now;
    if (now - t > STALE_MS) continue;
    const occ = tag(part, 'Occupancy');
    const seated = Number(tag(part, 'SeatedOccupancy')), cap = Number(tag(part, 'SeatedCapacity'));
    out.push({
      id: `${op}:${veh}`, op, veh,
      line: tag(part, 'PublishedLineName') || tag(part, 'LineRef') || '',
      dir: tag(part, 'DirectionRef') || '',
      dest: tag(part, 'DestinationName') || '',
      origin: tag(part, 'OriginName') || '',
      lat, lon, bearing: Number(tag(part, 'Bearing')),
      t,
      pct: cap > 0 && Number.isFinite(seated) ? Math.round((seated / cap) * 100) : OCC[occ] ?? null,
      occ: occ || null,
    });
  }
  return out;
}

class Buses {
  constructor({ apiKey = process.env.BODS_API_KEY || '', log = console } = {}) {
    this.key = apiKey;
    this.log = log;
    this.buses = new Map();          // vehicle -> bus
    this.wanted = new Map();         // route id -> { id, box, t }
    this.at = 0;
    this.error = null;
    this.busy = false;
    this.running = null;
    this.fetched = new Set();      // routes fetched at least once since they were wanted
    this.cells = new Map();          // "x:y" -> last asked for
    this.cellsFetched = new Set();
    this.areaBuses = new Map();      // vehicle -> bus, from the squares
    if (this.key) this.start();
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.poll().catch(e => { this.error = e.message; }), POLL_MS);
    if (this.timer.unref) this.timer.unref();
  }

  // A key given while running (through the admin endpoint).
  setKey(key) {
    this.key = key || '';
    this.error = null;
    if (this.key) this.start();
  }

  get enabled() { return !!this.key; }

  async get(params) {
    const url = `${FEED}?api_key=${encodeURIComponent(this.key)}&${params}`;
    const r = await fetch(url, { headers: { Accept: '*/*', 'User-Agent': 'uk-train-tracker' }, signal: AbortSignal.timeout(25000) });
    if (!r.ok) throw new Error(`BODS answered ${r.status}`);
    return r.text();
  }

  // The areas to fetch: each route's own, or all London when many routes
  // (or one with no known shape) are wanted.
  areas(only = null) {
    const routes = only ? [...only].map(id => this.wanted.get(id)).filter(Boolean) : [...this.wanted.values()];
    if (routes.length > PER_ROUTE_MAX || routes.some(r => !r.box)) return [LONDON];
    return routes.map(r => r.box);
  }

  // A round of fetching. The regular round covers every wanted route; a
  // route someone has just ticked gets a round of its own (only its area),
  // so its buses come straight away. Rounds never overlap: one asked for
  // during another waits for it to finish.
  poll(now = Date.now(), only = null) {
    const run = async () => {
      if (this.running) await this.running.catch(() => {});
      if (this.running) return this.running.then(() => this.poll(Date.now(), only));
      this.running = this.round(Date.now(), only).finally(() => { this.running = null; });
      return this.running;
    };
    return run();
  }

  async round(now, only) {
    if (only && only.cells) return this.areaRound(now, only.cells);
    await this.routeRound(now, only);
    if (!only) await this.areaRound(now, null);
  }

  // Neighbouring squares as single areas: [[w, s, e, n, keys]], most
  // recently wanted first, at most MAX_AREA_FETCHES of them.
  clusters(keys) {
    const left = new Set(keys), out = [];
    for (const k of keys) {
      if (!left.has(k)) continue;
      left.delete(k);
      const group = [k], stack = [k];
      while (stack.length) {
        const [x, y] = stack.pop().split(':').map(Number);
        for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
          const n = `${x + dx}:${y + dy}`;
          if (left.has(n)) { left.delete(n); group.push(n); stack.push(n); }
        }
      }
      const xs = group.map(g => +g.split(':')[0]), ys = group.map(g => +g.split(':')[1]);
      const t = Math.max(...group.map(g => (this.cells.get(g) || 0)));
      out.push({ box: [Math.min(...xs) * CELL_W, Math.min(...ys) * CELL_H, (Math.max(...xs) + 1) * CELL_W, (Math.max(...ys) + 1) * CELL_H], keys: group, t });
    }
    return out.sort((a, b) => b.t - a.t).slice(0, MAX_AREA_FETCHES);
  }

  async areaRound(now, only) {
    if (!this.key) return;
    for (const [k, t] of this.cells) if (now - t > CELL_IDLE_MS) this.cells.delete(k);
    for (const k of this.cellsFetched) if (!this.cells.has(k)) this.cellsFetched.delete(k);
    if (!this.cells.size) { this.areaBuses.clear(); return; }
    const keys = only ? [...only].filter(k => this.cells.has(k) && !this.cellsFetched.has(k)) : [...this.cells.keys()];
    if (!keys.length) return;
    const groups = this.clusters(keys);
    const done = new Set(groups.flatMap(g => g.keys));
    const seen = new Map();
    let failed = null;
    for (let i = 0; i < groups.length; i += PARALLEL) {
      const lists = await Promise.all(groups.slice(i, i + PARALLEL).map(g =>
        this.get(`boundingBox=${g.box.map(x => x.toFixed(4)).join(',')}`)
          .then(xml => parse(xml, now)).catch(e => { failed = e.message; return []; })));
      for (const list of lists) for (const b of list) if (done.has(cellKey(b.lat, b.lon))) seen.set(b.id, b);
    }
    for (const b of seen.values()) {
      const prev = this.areaBuses.get(b.id);
      b.prev = prev && (prev.lat !== b.lat || prev.lon !== b.lon) ? [prev.lat, prev.lon] : null;
      this.areaBuses.set(b.id, b);
    }
    for (const [id, b] of this.areaBuses) {
      const k = cellKey(b.lat, b.lon);
      if (now - b.t > STALE_MS || !this.cells.has(k) || (done.has(k) && !seen.has(id))) this.areaBuses.delete(id);
    }
    for (const k of done) this.cellsFetched.add(k);
    if (failed) this.error = failed;
    this.lastAreaFetches = groups.length;
  }

  // Every bus in a view [w, s, e, n]. Squares not fetched yet get a quick
  // round of their own, and the answer waits for it (up to `wait` ms).
  async forArea(box, wait = 0, now = Date.now()) {
    if (!this.enabled) return { enabled: false };
    if (!Array.isArray(box) || box.length !== 4 || !box.every(Number.isFinite)) return { enabled: true, error: 'Bad area', buses: [] };
    const [w, s, e, n] = box;
    const x0 = Math.floor(w / CELL_W), x1 = Math.floor(e / CELL_W), y0 = Math.floor(s / CELL_H), y1 = Math.floor(n / CELL_H);
    if (x1 < x0 || y1 < y0 || (x1 - x0 + 1) * (y1 - y0 + 1) > MAX_VIEW_CELLS) return { enabled: true, tooWide: true, buses: [] };
    const fresh = new Set();
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
      const k = `${x}:${y}`;
      if (!this.cells.has(k) && this.cells.size >= MAX_CELLS) continue;
      this.cells.set(k, now);
      if (!this.cellsFetched.has(k)) fresh.add(k);
    }
    if (fresh.size) {
      const p = this.poll(now, { cells: fresh }).catch(err => { this.error = err.message; });
      if (wait) await Promise.race([p, new Promise(r => setTimeout(r, wait))]);
    }
    const out = [];
    for (const b of this.areaBuses.values()) {
      if (b.lat < s || b.lat > n || b.lon < w || b.lon > e) continue;
      out.push({ id: b.id, line: b.line, dest: b.dest, op: b.op, lat: b.lat, lon: b.lon,
        bearing: Number.isFinite(b.bearing) ? b.bearing : null, pct: b.pct, occ: b.occ, t: b.t });
    }
    return { enabled: true, buses: out, pending: [...fresh].filter(k => !this.cellsFetched.has(k)).length };
  }

  async routeRound(now, only) {
    if (!this.key) return;
    for (const [id, w] of this.wanted) if (now - w.t > IDLE_MS) this.wanted.delete(id);
    if (!this.wanted.size) { this.buses.clear(); this.fetched.clear(); return; }
    if (only) {
      only = new Set([...only].filter(id => this.wanted.has(id) && !this.fetched.has(id)));
      if (!only.size) return;
    }
    this.busy = true;
    try {
      const areas = this.areas(only);
      const want = new Set(only || this.wanted.keys());
      let failed = null;
      const got = new Map();
      for (let i = 0; i < areas.length; i += PARALLEL) {
        const lists = await Promise.all(areas.slice(i, i + PARALLEL).map(box =>
          this.get(`operatorRef=${OPERATOR}&boundingBox=${box.map(x => x.toFixed(4)).join(',')}`)
            .then(xml => parse(xml, now)).catch(e => { failed = e.message; return []; })));
        for (const list of lists) for (const b of list) if (want.has(String(b.line).toLowerCase())) got.set(b.id, b);
      }
      for (const b of got.values()) {
        const prev = this.buses.get(b.id);
        b.prev = prev && (prev.lat !== b.lat || prev.lon !== b.lon) ? [prev.lat, prev.lon] : prev ? prev.prev : null;
        this.buses.set(b.id, b);
      }
      const all = new Set(this.wanted.keys());
      for (const [id, b] of this.buses) {
        if (now - b.t > STALE_MS || !all.has(String(b.line).toLowerCase())) this.buses.delete(id);
      }
      for (const id of want) this.fetched.add(id);
      for (const id of this.fetched) if (!all.has(id)) this.fetched.delete(id);
      if (!only) { this.at = now; this.lastCount = got.size; this.lastAreas = areas.length; }
      else if (!this.at) this.at = now;
      this.error = failed;
    } finally {
      this.busy = false;
    }
  }

  // The buses on some routes ([{ id, box: [w, s, e, n] }]). Remembers the
  // routes, so the regular rounds fetch them. A route not fetched yet gets
  // its own quick round, and the answer waits for it (up to `wait` ms), so
  // the first look at a route already has its buses.
  async forRoutes(routes, wait = 0, now = Date.now()) {
    if (!this.enabled) return { enabled: false };
    const ids = new Set(), fresh = new Set();
    for (const r of routes) {
      const id = String(r.id).toLowerCase();
      if (!id) continue;
      const box = Array.isArray(r.box) && r.box.length === 4 && r.box.every(Number.isFinite) ? r.box : null;
      ids.add(id);
      const had = this.wanted.get(id);
      if (!this.fetched.has(id)) fresh.add(id);
      this.wanted.set(id, { id, box: box || (had && had.box) || null, t: now });
    }
    if (fresh.size) {
      const p = this.poll(now, fresh).catch(err => { this.error = err.message; });
      if (wait) await Promise.race([p, new Promise(r => setTimeout(r, wait))]);
    } else if (ids.size && now - this.at > POLL_MS * 2) {
      this.poll(now).catch(err => { this.error = err.message; });
    }
    const out = [];
    for (const b of this.buses.values()) {
      if (!ids.has(String(b.line).toLowerCase())) continue;
      out.push({ id: b.id, line: b.line, dest: b.dest, op: b.op, lat: b.lat, lon: b.lon,
        bearing: Number.isFinite(b.bearing) ? b.bearing : null, pct: b.pct, occ: b.occ, t: b.t });
    }
    const pending = [...ids].filter(id => !this.fetched.has(id)).length;
    return { enabled: true, at: this.at, error: this.error, pending, buses: out };
  }

  // For checking what BODS answers: counts per line name and a sample of tags.
  async debug(q) {
    if (!this.key) return { enabled: false };
    const t0 = Date.now();
    const xml = await this.get(q.replace(/api_key=[^&]*&?/g, ''));
    const list = parse(xml, Date.now());
    const lines = {};
    for (const b of list) lines[b.line] = (lines[b.line] || 0) + 1;
    const first = xml.split('<VehicleActivity>')[1] || '';
    return { ms: Date.now() - t0, bytes: xml.length, vehicles: list.length, lines,
      sample: first.replace(/\s+/g, ' ').slice(0, 1500), wanted: [...this.wanted.keys()] };
  }

  summary() {
    return { enabled: this.enabled, at: this.at, routes: this.wanted.size, known: this.buses.size,
      squares: this.cells.size, inSquares: this.areaBuses.size, areaFetches: this.lastAreaFetches || 0,
      lastCount: this.lastCount || 0, lastAreas: this.lastAreas || 0, error: this.error };
  }
}

module.exports = { Buses };
