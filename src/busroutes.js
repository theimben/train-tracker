'use strict';

// London bus routes from TfL: the list of routes (one request, kept a day)
// and each route's shape and stops (fetched the first time it is wanted,
// kept on disk for a week, since there are around 700 of them).

const fs = require('fs');
const path = require('path');

const API = 'https://api.tfl.gov.uk/Line';
const UA = 'uk-train-tracker (github.com/theimben/train-tracker)';
const LIST_TTL = 24 * 3600e3;
const ROUTE_TTL = 7 * 86400e3;

async function getJson(url) {
  let r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(20000) });
  if (r.status === 429) {
    await new Promise(res => setTimeout(res, 3000));
    r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(20000) });
  }
  if (!r.ok) { const e = new Error(`TfL answered ${r.status}`); e.status = r.status; throw e; }
  return r.json();
}

// Fewer points, same shape (Douglas-Peucker, about 5 m).
function simplify(pts, eps = 0.00005) {
  if (pts.length < 3) return pts;
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const [ax, ay] = pts[a], [bx, by] = pts[b];
    const dx = bx - ax, dy = by - ay, len = Math.hypot(dx, dy) || 1e-12;
    let best = 0, bi = -1;
    for (let i = a + 1; i < b; i++) {
      const d = Math.abs(dy * pts[i][0] - dx * pts[i][1] + bx * ay - by * ax) / len;
      if (d > best) { best = d; bi = i; }
    }
    if (best > eps && bi > 0) { keep[bi] = 1; stack.push([a, bi], [bi, b]); }
  }
  return pts.filter((_, i) => keep[i]);
}

// Bus route ids sort as people expect: 1, 2, ... 99, 100, then letters.
const routeOrder = (a, b) => {
  const na = parseInt(a, 10), nb = parseInt(b, 10);
  const pa = /^\d+$/.test(a), pb = /^\d+$/.test(b);
  if (pa && pb) return na - nb;
  if (pa) return -1;
  if (pb) return 1;
  return a.localeCompare(b, 'en', { numeric: true });
};

class BusRoutes {
  constructor({ dir, log = console }) {
    this.dir = dir;
    this.log = { ...log, warn: (log.warn || log.error || console.warn).bind(log) };
    this.listCache = null;
    this.mem = new Map();
    this.pending = new Map();
  }

  async list() {
    if (this.listCache && Date.now() - this.listCache.at < LIST_TTL) return this.listCache.routes;
    const file = path.join(this.dir, 'list.json');
    try {
      const d = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Date.now() - d.at < LIST_TTL) { this.listCache = d; return d.routes; }
    } catch { /* fetch */ }
    try {
      const rows = await getJson(`${API}/Mode/bus`);
      const routes = rows.map(r => ({ id: r.id, name: r.name })).sort((a, b) => routeOrder(a.id, b.id));
      this.listCache = { at: Date.now(), routes };
      fs.mkdirSync(this.dir, { recursive: true });
      fs.writeFileSync(file, JSON.stringify(this.listCache));
      return routes;
    } catch (e) {
      this.log.warn(`[busroutes] list: ${e.message}`);
      return this.listCache ? this.listCache.routes : [];
    }
  }

  // One route: { id, name, paths: [[[lat, lon]...]], stops: [[name, lat, lon]], ends }.
  async route(id) {
    id = String(id || '').toLowerCase();
    if (!/^[a-z0-9-]{1,12}$/.test(id)) return null;
    const hit = this.mem.get(id);
    if (hit && Date.now() - hit.at < ROUTE_TTL) return hit.value;
    const file = path.join(this.dir, `${id}.json`);
    try {
      const d = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Date.now() - d.at < ROUTE_TTL) { this.mem.set(id, d); return d.value; }
    } catch { /* fetch */ }
    if (this.pending.has(id)) return this.pending.get(id);
    const job = (async () => {
      const paths = [], stops = new Map(), ends = new Set();
      let name = id;
      for (const dir of ['outbound', 'inbound']) {
        let d;
        try { d = await getJson(`${API}/${encodeURIComponent(id)}/Route/Sequence/${dir}`); } catch (e) {
          if (e.status === 404) continue;
          throw e;
        }
        name = d.lineName || name;
        for (const ls of d.lineStrings || []) {
          let arr;
          try { arr = JSON.parse(ls); } catch { continue; }
          // [[[lon, lat], ...]] or [[lon, lat], ...]
          const lines = Array.isArray(arr[0][0]) ? arr : [arr];
          for (const ln of lines) paths.push(simplify(ln.map(p => [+(+p[1]).toFixed(5), +(+p[0]).toFixed(5)])));
        }
        for (const seq of d.stopPointSequences || []) {
          const sp = seq.stopPoint || [];
          for (const s of sp) {
            if (!Number.isFinite(s.lat)) continue;
            const k = `${s.name}|${s.lat.toFixed(4)}|${s.lon.toFixed(4)}`;
            if (!stops.has(k)) stops.set(k, [s.name, +s.lat.toFixed(5), +s.lon.toFixed(5)]);
          }
          if (sp.length) { ends.add(sp[0].name); ends.add(sp[sp.length - 1].name); }
        }
      }
      if (!paths.length) return null;
      const value = { id, name, paths, stops: [...stops.values()], ends: [...ends] };
      const doc = { at: Date.now(), value };
      this.mem.set(id, doc);
      if (this.mem.size > 300) this.mem.delete(this.mem.keys().next().value);
      try { fs.mkdirSync(this.dir, { recursive: true }); fs.writeFileSync(file, JSON.stringify(doc)); } catch { /* fine */ }
      return value;
    })().finally(() => this.pending.delete(id));
    this.pending.set(id, job);
    return job;
  }
}

module.exports = { BusRoutes, routeOrder };
