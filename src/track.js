// Routes a train along the real track between two reporting points.
//
// data/track-network.json holds Network Rail's Infrastructure Network Model
// as a graph: nodes, links with simplified geometry, and every TIPLOC and
// STANOX snapped to its nearest node. Given two location codes, this finds
// the shortest path through the track and returns it as a line of lat/lon
// points for the map to follow.
//
// Without that file, or where no route exists, callers fall back to a
// straight line - which is what the app did before.

const fs = require('fs');
const path = require('path');

const DEFAULT_FILE = path.join(__dirname, '..', 'data', 'track-network.json');
const MAX_ROUTE_M = 200000;   // give up beyond this; legs are far shorter
const MAX_DETOUR = 3.0;       // reject a route this many times the direct line
const CACHE_LIMIT = 20000;

class TrackNetwork {
  constructor(file = DEFAULT_FILE) {
    this.ok = false;
    this.cache = new Map();
    this.stats = { routed: 0, straight: 0 };
    if (!fs.existsSync(file)) return;
    let doc;
    try {
      doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return;
    }
    if (!doc || !Array.isArray(doc.nodes) || !Array.isArray(doc.links)) return;
    this.nodes = doc.nodes;
    this.links = doc.links;
    this.snap = doc.snap || {};
    // adjacency: node -> [linkIndex, otherNode][]
    this.adj = new Map();
    this.links.forEach(([a, b], i) => {
      if (!this.adj.has(a)) this.adj.set(a, []);
      if (!this.adj.has(b)) this.adj.set(b, []);
      this.adj.get(a).push([i, b]);
      this.adj.get(b).push([i, a]);
    });
    this.ok = true;
  }

  nodeFor(scheme, code) {
    const m = this.snap[scheme];
    const i = m && m[code];
    return typeof i === 'number' ? i : null;
  }

  // Straight-line metres between two nodes, for the A* heuristic.
  gap(a, b) {
    const [la, oa] = this.nodes[a], [lb, ob] = this.nodes[b];
    const R = 6371000, toR = Math.PI / 180;
    const dLat = (lb - la) * toR, dLon = (ob - oa) * toR;
    const h = Math.sin(dLat / 2) ** 2 +
      Math.cos(la * toR) * Math.cos(lb * toR) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }

  search(src, dst) {
    if (src === dst) return [];
    const came = new Map();
    const g = new Map([[src, 0]]);
    // Binary heap keyed on estimated total cost.
    const heap = [[this.gap(src, dst), src]];
    const push = item => {
      heap.push(item);
      let i = heap.length - 1;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (heap[p][0] <= heap[i][0]) break;
        [heap[p], heap[i]] = [heap[i], heap[p]]; i = p;
      }
    };
    const pop = () => {
      const top = heap[0], last = heap.pop();
      if (heap.length) {
        heap[0] = last;
        let i = 0;
        for (;;) {
          const l = 2 * i + 1, r = l + 1;
          let s = i;
          if (l < heap.length && heap[l][0] < heap[s][0]) s = l;
          if (r < heap.length && heap[r][0] < heap[s][0]) s = r;
          if (s === i) break;
          [heap[s], heap[i]] = [heap[i], heap[s]]; i = s;
        }
      }
      return top;
    };

    while (heap.length) {
      const [, u] = pop();
      if (u === dst) break;
      const gu = g.get(u);
      if (gu > MAX_ROUTE_M) continue;
      for (const [li, v] of this.adj.get(u) || []) {
        const ng = gu + this.links[li][2];
        if (ng < (g.get(v) ?? Infinity)) {
          g.set(v, ng);
          came.set(v, [u, li]);
          push([ng + this.gap(v, dst), v]);
        }
      }
    }
    if (!came.has(dst)) return null;
    const steps = [];
    for (let cur = dst; cur !== src;) {
      const [u, li] = came.get(cur);
      steps.push([li, this.links[li][1] === cur]); // forward when link ends here
      cur = u;
    }
    steps.reverse();
    return steps;
  }

  geometry(steps) {
    const out = [];
    for (const [li, forward] of steps) {
      const flat = this.links[li][3];
      const n = flat.length / 2;
      for (let k = 0; k < n; k++) {
        const i = forward ? k : n - 1 - k;
        const lat = flat[i * 2], lon = flat[i * 2 + 1];
        const last = out[out.length - 1];
        if (!last || last[0] !== lat || last[1] !== lon) out.push([lat, lon]);
      }
    }
    return out;
  }

  // The line a train should follow from one place to another, or null to
  // leave the caller drawing a straight line.
  route(scheme, fromCode, toCode) {
    if (!this.ok) return null;
    const a = this.nodeFor(scheme, fromCode), b = this.nodeFor(scheme, toCode);
    if (a == null || b == null || a === b) return null;
    const key = a + ':' + b;
    if (this.cache.has(key)) return this.cache.get(key);

    let line = null;
    const steps = this.search(a, b);
    if (steps && steps.length) {
      const g = this.geometry(steps);
      let len = 0;
      for (let i = 1; i < g.length; i++) len += this.gap0(g[i - 1], g[i]);
      const direct = this.gap(a, b);
      if (g.length > 1 && (direct < 50 || len / direct <= MAX_DETOUR)) line = g;
    }
    if (line) this.stats.routed++; else this.stats.straight++;
    if (this.cache.size > CACHE_LIMIT) this.cache.clear();
    this.cache.set(key, line);
    return line;
  }

  gap0(p, q) {
    const R = 6371000, toR = Math.PI / 180;
    const dLat = (q[0] - p[0]) * toR, dLon = (q[1] - p[1]) * toR;
    const h = Math.sin(dLat / 2) ** 2 +
      Math.cos(p[0] * toR) * Math.cos(q[0] * toR) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }
}

module.exports = { TrackNetwork };
