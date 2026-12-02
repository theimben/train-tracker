// Re-snaps every TIPLOC and STANOX onto the track network, splitting links
// where a location sits part-way along one.
//
// The network was built by snapping each location to the nearest link
// ENDPOINT - that is, to a junction. Stations between junctions are often
// further than the cutoff from either end, so 17.5% of locations could not be
// routed at all and every leg touching them fell back to a straight line.
// Here each location is projected onto the nearest point on the nearest link,
// the link is cut there, and a node is created at the cut.
//
// Reads and rewrites data/track-network.json in place. Run:
//   node --max-old-space-size=3000 scripts/snap-locations.cjs
'use strict';
const fs = require('fs');
const path = require('path');

const NET = path.join(__dirname, '..', 'data', 'track-network.json');
const LOCS = path.join(__dirname, '..', 'data', 'locations.json');
const MAX_SNAP_M = 1500;   // as before: beyond this, the location is not on the railway
const SAME_NODE_M = 15;    // a cut this close to an existing node just uses it

const R = 6371000, toR = Math.PI / 180;
// Local flat approximation. Fine at these distances and far faster than
// haversine inside the inner loop.
const mPerLat = R * toR;
const mPerLon = lat => R * toR * Math.cos(lat * toR);

const doc = JSON.parse(fs.readFileSync(NET, 'utf8'));
const locs = JSON.parse(fs.readFileSync(LOCS, 'utf8'));
const nodes = doc.nodes;        // [lat, lon]
const links = doc.links;        // [a, b, metres, flatGeom]
console.log(`loaded ${nodes.length} nodes, ${links.length} links`);

// ---- spatial index over every segment of every link -----------------------
const CELL = 0.02;             // degrees of latitude, about 2.2 km
const key = (la, lo) => `${Math.floor(la / CELL)}:${Math.floor(lo / CELL)}`;
const grid = new Map();
for (let li = 0; li < links.length; li++) {
  const g = links[li][3];
  for (let s = 0; s + 3 < g.length; s += 2) {
    const la1 = g[s], lo1 = g[s + 1], la2 = g[s + 2], lo2 = g[s + 3];
    const laA = Math.min(la1, la2), laB = Math.max(la1, la2);
    const loA = Math.min(lo1, lo2), loB = Math.max(lo1, lo2);
    for (let a = Math.floor(laA / CELL); a <= Math.floor(laB / CELL); a++) {
      for (let b = Math.floor(loA / CELL); b <= Math.floor(loB / CELL); b++) {
        const k = `${a}:${b}`;
        let arr = grid.get(k);
        if (!arr) grid.set(k, arr = []);
        arr.push(li, s >> 1);   // link index, segment index
      }
    }
  }
}
console.log(`indexed ${grid.size} grid cells`);

// Nearest point on a segment to a location, in metres, with the fraction along.
function project(la, lo, la1, lo1, la2, lo2) {
  const kx = mPerLon(la), ky = mPerLat;
  const x = lo * kx, y = la * ky;
  const x1 = lo1 * kx, y1 = la1 * ky, x2 = lo2 * kx, y2 = la2 * ky;
  const dx = x2 - x1, dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  let t = len2 > 0 ? ((x - x1) * dx + (y - y1) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  const px = x1 + t * dx, py = y1 + t * dy;
  return { t, dist: Math.hypot(x - px, y - py) };
}

function nearest(la, lo) {
  const ca = Math.floor(la / CELL), cb = Math.floor(lo / CELL);
  let best = null;
  // Widen the ring until something is found or the cutoff is passed.
  for (let ring = 0; ring <= 1 + Math.ceil(MAX_SNAP_M / (CELL * mPerLat)); ring++) {
    for (let a = ca - ring; a <= ca + ring; a++) {
      for (let b = cb - ring; b <= cb + ring; b++) {
        if (ring && Math.abs(a - ca) !== ring && Math.abs(b - cb) !== ring) continue;
        const arr = grid.get(`${a}:${b}`);
        if (!arr) continue;
        for (let i = 0; i < arr.length; i += 2) {
          const li = arr[i], si = arr[i + 1], g = links[li][3];
          const p = project(la, lo, g[si * 2], g[si * 2 + 1], g[si * 2 + 2], g[si * 2 + 3]);
          if (!best || p.dist < best.dist) best = { li, si, t: p.t, dist: p.dist };
        }
      }
    }
    if (best && best.dist <= ring * CELL * mPerLat) break;
  }
  return best && best.dist <= MAX_SNAP_M ? best : null;
}

// ---- find a cut for every location ---------------------------------------
const cutsByLink = new Map();   // link -> [{ si, t, lat, lon, node }]
const wanted = [];              // { scheme, code, cut }
let unreachable = 0;
for (const scheme of ['tiploc', 'stanox']) {
  const table = locs[scheme] || {};
  for (const code of Object.keys(table)) {
    const v = table[code];
    const lat = Array.isArray(v) ? v[1] : v.lat;
    const lon = Array.isArray(v) ? v[2] : v.lon;
    if (typeof lat !== 'number' || typeof lon !== 'number') { unreachable++; continue; }
    const cut = nearest(lat, lon);
    if (!cut) { unreachable++; continue; }
    wanted.push({ scheme, code, cut });
    let arr = cutsByLink.get(cut.li);
    if (!arr) cutsByLink.set(cut.li, arr = []);
    arr.push(cut);
  }
}
console.log(`projected ${wanted.length} locations, ${unreachable} too far from any track`);

// ---- cut the links --------------------------------------------------------
function segMetres(la1, lo1, la2, lo2) {
  const kx = mPerLon((la1 + la2) / 2);
  return Math.hypot((lo2 - lo1) * kx, (la2 - la1) * mPerLat);
}
function flatMetres(flat) {
  let d = 0;
  for (let i = 0; i + 3 < flat.length; i += 2) d += segMetres(flat[i], flat[i + 1], flat[i + 2], flat[i + 3]);
  return d;
}

const newLinks = [];
let created = 0;
for (let li = 0; li < links.length; li++) {
  const [a, b, , g] = links[li];
  const cuts = cutsByLink.get(li);
  if (!cuts || !cuts.length) { newLinks.push([a, b, Math.round(flatMetres(g)), g]); continue; }

  // Order the cuts along the link, and give each one a node.
  cuts.sort((p, q) => (p.si - q.si) || (p.t - q.t));
  const points = [];
  for (const c of cuts) {
    const la1 = g[c.si * 2], lo1 = g[c.si * 2 + 1], la2 = g[c.si * 2 + 2], lo2 = g[c.si * 2 + 3];
    const lat = +(la1 + (la2 - la1) * c.t).toFixed(5);
    const lon = +(lo1 + (lo2 - lo1) * c.t).toFixed(5);
    // A cut on top of an existing end of the link is that node.
    if (segMetres(lat, lon, nodes[a][0], nodes[a][1]) < SAME_NODE_M) { c.node = a; continue; }
    if (segMetres(lat, lon, nodes[b][0], nodes[b][1]) < SAME_NODE_M) { c.node = b; continue; }
    const prev = points[points.length - 1];
    if (prev && segMetres(lat, lon, prev.lat, prev.lon) < SAME_NODE_M) { c.node = prev.node; continue; }
    const node = nodes.length;
    nodes.push([lat, lon]);
    created++;
    c.node = node;
    points.push({ si: c.si, t: c.t, lat, lon, node });
  }
  if (!points.length) { newLinks.push([a, b, Math.round(flatMetres(g)), g]); continue; }

  // Walk the geometry, breaking it at each cut.
  let from = a, piece = [g[0], g[1]];
  let pi = 0;
  for (let s = 0; s + 3 < g.length; s += 2) {
    const si = s >> 1;
    while (pi < points.length && points[pi].si === si) {
      const p = points[pi++];
      piece.push(p.lat, p.lon);
      newLinks.push([from, p.node, Math.round(flatMetres(piece)), piece]);
      from = p.node;
      piece = [p.lat, p.lon];
    }
    piece.push(g[s + 2], g[s + 3]);
  }
  newLinks.push([from, b, Math.round(flatMetres(piece)), piece]);
}
console.log(`created ${created} nodes, links ${links.length} -> ${newLinks.length}`);

// ---- rebuild the snap tables ---------------------------------------------
const snap = { tiploc: {}, stanox: {} };
for (const w of wanted) snap[w.scheme][w.code] = w.cut.node;
for (const scheme of ['tiploc', 'stanox']) {
  console.log(`${scheme}: ${Object.keys(snap[scheme]).length} snapped ` +
    `(was ${Object.keys(doc.snap[scheme] || {}).length})`);
}

doc.nodes = nodes;
doc.links = newLinks;
doc.snap = snap;
fs.writeFileSync(NET, JSON.stringify(doc));
console.log(`wrote ${(fs.statSync(NET).size / 1e6).toFixed(1)} MB`);
