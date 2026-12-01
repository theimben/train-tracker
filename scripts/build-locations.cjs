// Builds data/locations.json: STANOX -> [name, lat, lon]
//
// TRUST reports locations as STANOX codes, which have no coordinates. This
// script joins reference data that does. Sources, best first:
//
//   1. BPLAN Geography (covers junctions and other timing points, not just stations)
//        npm run build-locations -- --bplan path\to\PIF20260710570710068.txt
//
//   2. CORPUS + NaPTAN (stations only, but both are easy to get)
//        npm run build-locations -- --corpus path\to\CORPUSExtract.json --naptan path\to\Stops.csv
//        (NaPTAN Stops.csv or the older RailReferences.csv both work)
//
// Compressed .gz files are read directly - no need to unzip them first.
// Run with no arguments and it goes looking for the BPLAN file itself.
// Coordinates are converted from OS National Grid (EPSG:27700) to WGS84 lat/lon.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const readline = require('readline');
const proj4 = require('proj4');

proj4.defs('EPSG:27700', '+proj=tmerc +lat_0=49 +lon_0=-2 +k=0.9996012717 +x_0=400000 +y_0=-100000 +ellps=airy ' +
  '+towgs84=446.448,-125.157,542.06,0.15,0.247,0.842,-20.489 +units=m +no_defs');
const toWgs84 = proj4('EPSG:27700', 'WGS84');

const DATA_DIR = path.join(__dirname, '..', 'data');
const OUT_FILE = path.join(DATA_DIR, 'locations.json');

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : null;
}

const isGz = f => /\.gz$/i.test(f);

// Whole-file read, transparently un-gzipping. For the smaller reference files.
function readText(file, encoding = 'utf8') {
  const buf = fs.readFileSync(file);
  return (isGz(file) ? zlib.gunzipSync(buf) : buf).toString(encoding);
}

// Line-by-line read, transparently un-gzipping. BPLAN is ~90MB and 1.2M lines,
// so it is streamed rather than held in memory.
function eachLine(file, onLine) {
  return new Promise((resolve, reject) => {
    let stream = fs.createReadStream(file);
    stream.on('error', reject);
    if (isGz(file)) {
      const gunzip = zlib.createGunzip();
      gunzip.on('error', e => reject(new Error(
        `Could not un-compress ${path.basename(file)} (${e.message}). ` +
        'If it is a .zip rather than a .gz, extract it first.')));
      stream = stream.pipe(gunzip);
    }
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    rl.on('line', onLine);
    rl.on('close', resolve);
    rl.on('error', reject);
  });
}

// Two lookups from the same data: TRUST reports STANOX, Darwin reports TIPLOC.
const outStanox = new Map(); // stanox -> [name, lat, lon]
const outTiploc = new Map(); // tiploc -> [name, lat, lon]
const stats = {};

function titleCase(s) {
  return s.toLowerCase().replace(/\b([a-z])/g, c => c.toUpperCase()).replace(/\s+/g, ' ').trim();
}

// OS National Grid covers roughly 0-700000 east and 0-1300000 north.
// BPLAN uses 999999,999999 (and other out-of-range values) to mean
// "position not known", so anything outside the grid is discarded rather
// than rescaled - a rescaled placeholder lands somewhere real and wrong.
// BPLAN also carries junk coordinates that sit inside the grid: "1,1",
// and values that convert to the North Sea or the Atlantic. The box below
// is the GB rail network with a little room - Penzance 50.12, Thurso 58.59,
// Mallaig -5.83, Lowestoft 1.75 - so anything outside it is bad data.
function convert(easting, northing) {
  const e = Number(easting), n = Number(northing);
  if (!(e >= 1000 && n >= 1000 && e <= 700000 && n <= 1300000)) return null;
  const [lon, lat] = toWgs84.forward([e, n]);
  if (lat < 49.9 || lat > 58.9 || lon < -6.5 || lon > 1.9) return null;
  // East of 1 degree there is only East Anglia and east Kent; anything else
  // at that longitude is in the North Sea.
  if (lon > 1 && (lat < 51 || lat > 53.1)) return null;
  return [Math.round(lat * 1e5) / 1e5, Math.round(lon * 1e5) / 1e5];
}

function add(stanox, tiploc, name, coords, source) {
  if (!coords) return;
  const entry = [name, coords[0], coords[1]];
  if (stanox && stanox !== '00000' && !outStanox.has(stanox)) {
    outStanox.set(stanox, entry);
    stats[source] = (stats[source] || 0) + 1;
  }
  if (tiploc && !outTiploc.has(tiploc)) outTiploc.set(tiploc, entry);
}

function parseCsv(text) {
  const rows = [];
  let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell.replace(/\r$/, '')); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

// ---------------------------------------------------------------- build

async function build({ bplanFile, corpusFile, naptanFile }) {
  const tiplocToStanox = new Map();
  const stanoxName = new Map();

  if (corpusFile) {
    const raw = JSON.parse(readText(corpusFile));
    for (const r of (raw.TIPLOCDATA || raw)) {
      const stanox = String(r.STANOX || '').trim();
      const tiploc = String(r.TIPLOC || '').trim();
      if (!stanox) continue;
      if (tiploc) tiplocToStanox.set(tiploc, stanox);
      const name = String(r.NLCDESC || '').trim();
      if (name && !stanoxName.has(stanox)) stanoxName.set(stanox, titleCase(name));
    }
    console.log(`CORPUS: ${tiplocToStanox.size} TIPLOCs with STANOX`);
  }

  if (bplanFile) {
    // LOC field layout: 0 LOC, 1 action, 2 TIPLOC, 3 name, 4 start date,
    // 5 end date, 6 easting, 7 northing, 8 timing point type, 9 zone, 10 STANOX.
    const now = Date.now();
    const expired = d => {
      const m = (d || '').trim().match(/^(\d{2})-(\d{2})-(\d{4})/);
      return m ? Date.UTC(+m[3], +m[2] - 1, +m[1]) < now : false;
    };
    let locs = 0, skippedExpired = 0, lines = 0;
    const byTiploc = new Map();  // tiploc -> { name, stanox, coords }
    const links = [];            // [fromTiploc, toTiploc, metres]

    await eachLine(bplanFile, line => {
      lines++;
      if (lines % 250000 === 0) process.stdout.write(`  read ${(lines / 1000).toFixed(0)}k lines...\r`);

      if (line.startsWith('LOC\t')) {
        const f = line.split('\t');
        if (f.length < 11) return; // truncated row
        locs++;
        const [, , tiplocRaw, name, , endDate, easting, northing, , , stanoxRaw] = f;
        if (expired(endDate)) { skippedExpired++; return; }
        const tiploc = (tiplocRaw || '').trim().toUpperCase();
        if (!tiploc || byTiploc.has(tiploc)) return;
        byTiploc.set(tiploc, {
          name: titleCase(name || tiploc),
          stanox: (stanoxRaw || '').trim() || tiplocToStanox.get(tiploc),
          coords: convert(easting, northing),
        });
        return;
      }

      // NWK: 2 from TIPLOC, 3 to TIPLOC, 4 running line, 10 distance in metres.
      if (line.startsWith('NWK\t')) {
        const f = line.split('\t');
        if (f.length < 11) return;
        const metres = Number(f[10]);
        if (!metres || f[4] === 'BUS') return; // bus links are not track
        links.push([f[2].trim().toUpperCase(), f[3].trim().toUpperCase(), metres]);
      }
    });
    process.stdout.write(' '.repeat(44) + '\r');

    // BPLAN also holds coordinates that are inside Great Britain but simply
    // wrong (a Manchester depot placed in the North Sea). Those cannot be
    // spotted from the number alone, so each location is checked against its
    // neighbours: the straight line between two places can never be longer
    // than the track connecting them. A location that fails against every
    // neighbour it has is the one in the wrong place.
    const km = (a, b) => {
      const R = 6371, toR = Math.PI / 180;
      const dLat = (b[0] - a[0]) * toR, dLon = (b[1] - a[1]) * toR;
      const h = Math.sin(dLat / 2) ** 2 +
        Math.cos(a[0] * toR) * Math.cos(b[0] * toR) * Math.sin(dLon / 2) ** 2;
      return 2 * R * Math.asin(Math.sqrt(h));
    };
    const checked = new Map(); // tiploc -> { ok, bad }
    const tally = (t, ok) => {
      const c = checked.get(t) || { ok: 0, bad: 0 };
      c[ok ? 'ok' : 'bad']++;
      checked.set(t, c);
    };
    for (const [from, to, metres] of links) {
      const a = byTiploc.get(from), b = byTiploc.get(to);
      if (!a || !b || !a.coords || !b.coords) continue;
      const straight = km(a.coords, b.coords) * 1000;
      // Allow generous slack for rounding and for links recorded short.
      const plausible = straight <= Math.max(metres * 1.5, metres + 3000);
      tally(from, plausible);
      tally(to, plausible);
    }

    let misplaced = 0;
    for (const [tiploc, loc] of byTiploc) {
      if (!loc.coords) continue;
      const c = checked.get(tiploc);
      if (c && c.ok === 0 && c.bad > 0) { loc.coords = null; misplaced++; continue; }
      add(loc.stanox, tiploc, stanoxName.get(loc.stanox) || loc.name, loc.coords, 'bplan');
    }

    // Some TIPLOCs Darwin uses have no position of their own - CLPHMJN
    // (Clapham Junction) is one - while sibling TIPLOCs for the same place
    // do. They share a STANOX, which identifies the location, so borrow it.
    let borrowed = 0;
    for (const [tiploc, loc] of byTiploc) {
      if (loc.coords || outTiploc.has(tiploc)) continue;
      const at = loc.stanox && outStanox.get(loc.stanox);
      if (!at) continue;
      outTiploc.set(tiploc, at);
      borrowed++;
    }
    if (borrowed) console.log(`BPLAN: ${borrowed.toLocaleString()} TIPLOCs positioned from a sibling`);

    // Still-unplaced TIPLOCs usually sit on the line between two places we do
    // know, and NWK gives the track distance to each. That fixes the position
    // along the line between them. Repeat a few times so a newly placed
    // location can in turn place its own neighbours.
    const neighbours = new Map();
    for (const [from, to, metres] of links) {
      if (!neighbours.has(from)) neighbours.set(from, []);
      if (!neighbours.has(to)) neighbours.set(to, []);
      neighbours.get(from).push([to, metres]);
      neighbours.get(to).push([from, metres]);
    }
    let interpolated = 0;
    for (let round = 0; round < 4; round++) {
      let placedThisRound = 0;
      for (const [tiploc, loc] of byTiploc) {
        if (outTiploc.has(tiploc)) continue;
        const known = (neighbours.get(tiploc) || [])
          .map(([other, metres]) => ({ at: outTiploc.get(other), metres }))
          .filter(n => n.at && n.metres > 0);
        if (known.length < 2) continue;
        // Take the two nearest along the track, and sit between them.
        known.sort((a, b) => a.metres - b.metres);
        const [a, b] = known;
        const total = a.metres + b.metres;
        if (!total || total > 50000) continue; // implausibly far apart
        const f = a.metres / total;
        const lat = a.at[1] + (b.at[1] - a.at[1]) * f;
        const lon = a.at[2] + (b.at[2] - a.at[2]) * f;
        outTiploc.set(tiploc, [loc.name, Math.round(lat * 1e5) / 1e5, Math.round(lon * 1e5) / 1e5]);
        if (loc.stanox && !outStanox.has(loc.stanox)) {
          outStanox.set(loc.stanox, outTiploc.get(tiploc));
        }
        interpolated++; placedThisRound++;
      }
      if (!placedThisRound) break;
    }
    if (interpolated) console.log(`BPLAN: ${interpolated.toLocaleString()} TIPLOCs placed between their neighbours`);

    console.log(`BPLAN: ${lines.toLocaleString()} lines, ${locs.toLocaleString()} locations` +
      (skippedExpired ? `, ${skippedExpired.toLocaleString()} closed` : '') +
      (misplaced ? `, ${misplaced.toLocaleString()} with bad coordinates` : ''));
  }

  if (naptanFile) {
    if (!corpusFile) console.warn('NaPTAN needs --corpus as well, to map TIPLOC to STANOX.');
    const rows = parseCsv(readText(naptanFile).replace(/^﻿/, ''));
    const head = rows.shift().map(h => h.trim().toLowerCase());
    const col = (...names) => names.map(n => head.indexOf(n)).find(i => i > -1) ?? -1;
    // Handles the older RailReferences.csv and the current NaPTAN Stops.csv
    // (where rail stations have ATCO codes "9100" + TIPLOC).
    const iT = col('tiploccode'), iA = col('atcocode');
    const iN = col('stationname', 'commonname'), iE = col('easting'), iNo = col('northing');
    if ((iT === -1 && iA === -1) || iE === -1 || iNo === -1) {
      throw new Error(`Unexpected NaPTAN columns: ${head.join(', ')}`);
    }
    for (const r of rows) {
      let tiploc = iT > -1 ? (r[iT] || '').trim() : '';
      if (!tiploc && iA > -1 && /^9100/.test(r[iA] || '')) tiploc = r[iA].trim().slice(4);
      const stanox = tiplocToStanox.get(tiploc);
      if (!stanox && !tiploc) continue;
      const name = (r[iN] || '').replace(/ Rail Station$/, '').trim() || stanoxName.get(stanox);
      add(stanox, tiploc, name, convert(r[iE], r[iNo]), 'naptan');
    }
  }

  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(OUT_FILE, JSON.stringify({
    stanox: Object.fromEntries([...outStanox].sort()),
    tiploc: Object.fromEntries([...outTiploc].sort()),
  }));
  console.log(`\nWrote ${outStanox.size.toLocaleString()} locations by STANOX (for Train Movements)` +
    ` and ${outTiploc.size.toLocaleString()} by TIPLOC (for Darwin).`);
  if (outStanox.size < 1000) {
    console.log('That looks low for a full BPLAN extract - check you picked the right file.');
  } else {
    console.log('Done. You can now run start-live.cmd to see real trains.');
  }
}

// ------------------------------------------------- find the file ourselves

function looksLikeBplan(name) {
  return /^(PIF|BPLAN).*\.txt(\.gz)?$/i.test(name);
}

function findCandidates() {
  const home = process.env.USERPROFILE || process.env.HOME || '.';
  const dirs = [
    process.cwd(),
    path.join(__dirname, '..'),
    path.join(home, 'Downloads'), path.join(home, 'Desktop'), path.join(home, 'Documents'),
    path.join(home, 'OneDrive', 'Downloads'), path.join(home, 'OneDrive', 'Desktop'),
    path.join(home, 'OneDrive', 'Documents'),
  ];
  const found = [], seen = new Set();
  for (const dir of dirs) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (!looksLikeBplan(name)) continue;
      const full = path.join(dir, name);
      if (seen.has(full.toLowerCase())) continue;
      try {
        const st = fs.statSync(full);
        if (!st.isFile() || st.size < 1024) continue;
        seen.add(full.toLowerCase());
        found.push({ full, size: st.size, mtime: st.mtimeMs });
      } catch { /* unreadable, skip */ }
    }
  }
  return found.sort((a, b) => b.mtime - a.mtime);
}

const size = n => n >= 1048576 ? (n / 1048576).toFixed(0) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB';

async function main() {
  const bplanFile = arg('bplan');
  const corpusFile = arg('corpus');
  const naptanFile = arg('naptan');

  if (bplanFile || naptanFile) {
    for (const f of [bplanFile, corpusFile, naptanFile].filter(Boolean)) {
      if (!fs.existsSync(f)) throw new Error(`Could not find file: ${f}`);
    }
    return build({ bplanFile, corpusFile, naptanFile });
  }

  const found = findCandidates();
  let chosen = '';

  if (found.length === 1) {
    chosen = found[0].full;
    console.log('Found your BPLAN file:');
    console.log('  ' + chosen + '  (' + size(found[0].size) + ')');
  } else {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const ask = q => new Promise(res => rl.question(q, a => res(a.trim())));
    if (found.length > 1) {
      console.log('Found more than one possible BPLAN file:\n');
      found.forEach((f, i) => console.log(`  ${i + 1}. ${f.full}  (${size(f.size)})`));
      console.log('');
      while (!chosen) {
        const a = await ask(`Which one? Type 1-${found.length}, or paste a different path: `);
        const n = Number(a);
        if (n >= 1 && n <= found.length) chosen = found[n - 1].full;
        else if (a) chosen = a.replace(/^["']|["']$/g, '');
      }
    } else {
      console.log('I could not find a BPLAN file in your Downloads, Desktop or Documents.\n');
      console.log('It comes from the Rail Data Marketplace product "BPLAN Geography"');
      console.log('and is named something like PIF20260710570710068.txt or .txt.gz\n');
      while (!chosen) {
        const a = await ask('Paste the full path to it: ');
        if (a) chosen = a.replace(/^["']|["']$/g, '');
      }
    }
    rl.close();
  }

  if (!fs.existsSync(chosen)) throw new Error(`Could not find that file:\n  ${chosen}`);
  console.log('\nReading it now. A full extract takes a minute or so...\n');
  return build({ bplanFile: chosen, corpusFile, naptanFile });
}

main().catch(e => {
  console.error('\n' + e.message);
  process.exit(1);
});
