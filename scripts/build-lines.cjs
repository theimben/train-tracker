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
  'London Bridge': 'LNDNBDC', 'St Albans City': 'STALBCY', 'Willesden Junction': 'WLSDJHL',
  'Tamworth': 'TMWTHHL', 'Upminster': 'UPMNSTR', 'Liverpool Lime Street': 'LVRPLSH', 'Mansfield': 'MFLDTWN',
  'Aberdare': 'ABDARE',
};

const LINES = [
  ['@group', 'Main lines'],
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
  ['@group', 'London & South East'],
  ['wloo-rdg', 'Waterloo to Reading', '#1565c0', ['London Waterloo','Clapham Junction','Richmond','Twickenham','Feltham','Staines','Egham','Virginia Water','Ascot','Bracknell','Wokingham','Reading']],
  ['chertsey', 'Chertsey Loop', '#ef6c00', ['Weybridge','Addlestone','Chertsey','Virginia Water']],
  ['windsor', 'Windsor Line', '#6a1b9a', ['London Waterloo','Richmond','Twickenham','Staines','Windsor & Eton Riverside']],
  ['hounslow', 'Hounslow Loop', '#00838f', ['London Waterloo','Barnes','Brentford','Hounslow','Feltham']],
  ['kingston', 'Kingston Loop', '#2e7d32', ['London Waterloo','Wimbledon','Kingston','Twickenham']],
  ['shepperton', 'Shepperton Branch', '#8d6e63', ['Twickenham','Strawberry Hill','Hampton','Sunbury','Shepperton']],
  ['pompey', 'Portsmouth Direct Line', '#ad1457', ['Woking','Guildford','Haslemere','Petersfield','Havant','Portsmouth Harbour']],
  ['newguildford', 'New Guildford Line', '#5d4037', ['Surbiton','Claygate','Oxshott','Effingham Junction','Horsley','Guildford']],
  ['alton', 'Alton Line', '#827717', ['Brookwood','Aldershot','Farnham','Bentley','Alton']],
  ['northdowns', 'North Downs Line', '#00695c', ['Reading','Wokingham','Guildford','Dorking','Reigate','Redhill']],
  ['chatham', 'Chatham Main Line', '#283593', ['London Victoria','Bromley South','Rochester','Chatham','Gillingham (Kent)','Faversham','Canterbury East','Dover Priory']],
  ['seml', 'South Eastern Main Line', '#b71c1c', ['London Charing Cross','London Bridge','Sevenoaks','Tonbridge','Ashford International','Folkestone Central','Dover Priory']],
  ['hastings', 'Hastings Line', '#4527a0', ['Tonbridge','Tunbridge Wells','Wadhurst','Battle','Hastings']],
  ['eastcoastway', 'East Coastway', '#c2185b', ['Brighton','Lewes','Polegate','Eastbourne','Bexhill','Hastings']],
  ['westcoastway', 'West Coastway', '#0f7a5a', ['Brighton','Hove','Worthing','Barnham','Chichester','Havant','Portsmouth Harbour']],
  ['arunvalley', 'Arun Valley Line', '#e67e22', ['Horsham','Pulborough','Arundel','Barnham']],
  ['marshlink', 'Marshlink Line', '#7f8c8d', ['Ashford International','Rye','Hastings']],
  ['hs1', 'High Speed 1', '#d32f2f', ['London St Pancras','Stratford International','Ebbsfleet International','Ashford International']],
  ['thameslink', 'Thameslink', '#1f6fd0', ['Bedford','Luton','St Albans City','London St Pancras','London Blackfriars','East Croydon','Gatwick Airport','Brighton']],
  ['hertfordloop', 'Hertford Loop', '#558b2f', ['Finsbury Park','Gordon Hill','Hertford North','Watton-at-Stone','Stevenage']],
  ['waml', 'West Anglia Main Line', '#00897b', ['London Liverpool Street','Tottenham Hale','Broxbourne','Bishops Stortford','Audley End','Cambridge']],
  ['hertfordeast', 'Hertford East Branch', '#9b59b6', ['Broxbourne','Ware','Hertford East']],
  ['fenline', 'Fen Line', '#16a085', ['Cambridge','Ely','Downham Market','Kings Lynn']],
  ['nll', 'North London Line', '#e65100', ['Richmond','Gunnersbury','Willesden Junction','Camden Road','Highbury & Islington','Stratford']],
  ['goblin', 'Gospel Oak to Barking', '#ff8f00', ['Gospel Oak','Walthamstow Queens Road','Barking']],
  ['watforddc', 'Watford DC Line', '#6d4c41', ['London Euston','Willesden Junction','Harrow & Wealdstone','Watford Junction']],
  ['abbey', 'Abbey Line', '#43a047', ['Watford Junction','St Albans Abbey']],
  ['marstonvale', 'Marston Vale Line', '#795548', ['Bletchley','Woburn Sands','Bedford']],
  ['aylesbury', 'Aylesbury Line', '#455a64', ['London Marylebone','Amersham','Aylesbury','Aylesbury Vale Parkway']],
  ['c2c', 'Essex Thameside', '#8e24aa', ['London Fenchurch Street','Barking','Upminster','Basildon','Southend Central','Shoeburyness']],
  ['cotswold', 'Cotswold Line', '#689f38', ['Oxford','Charlbury','Moreton-in-Marsh','Evesham','Worcester Shrub Hill','Great Malvern','Hereford']],
  ['goldenvalley', 'Golden Valley Line', '#fbc02d', ['Swindon','Kemble','Stroud','Gloucester']],
  ['cherwell', 'Oxford to Banbury', '#5e35b1', ['Didcot Parkway','Oxford','Banbury','Leamington Spa']],

  ['@group', 'Midlands & North'],
  ['crosscity', 'Cross City Line', '#c62828', ['Lichfield Trent Valley','Sutton Coldfield','Birmingham New Street','University','Longbridge','Redditch']],
  ['bhamleeds', 'Birmingham to Leeds', '#1976d2', ['Birmingham New Street','Tamworth','Burton-on-Trent','Derby','Chesterfield','Sheffield','Wakefield Westgate','Leeds']],
  ['chatmoss', 'Liverpool to Manchester', '#00acc1', ['Liverpool Lime Street','Newton-le-Willows','Manchester Oxford Road','Manchester Piccadilly']],
  ['clc', 'Cheshire Lines', '#7cb342', ['Liverpool Lime Street','Widnes','Warrington Central','Manchester Oxford Road']],
  ['calder', 'Calder Valley Line', '#f4511e', ['Leeds','Bradford Interchange','Halifax','Hebden Bridge','Rochdale','Manchester Victoria']],
  ['airedale', 'Airedale Line', '#039be5', ['Leeds','Shipley','Keighley','Skipton']],
  ['wharfedale', 'Wharfedale Line', '#8e63c8', ['Leeds','Guiseley','Ilkley']],
  ['harrogate', 'Harrogate Line', '#00796b', ['Leeds','Harrogate','York']],
  ['yorkscarb', 'York to Scarborough', '#546e7a', ['York','Malton','Scarborough']],
  ['eskvalley', 'Esk Valley Line', '#33691e', ['Middlesbrough','Battersby','Whitby']],
  ['durhamcoast', 'Durham Coast Line', '#4e342e', ['Newcastle','Sunderland','Hartlepool','Middlesbrough']],
  ['teesvalley', 'Tees Valley Line', '#0277bd', ['Darlington','Middlesbrough','Saltburn']],
  ['hull', 'Doncaster to Hull', '#ad1457', ['Doncaster','Goole','Brough','Hull']],
  ['sheflincoln', 'Sheffield to Lincoln', '#5d4037', ['Sheffield','Worksop','Retford','Lincoln']],
  ['robinhood', 'Robin Hood Line', '#2e7d32', ['Nottingham','Mansfield','Worksop']],
  ['blackpool', 'Manchester to Blackpool', '#d81b60', ['Manchester Piccadilly','Bolton','Preston','Blackpool North']],
  ['windermere', 'Windermere Branch', '#00838f', ['Oxenholme Lake District','Kendal','Windermere']],

  ['@group', 'East Anglia'],
  ['eastsuffolk', 'East Suffolk Line', '#6d4c41', ['Ipswich','Woodbridge','Saxmundham','Lowestoft']],
  ['wherry', 'Wherry Lines', '#0288d1', ['Norwich','Acle','Great Yarmouth']],
  ['bittern', 'Bittern Line', '#43a047', ['Norwich','North Walsham','Sheringham']],
  ['breckland', 'Breckland Line', '#f57c00', ['Norwich','Thetford','Ely','Cambridge']],
  ['ipswcam', 'Ipswich to Cambridge', '#7b1fa2', ['Ipswich','Stowmarket','Bury St Edmunds','Newmarket','Cambridge']],
  ['sunshine', 'Sunshine Coast Line', '#fbc02d', ['Colchester','Clacton-on-Sea']],

  ['@group', 'Wales & West'],
  ['marches', 'Marches Line', '#00695c', ['Newport','Abergavenny','Hereford','Craven Arms','Shrewsbury']],
  ['rhymney', 'Rhymney Line', '#c62828', ['Cardiff Central','Caerphilly','Bargoed','Rhymney']],
  ['treherbert', 'Treherbert Line', '#1565c0', ['Cardiff Central','Pontypridd','Treorchy','Treherbert']],
  ['merthyr', 'Merthyr Line', '#2e7d32', ['Cardiff Central','Pontypridd','Merthyr Tydfil']],
  ['aberdare', 'Aberdare Line', '#ef6c00', ['Pontypridd','Aberdare']],
  ['westwales', 'West Wales Line', '#6a1b9a', ['Swansea','Llanelli','Carmarthen','Whitland','Haverfordwest','Milford Haven']],
  ['pembroke', 'Pembroke Dock Line', '#00897b', ['Whitland','Tenby','Pembroke Dock']],
  ['conwyvalley', 'Conwy Valley Line', '#558b2f', ['Llandudno Junction','Betws-y-Coed','Blaenau Ffestiniog']],
  ['borderlands', 'Borderlands Line', '#5e35b1', ['Wrexham Central','Buckley','Bidston']],
  ['severnbeach', 'Severn Beach Line', '#0097a7', ['Bristol Temple Meads','Clifton Down','Avonmouth','Severn Beach']],
  ['wessex', 'Heart of Wessex Line', '#8d6e63', ['Bristol Temple Meads','Bath Spa','Westbury','Castle Cary','Yeovil Pen Mill','Dorchester West','Weymouth']],
  ['bristolexeter', 'Bristol to Exeter', '#1e88e5', ['Bristol Temple Meads','Weston-super-Mare','Taunton','Tiverton Parkway','Exeter St Davids']],
  ['avocet', 'Avocet Line', '#e53935', ['Exeter St Davids','Exeter Central','Exmouth']],
  ['tarka', 'Tarka Line', '#43a047', ['Exeter St Davids','Crediton','Barnstaple']],
  ['tamar', 'Tamar Valley Line', '#00838f', ['Plymouth','Bere Alston','Gunnislake']],
  ['looe', 'Looe Valley Line', '#7cb342', ['Liskeard','Looe']],
  ['newquay', 'Atlantic Coast Line', '#fb8c00', ['Par','Newquay']],
  ['falmouth', 'Maritime Line', '#00acc1', ['Truro','Penryn','Falmouth Docks']],
  ['stives', 'St Ives Bay Line', '#d81b60', ['St Erth','Carbis Bay','St Ives']],

  ['@group', 'Scotland'],
  ['edinaber', 'Edinburgh to Aberdeen', '#1565c0', ['Edinburgh','Kirkcaldy','Dundee','Arbroath','Montrose','Stonehaven','Aberdeen']],
  ['aberinv', 'Aberdeen to Inverness', '#2e7d32', ['Aberdeen','Inverurie','Huntly','Keith','Elgin','Nairn','Inverness']],
  ['fife', 'Fife Circle', '#6a1b9a', ['Edinburgh','Inverkeithing','Dunfermline City','Cowdenbeath','Kirkcaldy']],
  ['borders', 'Borders Railway', '#00695c', ['Edinburgh','Gorebridge','Galashiels','Tweedbank']],
  ['northberwick', 'North Berwick Line', '#ef6c00', ['Edinburgh','Drem','North Berwick']],
  ['ayrshire', 'Ayrshire Coast Line', '#c62828', ['Glasgow Central','Paisley Gilmour Street','Troon','Ayr']],
  ['inverclyde', 'Inverclyde Line', '#0277bd', ['Glasgow Central','Paisley Gilmour Street','Port Glasgow','Greenock Central','Gourock']],
  ['stranraer', 'Stranraer Line', '#5d4037', ['Ayr','Girvan','Stranraer']],
  ['oban', 'Oban Line', '#00897b', ['Crianlarich','Dalmally','Oban']],
  ['shotts', 'Shotts Line', '#8e24aa', ['Glasgow Central','Shotts','Edinburgh']],
];

// Where each line sits in the sidebar. National Rail is grouped by the part
// of the country a line serves; the long-distance trunk routes get a group of
// their own because they run through several of those regions. The order of
// GROUPS is the order they are listed in.
const GROUPS = [
  'Intercity main lines',
  'London: south west & Surrey',
  'London: Sussex & Thameslink',
  'London: Kent',
  'London: north & east',
  'Thames Valley & Cotswolds',
  'East Anglia',
  'South West England',
  'Wales',
  'Midlands',
  'North West',
  'Yorkshire & North East',
  'Scotland',
];
const GROUP_OF = {};
const put = (group, ids) => { for (const id of ids) GROUP_OF[id] = group; };
put('Intercity main lines', ['wcml', 'ecml', 'gwml', 'mml', 'geml', 'swml2', 'xc', 'bhamleeds', 'hs1']);
put('London: south west & Surrey', ['wloo-rdg', 'chertsey', 'windsor', 'hounslow', 'kingston', 'shepperton',
  'pompey', 'newguildford', 'alton', 'northdowns']);
put('London: Sussex & Thameslink', ['bml', 'thameslink', 'eastcoastway', 'westcoastway', 'arunvalley']);
put('London: Kent', ['chatham', 'seml', 'hastings', 'marshlink']);
put('London: north & east', ['waml', 'hertfordloop', 'hertfordeast', 'nll', 'goblin',
  'watforddc', 'abbey', 'c2c', 'sunshine']);
put('Thames Valley & Cotswolds', ['chiltern', 'aylesbury', 'cotswold', 'goldenvalley', 'cherwell', 'marstonvale']);
put('East Anglia', ['fenline', 'eastsuffolk', 'wherry', 'bittern', 'breckland', 'ipswcam']);
put('South West England', ['wofe', 'devon', 'cornish', 'wessex', 'bristolexeter', 'avocet', 'tarka', 'tamar',
  'looe', 'newquay', 'falmouth', 'stives', 'severnbeach']);
put('Wales', ['swml', 'nwales', 'cambrian', 'hol', 'marches', 'rhymney', 'treherbert', 'merthyr', 'aberdare',
  'westwales', 'pembroke', 'conwyvalley', 'borderlands']);
put('Midlands', ['crosscity', 'robinhood', 'sheflincoln']);
put('North West', ['chatmoss', 'clc', 'blackpool', 'windermere', 'cumbrian', 'hope', 'tpn']);
put('Yorkshire & North East', ['settle', 'airedale', 'wharfedale', 'harrogate', 'yorkscarb', 'eskvalley',
  'durhamcoast', 'teesvalley', 'hull', 'tyne', 'calder']);
put('Scotland', ['highland', 'whl', 'mallaig', 'farnorth', 'gsw', 'eandg', 'edinaber', 'aberinv', 'fife',
  'borders', 'northberwick', 'ayrshire', 'inverclyde', 'stranraer', 'oban', 'shotts']);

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
let group = 'Other';
for (const [id, name, colour, stops] of LINES) {
  // A marker row rather than a line: everything after it is in this group.
  if (id === '@group') { group = name; continue; }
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
  console.log(`${id.padEnd(10)} ${String(tiplocs.length).padStart(2)} stops, ${routed} routed, ${straight} straight  ${name}  [${group}]`);
  const finalGroup = GROUP_OF[id] || group;
  if (!GROUP_OF[id]) console.error(`  ${id}: not in GROUP_OF, left in "${group}"`);
  out.push({ id, name, colour, network: 'National Rail', group: finalGroup, tiplocs });
}
// Listed group by group, in GROUPS order; within a group, as defined.
out.sort((a, b) => GROUPS.indexOf(a.group) - GROUPS.indexOf(b.group));
const file = path.join(__dirname, '..', 'data', 'lines.json');
fs.writeFileSync(file, JSON.stringify(out, null, 1));
console.log(`\nWrote ${out.length} lines to data/lines.json${problems ? ` (${problems} problems)` : ''}`);
