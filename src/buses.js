'use strict';

// Live bus positions from the Department for Transport's Bus Open Data
// Service (BODS): every local bus in England that reports its location, in
// SIRI-VM. Needs a free API key (BODS_API_KEY) from
// https://data.bus-data.dft.gov.uk/account/signup/.
//
// Only fetched while someone has the bus layer on, and only for the area
// being looked at: the browsers ask for buses inside their map's view, and
// the server fetches the area those views cover, every half minute.

const FEED = 'https://data.bus-data.dft.gov.uk/api/v1/datafeed/';
const POLL_MS = Math.max(15, Number(process.env.BUS_POLL_S) || 30) * 1000;
const IDLE_MS = 5 * 60e3;          // stop fetching five minutes after the last look
const STALE_MS = 10 * 60e3;        // a bus not heard from for ten minutes is dropped
const MAX_SPAN = 1.6;              // degrees: wider than this, no buses (too many to draw)

// SIRI-VM occupancy, where an operator sends it, as a rough % of seats.
const OCC = { seatsAvailable: 40, standingAvailable: 90, full: 110 };

const tag = (x, name) => {
  const m = new RegExp(`<${name}>([^<]*)</${name}>`).exec(x);
  return m ? m[1].replace(/&amp;/g, '&').replace(/&apos;/g, "'").replace(/&quot;/g, '"').trim() : null;
};

class Buses {
  constructor({ apiKey = process.env.BODS_API_KEY || '', log = console } = {}) {
    this.key = apiKey;
    this.log = log;
    this.buses = new Map();          // vehicle -> bus
    this.views = [];                 // [time, w, s, e, n] recent map views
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

  // The area every recent view covers, a little wider.
  area(now = Date.now()) {
    this.views = this.views.filter(v => now - v[0] < IDLE_MS);
    if (!this.views.length) return null;
    let [w, s, e, n] = [180, 90, -180, -90];
    for (const v of this.views) { w = Math.min(w, v[1]); s = Math.min(s, v[2]); e = Math.max(e, v[3]); n = Math.max(n, v[4]); }
    const pad = 0.15;
    return [w - pad, s - pad, e + pad, n + pad].map(x => +x.toFixed(4));
  }

  async poll(now = Date.now()) {
    if (!this.key || this.busy) return;
    const box = this.area(now);
    if (!box) return;
    this.busy = true;
    try {
      const url = `${FEED}?api_key=${encodeURIComponent(this.key)}&boundingBox=${box.join(',')}`;
      const r = await fetch(url, { headers: { Accept: 'application/xml', 'User-Agent': 'uk-train-tracker' }, signal: AbortSignal.timeout(25000) });
      if (!r.ok) throw new Error(`BODS answered ${r.status}`);
      const xml = await r.text();
      let n = 0;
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
        const id = `${op}:${veh}`;
        const prev = this.buses.get(id);
        this.buses.set(id, {
          id, op, veh,
          line: tag(part, 'PublishedLineName') || tag(part, 'LineRef') || '',
          dir: tag(part, 'DirectionRef') || '',
          dest: tag(part, 'DestinationName') || '',
          origin: tag(part, 'OriginName') || '',
          lat, lon, bearing: Number(tag(part, 'Bearing')),
          t,
          pct: cap > 0 && Number.isFinite(seated) ? Math.round((seated / cap) * 100) : OCC[occ] ?? null,
          occ: occ || null,
          // Where it was before, for drawing it moving.
          prev: prev && (prev.lat !== lat || prev.lon !== lon) ? [prev.lat, prev.lon] : prev ? prev.prev : null,
        });
        n++;
      }
      for (const [id, b] of this.buses) if (now - b.t > STALE_MS) this.buses.delete(id);
      this.at = now;
      this.error = null;
      this.lastCount = n;
    } finally {
      this.busy = false;
    }
  }

  // Buses inside a view. Remembers the view, so the next fetch covers it.
  inView(w, s, e, n, now = Date.now()) {
    if (!this.enabled) return { enabled: false };
    if (![w, s, e, n].every(Number.isFinite) || e - w > MAX_SPAN || n - s > MAX_SPAN) {
      return { enabled: true, tooWide: true, buses: [] };
    }
    const fresh = !this.views.length;
    this.views.push([now, w, s, e, n]);
    if (this.views.length > 200) this.views.splice(0, this.views.length - 200);
    // The first look after a quiet spell: fetch straight away.
    if (fresh || now - this.at > POLL_MS * 2) this.poll(now).catch(err => { this.error = err.message; });
    const out = [];
    for (const b of this.buses.values()) {
      if (b.lon < w || b.lon > e || b.lat < s || b.lat > n) continue;
      out.push({ id: b.id, line: b.line, dest: b.dest, op: b.op, lat: b.lat, lon: b.lon,
        bearing: Number.isFinite(b.bearing) ? b.bearing : null, pct: b.pct, occ: b.occ, t: b.t });
      if (out.length >= 2500) break;
    }
    return { enabled: true, at: this.at, error: this.error, buses: out };
  }

  summary() { return { enabled: this.enabled, at: this.at, known: this.buses.size, lastCount: this.lastCount || 0, error: this.error }; }
}

module.exports = { Buses };
