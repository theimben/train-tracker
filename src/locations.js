// Loads the location lookups built by scripts/build-locations.cjs.
//
// The file holds two maps built from the same source data, because the two
// feeds name places differently: Train Movements (TRUST) reports STANOX
// codes, Darwin reports TIPLOCs.
//
//   { "stanox": { "72410": ["London Euston", 51.5, -0.1], ... },
//     "tiploc": { "EUSTON": ["London Euston", 51.5, -0.1], ... } }
//
// Files written by an earlier version were a flat STANOX map, so that shape
// is still accepted.

const fs = require('fs');
const path = require('path');

const DEFAULT_FILE = path.join(__dirname, '..', 'data', 'locations.json');

function toMap(obj) {
  const map = new Map();
  for (const [key, v] of Object.entries(obj || {})) {
    if (Array.isArray(v) && v.length >= 3) map.set(key, { name: v[0], lat: v[1], lon: v[2] });
  }
  return map;
}

function loadLocations(file = DEFAULT_FILE) {
  if (!fs.existsSync(file)) return { stanox: new Map(), tiploc: new Map() };
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return { stanox: new Map(), tiploc: new Map() };
  }
  if (data && (data.stanox || data.tiploc)) {
    return { stanox: toMap(data.stanox), tiploc: toMap(data.tiploc) };
  }
  return { stanox: toMap(data), tiploc: new Map() }; // older flat file
}

function loadJsonMap(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    delete data._source;
    return data;
  } catch {
    return {};
  }
}

const loadTocNames = (file = path.join(__dirname, '..', 'data', 'toc-codes.json')) => loadJsonMap(file);
const loadDarwinTocNames = (file = path.join(__dirname, '..', 'data', 'darwin-toc-codes.json')) => loadJsonMap(file);

module.exports = { loadLocations, loadTocNames, loadDarwinTocNames };
