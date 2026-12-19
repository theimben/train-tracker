// Typical passenger loading: how full each train usually is when it leaves
// each stop, from the files train operators publish on the Rail Data
// Marketplace. Darwin's live figures cover a few hundred trains; these cover
// most of an operator's services, but as averages over a rail period, so the
// map labels them "typical".
//
// The files are licensed and are NOT kept in the repository. They are
// uploaded to the server (POST /api/admin/loading, with ADMIN_TOKEN),
// converted here, and kept in data/state/loading/<operator>.json.
//
// Kept two ways, because schedule UIDs are reissued when timetables change
// while headcodes and times mostly are not:
//   index:  "UID|weekday" (0 = Sunday) -> { TIPLOC: [percent of seats, readings] }
//   byHc:   "HEADCODE|weekday|TIPLOC" -> [[departure minute of day, percent, readings], ...]

const fs = require('fs');
const path = require('path');

const DAYS = { sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6 };

// Column names differ between operators; these find them by meaning.
const COLUMNS = {
  uid: [/^train ?uid$/i, /^uid$/i, /schedule ?uid/i],
  day: [/^odt$/i, /day ?of ?week/i, /^day$/i, /weekday/i],
  tpl: [/^location$/i, /tiploc/i],
  pct: [/% ?of ?seat/i, /seated.*%|%.*seated/i, /load ?factor/i],
  readings: [/number of readings/i, /readings/i, /sample/i],
  hc: [/^headcode$/i, /^train ?id$/i],
  dep: [/^dep$/i, /^departure$/i, /dep(arture)? ?time/i],
  period: [/rail ?period/i, /^period$/i],
};

class TypicalLoading {
  constructor({ dir, log = console }) {
    this.dir = dir;
    this.log = log;
    this.ops = {};          // op -> { period, imported, rows, services }
    this.index = new Map(); // "UID|day" -> { TIPLOC: [pct, readings] }
    this.byHc = new Map();  // "HC|day|TIPLOC" -> [[minute, pct, readings], ...]
    this.byStop = new Map(); // "day|TIPLOC" -> [[minute, HC, pct, readings], ...] for finding a train by time
    this.version = 0;
    this.loadAll();
  }

  loadAll() {
    this.ops = {};
    this.index = new Map();
    this.byHc = new Map();
    let files = [];
    try { files = fs.readdirSync(this.dir).filter(f => f.endsWith('.json')); } catch { /* none yet */ }
    for (const f of files) {
      try {
        const doc = JSON.parse(fs.readFileSync(path.join(this.dir, f), 'utf8'));
        const op = path.basename(f, '.json');
        this.ops[op] = { period: doc.period, imported: doc.imported, rows: doc.rows, services: Object.keys(doc.index).length };
        for (const [k, v] of Object.entries(doc.index)) this.index.set(k, v);
        for (const [k, v] of Object.entries(doc.byHc || {})) {
          const a = this.byHc.get(k);
          this.byHc.set(k, a ? a.concat(v) : v);
        }
      } catch (e) { this.log.error(`loading ${f}: ${e.message}`); }
    }
    // The other way round, for the journey planner, which knows where and
    // when a train leaves but not its headcode.
    this.byStop = new Map();
    for (const [k, list] of this.byHc) {
      const [hc, day, tpl] = k.split('|');
      const sk = `${day}|${tpl}`;
      if (!this.byStop.has(sk)) this.byStop.set(sk, []);
      for (const [m, pct, n] of list) this.byStop.get(sk).push([m, hc, pct, n]);
    }
    this.version++;
  }

  // The train usually leaving one of `tpls` at about `depMin` on weekday
  // `day`, and how full it is along the way: the departure figure, and the
  // busiest of the stops in `along` (in calling order) before `arrMin`.
  // Matched on time within a few minutes, since the files are a timetable
  // or two old. Null if nothing is close enough.
  findTrain({ day, tpls, depMin, along = [], arrMin = null, tol = 4, near = 90 }) {
    if (!this.byStop.size || !Number.isFinite(depMin)) return null;
    let best = null, bd = Infinity;
    for (const t of tpls) {
      for (const [m, hc, pct, n] of this.byStop.get(`${day}|${t}`) || []) {
        const d = Math.abs(m - depMin);
        if (d < bd) { bd = d; best = { hc, m, pct, n, tpl: t }; }
      }
    }
    if (!best || bd > near) return null;
    // Files count only some trains. With nothing within a few minutes, the
    // nearest counted train from the same stop says roughly what to expect;
    // it is marked as another train, and only its departure figure is used.
    if (bd > tol) return { hc: best.hc, pct: best.pct, n: best.n, offBy: bd, similar: { m: best.m }, peak: { pct: best.pct, tpl: best.tpl, i: 0 } };
    // The same train further along: each stop's figure is how full it is
    // leaving there, so the last stop (where everyone gets off) is not asked.
    let peak = { pct: best.pct, tpl: best.tpl, i: 0 };
    const end = Number.isFinite(arrMin) ? arrMin + tol : best.m + 240;
    along.forEach((stopTpls, i) => {
      for (const t of stopTpls) {
        for (const [m, pct] of this.byHc.get(`${best.hc}|${day}|${t}`) || []) {
          if (m < best.m || m > end) continue;
          if (pct > peak.pct) peak = { pct, tpl: t, i: i + 1 };
        }
      }
    });
    return { hc: best.hc, pct: best.pct, n: best.n, offBy: bd, peak };
  }

  // How full a train usually is leaving one of `tpls` on weekday `day`
  // (0-6, Sunday first): { pct, n } or null. By schedule UID if the file
  // has it; otherwise by headcode and the departure time from that stop,
  // within half an hour (`depMin`, minutes after midnight).
  lookup({ uid, hc, day, tpls, depMin }) {
    if (!this.index.size) return null;
    const at = uid && this.index.get(`${uid}|${day}`);
    if (at) {
      for (const t of tpls) {
        const v = t && at[t];
        if (v) return { pct: v[0], n: v[1] };
      }
    }
    if (!hc || !Number.isFinite(depMin)) return null;
    let best = null, bd = 31;
    for (const t of tpls) {
      for (const [m, pct, n] of this.byHc.get(`${hc}|${day}|${t}`) || []) {
        const d = Math.min(Math.abs(m - depMin), 1440 - Math.abs(m - depMin));
        if (d < bd) { bd = d; best = { pct, n }; }
      }
    }
    return best;
  }

  summary() {
    return Object.fromEntries(Object.entries(this.ops).map(([k, v]) => [k, { period: v.period, imported: v.imported, rows: v.rows, services: v.services }]));
  }

  // ---- importing a published file -----------------------------------------

  // `buf` is the file as uploaded: .xlsx or .csv. Returns a short report.
  async importFile(op, buf, name = '') {
    if (!/^[a-z0-9-]{2,20}$/.test(op)) throw new Error('Operator name: 2-20 letters, digits or dashes');
    const rows = /\.csv$/i.test(name) || !isZip(buf) ? parseCsv(buf.toString('utf8')) : await readXlsx(buf);
    const out = {}, byHc = {}, stats = { rows: 0, kept: 0, noReadings: 0, noUid: 0 };
    let period = null;
    for (const r of rows) {
      stats.rows++;
      const uid = String(r.uid ?? '').trim();
      const day = DAYS[String(r.day ?? '').trim().toLowerCase()];
      const tpl = String(r.tpl ?? '').trim().toUpperCase();
      if (!uid || day == null || !tpl) { stats.noUid++; continue; }
      let pct = typeof r.pct === 'number' ? r.pct : parseFloat(String(r.pct ?? '').replace('%', ''));
      if (!Number.isFinite(pct)) { stats.noReadings++; continue; }
      // Fractions (0.42) or percentages (42).
      if (pct <= 3 && !String(r.pct).includes('%')) pct *= 100;
      const n = Number(r.readings);
      if (r.readings != null && r.readings !== '' && !(n > 0)) { stats.noReadings++; continue; }
      const k = `${uid}|${day}`;
      const rec = [Math.round(pct), Number.isFinite(n) ? n : null];
      (out[k] = out[k] || {})[tpl] = rec;
      const hc = String(r.hc ?? '').trim().toUpperCase().slice(0, 4);
      const m = minutes(r.dep);
      if (/^[0-9][A-Z][0-9]{2}$/.test(hc) && m != null) {
        const hk = `${hc}|${day}|${tpl}`;
        (byHc[hk] = byHc[hk] || []).push([m, ...rec]);
      }
      stats.kept++;
      if (!period && r.period) period = String(r.period).trim();
    }
    if (!stats.kept) throw new Error(`No usable rows found (${stats.rows} read). Is this an operator passenger loading file?`);
    fs.mkdirSync(this.dir, { recursive: true });
    const file = path.join(this.dir, `${op}.json`);
    fs.writeFileSync(`${file}.tmp`, JSON.stringify({ period, imported: Date.now(), rows: stats.kept, index: out, byHc }));
    fs.renameSync(`${file}.tmp`, file);
    this.loadAll();
    return { op, period, services: Object.keys(out).length, ...stats };
  }
}

// "06:02", "6:02:00", an Excel time (fraction of a day) or a Date: minutes
// after midnight, or null.
function minutes(v) {
  if (v == null || v === '') return null;
  if (v instanceof Date) return v.getUTCHours() * 60 + v.getUTCMinutes();
  if (typeof v === 'number') return v >= 0 && v < 1.5 ? Math.round(v * 1440) % 1440 : null;
  const m = String(v).trim().match(/^(\d{1,2}):(\d{2})/);
  return m ? (+m[1] * 60 + +m[2]) % 1440 : null;
}

const isZip = buf => buf.length > 4 && buf[0] === 0x50 && buf[1] === 0x4b;

// Map a header row to our fields.
function headerMap(cells) {
  const map = {};
  cells.forEach((c, i) => {
    const h = String(c ?? '').trim();
    if (!h) return;
    for (const [field, pats] of Object.entries(COLUMNS)) {
      if (map[field] == null && pats.some(p => p.test(h))) { map[field] = i; break; }
    }
  });
  return map;
}
const usable = m => m.uid != null && m.tpl != null && m.pct != null && m.day != null;

// Spreadsheets: read as a stream, row by row, so a 150,000-row file does
// not need gigabytes. Every sheet is tried until one has the columns we
// need. The header can sit across two rows (SWR puts the figures' names on
// the row under the main header), so each row is also tried merged with the
// one after it.
async function readXlsx(buf) {
  const ExcelJS = require('exceljs');
  const { Readable } = require('stream');
  const reader = new ExcelJS.stream.xlsx.WorkbookReader(Readable.from(buf), {
    sharedStrings: 'cache', hyperlinks: 'ignore', styles: 'ignore', worksheets: 'emit',
  });
  const cell = c => (c && typeof c === 'object' ? (c.result ?? c.text ?? '') : c);
  for await (const ws of reader) {
    const head = [];
    let map = null;
    const out = [];
    for await (const row of ws) {
      const v = Array.from(row.values.slice(1), cell);
      if (map) { out.push(pick(v, map)); continue; }
      head.push(v);
      if (head.length > 16) break;              // not this sheet
      const n = head.length;
      const m1 = headerMap(v);
      if (usable(m1)) { map = m1; continue; }
      if (n >= 2) {
        const a = head[n - 2], b = v;
        const merged = Array.from({ length: Math.max(a.length, b.length) },
          (_, i) => (a[i] != null && a[i] !== '' ? a[i] : b[i]));
        const m2 = headerMap(merged);
        if (usable(m2)) map = m2;
      }
    }
    if (map) return out;
  }
  throw new Error('No sheet has train UID, location, weekday and % of seats columns.');
}

function parseCsv(text) {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/).filter(Boolean);
  const split = l => {
    const out = []; let cur = '', q = false;
    for (let i = 0; i < l.length; i++) {
      const ch = l[i];
      if (q) { if (ch === '"' && l[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch; }
      else if (ch === '"') q = true;
      else if (ch === ',') { out.push(cur); cur = ''; } else cur += ch;
    }
    out.push(cur);
    return out;
  };
  for (let h = 0; h < Math.min(lines.length, 10); h++) {
    const m = headerMap(split(lines[h]));
    if (usable(m)) return lines.slice(h + 1).map(l => pick(split(l), m));
  }
  throw new Error('No train UID, location, weekday and % of seats columns found in the CSV.');
}

function pick(r, m) {
  const o = {};
  for (const [k, i] of Object.entries(m)) o[k] = r[i];
  return o;
}

module.exports = { TypicalLoading };
