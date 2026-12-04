// Lists every leg of every named line where the route along the track is
// much longer than the straight distance - the sign of the router taking a
// wrong turn. Some are real (estuaries, the Forth Bridge, Drumochter); the
// rest are worth a look. Run:  node --max-old-space-size=2500 scripts/check-routes.cjs
'use strict';
const { TrackNetwork } = require('../src/track.js');
const { loadLocations } = require('../src/locations.js');
const lines = require('../data/lines.json');
const L = loadLocations().tiploc;
const tk = new TrackNetwork();
const km = (a, b) => Math.hypot((a[0] - b[0]) * 111.2, (a[1] - b[1]) * 111.2 * Math.cos(a[0] * Math.PI / 180));
let legs = 0, flagged = 0, none = 0;
for (const l of lines) {
  for (let i = 1; i < l.tiplocs.length; i++) {
    const A = L.get(l.tiplocs[i - 1]), B = L.get(l.tiplocs[i]);
    if (!A || !B) continue;
    legs++;
    const p = tk.route('tiploc', l.tiplocs[i - 1], l.tiplocs[i]);
    const direct = km([A.lat, A.lon], [B.lat, B.lon]);
    if (!p) { none++; continue; }
    let len = 0;
    for (let k = 1; k < p.length; k++) len += km(p[k - 1], p[k]);
    if (len / Math.max(direct, 0.5) > 1.45 && len - direct > 3) {
      flagged++;
      console.log(`${(len / direct).toFixed(1)}x  ${l.name}: ${A.name} -> ${B.name}  ` +
        `(${direct.toFixed(1)} km direct, ${len.toFixed(1)} km by rail)`);
    }
  }
}
console.log(`\n${legs} legs, ${flagged} flagged, ${none} with no route (those skip to the next station)`);
