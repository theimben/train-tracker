// Builds data/tube.json: London Underground, DLR, Elizabeth line and
// Overground route geometry and stations, from TfL's free Unified API.
//
// None of this is in Darwin or Train Movements - Underground trains do not
// report to Network Rail at all - so it is a third source, fetched once and
// cached here. Needs internet access. Run:
//   node scripts/build-tube.cjs
'use strict';
const fs = require('fs');
const path = require('path');

const MODES = 'tube,dlr,elizabeth-line,overground';
const API = 'https://api.tfl.gov.uk';

// TfL's own line colours, so the map looks like the tube map.
const COLOUR = {
  bakerloo: '#B36305', central: '#E32017', circle: '#FFD300', district: '#00782A',
  'hammersmith-city': '#F3A9BB', jubilee: '#A0A5A9', metropolitan: '#9B0056',
  northern: '#000000', piccadilly: '#003688', victoria: '#0098D4',
  'waterloo-city': '#95CDBA', dlr: '#00A4A7', 'elizabeth': '#6950A1',
  'london-overground': '#EE7C0E', liberty: '#5D6061', lioness: '#FAA61A',
  mildmay: '#0077AD', suffragette: '#5BBD72', weaver: '#823A62', windrush: '#ED1B00',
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
      paths,
    });
    console.log(`  ${line.id.padEnd(18)} ${String(paths.length).padStart(2)} paths, ` +
      `${paths.reduce((a, p) => a + p.length, 0)} points`);
  }

  const file = path.join(__dirname, '..', 'data', 'tube.json');
  fs.writeFileSync(file, JSON.stringify({ lines: out, stations }));
  console.log(`\n${out.length} lines, ${Object.keys(stations).length} stations -> data/tube.json ` +
    `(${(fs.statSync(file).size / 1024).toFixed(0)} KB)`);
})().catch(e => { console.error(e); process.exit(1); });
