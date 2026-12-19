'use strict';

// Daily journeys, by line. Every few minutes each passenger train on the
// map is attributed to the lines it is running along - the same way the
// map's line list does it - and counted once per journey per day:
//
//   National Rail trains: each line within a kilometre of the train (a train
//     on shared tracks counts for each line it uses), once per service.
//   Overground and Elizabeth line trains (from the National Rail feeds):
//     the nearest of their own lines only.
//   TfL's own trains: their line. TfL identifies trains, not trips, so a
//     new journey starts each time a train sets off for a new destination.
//
// Alongside the counts, an estimate of passenger journeys where a yearly
// total exists: TfL's NUMBAT boardings for its lines, and the published
// yearly totals for the network as a whole, spread over the days of the
// week. Those are estimates from yearly figures, not counts.

const fs = require('fs');
const path = require('path');

const NEAR_KM = 1.0;
const CELL = 0.02;           // grid cells in degrees, about 2 km
const KEEP_DAYS = 90;
const LO = new Set(['LO', '30']), XR = new Set(['XR', '33']);
// Busier on weekdays than at weekends: the same weighting as the stats page.
const DOW = [0.62, 1.08, 1.08, 1.08, 1.08, 1.08, 0.85].map((v, _, a) => v * 7 / a.reduce((x, y) => x + y, 0));

const londonParts = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
});
const when = ms => {
  const p = Object.fromEntries(londonParts.formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, hour: +p.hour % 24 };
};
const dowOf = day => new Date(`${day}T12:00:00Z`).getUTCDay();

class DailyJourneys {
  constructor({ file, getLineDefs, stats, log = console }) {
    this.file = file;
    this.getLineDefs = getLineDefs;
    this.stats = stats;
    this.log = log;
    this.days = {};          // day -> { all, lines: { id: n }, pax? }
    this.today = null;       // { day, keys: { line: Set }, hours: { line: [24] }, trips: { trainId: [dest, k] } }
    this.grid = null;
    this.names = null;
    this.load();
  }

  load() {
    try {
      const d = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.days = d.days || {};
      if (d.today) {
        this.today = { day: d.today.day, hours: d.today.hours || {}, trips: d.today.trips || {}, keys: {} };
        for (const [k, arr] of Object.entries(d.today.keys || {})) this.today.keys[k] = new Set(arr);
      }
    } catch { /* first run */ }
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const t = this.today;
      const doc = { days: this.days, today: t && { day: t.day, hours: t.hours, trips: t.trips,
        keys: Object.fromEntries(Object.entries(t.keys).map(([k, s]) => [k, [...s]])) } };
      fs.writeFileSync(`${this.file}.tmp`, JSON.stringify(doc));
      fs.renameSync(`${this.file}.tmp`, this.file);
    } catch (e) { this.log.error(`[journeys] save: ${e.message}`); }
  }

  // Each line's track as points about a kilometre apart, in a grid.
  index() {
    if (this.grid) return this.grid;
    const defs = this.getLineDefs();
    if (!defs || !defs.length) return null;
    const grid = new Map();
    this.names = new Map();
    for (const d of defs) {
      this.names.set(d.id, { name: d.name, group: d.group, network: d.network });
      const tfl = d.network === 'Transport for London';
      // TfL lines match their own trains by name; only the Overground and
      // Elizabeth line need positions, for National Rail feed trains.
      const kind = !tfl ? 'nr' : d.group === 'London Overground' ? 'lo' : d.id === 'tfl-elizabeth' ? 'xr' : null;
      if (!kind) continue;
      const paths = d.paths || (d.path ? [d.path] : []);
      for (const pth of paths) {
        for (let i = 0; i < pth.length; i++) {
          const add = p => {
            const k = `${Math.round(p[0] / CELL)}:${Math.round(p[1] / CELL)}`;
            let a = grid.get(k);
            if (!a) grid.set(k, a = []);
            a.push([p[0], p[1], d.id, kind]);
          };
          add(pth[i]);
          if (i + 1 >= pth.length) continue;
          const [la1, lo1] = pth[i], [la2, lo2] = pth[i + 1];
          const km = Math.hypot((la2 - la1) * 111.32, (lo2 - lo1) * 111.32 * Math.cos(la1 * Math.PI / 180));
          for (let k = 1, n = Math.floor(km); k <= n; k++) {
            const f = k / (n + 1);
            add([la1 + (la2 - la1) * f, lo1 + (lo2 - lo1) * f]);
          }
        }
      }
    }
    this.grid = grid;
    return grid;
  }

  // Lines a National Rail train is near: { id: distance km }.
  near(lat, lon, kinds) {
    const grid = this.index();
    const out = new Map();
    if (!grid || !Number.isFinite(lat)) return out;
    const ca = Math.round(lat / CELL), cb = Math.round(lon / CELL);
    const kx = 111.32 * Math.cos(lat * Math.PI / 180);
    for (let a = ca - 1; a <= ca + 1; a++) {
      for (let b = cb - 1; b <= cb + 1; b++) {
        for (const [pl, po, id, kind] of grid.get(`${a}:${b}`) || []) {
          if (!kinds.has(kind)) continue;
          const d = Math.hypot((pl - lat) * 111.32, (po - lon) * kx);
          if (d <= NEAR_KM && (!out.has(id) || d < out.get(id))) out.set(id, d);
        }
      }
    }
    return out;
  }

  linesFor(t) {
    if (t.src === 'tube') return t.toc ? [`tfl-${t.toc}`] : [];
    const pos = t.from && Number.isFinite(t.from.lat) ? [t.from.lat, t.from.lon] : Array.isArray(t.pos) ? t.pos : null;
    if (!pos) return [];
    if (LO.has(t.toc) || XR.has(t.toc)) {
      const m = this.near(pos[0], pos[1], new Set([LO.has(t.toc) ? 'lo' : 'xr']));
      if (!m.size) return [];
      return [[...m].sort((a, b) => a[1] - b[1])[0][0]];
    }
    return [...this.near(pos[0], pos[1], new Set(['nr'])).keys()];
  }

  // Every few minutes, with the trains the map is showing.
  sample(trains, now = Date.now()) {
    if (!this.index()) return;
    const { day, hour } = when(now);
    if (!this.today || this.today.day !== day) this.closeDay(day);
    const T = this.today;
    const count = (line, key) => {
      const s = T.keys[line] || (T.keys[line] = new Set());
      if (s.has(key)) return;
      s.add(key);
      const h = T.hours[line] || (T.hours[line] = new Array(24).fill(0));
      h[hour]++;
    };
    for (const t of trains) {
      if (t.src !== 'tube' && t.cat !== 'passenger') continue;
      let key = t.id;
      if (t.src !== 'tube' && t.hc) {
        // The same train often comes from both National Rail feeds under
        // different ids: one journey per operator and headcode, and a new
        // one if that headcode turns up again more than two hours later.
        const k = `${t.tocName || t.toc}|${t.hc}`;
        const tr = T.trips[k];
        if (!tr || now - tr[1] > 2 * 3600e3) T.trips[k] = [(tr ? tr[0] + 1 : 0), now];
        else tr[1] = now;
        key = `${k}#${T.trips[k][0]}`;
      } else if (t.src === 'tube') {
        // A new trip each time the train sets off for somewhere new.
        const dest = String(t.dest || '');
        const tr = T.trips[t.id];
        if (!tr) T.trips[t.id] = [dest, 0];
        else if (dest && tr[0] !== dest) { tr[0] = dest; tr[1]++; }
        key = `${t.id}#${T.trips[t.id][1]}`;
      }
      count('all', key);
      for (const l of this.linesFor(t)) count(l, key);
    }
    this.save();
  }

  closeDay(newDay) {
    const T = this.today;
    if (T && T.day) {
      this.days[T.day] = {
        all: T.keys.all ? T.keys.all.size : 0,
        lines: Object.fromEntries(Object.entries(T.keys).filter(([k]) => k !== 'all').map(([k, s]) => [k, s.size])),
        hours: T.hours.all || null,
      };
      for (const k of Object.keys(this.days).sort().slice(0, -KEEP_DAYS)) delete this.days[k];
    }
    this.today = { day: newDay, keys: {}, hours: {}, trips: {} };
  }

  // Estimated passenger journeys on a day: TfL's yearly boardings for its
  // lines; for the whole network, National Rail plus the Underground and DLR
  // (National Rail's figure already counts the Overground and Elizabeth line).
  pax(line, day) {
    const f = DOW[dowOf(day)];
    if (line === 'all') {
      const modes = this.stats && this.stats.passengers ? this.stats.passengers(null).modes : [];
      const n = modes.filter(m => ['rail', 'underground', 'dlr'].includes(m.key)).reduce((a, m) => a + m.n, 0);
      return n ? Math.round((n / 365) * f) : null;
    }
    const key = line.replace(/^tfl-/, '');
    try {
      const nb = this.numbat || (this.numbat = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'numbat-boarders.json'), 'utf8')));
      const ln = nb.lines[key];
      if (!ln) return null;
      const last = ln.values[ln.values.length - 1];
      return last ? Math.round((last / 365) * f) : null;
    } catch { return null; }
  }

  // For the stats page: one line (or 'all') over the days recorded.
  view(line = 'all', now = Date.now()) {
    this.index();
    const id = line === 'all' || (this.names && this.names.has(line)) ? line : 'all';
    const T = this.today;
    const { day: today, hour } = when(now);
    const days = Object.keys(this.days).sort().map(d => ({
      day: d,
      trains: id === 'all' ? this.days[d].all : (this.days[d].lines[id] || 0),
      pax: this.pax(id, d),
    }));
    const live = T && T.day === today;
    const todayTrains = live && T.keys[id] ? T.keys[id].size : 0;
    // Today, so far, as the last day.
    if (!days.length || days[days.length - 1].day !== today) days.push({ day: today, trains: todayTrains, pax: this.pax(id, today), partial: true });
    const shared = id === 'tfl-circle' || id === 'tfl-hammersmith-city';
    const lines = this.names ? [...this.names].map(([lid, v]) => ({ id: lid, name: v.name, group: v.group }))
      .sort((a, b) => a.group.localeCompare(b.group) || a.name.localeCompare(b.name)) : [];
    return {
      line: id, name: id === 'all' ? 'All lines' : (this.names.get(id) || {}).name || id,
      today: { day: today, trains: todayTrains, hours: live && T.hours[id] ? T.hours[id] : new Array(24).fill(0), hour, pax: this.pax(id, today) },
      days, since: days.length ? days[0].day : today, shared,
      lines,
    };
  }
}

module.exports = { DailyJourneys };
