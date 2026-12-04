// Builds data/stations.json: every National Rail station with its position,
// used to draw station dots along the lines.
//
// From David Wheatley's uk-railway-stations (originally Trainline EU's
// station list), under the Open Database Licence - credited on the map.
// Needs internet access. Run:
//   node scripts/build-stations.cjs
'use strict';
const fs = require('fs');
const path = require('path');
const SRC = 'https://raw.githubusercontent.com/davwheat/uk-railway-stations/main/stations.json';

(async () => {
  const r = await fetch(SRC);
  if (!r.ok) throw new Error(`${r.status} ${SRC}`);
  const rows = await r.json();
  const out = rows
    .filter(s => Number.isFinite(s.lat) && Number.isFinite(s.long))
    .map(s => [s.stationName, +s.lat.toFixed(5), +s.long.toFixed(5), s.crsCode]);
  const file = path.join(__dirname, '..', 'data', 'stations.json');
  fs.writeFileSync(file, JSON.stringify(out));
  console.log(`${out.length} stations -> data/stations.json`);
})().catch(e => { console.error(e); process.exit(1); });
