'use strict';

// The long record behind the stats page: one entry per day, kept for three
// years, so today can be set against a usual day and one month against the
// last. Fed by the same five-minute samples as the rest of the stats.
//
// For each day:
//   h      national figures for each hour of the day
//   rail   Network Rail's official figures at the end of the day
//   ops    each train operator
//   lines  each London line: minutes at each level of service, trains, how full
//   causes the reasons operators gave for late and cancelled trains
//
// Sums are stored rather than averages, so days can be added together into
// weeks and months without going wrong. Averages for a day use 05:00 to
// midnight only: overnight there are a handful of trains, some of them left
// over from the evening, and they would swamp the figures.

const fs = require('fs');
const path = require('path');

const KEEP_DAYS = 1100;
const KEEP_MONTHS = 36;
const FIRST_HOUR = 5;
const FULL_DAY = 228;                 // samples from 05:00 to midnight
const SAMPLE_MIN = 5;

const parts = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
});
const when = ms => {
  const p = Object.fromEntries(parts.formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, hour: +p.hour % 24 };
};
const shift = (day, n) => new Date(Date.parse(`${day}T12:00:00Z`) + n * 86400e3).toISOString().slice(0, 10);
const dow = day => (new Date(`${day}T12:00:00Z`).getUTCDay() + 6) % 7;      // Monday 0
// Bank holidays in England run like a weekend.
const HOLIDAYS = new Set(['2026-12-25', '2026-12-28', '2027-01-01', '2027-03-26', '2027-03-29', '2027-05-03', '2027-05-31',
  '2027-08-30', '2027-12-27', '2027-12-28', '2028-01-03', '2028-04-14', '2028-04-17', '2028-05-01', '2028-05-29', '2028-08-28',
  '2028-12-25', '2028-12-26']);
const weekend = day => dow(day) >= 5 || HOLIDAYS.has(day);
const r1 = v => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10) / 10);

// The feeds name operators differently, and one of them can't tell the
// Govia Thameslink brands apart: one name each here. Freight, charter and
// unnamed operators are left out.
const GTR = 'Govia Thameslink Railway';
const NAMES = {
  'Thameslink': GTR, 'Southern': GTR, 'Great Northern': GTR, 'Gatwick Express': GTR, 'GX': GTR,
  'Govia Thameslink (Thameslink / GN / Southern)': GTR, 'Greater Thameslink Railway': GTR,
  'Northern Trains': 'Northern', 'London North Eastern Railway': 'LNER', 'TransPennine Trains': 'TransPennine Express',
  'Chiltern': 'Chiltern Railways', 'Caledonian Sleeper Limited': 'Caledonian Sleeper',
  'Lumo East Coast': 'Lumo', 'Lumo West Coast': 'Lumo', 'Island Line': 'South Western Railway',
};
const OPERATORS = new Set([GTR, 'Avanti West Coast', 'c2c', 'Caledonian Sleeper', 'Chiltern Railways', 'CrossCountry',
  'East Midlands Railway', 'Elizabeth line', 'Eurostar', 'Grand Central', 'Grand Union Trains', 'Great Western Railway',
  'Greater Anglia', 'Heathrow Express', 'Hull Trains', 'LNER', 'London Overground', 'Lumo', 'Merseyrail', 'Northern',
  'ScotRail', 'South Western Railway', 'Southeastern', 'TransPennine Express', 'Transport for Wales', 'West Midlands Trains']);
const operator = name => { const n = NAMES[name] || name; return OPERATORS.has(n) ? n : null; };

// TfL's severity numbers as levels. 20 is "Service Closed", the ordinary
// overnight shutdown: not running, but not disruption either.
const level = sev => ([10, 18, 19].includes(sev) ? 0 : [6, 5, 11, 3].includes(sev) ? 2 : [1, 2, 4, 16].includes(sev) ? 3 : sev === 20 ? -1 : 1);

// Darwin's 400-odd reasons, grouped. The first match wins.
const CAUSES = [
  ['Weather', /weather|\brain\b|\bsnow\b|\bice\b|\bwinds?\b|\bfog\b|river flood|flood(?!.*main)|lightning|storm|leaves|\bheat\b|high track temp|landslip|\btree\b|poor rail/],
  ['Signalling and points', /signalling|signaller|signalbox|points failure|line-?side equipment|radio system|track circuit|communication systems|fault with barriers/],
  ['Staffing and strikes', /crew|driver|guard|conductor|train manager|on train staff|station staff|industrial action/],
  ['Power supply', /electric|overhead|power cut|third rail/],
  ['Obstructions and accidents', /collid|collision|vehicle|bicycle|trolley|obstruct|animals|cattle|sheep|horses|accident(?! damage)|derail|bridge being|level crossing|water main|bomb/],
  ['Emergencies and safety', /person|trespass|police|emergency|security|disturbance|vandal|taken ill|\bfire\b|\bgas\b|chemical|ambulance|theft/],
  ['Crowding and events', /overcrowding|concert|airport/],
  ['Train faults', /fault .*train|broken down|breaking down|needing repairs|windscreen|shortage of trains|depot|uncoupled|safety inspection on|braking system|fewer coaches/],
  ['Track and engineering work', /broken rail|track|speed restriction|engineering|bridge|embankment|tunnel|buckl|repairs to the railway/],
  ['Knock-on delays', /in front of|late running|congestion|late arriv|awaiting|waiting|connecting|not stopping|timetable|cleaned specially|operational incident|delayed/],
];
const strip = t => String(t || '').replace(/^This .*?(delayed|cancelled) (by|because of|due to) /i, '');
const causeOf = text => {
  const t = strip(text).toLowerCase();
  if (!t) return null;
  if (/under investigation/.test(t)) return 'Not yet known';
  for (const [name, re] of CAUSES) if (re.test(t)) return name;
  return 'Other';
};

// Until this day some trains were counted twice (once from each feed), so
// how many were running before it can't be compared.
const COUNTS_FROM = '2026-12-19';

const zero = n => new Array(n).fill(0);
// Positions in the stored arrays.
const H = { n: 0, timed: 1, on: 2, late: 3, late15: 4, trains: 5, ppm: 6, tot: 7, cvl: 8 };
const O = { n: 0, timed: 1, on: 2, late: 3, ppm: 4, tot: 5, cvl: 6 };
const L = { good: 0, minor: 1, severe: 2, closed: 3, n: 4, trains: 5, peak: 6, busyN: 7, busy: 8 };

class Trends {
  constructor({ file, stats, reasons = null, log = console }) {
    this.file = file;
    this.recentFile = file.replace(/\.json$/, '-recent.json');
    this.stats = stats;
    this.reasons = reasons;
    this.log = log;
    this.days = {};
    this.months = {};        // "2026-12" -> operator -> [weekday hours, weekend hours]
    this.ppm = null;         // { day, tot }: which day the official figures belong to
    this.seen = { day: null, trains: {} };   // today's trains with a reason, and which
    this.cache = new Map();
    this.load();
  }

  load() {
    let had = false;
    for (const f of [this.file, this.recentFile]) {
      try {
        const d = JSON.parse(fs.readFileSync(f, 'utf8'));
        Object.assign(this.days, d.days || {});
        if (d.months) Object.assign(this.months, d.months);
        if (d.ppm) this.ppm = d.ppm;
        if (d.seen) this.seen = d.seen;
        if (d.last) this.last = d.last;
        had = true;
      } catch { /* none yet */ }
    }
    if (!had) this.backfill();
  }

  write(file, doc) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(doc));
    fs.renameSync(`${file}.tmp`, file);
  }
  // The last days and this month change every five minutes and are small;
  // the full record is only written when a day ends.
  save(all = false) {
    try {
      const keys = Object.keys(this.days).sort();
      if (all) this.write(this.file, { days: this.days, months: this.months });
      const m = Object.keys(this.months).sort().slice(-1);
      this.write(this.recentFile, { days: Object.fromEntries(keys.slice(-2).map(k => [k, this.days[k]])),
        months: Object.fromEntries(m.map(k => [k, this.months[k]])), ppm: this.ppm, seen: this.seen, last: this.last });
    } catch (e) { this.log.error(`[trends] save: ${e.message}`); }
  }

  rec(day) {
    return this.days[day] || (this.days[day] = { h: {}, rail: null, ops: {}, lines: {}, causes: {} });
  }

  // ---- taking a sample -----------------------------------------------------

  // `p` is a point of the stats history (see Stats.sample).
  addPoint(p) {
    const { day, hour } = when(p.t);
    const d = this.rec(day);
    const h = d.h[hour] || (d.h[hour] = zero(9));
    h[H.n]++;
    h[H.trains] += p.onMap || 0;
    if (p.timed && p.onTime != null) {
      h[H.timed] += p.timed;
      h[H.on] += Math.round((p.onTime / 100) * p.timed);
      h[H.late] += Math.round((p.avgLate || 0) * p.timed);
      h[H.late15] += p.late15 || 0;
    }
    const month = this.months[day.slice(0, 7)] || (this.months[day.slice(0, 7)] = {});
    const wk = weekend(day) ? 1 : 0;
    const sums = new Map();
    for (const [name, [n, on, late]] of Object.entries(p.ops || {})) {
      const k = operator(name);
      if (!k || !n || on == null) continue;
      const s = sums.get(k) || [0, 0, 0];
      s[0] += n; s[1] += Math.round((on / 100) * n); s[2] += Math.round((late || 0) * n);
      sums.set(k, s);
    }
    for (const [k, s] of sums) {
      const mo = month[k] || (month[k] = [{}, {}]);
      const mh = mo[wk][hour] || (mo[wk][hour] = zero(3));
      mh[0] += s[0]; mh[1] += s[1]; mh[2] += s[2];
      if (hour < FIRST_HOUR) continue;
      const o = d.ops[k] || (d.ops[k] = zero(4));
      o[O.n]++; o[O.timed] += s[0]; o[O.on] += s[1]; o[O.late] += s[2];
    }
    return { d, h, day, hour };
  }

  // Network Rail's running totals. Their day ends in the small hours, not at
  // midnight: it has turned over when the count of trains drops back.
  addOfficial(rt, now) {
    const nat = rt && rt.national;
    if (!nat || nat.ppm == null || !nat.total || now - rt.at > 15 * 60e3) return;
    const { day, hour } = when(now);
    if (!this.ppm) this.ppm = { day: hour < 3 ? shift(day, -1) : day, tot: 0 };
    else if (nat.total < this.ppm.tot * 0.5) this.ppm = { day, tot: 0 };
    else if (this.ppm.day < shift(day, -1)) this.ppm = { day, tot: 0 };     // away for a while
    this.ppm.tot = nat.total;
    const d = this.rec(this.ppm.day);
    d.rail = [nat.ppm, nat.total, nat.late, nat.cancelVeryLate || 0];
    if (this.ppm.day === day && d.h[hour]) {
      d.h[hour][H.ppm] = nat.ppm; d.h[hour][H.tot] = nat.total; d.h[hour][H.cvl] = nat.cancelVeryLate || 0;
    }
    const by = new Map();
    for (const o of rt.operators || []) {
      const k = operator(o.name);
      if (!k || !o.total) continue;
      const s = by.get(k) || [0, 0, 0];
      s[0] += o.total; s[1] += o.onTime || 0; s[2] += o.cancelVeryLate || 0;
      by.set(k, s);
    }
    for (const [k, [tot, on, cvl]] of by) {
      const o = d.ops[k] || (d.ops[k] = zero(4));
      o[O.ppm] = Math.round((100 * on) / tot); o[O.tot] = tot; o[O.cvl] = cvl;
    }
  }

  addLines(now, tflLines, live, counts) {
    const { day } = when(now);
    const d = this.rec(day);
    // Time since the last look, so a restart doesn't lose or double minutes.
    const gap = this.last && now > this.last ? Math.min(15, (now - this.last) / 60000) : SAMPLE_MIN;
    this.last = now;
    for (const l of tflLines || []) {
      const x = d.lines[l.id] || (d.lines[l.id] = zero(9));
      const lv = level(l.severity);
      if (lv >= 0) x[lv] = Math.round((x[lv] + gap) * 10) / 10;
      const n = (live && live[l.id] && live[l.id].trains) || (counts && counts[l.id]);
      if (n) { x[L.n]++; x[L.trains] += n; x[L.peak] = Math.max(x[L.peak], n); }
      const v = live && live[l.id];
      if (v && v.avgPct != null) { x[L.busyN]++; x[L.busy] += v.avgPct; }
    }
  }

  // Each train with a reason for being late or cancelled, counted once a day.
  addCauses(now, trains) {
    const { day } = when(now);
    if (this.seen.day !== day) this.seen = { day, trains: {} };
    if (!trains || !this.reasons) return;
    for (const [rid, t] of trains) {
      if (t.ssd !== day || t.category !== 'passenger') continue;
      const text = t.cancelReason ? (this.reasons.cancel || {})[t.cancelReason] : t.lateReason ? (this.reasons.late || {})[t.lateReason] : null;
      const c = causeOf(text);
      if (c) this.seen.trains[rid] = c;
    }
    const n = {};
    for (const c of Object.values(this.seen.trains)) n[c] = (n[c] || 0) + 1;
    this.rec(day).causes = n;
  }

  sample({ point, rtppm, tfl, londonLive, darwinTrains, now = Date.now() }) {
    const before = Object.keys(this.days).length;
    if (point) this.addPoint(point);
    this.addOfficial(rtppm, now);
    this.addLines(now, tfl, londonLive, point && point.lines);
    this.addCauses(now, darwinTrains);
    const keys = Object.keys(this.days).sort();
    for (const k of keys.slice(0, -KEEP_DAYS)) delete this.days[k];
    for (const k of Object.keys(this.months).sort().slice(0, -KEEP_MONTHS)) delete this.months[k];
    this.cache.clear();
    this.save(keys.length !== before || !fs.existsSync(this.file));
  }

  // ---- the days recorded before this existed --------------------------------

  backfill() {
    const s = this.stats;
    if (!s) return;
    for (const p of s.history || []) {
      const { h, day, hour } = this.addPoint(p);
      if (p.ppm == null) continue;
      // Only the percentage was kept then, not the counts.
      if (hour >= FIRST_HOUR) h[H.ppm] = p.ppm;
      const d = hour < 2 ? shift(day, -1) : hour >= FIRST_HOUR ? day : null;
      if (d && (this.days[d] || hour >= FIRST_HOUR)) this.rec(d).rail = [p.ppm, 0, 0, 0];
    }
    // London's disruption minutes used to include the overnight shutdown.
    // Lines with no night service show how long that was each day (their
    // smallest figure), and it is taken off the rest. At weekends some lines
    // run all night and some don't, so those can't be put right: left out.
    const NEVER_NIGHT = ['dlr', 'tram', 'liberty', 'bakerloo', 'weaver'];
    const NIGHT = new Set(['victoria', 'central', 'jubilee', 'northern', 'piccadilly', 'windrush']);
    const today = when(Date.now()).day;
    for (const [day, bad] of Object.entries(s.tflDays || {})) {
      if (day >= today) continue;
      const shut = Math.min(...NEVER_NIGHT.map(k => bad[k]).filter(Number.isFinite));
      if (!Number.isFinite(shut) || shut > 300) continue;
      const wk = dow(day) >= 5;
      const d = this.rec(day);
      for (const [k, m] of Object.entries(bad)) {
        if (wk && (NIGHT.has(k) || k === 'waterloo-city')) continue;
        const off = k === 'waterloo-city' ? Math.max(shut, 330) : shut;
        const x = d.lines[k] || (d.lines[k] = zero(9));
        const b = Math.max(0, m - off);
        x[L.minor] = b < 10 ? 0 : b;
        x[L.good] = 1440 - off - x[L.minor];
        x[9] = 1;                                   // worked out, and no split by severity
      }
    }
    for (const [day, old] of Object.entries(s.days || {})) {
      for (const [k, v] of Object.entries(old.lines || {})) {
        const x = this.rec(day).lines[k] || (this.rec(day).lines[k] = zero(9));
        if (v.trains) { x[L.n] = v.n; x[L.trains] = v.trains; x[L.peak] = v.peak; }
      }
    }
    // Today so far, from the changes of status already noted.
    const rec = s.tflDay || {};
    if (rec.day === today) {
      const now = Date.now();
      for (const [k, segs] of Object.entries(rec)) {
        if (!Array.isArray(segs)) continue;
        const x = this.rec(today).lines[k] || (this.rec(today).lines[k] = zero(9));
        segs.forEach((g, i) => {
          const lv = level(g[1]);
          if (lv >= 0) x[lv] += Math.round((((segs[i + 1] || [now])[0]) - g[0]) / 60000);
        });
      }
      this.last = now;
    }
    this.log.info && this.log.info(`[trends] started from ${Object.keys(this.days).length} days already recorded`);
  }

  // ---- reading it back ------------------------------------------------------

  // National figures over some days: added up, then averaged.
  national(days, hours = null) {
    const t = { n: 0, timed: 0, on: 0, late: 0, late15: 0, trains: 0, trainsN: 0, ppm: 0, ppmN: 0, tot: 0, cvl: 0 };
    for (const k of days) {
      const d = this.days[k];
      if (!d) continue;
      for (const [hh, x] of Object.entries(d.h)) {
        if (+hh < FIRST_HOUR || (hours && !hours.has(+hh))) continue;
        t.n += x[H.n]; t.timed += x[H.timed]; t.on += x[H.on]; t.late += x[H.late]; t.late15 += x[H.late15];
        if (k >= COUNTS_FROM) { t.trains += x[H.trains]; t.trainsN += x[H.n]; }
      }
      if (d.rail) { t.ppm += d.rail[0]; t.ppmN++; t.tot += d.rail[1]; t.cvl += d.rail[1] ? d.rail[3] : 0; }
    }
    return {
      on: t.timed ? r1((100 * t.on) / t.timed) : null,
      late: t.timed ? Math.round((100 * t.late) / t.timed) / 100 : null,
      late15: t.timed ? r1((100 * t.late15) / t.timed) : null,
      trains: t.trainsN ? Math.round(t.trains / t.trainsN) : null,
      ppm: t.ppmN ? r1(t.ppm / t.ppmN) : null,
      cvl: t.tot ? r1((100 * t.cvl) / t.tot) : null,
      n: t.n,
    };
  }

  op(days, name) {
    const t = { timed: 0, on: 0, late: 0, ppmT: 0, tot: 0, cvl: 0, n: 0 };
    for (const k of days) {
      const o = this.days[k] && this.days[k].ops[name];
      if (!o) continue;
      t.n += o[O.n]; t.timed += o[O.timed]; t.on += o[O.on]; t.late += o[O.late];
      if (o[O.tot]) { t.ppmT += o[O.ppm] * o[O.tot]; t.tot += o[O.tot]; t.cvl += o[O.cvl]; }
    }
    return {
      on: t.timed ? r1((100 * t.on) / t.timed) : null,
      late: t.timed ? Math.round((100 * t.late) / t.timed) / 100 : null,
      ppm: t.tot ? r1(t.ppmT / t.tot) : null,
      cvl: t.tot ? r1((100 * t.cvl) / t.tot) : null,
      trains: t.n ? Math.round(t.timed / t.n) : null,
    };
  }

  ln(days, id) {
    const t = zero(9);
    let est = false, nDays = 0;
    for (const k of days) {
      const x = this.days[k] && this.days[k].lines[id];
      if (!x) continue;
      const run = x[0] + x[1] + x[2] + x[3];
      if (run) nDays++;
      for (let i = 0; i < 9; i++) t[i] = i === L.peak ? Math.max(t[i], x[i]) : t[i] + x[i];
      if (x[9]) est = true;
    }
    const run = t[0] + t[1] + t[2] + t[3];
    return {
      good: run ? r1((100 * t[0]) / run) : null,
      bad: nDays ? Math.round((run - t[0]) / nDays) : null,          // minutes a day
      minor: Math.round(t[1]), severe: Math.round(t[2]), closed: Math.round(t[3]),
      trains: t[L.trains] ? Math.round(t[L.trains] / t[L.n]) : null, peak: t[L.peak] || null,
      busy: t[L.busyN] ? Math.round(t[L.busy] / t[L.busyN]) : null, est, nDays,
    };
  }

  range(n, end) { return Array.from({ length: n }, (_, i) => shift(end, i - n + 1)); }

  // Days, or weeks when there are too many days to draw.
  buckets(days) {
    if (days.length <= 100) return days.map(d => ({ d, days: [d] }));
    const out = [];
    for (const d of days) {
      const mon = shift(d, -dow(d));
      if (!out.length || out[out.length - 1].d !== mon) out.push({ d: mon, week: true, days: [] });
      out[out.length - 1].days.push(d);
    }
    return out;
  }
  // Whether a day was recorded for long enough to stand as a whole day.
  full(day) {
    const d = this.days[day];
    if (!d) return false;
    let n = 0;
    for (const [h, x] of Object.entries(d.h)) if (+h >= FIRST_HOUR) n += x[H.n];
    return n >= FULL_DAY * 0.8;
  }

  // What each hour is usually like: past days of the same kind (weekday or
  // weekend), up to the last eight weeks. Falls back to every day until
  // there are three of the same kind.
  usual(day, get) {
    const past = Object.keys(this.days).filter(k => k < day && k >= shift(day, -56));
    let days = past.filter(k => weekend(k) === weekend(day) && get(k));
    let kind = weekend(day) ? 'weekend day' : 'weekday';
    if (days.length < 3) { days = past.filter(k => get(k)); kind = 'day'; }
    return { days, kind };
  }

  today(now = Date.now()) {
    const { day, hour } = when(now);
    const { days, kind } = this.usual(day, k => Object.keys(this.days[k].h).length);
    const spread = f => {
      const v = days.map(k => f(this.days[k].h, k)).filter(x => x != null && Number.isFinite(x)).sort((a, b) => a - b);
      if (!v.length) return null;
      const q = p => v[Math.min(v.length - 1, Math.max(0, Math.round((v.length - 1) * p)))];
      return [r1(v.reduce((a, b) => a + b, 0) / v.length), r1(q(v.length >= 8 ? 0.1 : 0)), r1(q(v.length >= 8 ? 0.9 : 1))];
    };
    const hours = [];
    for (let h = FIRST_HOUR; h < 24; h++) {
      hours.push({ h,
        on: spread(x => x[h] && x[h][H.timed] ? (100 * x[h][H.on]) / x[h][H.timed] : null),
        late: spread(x => x[h] && x[h][H.timed] ? x[h][H.late] / x[h][H.timed] : null),
        ppm: spread(x => x[h] && x[h][H.ppm] ? x[h][H.ppm] : null),
        trains: spread((x, k) => k >= COUNTS_FROM && x[h] && x[h][H.n] ? x[h][H.trains] / x[h][H.n] : null) });
    }
    const points = (this.stats.history || []).filter(p => { const w = when(p.t); return w.day === day && w.hour >= FIRST_HOUR; })
      .map(p => [p.t, p.onTime, p.avgLate, p.ppm, p.onMap]);
    // So far today against the same hours on those days.
    const done = new Set(Object.keys((this.days[day] || { h: {} }).h).map(Number).filter(h => h >= FIRST_HOUR && h <= hour));
    const cvlDays = days.filter(k => this.days[k].h[hour] && this.days[k].h[hour][H.tot]);
    const soFar = this.national([day], done), usual = this.national(days, done);
    const nowRow = hours.find(x => x.h === hour);
    // Operators against their own usual at these hours: this month and last,
    // same kind of day, with today's own trains taken back out.
    const wk = weekend(day) ? 1 : 0;
    const months = [day.slice(0, 7), shift(`${day.slice(0, 7)}-01`, -1).slice(0, 7)];
    const usualOp = name => {
      const t = [0, 0, 0], mine = (this.days[day] || { ops: {} }).ops[name] || [];
      for (const m of months) for (const h of done) { const x = this.months[m] && this.months[m][name] && this.months[m][name][wk][h]; if (x) x.forEach((v, i) => { t[i] += v; }); }
      t[0] -= mine[O.timed] || 0; t[1] -= mine[O.on] || 0;
      return { on: t[0] >= 200 ? r1((100 * t[1]) / t[0]) : null };
    };
    const ops = Object.keys((this.days[day] || { ops: {} }).ops).map(name => {
      const a = this.op([day], name), b = usualOp(name);
      return { name, on: a.on, usual: b.on, diff: a.on != null && b.on != null ? r1(a.on - b.on) : null, late: a.late, trains: a.trains };
    }).filter(o => o.diff != null && o.trains >= 5).sort((a, b) => a.diff - b.diff);
    return { day, hour, kind, days: days.length, hours, points, soFar, usual, ops,
      causes: Object.entries((this.days[day] || {}).causes || {}).map(([name, n]) => ({ name, n })).sort((a, b) => b.n - a.n),
      usualNow: nowRow ? { on: nowRow.on && nowRow.on[0], late: nowRow.late && nowRow.late[0], ppm: nowRow.ppm && nowRow.ppm[0], trains: nowRow.trains && nowRow.trains[0] } : null,
      cvl: this.days[day] && this.days[day].rail && this.days[day].rail[1] ? { n: this.days[day].rail[3], tot: this.days[day].rail[1],
        usual: cvlDays.length >= 3 ? r1((100 * cvlDays.reduce((a, k) => a + this.days[k].h[hour][H.cvl], 0)) / cvlDays.reduce((a, k) => a + this.days[k].h[hour][H.tot], 0)) : null } : null };
  }

  view(n, now = Date.now()) {
    n = [7, 30, 90, 365].includes(n) ? n : 30;
    const hit = this.cache.get(n);
    if (hit) return hit;
    const { day: today } = when(now);
    const all = Object.keys(this.days).sort();
    const first = all[0] || today;
    // The days before today are the period; today is shown, but as part of
    // a day it stays out of the averages.
    const span = this.range(n, shift(today, -1));
    const days = span.filter(d => d >= first);
    const prev = this.range(n, shift(today, -1 - n));
    const comparable = prev.filter(d => this.full(d)).length >= Math.min(5, n * 0.5);
    const bk = this.buckets([...days, today]);
    const partial = b => b.days.includes(today) || (b.days.length === 1 && !this.full(b.days[0]));
    const series = bk.map(b => { const x = this.national(b.days); return { d: b.d, week: b.week || undefined, partial: partial(b) || undefined, ...x }; });
    const names = [...new Set([...days, today].flatMap(d => Object.keys((this.days[d] || { ops: {} }).ops)))];
    const lines = [...new Set([...days, today].flatMap(d => Object.keys((this.days[d] || { lines: {} }).lines)))].filter(k => k !== 'overground');
    // Weekday by hour.
    const week = Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => [0, 0, 0]));
    const causes = {}; let causeDays = 0;
    for (const d of [...days, today]) {
      const r = this.days[d];
      if (!r) continue;
      if (!HOLIDAYS.has(d)) for (const [h, x] of Object.entries(r.h)) { const c = week[dow(d)][+h]; c[0] += x[H.timed]; c[1] += x[H.on]; c[2] += x[H.late]; }
      if (Object.keys(r.causes || {}).length) causeDays++;
      for (const [c, v] of Object.entries(r.causes || {})) causes[c] = (causes[c] || 0) + v;
    }
    const out = {
      range: n, today, first, days: days.length, comparable,
      firstOf: { on: all.find(d => this.days[d].h[12]) || null, cvl: all.find(d => this.days[d].rail && this.days[d].rail[1]) || null,
        causes: all.find(d => Object.keys(this.days[d].causes || {}).length) || null },
      now: this.national(days), before: comparable ? this.national(prev) : null,
      series,
      ops: names.map(name => {
        const a = this.op(days, name), t = this.op([today], name);
        return { name, ...a, today: t, before: comparable ? this.op(prev, name) : null, spark: bk.map(b => this.op(b.days, name).on) };
      }).filter(o => o.on != null || o.today.on != null),
      lines: lines.map(id => ({ id, ...this.ln(days, id), today: this.ln([today], id), before: comparable ? this.ln(prev, id) : null,
        days: bk.map(b => { const x = this.ln(b.days, id); return { d: b.d, good: x.good, bad: x.bad, minor: x.minor, severe: x.severe, closed: x.closed, est: x.est || undefined }; }) })),
      week: week.map(r => r.map(([t, on, late]) => (t ? [r1((100 * on) / t), Math.round((100 * late) / t) / 100] : null))),
      causes: Object.entries(causes).map(([name, v]) => ({ name, n: v })).sort((a, b) => b.n - a.n), causeDays,
    };
    this.cache.set(n, out);
    return out;
  }

  // One operator, for its own page.
  operator(name, n, now = Date.now()) {
    n = [7, 30, 90, 365].includes(n) ? n : 30;
    const { day: today, hour } = when(now);
    const all = Object.keys(this.days).sort();
    if (!all.some(d => this.days[d].ops[name])) return null;
    const days = this.range(n, shift(today, -1)).filter(d => d >= all[0]);
    const prev = this.range(n, shift(today, -1 - n));
    const comparable = prev.filter(d => this.full(d)).length >= Math.min(5, n * 0.5);
    const bk = this.buckets([...days, today]);
    // Hours of the day, from the months the period touches.
    const months = [...new Set([...days, today].map(d => d.slice(0, 7)))];
    const hours = [0, 1].map(w => Array.from({ length: 24 }, (_, h) => {
      const t = [0, 0, 0];
      for (const m of months) { const x = this.months[m] && this.months[m][name] && this.months[m][name][w][h]; if (x) x.forEach((v, i) => { t[i] += v; }); }
      return t[0] >= 20 ? [r1((100 * t[1]) / t[0]), Math.round((100 * t[2]) / t[0]) / 100] : null;
    }));
    return { name, range: n, today, hour, now: this.op(days, name), before: comparable ? this.op(prev, name) : null, todaySoFar: this.op([today], name),
      nation: this.national(days), weekend: weekend(today),
      series: bk.map(b => ({ d: b.d, week: b.week || undefined, partial: b.days.includes(today) || undefined, ...this.op(b.days, name), nat: this.national(b.days).on })), hours };
  }

  // One London line's days, for its page.
  lineDays(id, n = 60, now = Date.now()) {
    const { day: today } = when(now);
    const all = Object.keys(this.days).sort();
    return this.range(n, today).filter(d => d >= (all[0] || today)).map(d => ({ day: d, ...this.ln([d], id) }));
  }
}

module.exports = { Trends, causeOf, level, operator };
