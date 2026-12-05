// A record of where every train was, once a minute, for the last 24 hours,
// so the map can play the day back.
//
// Positions are worked out the way the browser does it: along the leg's
// track if the train has one, else in a straight line, never going back
// along a leg. Kept an hour to a file, gzipped, in data/state/replay/:
//   { info: { id: [cat, toc, src, colour, hc] }, frames: [[time, [id, lat*1e4, lon*1e4, late], ...], ...] }

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const KEEP_HOURS = 24;

function measure(pts) {
  const cum = [0];
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    const dx = (b[1] - a[1]) * Math.cos(((a[0] + b[0]) / 2) * Math.PI / 180);
    cum.push(cum[i - 1] + Math.hypot(b[0] - a[0], dx));
  }
  return { pts, cum, total: cum[cum.length - 1] };
}
function along(m, f) {
  if (!(m.total > 0)) return m.pts[0];
  const target = m.total * f;
  let lo = 0, hi = m.cum.length - 1;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (m.cum[mid] < target) lo = mid + 1; else hi = mid; }
  const i = Math.max(1, lo), span = m.cum[i] - m.cum[i - 1];
  const k = span > 0 ? (target - m.cum[i - 1]) / span : 0;
  const a = m.pts[i - 1], b = m.pts[i];
  return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k];
}

const hourKey = ms => new Date(ms).toISOString().slice(0, 13);   // "2026-12-05T14" (UTC)

class Replay {
  constructor({ dir, log = console }) {
    this.dir = dir;
    this.log = log;
    this.legs = new Map();   // id -> { legId, maxF, m (measured path) }
    this.cur = null;         // { key, info, frames }
    fs.mkdirSync(dir, { recursive: true });
  }

  position(t, at) {
    if (!t.from) return null;
    if (!t.to || !t.dep || !t.run) return [t.from.lat, t.from.lon];
    let L = this.legs.get(t.id);
    if (!L || L.legId !== t.legId || L.path !== t.path) {
      L = { legId: t.legId, path: t.path, maxF: 0, m: t.path && t.path.length > 1 ? measure(t.path) : null };
      this.legs.set(t.id, L);
    }
    const f = Math.max(L.maxF, Math.min(0.98, Math.max(0, (at - t.dep) / t.run)));
    L.maxF = f;
    if (L.m) return along(L.m, f);
    return [t.from.lat + (t.to.lat - t.from.lat) * f, t.from.lon + (t.to.lon - t.from.lon) * f];
  }

  // Once a minute, with the trains the browsers are being sent.
  frame(trains, at = Date.now()) {
    const key = hourKey(at);
    if (!this.cur || this.cur.key !== key) {
      if (this.cur) this.flush();
      this.cur = this.read(key) || { key, info: {}, frames: [] };
      this.prune();
    }
    const rows = [];
    const seen = new Set();
    for (const t of trains) {
      const p = this.position(t, at);
      if (!p || !Number.isFinite(p[0])) continue;
      seen.add(t.id);
      if (!this.cur.info[t.id]) this.cur.info[t.id] = [t.cat || '', t.toc || '', t.src || '', t.colour || null, t.hc || ''];
      rows.push([t.id, Math.round(p[0] * 1e4), Math.round(p[1] * 1e4), Number.isFinite(t.var) ? t.var : null]);
    }
    for (const id of this.legs.keys()) if (!seen.has(id)) this.legs.delete(id);
    this.cur.frames.push([at, rows]);
    if (this.cur.frames.length === 1 || this.cur.frames.length % 5 === 0) this.flush();
  }

  file(key) { return path.join(this.dir, `${key}.json.gz`); }

  read(key) {
    try { return JSON.parse(zlib.gunzipSync(fs.readFileSync(this.file(key)))); } catch { return null; }
  }

  flush() {
    if (!this.cur) return;
    try {
      const tmp = `${this.file(this.cur.key)}.tmp`;
      fs.writeFileSync(tmp, zlib.gzipSync(JSON.stringify(this.cur), { level: 6 }));
      fs.renameSync(tmp, this.file(this.cur.key));
    } catch (e) { this.log.error(`replay save: ${e.message}`); }
  }

  prune() {
    const cutoff = Date.now() - (KEEP_HOURS + 1) * 3600e3;
    for (const f of this.hours()) if (Date.parse(`${f}:00:00Z`) < cutoff) {
      try { fs.unlinkSync(this.file(f)); } catch { /* gone */ }
    }
  }

  hours() {
    try {
      return fs.readdirSync(this.dir).filter(f => f.endsWith('.json.gz')).map(f => f.slice(0, 13)).sort();
    } catch { return []; }
  }

  // The gzipped hour, as stored; the current hour is written out first.
  hourFile(key) {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}$/.test(key)) return null;
    if (this.cur && this.cur.key === key) this.flush();
    try { return fs.readFileSync(this.file(key)); } catch { return null; }
  }
}

module.exports = { Replay };
