// Builds data/lines.json: the named railway routes the sidebar lists.
//
// The track network is a pure routing graph - Network Rail's VectorLinks
// carries no line names - so a named line is defined here as an ordered list
// of places it runs through. The server then walks the graph between them to
// get the real geometry, the same way it routes a train.
//
// Run:  node scripts/build-lines.cjs
'use strict';
const fs = require('fs');
const path = require('path');
const { loadLocations } = require('../src/locations.js');
const { TrackNetwork } = require('../src/track.js');

// Where the station's own name is ambiguous or differs from common usage.
const OVERRIDE = {
  'London Euston': 'EUSTON', 'London Kings Cross': 'KNGX', 'London Paddington': 'PADTON',
  'London St Pancras': 'STPX', 'London Liverpool Street': 'LIVST', 'London Waterloo': 'WATRLOO',
  'London Victoria': 'VICTRIC', 'London Marylebone': 'MARYLBN', 'Clapham Junction': 'CLPHMJC',
  'Glasgow Central': 'GLGC', 'Glasgow Queen Street': 'GLGQHL', 'Edinburgh': 'EDINBUR',
  'Penrith': 'PNTH', 'Newport': 'NWPTRTG', 'University': 'UNVRSYB',
  'Worcestershire Parkway': 'WORCPHL', 'Exeter St Davids': 'EXETRSD', 'St Austell': 'STAUSTL',
  'St Erth': 'STERTH', 'Horton-in-Ribblesdale': 'HTNRIBL', 'Bangor': 'BANGOR',
  'Gillingham (Dorset)': 'GLHM', 'Brampton (Cumbria)': 'BRMPTNC',
  'Georgemas Junction': 'GRGMASJ', 'Llandrindod': 'LLDODW', 'Dunkeld & Birnam': 'DUNKELD',
  'Arrochar & Tarbet': 'ARCHRAT',
};

const LINES = [
  ['wcml', 'West Coast Main Line', '#c0392b', ['London Euston','Milton Keynes Central','Rugby','Stafford','Crewe','Warrington Bank Quay','Wigan North Western','Preston','Lancaster','Oxenholme Lake District','Penrith','Carlisle','Lockerbie','Motherwell','Glasgow Central']],
  ['ecml', 'East Coast Main Line', '#1f6fd0', ['London Kings Cross','Stevenage','Peterborough','Grantham','Newark North Gate','Retford','Doncaster','York','Darlington','Durham','Newcastle','Morpeth','Alnmouth','Berwick-upon-Tweed','Dunbar','Edinburgh']],
  ['gwml', 'Great Western Main Line', '#0f7a5a', ['London Paddington','Reading','Didcot Parkway','Swindon','Chippenham','Bath Spa','Bristol Temple Meads']],
  ['swml', 'South Wales Main Line', '#17a673', ['Bristol Parkway','Severn Tunnel Junction','Newport','Cardiff Central','Bridgend','Port Talbot Parkway','Neath','Swansea']],
  ['mml', 'Midland Main Line', '#8e44ad', ['London St Pancras','Luton','Bedford','Wellingborough','Kettering','Market Harborough','Leicester','Loughborough','East Midlands Parkway','Derby','Chesterfield','Sheffield']],
  ['geml', 'Great Eastern Main Line', '#d35400', ['London Liverpool Street','Shenfield','Chelmsford','Colchester','Manningtree','Ipswich','Stowmarket','Diss','Norwich']],
  ['swml2', 'South Western Main Line', '#2c7a7b', ['London Waterloo','Woking','Basingstoke','Winchester','Southampton Central','Brockenhurst','Bournemouth','Poole','Dorchester South','Weymouth']],
  ['bml', 'Brighton Main Line', '#005ea5', ['London Victoria','Clapham Junction','East Croydon','Gatwick Airport','Three Bridges','Haywards Heath','Brighton']],
  ['chiltern', 'Chiltern Main Line', '#7f8c8d', ['London Marylebone','High Wycombe','Bicester North','Banbury','Leamington Spa','Solihull','Birmingham Moor Street']],
  ['xc', 'Birmingham to Bristol', '#e67e22', ['Birmingham New Street','University','Bromsgrove','Worcestershire Parkway','Cheltenham Spa','Gloucester','Bristol Parkway','Bristol Temple Meads']],
  ['wofe', 'West of England Line', '#9b59b6', ['London Waterloo','Basingstoke','Andover','Salisbury','Gillingham (Dorset)','Yeovil Junction','Axminster','Honiton','Exeter St Davids']],
  ['devon', 'Exeter to Plymouth', '#16a085', ['Exeter St Davids','Dawlish','Teignmouth','Newton Abbot','Totnes','Plymouth']],
  ['cornish', 'Cornish Main Line', '#c2185b', ['Plymouth','Liskeard','Bodmin Parkway','Par','St Austell','Truro','Redruth','Camborne','St Erth','Penzance']],
  ['settle', 'Settle and Carlisle', '#6d4c41', ['Leeds','Keighley','Skipton','Settle','Horton-in-Ribblesdale','Garsdale','Kirkby Stephen','Appleby','Langwathby','Carlisle']],
  ['nwales', 'North Wales Coast Line', '#00838f', ['Crewe','Chester','Flint','Prestatyn','Rhyl','Colwyn Bay','Llandudno Junction','Bangor','Holyhead']],
  ['cambrian', 'Cambrian Line', '#558b2f', ['Shrewsbury','Welshpool','Newtown','Caersws','Machynlleth','Borth','Aberystwyth']],
  ['hol', 'Heart of Wales Line', '#827717', ['Shrewsbury','Craven Arms','Knighton','Llandrindod','Llanwrtyd','Llandovery','Llandeilo','Llanelli','Swansea']],
  ['tpn', 'Leeds to Manchester', '#ad1457', ['Leeds','Dewsbury','Huddersfield','Stalybridge','Manchester Piccadilly']],
  ['hope', 'Hope Valley Line', '#2e7d32', ['Sheffield','Grindleford','Hathersage','Edale','Chinley','Stockport','Manchester Piccadilly']],
  ['tyne', 'Tyne Valley Line', '#4527a0', ['Newcastle','Prudhoe','Hexham','Haydon Bridge','Haltwhistle','Brampton (Cumbria)','Carlisle']],
  ['cumbrian', 'Cumbrian Coast Line', '#00695c', ['Carlisle','Wigton','Maryport','Workington','Whitehaven','Sellafield','Ravenglass','Millom','Barrow-in-Furness','Ulverston','Carnforth','Lancaster']],
  ['highland', 'Highland Main Line', '#1565c0', ['Perth','Dunkeld & Birnam','Pitlochry','Blair Atholl','Kingussie','Aviemore','Carrbridge','Inverness']],
  ['whl', 'West Highland Line', '#00897b', ['Glasgow Queen Street','Dumbarton Central','Helensburgh Upper','Arrochar & Tarbet','Ardlui','Crianlarich','Bridge of Orchy','Rannoch','Corrour','Tulloch','Roy Bridge','Spean Bridge','Fort William']],
  ['mallaig', 'Fort William to Mallaig', '#43a047', ['Fort William','Banavie','Glenfinnan','Lochailort','Arisaig','Morar','Mallaig']],
  ['farnorth', 'Far North Line', '#283593', ['Inverness','Dingwall','Invergordon','Tain','Lairg','Golspie','Helmsdale','Georgemas Junction','Thurso']],
  ['gsw', 'Glasgow South Western Line', '#b71c1c', ['Glasgow Central','Kilmarnock','Dumfries','Annan','Carlisle']],
  ['eandg', 'Edinburgh to Glasgow via Falkirk', '#ef6c00', ['Edinburgh','Linlithgow','Polmont','Falkirk High','Croy','Bishopbriggs','Glasgow Queen Street']],
];

const locations = loadLocations().tiploc;
const byName = new Map();
for (const [tpl, v] of locations) {
  const k = v.name.toLowerCase().replace(/[.']/g, '');
  if (!byName.has(k)) byName.set(k, tpl);
}
const resolve = name => {
  if (OVERRIDE[name]) return OVERRIDE[name];
  return byName.get(name.toLowerCase().replace(/[.']/g, '')) || null;
};

const track = new TrackNetwork();
const out = [];
let problems = 0;
for (const [id, name, colour, stops] of LINES) {
  const tiplocs = [];
  for (const s of stops) {
    const tpl = resolve(s);
    if (!tpl) { console.error(`  ${id}: cannot resolve "${s}"`); problems++; continue; }
    if (!locations.has(tpl)) { console.error(`  ${id}: "${s}" -> ${tpl} not in locations`); problems++; continue; }
    tiplocs.push(tpl);
  }
  let routed = 0, straight = 0;
  for (let i = 1; i < tiplocs.length; i++) {
    if (track.route('tiploc', tiplocs[i - 1], tiplocs[i])) routed++;
    else { straight++; console.error(`  ${id}: no track route ${tiplocs[i - 1]} -> ${tiplocs[i]}`); }
  }
  console.log(`${id.padEnd(10)} ${String(tiplocs.length).padStart(2)} stops, ${routed} routed, ${straight} straight  ${name}`);
  out.push({ id, name, colour, tiplocs });
}
const file = path.join(__dirname, '..', 'data', 'lines.json');
fs.writeFileSync(file, JSON.stringify(out, null, 1));
console.log(`\nWrote ${out.length} lines to data/lines.json${problems ? ` (${problems} problems)` : ''}`);
