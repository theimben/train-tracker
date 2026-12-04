// Checks every line on the map against OpenStreetMap's railway data - the
// data OpenRailwayMap draws - and reports where ours runs away from theirs.
//
// For each line: points every 500 m along our drawing, OpenStreetMap's
// railway tracks within 150 m of it fetched from the Overpass API, and the
// distance from each of our points to the nearest OSM track. A line that is
// right sits within a few metres all the way; a wrong turn shows as a
// stretch tens or hundreds of metres off.
//
// Needs internet access; takes ten to twenty minutes, one query at a time to
// be polite to the free Overpass service. Run on the server:
//   node --max-old-space-size=2500 scripts/compare-osm.cjs
// Writes the full result to data/state/osm-check.json and prints a summary.
'use strict';
const fs = require('fs');
const path = require('path');
const { Lines } = require('../src/lines.js');
const { TrackNetwork } = require('../src/track.js');
const { loadLocations } = require('../src/locations.js');

const OVERPASS = 'https://overpass-api.de/api/interpreter';
const SAMPLE_M = 500;
const NEAR_M = 25;        // within this: on the same track
const OFF_M = 75;         // beyond this: somewhere else
const ONLY = process.argv.find(a => a.startsWith('--only='));   // --only=chertsey,tfl-dlr

const toR = Math.PI / 180;
const metres = (a, b) => {
  const x = (b[1] - a[1]) * toR * Math.cos((a[0] + b[0]) / 2 * toR);
  const y = (b[0] - a[0]) * toR;
  return Math.hypot(x, y) * 6371000;
};

// Points every SAMPLE_M metres along a path.
function sample(pts) {
  const out = [pts[0]];
  let carry = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i], d = metres(a, b);
    let at = SAMPLE_M - carry;
    while (at <= d) {
      const t = at / d;
      out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
      at += SAMPLE_M;
    }
    carry = (carry + d) % SAMPLE_M;
  }
  return out;
}

// Distance from a point to a segment, in metres (flat approximation).
function toSegment(p, a, b) {
  const kx = Math.cos(p[0] * toR) * 111320, ky = 110540;
  const px = p[1] * kx, py = p[0] * ky;
  const ax = a[1] * kx, ay = a[0] * ky, bx = b[1] * kx, by = b[0] * ky;
  const dx = bx - ax, dy = by - ay, len = dx * dx + dy * dy;
  const t = len ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len)) : 0;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

const pause = ms => new Promise(r => setTimeout(r, ms));

async function overpass(query) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (attempt > 1) process.stdout.write(`      retry ${attempt} of 3... `);
    try {
      const r = await fetch(OVERPASS, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': 'UK-Train-Tracker/1.0 (personal project; route check)' },
        body: 'data=' + encodeURIComponent(query),
        signal: AbortSignal.timeout(60000),
      });
      if (r.status === 429 || r.status === 504) {
        console.log(`      Overpass busy (HTTP ${r.status}), waiting`);
        await pause(15000 * attempt);
        continue;
      }
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return await r.json();
    } catch (e) {
      console.log(`      Overpass did not answer: ${e.cause ? e.cause.code || e.cause.message : e.message}`);
      if (attempt === 3) throw e;
      await pause(5000 * attempt);
    }
  }
  return null;
}

(async () => {
  console.log('Building our lines from the track data (a few seconds)...');
  const L = loadLocations().tiploc;
  const lines = new Lines(new TrackNetwork(), L).all().map(l => ({ ...l, paths: [l.path] }));
  try {
    const tube = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'tube.json'), 'utf8'));
    for (const l of tube.lines) lines.push({ id: `tfl-${l.id}`, name: l.mode === 'tube' ? `${l.name} line` : l.name, paths: l.paths });
  } catch { /* no TfL lines */ }
  const wanted = ONLY ? new Set(ONLY.slice(7).split(',')) : null;
  const stations = [...L.values()].filter(v => !/sig|signal|jn|junction|siding|sdg|loop|depot|c\.s\.|gf/i.test(v.name));
  const nearestStation = p => {
    let best = '', bd = Infinity;
    for (const s of stations) {
      const d = Math.abs(s.lat - p[0]) + Math.abs(s.lon - p[1]);
      if (d < bd) { bd = d; best = s.name; }
    }
    return best;
  };

  const results = [];
  let n = 0;
  for (const line of lines) {
    if (wanted && !wanted.has(line.id)) continue;
    n++;
    console.log(`${String(n).padStart(3)} checking ${line.name}...`);
    const samples = line.paths.filter(p => p && p.length > 1).flatMap(sample);
    if (!samples.length) continue;
    // Buffer the query along our line, thinned to one point a kilometre so
    // the query stays a sensible size. Thinner than that and a twisty line
    // (the DLR round Beckton) cuts its own corners by more than the search
    // width, OSM's track is never fetched there, and the line reads as wrong
    // when it is not. The last point is always kept.
    const thin = samples.filter((_, i) => i % 2 === 0 || i === samples.length - 1);
    const poly = thin.map(p => `${p[0].toFixed(5)},${p[1].toFixed(5)}`).join(',');
    const query = `[out:json][timeout:90];way["railway"~"^(rail|subway|light_rail|narrow_gauge)$"](around:400,${poly});out geom;`;
    let data;
    try {
      data = await overpass(query);
    } catch (e) {
      console.log(`${String(n).padStart(3)} ${line.name}: Overpass failed (${e.message}), skipped`);
      continue;
    }
    // Grid of OSM segments for fast nearest-track lookups.
    const CELL = 0.002, grid = new Map();
    for (const w of (data && data.elements) || []) {
      const g = (w.geometry || []).map(q => [q.lat, q.lon]);
      for (let i = 1; i < g.length; i++) {
        const a = g[i - 1], b = g[i];
        for (let la = Math.floor(Math.min(a[0], b[0]) / CELL); la <= Math.floor(Math.max(a[0], b[0]) / CELL); la++) {
          for (let lo = Math.floor(Math.min(a[1], b[1]) / CELL); lo <= Math.floor(Math.max(a[1], b[1]) / CELL); lo++) {
            const k = `${la}:${lo}`;
            if (!grid.has(k)) grid.set(k, []);
            grid.get(k).push([a, b]);
          }
        }
      }
    }
    const off = samples.map(p => {
      const ca = Math.floor(p[0] / CELL), cb = Math.floor(p[1] / CELL);
      let best = Infinity;
      for (let a = ca - 2; a <= ca + 2; a++) for (let b = cb - 2; b <= cb + 2; b++) {
        for (const [s, e] of grid.get(`${a}:${b}`) || []) best = Math.min(best, toSegment(p, s, e));
      }
      return best;
    });
    const near = off.filter(d => d <= NEAR_M).length;
    // Stretches of consecutive points well away from any OSM track.
    const stretches = [];
    for (let i = 0; i < off.length; i++) {
      if (off[i] <= OFF_M) continue;
      let j = i, worst = 0;
      while (j < off.length && off[j] > OFF_M) { worst = Math.max(worst, off[j]); j++; }
      if (j - i >= 2) {
        stretches.push({
          from: nearestStation(samples[i]), to: nearestStation(samples[j - 1]),
          km: +((j - i) * SAMPLE_M / 1000).toFixed(1),
          // null: no OSM track found near enough to measure at all.
          worstM: Number.isFinite(worst) ? Math.round(worst) : null,
          at: samples[i].map(x => +x.toFixed(5)),
        });
      }
      i = j;
    }
    const r = {
      id: line.id, name: line.name, samples: samples.length,
      onTrackPct: Math.round(100 * near / samples.length),
      offKm: +(stretches.reduce((a, s) => a + s.km, 0)).toFixed(1),
      stretches,
    };
    results.push(r);
    const flag = r.onTrackPct < 90 || r.offKm >= 1 ? '  <-- check' : '';
    console.log(`${String(n).padStart(3)} ${line.name.padEnd(34)} ${String(r.onTrackPct).padStart(3)}% on OSM track, ` +
      `${r.offKm} km off${flag}`);
    await pause(1500);
  }

  const out = path.join(__dirname, '..', 'data', 'state', 'osm-check.json');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify({ at: new Date().toISOString(), results }, null, 1));

  const bad = results.filter(r => r.onTrackPct < 90 || r.offKm >= 1).sort((a, b) => b.offKm - a.offKm);
  console.log(`\n==== SUMMARY: ${results.length} lines checked, ${bad.length} worth a look ====`);
  for (const r of bad) {
    console.log(`\n${r.name} (${r.id}): ${r.onTrackPct}% on track, ${r.offKm} km away from OSM`);
    for (const s of r.stretches.slice(0, 6)) {
      console.log(`   ${s.km} km near ${s.from}${s.to !== s.from ? ` to ${s.to}` : ''}, ${s.worstM == null ? 'no OSM track found nearby' : `up to ${s.worstM} m off`}  [${s.at}]`);
    }
  }
  console.log(`\nFull detail: ${out}`);
})().catch(e => { console.error(e); process.exit(1); });
