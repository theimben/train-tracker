// The stats page: live league tables worked out from the trains on the map,
// a running record of the day sampled every five minutes, the Underground's
// status through the day, and the routes someone has asked to track.
//
// Everything recorded is kept in data/state/stats.json, so a restart or an
// update does not wipe the day.

const fs = require('fs');
const path = require('path');

const SAMPLE_MS = 5 * 60 * 1000;
const HISTORY_DAYS = 7;
const ROUTE_DAYS = 60;
const MAX_ROUTES = 8;
const ON_TIME_MIN = 5;          // the industry's usual "on time": within 5 minutes
const TFL_STATUS = 'https://api.tfl.gov.uk/Line/Mode/tube,dlr,overground,elizabeth-line,tram/Status';

const londonDate = (ms = Date.now()) => new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit',
}).format(new Date(ms));

// "London Waterloo" and "Waterloo" are the same station for matching.
// Timing-point names carry suffixes like "(Main)" or "(C)" that are the
// same station; "(East)" is not, so only those are dropped.
const norm = s => String(s || '').toLowerCase()
  .replace(/\((?:main|[a-z]|[a-z] ?\d*|platforms?.*?|low level|high level)\)/g, ' ')
  .replace(/\blondon\b/g, ' ').replace(/&/g, 'and')
  .replace(/[^a-z0-9]+/g, ' ').trim();

class Stats {
  constructor({ file, stationsFile, tiplocs, log = console }) {
    this.file = file;
    this.log = log;
    this.tiplocs = tiplocs || new Map();      // tiploc -> { name, lat, lon }
    this.history = [];
    this.routes = [];
    this.tfl = { at: 0, lines: [] };
    this.tflDay = {};                         // line -> [[t, severity], ...] for today
    try { this.stations = JSON.parse(fs.readFileSync(stationsFile, 'utf8')); } catch { this.stations = []; }
    try {
      const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
      this.history = doc.history || [];
      this.routes = doc.routes || [];
      this.tflDay = doc.tflDay || {};
    } catch { /* first run */ }
    for (const r of this.routes) {
      this.resolve(r);
      // Recorded before a fix: an early departure read as a day late.
      for (const x of r.records) {
        for (const k of ['depLate', 'arrLate']) if (x[k] != null && x[k] > 1200) x[k] -= 1440;
      }
    }
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({
        history: this.history,
        routes: this.routes.map(({ from, to, id, records }) => ({ from, to, id, records })),
        tflDay: this.tflDay,
      }));
      fs.renameSync(tmp, this.file);
    } catch (e) { this.log.error(`stats save: ${e.message}`); }
  }

  // ---- what is on the map right now -----------------------------------

  // `trains` is the merged view the browsers are sent.
  live(trains, darwin) {
    const ops = new Map();
    let timed = 0, onTime = 0, sumLate = 0, late15 = 0;
    const types = { passenger: 0, freight: 0, other: 0, tfl: 0 };
    const worst = [];
    for (const t of trains) {
      if (t.src === 'tube') { types.tfl++; continue; }
      types[t.cat] = (types[t.cat] || 0) + 1;
      if (t.cat !== 'passenger' || t.nodelay || !Number.isFinite(t.var) || t.ev === 'NOT STARTED') continue;
      const late = Math.max(0, t.var);
      timed++; sumLate += late;
      if (t.var <= ON_TIME_MIN) onTime++;
      if (t.var >= 15) late15++;
      const k = t.tocName || t.toc || 'Unknown';
      const o = ops.get(k) || { name: k, trains: 0, onTime: 0, sumLate: 0, worst: 0 };
      o.trains++; o.sumLate += late; o.worst = Math.max(o.worst, t.var);
      if (t.var <= ON_TIME_MIN) o.onTime++;
      ops.set(k, o);
      if (t.var >= 5) worst.push(t);
    }
    worst.sort((a, b) => b.var - a.var);
    const loaded = trains.filter(t => Number.isFinite(t.load)).sort((a, b) => b.load - a.load);
    const day = londonDate();
    const cancels = darwin && darwin.cancellations ? darwin.cancellations(day) : [];
    const cTotal = cancels.reduce((n, c) => n + c.trains, 0);
    const cOff = cancels.reduce((n, c) => n + c.cancelled, 0);
    const cPart = cancels.reduce((n, c) => n + c.part, 0);
    return {
      at: Date.now(),
      onMap: trains.length,
      types,
      timed,
      onTimePct: timed ? Math.round((onTime / timed) * 1000) / 10 : null,
      avgLate: timed ? Math.round((sumLate / timed) * 10) / 10 : null,
      late15,
      operators: [...ops.values()]
        .filter(o => o.trains >= 3)
        .map(o => ({
          name: o.name, trains: o.trains,
          onTimePct: Math.round((o.onTime / o.trains) * 1000) / 10,
          avgLate: Math.round((o.sumLate / o.trains) * 10) / 10,
          worst: o.worst,
        }))
        .sort((a, b) => b.onTimePct - a.onTimePct || a.avgLate - b.avgLate),
      worst: worst.slice(0, 12).map(t => ({
        id: t.id, hc: t.hc, toc: t.tocName || t.toc, var: t.var,
        origin: t.origin || null, at: t.to ? `${t.from.n} – ${t.to.n}` : t.from.n,
      })),
      withLoad: loaded.length,
      busiest: loaded.slice(0, 12).map(t => ({
        id: t.id, hc: t.hc, toc: t.tocName || t.toc, load: t.load,
        at: t.to ? `${t.from.n} – ${t.to.n}` : t.from.n,
      })),
      cancellations: {
        day, trains: cTotal, cancelled: cOff, part: cPart,
        operators: cancels.filter(c => c.cancelled + c.part > 0)
          .sort((a, b) => (b.cancelled + b.part) - (a.cancelled + a.part)),
      },
    };
  }

  // Every five minutes: a line of the day's record.
  sample(trains, darwin) {
    const l = this.live(trains, darwin);
    this.history.push({
      t: l.at,
      onMap: l.onMap,
      types: l.types,
      timed: l.timed,
      onTime: l.onTimePct,
      avgLate: l.avgLate,
      late15: l.late15,
      cancelled: l.cancellations.cancelled,
      ops: Object.fromEntries(l.operators.map(o => [o.name, [o.trains, o.onTimePct, o.avgLate]])),
    });
    const cutoff = Date.now() - HISTORY_DAYS * 86400e3;
    while (this.history.length && this.history[0].t < cutoff) this.history.shift();
    this.save();
  }

  // ---- the Underground's status -----------------------------------------

  async pollTfl() {
    try {
      const r = await fetch(TFL_STATUS, { signal: AbortSignal.timeout(20000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const rows = await r.json();
      const now = Date.now();
      const day = londonDate(now);
      if (this.tflDay.day !== day) this.tflDay = { day };
      this.tfl = {
        at: now,
        lines: rows.map(l => {
          // Several statuses at once (part of a line closed, the rest
          // delayed): show the worst. 10, 18 and 19 are all fine.
          const rank = v => ([10, 18, 19].includes(v) ? 100 : v);
          const st = (l.lineStatuses || []).slice()
            .sort((a, b) => rank(a.statusSeverity) - rank(b.statusSeverity));
          const worst = st[0] || { statusSeverity: 10, statusSeverityDescription: 'Good Service' };
          const sev = worst.statusSeverity;
          if (!this.tflDay[l.id]) this.tflDay[l.id] = [];
          const days = this.tflDay[l.id];
          const last = days[days.length - 1];
          // Only changes are kept: [time, severity, description].
          if (!last || last[1] !== sev) days.push([now, sev, worst.statusSeverityDescription]);
          return {
            id: l.id, name: l.name, mode: l.modeName, severity: sev,
            status: worst.statusSeverityDescription,
            reason: (worst.reason || '').replace(/\s+/g, ' ').trim(),
          };
        }),
      };
    } catch (e) {
      this.log.error(`TfL status: ${e.message}`);
    }
  }

  // ---- routes someone has asked to track --------------------------------

  // A station name to the timing points that are that station, matched by
  // name. Junctions and sidings that slip in are harmless: only public calls
  // are counted.
  stationTiplocs(name) {
    const st = this.stations.find(s => norm(s[0]) === norm(name));
    if (!st) return null;
    const [, lat, lon] = st;
    const want = norm(st[0]);
    if (!this.byName) {
      this.byName = new Map();
      for (const [tpl, l] of this.tiplocs) {
        const k = norm(l.name);
        if (!this.byName.has(k)) this.byName.set(k, []);
        this.byName.get(k).push({ tpl, ...l });
      }
    }
    const kx = Math.cos(lat * Math.PI / 180);
    const dist = l => (Number.isFinite(l.lat)
      ? Math.hypot((l.lat - lat) * 111000, (l.lon - lon) * 111000 * kx) : Infinity);
    // Same name: the ones near the station, or - since some recorded
    // positions are well out - every one, if the name is not shared with
    // another station.
    const same = this.byName.get(want) || [];
    let pick = same.filter(l => dist(l) < 5000);
    if (!pick.length && this.stations.filter(s => norm(s[0]) === want).length === 1) pick = same;
    // Otherwise a timing point close by that starts with the same word
    // ("Aberdare Platform 1" for Aberdare).
    if (!pick.length) {
      const first = want.split(' ')[0];
      for (const [k, list] of this.byName) {
        if (k.split(' ')[0] !== first) continue;
        for (const l of list) if (dist(l) < 1500) pick.push(l);
      }
    }
    return { name: st[0], tpls: new Set(pick.map(x => x.tpl)) };
  }

  resolve(r) {
    const a = this.stationTiplocs(r.from), b = this.stationTiplocs(r.to);
    r.fromTpls = a ? a.tpls : new Set();
    r.toTpls = b ? b.tpls : new Set();
    r.records = r.records || [];
    return !!(a && b && a.tpls.size && b.tpls.size);
  }

  addRoute(from, to) {
    if (this.routes.length >= MAX_ROUTES) return { error: `Up to ${MAX_ROUTES} routes can be tracked.` };
    const a = this.stations.find(s => norm(s[0]) === norm(from));
    const b = this.stations.find(s => norm(s[0]) === norm(to));
    if (!a || !b) return { error: 'Pick both stations from the list.' };
    if (a === b) return { error: 'Pick two different stations.' };
    const id = `${a[3] || norm(a[0])}-${b[3] || norm(b[0])}`.toLowerCase();
    if (this.routes.some(r => r.id === id)) return { error: 'That route is already tracked.' };
    const r = { id, from: a[0], to: b[0], records: [] };
    if (!this.resolve(r)) return { error: 'Could not find those stations in the timetable data.' };
    this.routes.push(r);
    this.save();
    return { ok: true, id };
  }

  removeRoute(id) {
    const n = this.routes.length;
    this.routes = this.routes.filter(r => r.id !== id);
    if (this.routes.length !== n) this.save();
    return { ok: this.routes.length !== n };
  }

  // Once a minute: record every tracked journey that has finished - arrived
  // (with its delay) or been cancelled once its time has passed - and keep
  // the ones still to come for the "today" list.
  trackRoutes(darwin, now = Date.now()) {
    if (!darwin || !darwin.journeys) return;
    let changed = false;
    for (const r of this.routes) {
      if (!r.fromTpls.size || !r.toTpls.size) continue;
      const done = new Set(r.records.map(x => x.rid));
      r.upcoming = [];
      for (const j of darwin.journeys(r.fromTpls, r.toTpls)) {
        if (done.has(j.rid)) continue;
        const finished = j.arrAct != null || (j.cancelled && j.arrSched && j.arrSched < now);
        if (finished) {
          r.records.push({
            rid: j.rid, hc: j.hc, toc: j.toc,
            dep: j.depSched, arr: j.arrSched,
            depLate: j.depAct && j.depSched ? Math.round((j.depAct - j.depSched) / 60000) : null,
            arrLate: j.arrAct && j.arrSched ? Math.round((j.arrAct - j.arrSched) / 60000) : null,
            cancelled: j.cancelled,
          });
          changed = true;
        } else if (j.depSched && j.depSched > now - 3 * 3600e3 && j.depSched < now + 3 * 3600e3) {
          r.upcoming.push({
            rid: j.rid, hc: j.hc, toc: j.toc, dep: j.depSched, arr: j.arrSched,
            depAct: j.depAct, arrEst: j.arrEst, cancelled: j.cancelled,
          });
        }
      }
      r.upcoming.sort((a, b) => a.dep - b.dep);
      const cutoff = now - ROUTE_DAYS * 86400e3;
      const before = r.records.length;
      r.records = r.records.filter(x => (x.arr || x.dep || now) >= cutoff);
      if (r.records.length !== before) changed = true;
    }
    if (changed) this.save();
  }

  // ---- for the page ---------------------------------------------------------

  api(trains, darwin) {
    return {
      now: this.live(trains, darwin),
      history: this.history.filter(h => h.t >= Date.now() - 36 * 3600e3),
      tfl: { at: this.tfl.at, lines: this.tfl.lines, day: this.tflDay },
      routes: this.routes.map(r => ({
        id: r.id, from: r.from, to: r.to,
        records: r.records, upcoming: r.upcoming || [],
      })),
      onTimeMinutes: ON_TIME_MIN,
    };
  }

  stationNames() {
    return this.stations.map(s => s[0]).sort((a, b) => a.localeCompare(b));
  }
}

Stats.SAMPLE_MS = SAMPLE_MS;
module.exports = { Stats, londonDate };
