// The named railway lines the sidebar lists.
//
// data/lines.json defines each line as an ordered list of TIPLOCs it runs
// through; the geometry is built here by routing between them through the
// same track graph the trains follow. Where a hop will not route - a station
// that snapped onto a stub, a gap in the source data - the waypoint is
// skipped and the next one tried, so one awkward station cannot break a line.

const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, '..', 'data', 'lines.json');
const SIMPLIFY_DEG = 0.0003;  // about 25 m: these are drawn, not routed on

// Douglas-Peucker, on lat/lon directly. Good enough for display at this scale.
function simplify(pts, eps) {
  if (pts.length < 3) return pts;
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    if (b <= a + 1) continue;
    const [y1, x1] = pts[a], [y2, x2] = pts[b];
    const dx = x2 - x1, dy = y2 - y1, den = Math.hypot(dx, dy);
    let best = 0, bi = -1;
    for (let i = a + 1; i < b; i++) {
      const [y, x] = pts[i];
      const d = den ? Math.abs(dy * x - dx * y + x2 * y1 - y2 * x1) / den
                    : Math.hypot(x - x1, y - y1);
      if (d > best) { best = d; bi = i; }
    }
    if (best > eps && bi > 0) { keep[bi] = 1; stack.push([a, bi], [bi, b]); }
  }
  return pts.filter((_, i) => keep[i]);
}

// Network names carry operational suffixes that read oddly in a sidebar.
function tidy(name) {
  if (!name) return '';
  return name
    .replace(/ \((Main|C|E|M)\)$/, '')
    .replace(/ (High|Low) Level$/, '')
    .replace(/'S\b/g, "'s")
    .replace(/\bSt\. /g, 'St ');
}

class Lines {
  constructor(track, locations) {
    this.track = track;
    this.locations = locations;
    this.built = null;
    this.defs = [];
    try {
      this.defs = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    } catch { /* no lines file: the feature simply has nothing to show */ }
  }

  get count() { return this.defs.length; }

  // Built once, on the first request, and held. About 30 routes, each a few
  // hundred points once simplified.
  all() {
    if (this.built) return this.built;
    this.built = this.defs.map(d => this.build(d)).filter(Boolean);
    return this.built;
  }

  build(def) {
    const pts = [];
    // A skipped waypoint is fine - the line still follows the rails, just
    // without stopping at that station. A straight join is not.
    let skipped = 0, straightJoins = 0;
    const stops = def.tiplocs;
    let i = 0;
    while (i < stops.length - 1) {
      let j = i + 1, leg = null;
      // Try the next waypoint; if that will not route, look further along.
      while (j < stops.length && !(leg = this.track ? this.track.route('tiploc', stops[i], stops[j]) : null)) j++;
      if (!leg) {
        // Nothing ahead routes from here. Join to the next place we can draw
        // and carry on, so the line is continuous even across a data gap.
        const a = this.locations.get(stops[i]), b = this.locations.get(stops[i + 1]);
        if (a && b) { pts.push([a.lat, a.lon], [b.lat, b.lon]); straightJoins++; }
        i++;
        continue;
      }
      for (const p of leg) {
        const last = pts[pts.length - 1];
        if (!last || last[0] !== p[0] || last[1] !== p[1]) pts.push(p);
      }
      if (j > i + 1) skipped += j - i - 1;
      i = j;
    }
    if (pts.length < 2) return null;
    // Measured before simplification, so it is the real length of the route.
    let metres = 0;
    for (let i = 1; i < pts.length; i++) {
      const [la1, lo1] = pts[i - 1], [la2, lo2] = pts[i];
      const kx = 111320 * Math.cos((la1 + la2) / 2 * Math.PI / 180);
      metres += Math.hypot((lo2 - lo1) * kx, (la2 - la1) * 110574);
    }
    const line = simplify(pts, SIMPLIFY_DEG).map(p => [+p[0].toFixed(5), +p[1].toFixed(5)]);
    const places = stops
      .map(t => tidy((this.locations.get(t) || {}).name))
      .filter(Boolean);
    const ends = [places[0], places[places.length - 1]].filter(Boolean);
    return {
      id: def.id,
      name: def.name,
      colour: def.colour,
      network: def.network || 'National Rail',
      group: def.group || 'Other',
      between: ends.length === 2 ? `${ends[0]} to ${ends[1]}` : '',
      // Every place the line runs through, so the sidebar can be searched by
      // a station somebody actually uses rather than just the two ends.
      places,
      stops: stops.length,
      metres: Math.round(metres),
      skipped,
      // Drawn straight across country somewhere, rather than along the
      // rails, so the map can say so rather than quietly lying.
      approx: straightJoins > 0,
      path: line,
    };
  }
}

module.exports = { Lines };
