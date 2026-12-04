// Builds data/tube.json: London Underground, DLR, Elizabeth line,
// Overground and Tram lines and stations.
//
// Which lines exist and which stations they serve come from TfL's free
// Unified API. TfL's own "lineStrings" are only straight lines from station
// to station, though, which looks badly wrong on anything that curves - the
// DLR especially - so the drawn geometry comes from Oliver O'Brien's
// tfl_lines.json, traced from OpenStreetMap (ODbL; the map already credits
// OpenStreetMap contributors). TfL's lines are kept only as a fallback for a
// line that dataset does not have.
//
// None of this is in Darwin or Train Movements - Underground trains do not
// report to Network Rail at all - so it is a third source, fetched once and
// cached here. Needs internet access. Run:
//   node scripts/build-tube.cjs
'use strict';
const fs = require('fs');
const path = require('path');

const MODES = 'tube,dlr,elizabeth-line,overground,tram';
const API = 'https://api.tfl.gov.uk';
const GEOMETRY = 'https://raw.githubusercontent.com/oobrien/vis/master/tubecreature/data/tfl_lines.json';
const YEAR = new Date().getFullYear();

// TfL's line ids against the names the geometry dataset uses. The six
// Overground lines are one "London Overground" there, so they are sorted out
// by which stations each segment joins.
const GEO_NAME = {
  bakerloo: 'Bakerloo', central: 'Central', circle: 'Circle', district: 'District',
  'hammersmith-city': 'Hammersmith & City', jubilee: 'Jubilee', metropolitan: 'Metropolitan',
  northern: 'Northern', piccadilly: 'Piccadilly', victoria: 'Victoria',
  'waterloo-city': 'Waterloo & City', dlr: 'DLR', elizabeth: 'Elizabeth line', tram: 'Tramlink',
};
const OVERGROUND = new Set(['liberty', 'lioness', 'mildmay', 'suffragette', 'weaver', 'windrush']);

// TfL's own line colours, so the map looks like the tube map.
const COLOUR = {
  bakerloo: '#B36305', central: '#E32017', circle: '#FFD300', district: '#00782A',
  'hammersmith-city': '#F3A9BB', jubilee: '#A0A5A9', metropolitan: '#9B0056',
  northern: '#000000', piccadilly: '#003688', victoria: '#0098D4',
  'waterloo-city': '#95CDBA', dlr: '#00A4A7', 'elizabeth': '#6950A1',
  'london-overground': '#EE7C0E', liberty: '#5D6061', lioness: '#FAA61A',
  mildmay: '#0077AD', suffragette: '#5BBD72', weaver: '#823A62', windrush: '#ED1B00',
  tram: '#5FB526',
};

const get = async url => {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r.json();
};
const pause = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const lines = await get(`${API}/Line/Mode/${MODES}`);
  console.log(`${lines.length} lines: ${lines.map(l => l.id).join(', ')}`);

  const out = [];
  const stations = {};
  for (const line of lines) {
    const paths = [];
    const seen = new Set();
    const places = new Set();
    const ids = new Set();
    const stops = new Map();      // the line's own stations, for dots on the map
    // Both directions: a branch can appear in only one of them.
    for (const dir of ['outbound', 'inbound']) {
      let seq;
      try {
        seq = await get(`${API}/Line/${line.id}/Route/Sequence/${dir}?serviceTypes=Regular`);
      } catch (e) {
        console.error(`  ${line.id} ${dir}: ${e.message}`);
        continue;
      }
      for (const raw of seq.lineStrings || []) {
        let geo;
        try { geo = JSON.parse(raw); } catch { continue; }
        // GeoJSON order is [lon, lat]; everything here is [lat, lon].
        for (const pathPts of geo) {
          const pts = pathPts.map(([lon, lat]) => [+lat.toFixed(5), +lon.toFixed(5)]);
          if (pts.length < 2) continue;
          const key = `${pts[0]}|${pts[pts.length - 1]}|${pts.length}`;
          if (seen.has(key)) continue;
          seen.add(key);
          paths.push(pts);
        }
      }
      for (const s of seq.stations || []) {
        if (s.lat && s.lon && s.id) {
          stations[s.id] = { name: s.name, lat: +s.lat.toFixed(5), lon: +s.lon.toFixed(5) };
          ids.add(s.id);
          stops.set(s.id, [String(s.name).replace(/\s+(?:Underground|DLR|Rail|Overground|Tram)\s+(?:Station|Stop)$/i, '')
            .replace(/\s+(?:Station|Tram Stop)$/i, '').trim(), +s.lat.toFixed(5), +s.lon.toFixed(5)]);
          if (s.icsId) ids.add(String(s.icsId));
          if (s.stationId) ids.add(String(s.stationId));
          if (s.topMostParentId) ids.add(String(s.topMostParentId));
          places.add(String(s.name).replace(/\s+(?:Underground|DLR|Rail|Overground)\s+Station$/i, '')
            .replace(/\s+Station$/i, '').trim());
        }
      }
      await pause(250);   // stay well inside the unauthenticated rate limit
    }
    if (!paths.length) { console.error(`  ${line.id}: no geometry, skipped`); continue; }
    out.push({
      id: line.id,
      name: line.name,
      mode: line.modeName,
      colour: COLOUR[line.id] || '#555555',
      places: [...places].sort(),
      stationIds: [...ids],
      stations: [...stops.values()],
      paths,
    });

  }

  // ---- real track geometry -------------------------------------------
  const geo = await get(GEOMETRY);
  const live = l => (l.opened == null || l.opened <= YEAR) && (l.closed == null || l.closed > YEAR);
  const toLatLon = coords => coords.map(([lon, lat]) => [+lat.toFixed(5), +lon.toFixed(5)]);
  // Nearest known station to a point, for segments that carry no ids.
  const stationList = Object.entries(stations);
  const nearestId = ([lat, lon]) => {
    let best = null, bd = Infinity;
    for (const [id, st] of stationList) {
      const d = Math.hypot((st.lat - lat) * 111, (st.lon - lon) * 69);
      if (d < bd) { bd = d; best = id; }
    }
    return bd < 0.4 ? best : null;
  };
  // Mean distance, in km, from points along a segment to a set of paths.
  const kmTo = ([lat, lon], [a, b]) => {
    const kx = 69, ky = 111;
    const ax = a[1] * kx, ay = a[0] * ky, bx = b[1] * kx, by = b[0] * ky, px = lon * kx, py = lat * ky;
    const dx = bx - ax, dy = by - ay, len = dx * dx + dy * dy;
    const t = len ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len)) : 0;
    return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
  };
  const alongside = (pts, paths) => {
    const step = Math.max(1, Math.floor(pts.length / 12));
    let sum = 0, n = 0;
    for (let i = 0; i < pts.length; i += step) {
      let best = Infinity;
      for (const p of paths) for (let j = 1; j < p.length; j++) best = Math.min(best, kmTo(pts[i], [p[j - 1], p[j]]));
      sum += best; n++;
    }
    return n && sum / n < 0.45;
  };
  for (const line of out) line.tflPaths = line.paths;

  const byLine = new Map();       // our line id -> [path]
  const segments = {};            // "line|sidA|sidB" -> path, for placing trains
  const add = (id, pts) => { if (!byLine.has(id)) byLine.set(id, []); byLine.get(id).push(pts); };
  for (const f of geo.features) {
    if (!f.geometry || f.geometry.type !== 'LineString') continue;
    const pts = toLatLon(f.geometry.coordinates);
    if (pts.length < 2) continue;
    for (const l of (f.properties && f.properties.lines) || []) {
      if (!live(l)) continue;
      const a = l.start_sid || nearestId(pts[0]);
      const b = l.end_sid || nearestId(pts[pts.length - 1]);
      if (l.name === 'London Overground') {
        // Whichever named Overground lines serve both ends of the segment.
        // Station codes do not always agree between the two sources, and a
        // segment's ends are not always at a station, so sort these by
        // shape instead: a segment belongs to every Overground line whose
        // station-to-station route it runs alongside. Shared track - the
        // Mildmay and Windrush through Highbury, say - goes to both.
        for (const line of out) {
          if (!OVERGROUND.has(line.id)) continue;
          if (alongside(pts, line.tflPaths)) add(line.id, pts);
        }
        continue;
      }
      const id = Object.keys(GEO_NAME).find(k => GEO_NAME[k] === l.name);
      if (!id) continue;
      add(id, pts);
      if (a && b) segments[`${id}|${a}|${b}`] = pts;
    }
  }
  for (const line of out) {
    const real = byLine.get(line.id);
    if (real && real.length) {
      line.paths = real;
      line.source = 'osm';
    } else {
      line.source = 'tfl';
    }
    console.log(`  ${line.id.padEnd(18)} ${line.source === 'osm' ? 'track geometry' : 'TfL straight lines'}, ` +
      `${line.paths.length} pieces, ${line.paths.reduce((n, p) => n + p.length, 0)} points`);
    delete line.stationIds;
    delete line.tflPaths;
  }

  const file = path.join(__dirname, '..', 'data', 'tube.json');
  fs.writeFileSync(file, JSON.stringify({ lines: out, stations, segments }));
  console.log(`\n${out.length} lines, ${Object.keys(stations).length} stations -> data/tube.json ` +
    `(${(fs.statSync(file).size / 1024).toFixed(0)} KB)`);
})().catch(e => { console.error(e); process.exit(1); });
