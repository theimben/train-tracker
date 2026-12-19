'use strict';

// Live bus positions from the Department for Transport's Bus Open Data
// Service (BODS): every local bus in England that reports its location, in
// SIRI-VM. Needs a free API key (BODS_API_KEY) from
// https://data.bus-data.dft.gov.uk/account/signup/.
//
// Only the routes someone has ticked are fetched, like trains only showing
// on ticked lines: each browser says which routes it wants, and every half
// minute the server asks BODS for those routes alone (by line, within the
// route's own area), dropping a route five minutes after the last ask.

const FEED = 'https://data.bus-data.dft.gov.uk/api/v1/datafeed/';
const POLL_MS = Math.max(15, Number(process.env.BUS_POLL_S) || 30) * 1000;
const IDLE_MS = 5 * 60e3;          // stop fetching a route five minutes after the last look
const STALE_MS = 10 * 60e3;        // a bus not heard from for ten minutes is dropped
const MAX_ROUTES = 60;             // routes fetched per round, most recently wanted first
const PARALLEL = 4;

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
    this.how = new Map();            // route id -> 'line' | 'area': which BODS query finds it
    this.at = 0;
    this.error = null;
    this.busy = false;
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

  // One route's buses. Asked for by line number within the route's area;
  // if an operator numbers its lines differently there, the whole area is
  // fetched instead and the route's buses picked out by their number.
  async fetchRoute(w, now) {
    const box = `boundingBox=${w.box.map(x => x.toFixed(4)).join(',')}`;
    const mine = list => list.filter(b => String(b.line).toLowerCase() === w.id);
    let how = this.how.get(w.id);
    let list = [];
    if (how !== 'area') {
      list = mine(parse(await this.get(`lineRef=${encodeURIComponent(w.id.toUpperCase())}&${box}`), now));
      if (list.length) how = 'line';
    }
    if (!list.length && how !== 'line') {
      list = mine(parse(await this.get(box), now));
      if (list.length) how = 'area';
    }
    if (how) this.how.set(w.id, how);
    return list;
  }

  async poll(now = Date.now()) {
    if (!this.key || this.busy) return;
    for (const [id, w] of this.wanted) if (now - w.t > IDLE_MS) this.wanted.delete(id);
    if (!this.wanted.size) { this.buses.clear(); return; }
    this.busy = true;
    try {
      const routes = [...this.wanted.values()].sort((a, b) => b.t - a.t).slice(0, MAX_ROUTES);
      let n = 0, failed = null;
      for (let i = 0; i < routes.length; i += PARALLEL) {
        const got = await Promise.all(routes.slice(i, i + PARALLEL).map(w => this.fetchRoute(w, now).catch(e => { failed = e.message; return null; })));
        for (const list of got) {
          if (!list) continue;
          for (const b of list) {
            const prev = this.buses.get(b.id);
            b.prev = prev && (prev.lat !== b.lat || prev.lon !== b.lon) ? [prev.lat, prev.lon] : prev ? prev.prev : null;
            this.buses.set(b.id, b);
            n++;
          }
        }
      }
      for (const [id, b] of this.buses) {
        if (now - b.t > STALE_MS || !this.wanted.has(String(b.line).toLowerCase())) this.buses.delete(id);
      }
      this.at = now;
      this.error = failed;
      this.lastCount = n;
      this.lastRoutes = routes.length;
    } finally {
      this.busy = false;
    }
  }

  // The buses on some routes ([{ id, box: [w, s, e, n] }]). Remembers the
  // routes, so the next rounds fetch them; a new one is fetched straight away.
  forRoutes(routes, now = Date.now()) {
    if (!this.enabled) return { enabled: false };
    let fresh = false;
    const ids = new Set();
    for (const r of routes) {
      const id = String(r.id).toLowerCase();
      if (!id || !r.box || !r.box.every(Number.isFinite)) continue;
      ids.add(id);
      if (!this.wanted.has(id)) fresh = true;
      this.wanted.set(id, { id, box: r.box, t: now });
    }
    if (ids.size && (fresh || now - this.at > POLL_MS * 2)) this.poll(now).catch(err => { this.error = err.message; });
    const out = [];
    for (const b of this.buses.values()) {
      if (!ids.has(String(b.line).toLowerCase())) continue;
      out.push({ id: b.id, line: b.line, dest: b.dest, op: b.op, lat: b.lat, lon: b.lon,
        bearing: Number.isFinite(b.bearing) ? b.bearing : null, pct: b.pct, occ: b.occ, t: b.t });
    }
    return { enabled: true, at: this.at, error: this.error, buses: out };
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
      sample: first.replace(/\s+/g, ' ').slice(0, 1500), how: Object.fromEntries(this.how),
      wanted: [...this.wanted.keys()] };
  }

  summary() {
    return { enabled: this.enabled, at: this.at, routes: this.wanted.size, known: this.buses.size,
      lastCount: this.lastCount || 0, lastRoutes: this.lastRoutes || 0, error: this.error };
  }
}

module.exports = { Buses };
