// London Underground, DLR, Elizabeth line and Overground, from TfL's free
// Unified API.
//
// None of this is in Darwin or Train Movements: Underground trains do not
// report to Network Rail. TfL publishes arrival PREDICTIONS rather than
// positions - for every train, how many seconds until it reaches each of the
// stations ahead of it - plus a plain-English currentLocation such as
// "Between Oxford Circus and Bond Street". Position is worked out from those
// two together, which is the same model the National Rail feeds use, but it
// is an estimate built on an estimate and tunnels are guesswork.
//
// One request returns every train on every line, so polling is cheap.

const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, '..', 'data', 'tube.json');
// The Underground, the DLR and London Trams. The endpoint takes a single
// mode, not a list. Trams have vehicle ids but no location text, so the
// station before the next one is found from the route instead.
//
// The DLR publishes no vehicle id, so its trains are worked out from the
// pattern of predictions instead (see inferDlr). The Elizabeth line and the
// Overground are left out: they are National Rail services, so Darwin
// already carries them with real delay figures, calling patterns and
// platforms. All of them still appear as lines on the map.
const MODES = ['tube', 'dlr', 'tram', 'overground', 'elizabeth-line'];
// The Overground and Elizabeth line are National Rail services too, so the
// server shows these only where Darwin and Train Movements are not already
// placing them (see server.js) - never both.
const BY_ROUTE = new Set(['tram', 'overground', 'elizabeth-line']);
const seqUrl = (line, dir) => `https://api.tfl.gov.uk/Line/${line}/Route/Sequence/${dir}`;
const url = mode => `https://api.tfl.gov.uk/Mode/${mode}/Arrivals?count=-1`;
const STALE_AFTER_MS = 10 * 60 * 1000;   // predictions stop: assume it has gone
const TRAIL_LENGTH = 8;

// "Oxford Circus Underground Station" and "Oxford Circus" are the same place.
const norm = s => String(s || '')
  .replace(/\s*\(for [^)]*\)/gi, '')
  .replace(/\s*\((?:H&C|Circle|District|Bakerloo|Central|Northern|Jubilee)[^)]*\)/gi, '')
  .replace(/\s+(?:Underground|DLR|Rail|Overground|Elizabeth line|Tram)\s+(?:Station|Stop)$/i, '')
  .replace(/\s+Tram Stop$/i, '')
  .replace(/\s+Station$/i, '')
  .replace(/[^a-z0-9]/gi, '')
  .toLowerCase();

const display = s => String(s || '')
  .replace(/\s+(?:Underground|DLR|Rail|Overground|Tram)\s+(?:Station|Stop)$/i, '')
  .replace(/\s+Tram Stop$/i, '')
  .replace(/\s+Station$/i, '')
  .trim();

class TubeStore {
  constructor({ tag = 'U', src = 'tube', links = null } = {}) {
    this.tag = tag;
    this.src = src;
    this.links = links;           // NumbatLinks: typical people on board per link
    this.trains = new Map();      // lineId|vehicleId -> state
    this.byName = new Map();      // normalised station name -> { name, lat, lon }
    this.lines = [];
    this.ok = false;
    this.stats = { polls: 0, predictions: 0, failures: 0, unplaced: 0 };
    this.routes = {};             // line -> [[naptan, ...]], for lines placed by route order
    this.stopNames = {};          // naptan -> name
    try {
      const doc = JSON.parse(fs.readFileSync(FILE, 'utf8'));
      this.lines = doc.lines || [];
      for (const s of Object.values(doc.stations || {})) {
        const k = norm(s.name);
        // "Oxford Circus Underground Station" reads badly in a panel.
        if (k && !this.byName.has(k)) {
          this.byName.set(k, { ...s, name: display(s.name) });
        }
      }
      this.lineById = Object.fromEntries(this.lines.map(l => [l.id, l]));
      this.legCache = new Map();
      this.colours = Object.fromEntries(this.lines.map(l => [l.id, l.colour]));
      this.names = Object.fromEntries(this.lines.map(l => [l.id, l.name]));
      this.ok = this.byName.size > 0;
    } catch { /* no tube data: the feature is simply off */ }
  }

  // The tube lines in the same shape as the National Rail ones, for the
  // sidebar. Drawn from TfL's own geometry and in TfL's own colours.
  lineDefs() {
    return this.lines.map(l => ({
      id: `tfl-${l.id}`,
      name: l.mode === 'tube' ? `${l.name} line` : l.mode === 'tram' ? 'London Trams' : l.name,
      colour: l.colour,
      network: 'Transport for London',
      group: l.mode === 'tube' ? 'London Underground'
        : l.mode === 'overground' ? 'London Overground'
          : l.mode === 'tram' ? 'London Trams'
            : 'Elizabeth line & DLR',
      between: '',
      places: l.places || [],
      stops: (l.places || []).length,
      approx: false,
      paths: l.paths,
      stations: l.stations || [],
    }));
  }

  // The stretch of real track between two stations on a line, so a train
  // follows the curves rather than cutting straight across. The geometry
  // comes in pieces that do not line up with stations - one station-to-
  // station run is often split over two - so each line's pieces are joined
  // into a small network and the route between the two stations found
  // through it. Found by position, not station code, because the geometry
  // and TfL do not always use the same codes.
  lineGraph(line) {
    if (!this.graphs) this.graphs = new Map();
    if (this.graphs.has(line)) return this.graphs.get(line);
    const l = this.lineById[line];
    const nodes = [], adj = [], index = new Map();
    // Points within about ten metres are treated as the same place, which
    // is what stitches the end of one piece to the start of the next.
    const node = p => {
      const k = `${p[0].toFixed(4)},${p[1].toFixed(4)}`;
      let i = index.get(k);
      if (i === undefined) { i = nodes.length; index.set(k, i); nodes.push(p); adj.push([]); }
      return i;
    };
    const km = (a, b) => Math.hypot((a[0] - b[0]) * 111, (a[1] - b[1]) * 69);
    const ends = [];
    for (const p of (l && l.paths) || []) {
      for (let i = 1; i < p.length; i++) {
        const a = node(p[i - 1]), b = node(p[i]);
        if (a === b) continue;
        const w = km(p[i - 1], p[i]);
        adj[a].push([b, w]);
        adj[b].push([a, w]);
      }
      if (p.length > 1) ends.push(node(p[0]), node(p[p.length - 1]));
    }
    // Pieces do not always meet exactly; join any two piece ends that are
    // within 60 metres, so the network has no gaps at the joins.
    for (let i = 0; i < ends.length; i++) {
      for (let j = i + 1; j < ends.length; j++) {
        const a = ends[i], b = ends[j];
        if (a === b) continue;
        const w = km(nodes[a], nodes[b]);
        if (w < 0.06) { adj[a].push([b, w]); adj[b].push([a, w]); }
      }
    }
    const g = { nodes, adj };
    this.graphs.set(line, g);
    return g;
  }

  // Both stations on the same piece of track: cut out the part between.
  onePiece(line, a, b) {
    const km = (p, s) => Math.hypot((p[0] - s.lat) * 111, (p[1] - s.lon) * 69);
    const l = this.lineById[line];
    let best = null;
    for (const p of (l && l.paths) || []) {
      let ia = -1, da = Infinity, ib = -1, db = Infinity;
      for (let i = 0; i < p.length; i++) {
        const x = km(p[i], a), y = km(p[i], b);
        if (x < da) { da = x; ia = i; }
        if (y < db) { db = y; ib = i; }
      }
      if (da < 0.35 && db < 0.35 && ia !== ib && (!best || da + db < best.s)) best = { p, ia, ib, s: da + db };
    }
    if (!best) return null;
    const { p, ia, ib } = best;
    const out = ia < ib ? p.slice(ia, ib + 1) : p.slice(ib, ia + 1).reverse();
    out[0] = [a.lat, a.lon];
    out[out.length - 1] = [b.lat, b.lon];
    return out;
  }

  legPath(line, a, b) {
    const key = `${line}|${a.name}|${b.name}`;
    if (this.legCache.has(key)) return this.legCache.get(key);
    const g = this.lineGraph(line);
    const km = (p, s) => Math.hypot((p[0] - s.lat) * 111, (p[1] - s.lon) * 69);
    let ia = -1, da = Infinity, ib = -1, db = Infinity;
    g.nodes.forEach((p, i) => {
      const x = km(p, a), y = km(p, b);
      if (x < da) { da = x; ia = i; }
      if (y < db) { db = y; ib = i; }
    });
    let out = this.onePiece(line, a, b);
    if (!out && da < 0.35 && db < 0.35 && ia !== ib) {
      // Dijkstra; these graphs are a few thousand nodes at most.
      const dist = new Float64Array(g.nodes.length).fill(Infinity);
      const prev = new Int32Array(g.nodes.length).fill(-1);
      const done = new Uint8Array(g.nodes.length);
      dist[ia] = 0;
      for (;;) {
        let u = -1, best = Infinity;
        for (let i = 0; i < dist.length; i++) if (!done[i] && dist[i] < best) { best = dist[i]; u = i; }
        if (u < 0 || u === ib) break;
        done[u] = 1;
        for (const [v, w] of g.adj[u]) if (dist[u] + w < dist[v]) { dist[v] = dist[u] + w; prev[v] = u; }
      }
      const straight = Math.hypot((a.lat - b.lat) * 111, (a.lon - b.lon) * 69);
      // A long way round means the two stations are not really neighbours
      // on this line - usually a train TfL has filed under the wrong line -
      // so leave it straight rather than send it on a tour.
      if (dist[ib] < Infinity && dist[ib] < straight * 2.5 + 0.5) {
        out = [];
        for (let v = ib; v !== -1; v = prev[v]) out.push(g.nodes[v]);
        out.reverse();
        out[0] = [a.lat, a.lon];
        out[out.length - 1] = [b.lat, b.lon];
      }
    }
    if (this.legCache.size > 5000) this.legCache.clear();
    this.legCache.set(key, out);
    return out;
  }

  place(name) {
    return this.byName.get(norm(name)) || null;
  }

  // TfL writes this in a handful of shapes. Anything unrecognised just means
  // we fall back to the next station.
  parseLocation(text) {
    const t = String(text || '').trim();
    let m = /^Between\s+(.+?)\s+and\s+(.+?)\.?$/i.exec(t);
    if (m) return { from: m[1], to: m[2] };
    // "At Platform", "At Platform 3" - sitting at the station it is next due
    // at, which the prediction names separately.
    if (/^At\s+Platform\b/i.test(t)) return { atNext: true };
    m = /^(?:At|Approaching|Arrived at|Departing|Departed|Left|Leaving|Now at)\s+(.+?)(?:\s+Platform.*)?\.?$/i.exec(t);
    if (m) return { at: m[1] };
    return {};
  }

  async poll(log = console) {
    if (!this.ok) return;
    const all = [], raw = [];
    let failed = 0;
    for (const mode of MODES) {
      try {
        const r = await fetch(url(mode), { signal: AbortSignal.timeout(20000) });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        let rows = await r.json();
        if (!Array.isArray(rows)) continue;
        // Kept as they come, for station departure boards.
        for (const x of rows) {
          raw.push({ st: norm(x.stationName), line: x.lineId, lineName: x.lineName,
            dest: display(x.destinationName || x.towards || ''), plat: x.platformName || '',
            exp: Date.parse(x.expectedArrival), vid: x.vehicleId || '' });
        }
        if (mode === 'dlr') {
          if (!this.routes.dlr) await this.loadRoutes('dlr', log);
          rows = this.routes.dlr ? this.inferDlr(rows) : [];
        } else if (BY_ROUTE.has(mode)) {
          // Ids but no location text: needs each line's route order.
          for (const line of new Set(rows.map(r => r.lineId))) {
            if (line && !this.routes[line] && !this.routeFailed(line)) await this.loadRoutes(line, log);
          }
          rows = this.locateByRoute(rows);
        }
        all.push(...rows);
      } catch (e) {
        failed++;
        this.stats.failures++;
        // One missed poll is nothing: the trains carry on along their last
        // prediction and the next poll corrects them.
        if (this.stats.failures % 10 === 1) log.error(`TfL ${mode}: ${e.message}`);
      }
    }
    if (failed === MODES.length || !all.length) return;
    this.stats.polls++;
    this.stats.predictions = all.length;
    this.raw = raw;
    const at = Date.now();
    this.ingest(all, at);
    // DLR trains are inferred afresh each poll, so one that was not found
    // this time is gone, not merely quiet.
    if (all.some(r => r.lineId === 'dlr')) {
      for (const [k, t] of this.trains) if (t.line === 'dlr' && t.lastSeen < at) this.trains.delete(k);
    }
  }

  // A line's routes in running order, both ways, so predictions can be laid
  // out along them. Fetched once; tried again next poll if it fails.
  async loadRoutes(line, log = console) {
    try {
      const routes = [];
      for (const dir of ['outbound', 'inbound']) {
        const r = await fetch(seqUrl(line, dir), { signal: AbortSignal.timeout(20000) });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const doc = await r.json();
        for (const st of doc.stations || []) this.stopNames[st.id] = st.name;
        for (const o of doc.orderedLineRoutes || []) {
          if (o.naptanIds && o.naptanIds.length > 1) routes.push(o.naptanIds);
        }
      }
      if (!routes.length) throw new Error('no routes');
      this.routes[line] = routes;
    } catch (e) {
      (this.routeFails = this.routeFails || {})[line] = Date.now();
      log.error(`TfL ${line} routes: ${e.message}`);
    }
  }

  // Trams, Overground and Elizabeth line: each train has an id, and its
  // nearest prediction is its next stop. The stop before that, on a route
  // that goes on to its destination, is where it has come from.
  // A line whose routes would not load is tried again after five minutes,
  // not on every poll.
  routeFailed(line) {
    const t = (this.routeFails || {})[line];
    return t && Date.now() - t < 5 * 60 * 1000;
  }

  locateByRoute(rows, now = Date.now()) {
    const best = new Map();
    for (const r of rows) {
      const vid = String(r.vehicleId || '').trim();
      if (!vid || !this.routes[r.lineId]) continue;
      const secs = (Date.parse(r.expectedArrival) - now) / 1000;
      if (!Number.isFinite(secs) || secs < -30 || secs > 3600) continue;
      const k = `${r.lineId}|${vid}`;
      const cur = best.get(k);
      if (!cur || secs < cur._secs) best.set(k, { ...r, _secs: secs });
    }
    const out = [];
    for (const r of best.values()) {
      // Overground and Elizabeth line ids are services, not trains, and a
      // service is listed before it starts. A running train is never long
      // from its next stop, so one whose next stop is further off has not
      // started yet. Tram ids are the trams themselves.
      if (r.lineId !== 'tram' && r._secs > 420) continue;
      let prev = null;
      for (const ids of this.routes[r.lineId]) {
        const i = ids.indexOf(r.naptanId);
        if (i < 1) continue;
        const d = r.destinationNaptanId ? ids.indexOf(r.destinationNaptanId) : -1;
        if (d !== -1 && d < i) continue;            // that route runs the other way
        prev = this.stopNames[ids[i - 1]];
        if (d !== -1) break;                        // a route to its destination: best
      }
      out.push({ ...r, currentLocation: r._secs < 20 || !prev
        ? 'At Platform' : `Between ${prev} and ${r.stationName}` });
    }
    return out;
  }

  // The DLR gives, for each station, when the next trains will arrive and
  // where they are going, but never which train is which. Walking a route
  // towards one destination, the first train due at each station is either
  // the one that was first due at the station before (it gets here later),
  // or a different train already past that station (it gets here sooner).
  // Each of the second kind is a train between the two stations. Trains are
  // then matched to the ones found last poll by destination and position,
  // so each keeps its name and its trail as it moves along.
  inferDlr(rows, now = Date.now()) {
    const groups = new Map();       // destination -> naptan -> first prediction
    for (const r of rows) {
      const secs = (Date.parse(r.expectedArrival) - now) / 1000;
      if (!Number.isFinite(secs) || secs < -30 || secs > 3600) continue;
      const dest = r.destinationNaptanId;
      if (!dest || dest === r.naptanId) continue;      // arriving to terminate here
      if (!groups.has(dest)) groups.set(dest, new Map());
      const g = groups.get(dest);
      const cur = g.get(r.naptanId);
      if (!cur || secs < cur.secs) g.set(r.naptanId, { r, secs: Math.max(0, secs) });
    }

    const found = [];
    for (const [dest, g] of groups) {
      // The route that best explains these stations: the one passing most
      // of them before it reaches the destination.
      let order = null, score = 0;
      for (const ids of this.routes.dlr) {
        const end = ids.indexOf(dest);
        if (end < 1) continue;
        const part = ids.slice(0, end);
        const n = part.filter(id => g.has(id)).length;
        if (n > score) { score = n; order = part; }
      }
      if (!order) continue;
      let prevSecs = null;
      for (let k = 0; k < order.length; k++) {
        const hit = g.get(order[k]);
        if (!hit) continue;
        if (prevSecs === null || hit.secs < prevSecs + 20) {
          found.push({ dest, idx: k, r: hit.r, secs: hit.secs,
            from: k > 0 ? this.stopNames[order[k - 1]] : null });
        }
        prevSecs = hit.secs;
      }
    }

    // Keep names from last time: same destination, same place or a station
    // or two further on.
    const prev = this.dlrPrev || [];
    const used = new Set();
    this.dlrSeq = this.dlrSeq || 0;
    const out = [];
    found.sort((a, b) => b.idx - a.idx);    // trains furthest along claim first
    for (const f of found) {
      let best = null;
      for (const p of prev) {
        if (used.has(p.id) || p.dest !== f.dest) continue;
        const step = f.idx - p.idx;
        if (step < 0 || step > 2) continue;
        if (!best || step < f.idx - best.idx) best = p;
      }
      const id = best ? best.id : `DLR${++this.dlrSeq}`;
      used.add(id);
      f.id = id;
      const atStation = f.secs < 20 || !f.from;
      out.push({
        lineId: 'dlr',
        vehicleId: id,
        stationName: f.r.stationName,
        destinationName: f.r.destinationName,
        platformName: f.r.platformName,
        expectedArrival: new Date(now + f.secs * 1000).toISOString(),
        currentLocation: atStation ? 'At Platform' : `Between ${f.from} and ${f.r.stationName}`,
        towards: '',
      });
    }
    this.dlrPrev = found.map(f => ({ id: f.id, dest: f.dest, idx: f.idx }));
    return out;
  }

  // Next arrivals at a station, by name, from the last poll.
  board(name, now = Date.now()) {
    const want = norm(name);
    return (this.raw || [])
      .filter(x => x.st === want && x.exp > now - 30e3)
      .sort((a, b) => a.exp - b.exp)
      .slice(0, 40)
      .map(x => ({ line: x.line, lineName: x.lineName, dest: x.dest, plat: x.plat, exp: x.exp,
        id: x.vid ? `U:${x.line}|${x.vid}` : null }));
  }

  ingest(rows, now = Date.now()) {
    // One train has a prediction per station ahead of it; the nearest one is
    // where it is going next.
    const best = new Map();
    for (const r of rows) {
      const vid = String(r.vehicleId || '').trim();
      if (!vid || vid === '0' || vid === '000') continue;   // not an identifiable train
      const key = `${r.lineId}|${vid}`;
      // The per-mode endpoint leaves out timeToStation and gives only
      // expectedArrival, so work the seconds out here either way.
      const secs = Number.isFinite(Number(r.timeToStation))
        ? Number(r.timeToStation)
        : (Date.parse(r.expectedArrival) - now) / 1000;
      if (!Number.isFinite(secs) || secs < 0 || secs > 3600) continue;
      const cur = best.get(key);
      if (!cur || secs < cur._secs) { r._secs = secs; best.set(key, r); }
    }

    for (const [key, r] of best) {
      const loc = this.parseLocation(r.currentLocation);
      const toPlace = this.place(r.stationName);
      let fromPlace = null;
      let standing = false;

      if (loc.from) fromPlace = this.place(loc.from);
      if (loc.atNext && toPlace) { fromPlace = toPlace; standing = true; }
      if (loc.at) {
        const here = this.place(loc.at);
        if (here) {
          fromPlace = here;
          // At the station it is about to arrive at: it is sitting there.
          standing = norm(loc.at) === norm(r.stationName);
        }
      }
      if (!fromPlace && !toPlace) { this.stats.unplaced++; continue; }

      const prev = this.trains.get(key);
      const eta = now + r._secs * 1000;
      const legId = `${fromPlace ? fromPlace.name : '?'}>${toPlace ? toPlace.name : '?'}`;
      let dep = now;
      if (prev && prev.legId === legId && prev.dep) dep = prev.dep;   // same leg: keep it moving
      // The station before this one, so a train standing at a platform can
      // still be matched to the link it has just run along.
      const herePlace = standing || !fromPlace ? (toPlace || fromPlace) : fromPlace;
      let prevName = prev ? prev.prevName : null;
      if (prev && prev.from && herePlace && prev.from.name !== herePlace.name) prevName = prev.from.name;

      const t = {
        key,
        line: r.lineId,
        vehicle: String(r.vehicleId),
        from: herePlace,
        to: standing || !fromPlace ? null : toPlace,
        prevName,
        dest: r.destinationName || r.towards || '',
        towards: r.towards || '',
        plat: r.platformName || '',
        next: r.stationName || '',
        eta,
        dep,
        legId,
        where: r.currentLocation || '',
        lastSeen: now,
        trail: prev ? prev.trail : [],
        dirty: true,
      };
      const p = t.from;
      if (p) {
        const last = t.trail[t.trail.length - 1];
        if (!last || last[0] !== p.lat || last[1] !== p.lon) {
          t.trail.push([p.lat, p.lon]);
          if (t.trail.length > TRAIL_LENGTH) t.trail.shift();
        }
      }
      this.trains.set(key, t);
    }
  }

  // Typical people on board from TfL's NUMBAT counts: the link the train is
  // running along, or the one it has just arrived by.
  typical(t, now = Date.now()) {
    if (!this.links || !t.from) return null;
    return t.to
      ? this.links.at(t.line, t.from.name, t.to.name, now)
      : t.prevName ? this.links.at(t.line, t.prevName, t.from.name, now) : null;
  }

  payload(t) {
    if (!t.dirty && t._ser) return t._ser;
    if (!t.from || t.from.lat == null) { t._ser = null; t.dirty = false; return null; }
    const run = t.to ? Math.max(15000, t.eta - t.dep) : 0;
    t._ser = {
      id: `${this.tag}:${t.key}`,
      src: this.src,
      uid: '',
      hc: t.vehicle,
      cat: 'passenger',
      toc: t.line,
      tocName: this.names[t.line] || t.line,
      // TfL publishes no punctuality for these, so they are drawn in their
      // own line's colour rather than pretending to a delay figure.
      colour: this.colours[t.line] || '#555',
      nodelay: true,
      status: 'ON TIME',
      var: 0,
      ev: t.to ? 'MOVING' : 'AT STATION',
      plat: t.plat,
      origin: null,
      originDep: null,
      from: { n: t.from.name, lat: t.from.lat, lon: t.from.lon },
      to: t.to ? { n: t.to.name, lat: t.to.lat, lon: t.to.lon } : null,
      dep: t.to ? t.dep : null,
      run,
      path: t.to ? this.legPath(t.line, t.from, t.to) : null,
      legId: t.legId,
      last: t.lastSeen,
      term: false,
      trail: t.trail,
      where: t.where,
      dest: t.dest,
      next: t.next,
      loadTyp: this.typical(t),
    };
    t.dirty = false;
    return t._ser;
  }

  snapshot() {
    const out = [];
    for (const t of this.trains.values()) {
      const s = this.payload(t);
      if (s) out.push(s);
    }
    return out;
  }

  detail(key) {
    const t = this.trains.get(key);
    if (!t) return null;
    return {
      feed: this.src,
      id: `${this.tag}:${t.key}`,
      hc: t.vehicle,
      uid: '',
      toc: t.line,
      tocName: this.names[t.line] || t.line,
      colour: this.colours[t.line] || '#555',
      cat: 'passenger',
      nodelay: true,
      status: 'ON TIME',
      var: 0,
      terminated: false,
      origin: null,
      destination: t.dest ? { name: t.dest, sched: null, est: null } : null,
      position: {
        from: t.from ? { n: t.from.name, lat: t.from.lat, lon: t.from.lon } : null,
        to: t.to ? { n: t.to.name, lat: t.to.lat, lon: t.to.lon } : null,
        plat: t.plat, dep: t.dep, run: Math.max(15000, t.eta - t.dep),
      },
      where: t.where,
      next: t.next,
      eta: t.eta,
      lastSeen: t.lastSeen,
      calls: [],
      loadTyp: this.typical(t),
      loadDay: (() => {
        const typ = this.typical(t);
        return typ && this.links ? this.links.day(t.line, typ.from, typ.to) : null;
      })(),
    };
  }

  expire(now = Date.now()) {
    for (const [k, t] of this.trains) {
      if (now - t.lastSeen > STALE_AFTER_MS) this.trains.delete(k);
    }
  }

  summary() {
    const cats = {};
    for (const t of this.trains.values()) if (this.payload(t)) cats.passenger = (cats.passenger || 0) + 1;
    return {
      running: this.trains.size,
      onMap: cats.passenger || 0,
      messages: this.stats.predictions,
      unknownLocations: this.stats.unplaced,
      cats,
    };
  }
}

module.exports = { TubeStore };
