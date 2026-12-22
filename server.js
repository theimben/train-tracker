// UK train tracker – server.
//
//   npm run demo      simulated trains, no credentials needed
//   npm start         live data from the Rail Data Marketplace (needs .env)
//
// Two live feeds are supported. Which one is used follows the topic name in
// .env, or FEED=darwin / FEED=trust to force it:
//   * Darwin Real Time Train Information - forecasts and actual times
//   * NWR Train Movements (TRUST)        - actual times only
//
// Serves the map from /public, and pushes train updates to browsers over a WebSocket at /ws.

// API keys set through the admin endpoint live in data/state/keys.json
// (never in the repository); the environment wins where both are set.
const KEYS_FILE = require('path').join(__dirname, 'data', 'state', 'keys.json');
const KEY_NAMES = ['TFL_APP_KEY', 'BODS_API_KEY', 'BREVO_API_KEY', 'EMAIL_FROM'];
try {
  const saved = JSON.parse(require('fs').readFileSync(KEYS_FILE, 'utf8'));
  for (const k of KEY_NAMES) if (saved[k] && !process.env[k]) process.env[k] = saved[k];
} catch { /* none saved */ }

// A TfL key (free from api-portal.tfl.gov.uk) lifts TfL's limit on requests
// without one. When TFL_APP_KEY is set, every request to TfL's API carries it.
{
  const realFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    if (process.env.TFL_APP_KEY && typeof input === 'string' && input.startsWith('https://api.tfl.gov.uk/')) {
      const u = new URL(input);
      u.searchParams.set('app_key', process.env.TFL_APP_KEY);
      input = u.toString();
    }
    return realFetch(input, init);
  };
}

const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const { TrainStore } = require('./src/trains');
const { DarwinStore } = require('./src/darwin-trains');
const trust = require('./src/trust');
const darwin = require('./src/darwin');
const { loadLocations, loadTocNames, loadDarwinTocNames } = require('./src/locations');
const { Stats } = require('./src/stats');
const { Trends } = require('./src/trends');
const { TypicalLoading } = require('./src/loading');
const { Reasons } = require('./src/reasons');
const { Extras } = require('./src/extras');
const { Replay } = require('./src/replay');
const { Crowding } = require('./src/crowding');
const { ConsistStore } = require('./src/consist');
const { Rtppm } = require('./src/rtppm');
const { Incidents } = require('./src/incidents');
const { KbStations } = require('./src/kbstations');
const { TrainDescriber } = require('./src/td');
const crypto = require('crypto');
const zlib = require('zlib');
const { TrackNetwork } = require('./src/track');
const { Lines } = require('./src/lines');
const { TubeStore } = require('./src/tube');
const { NumbatLinks } = require('./src/numbat-links');
const numbatLinks = new NumbatLinks();   // TfL's typical people per train, by link
const { Planner } = require('./src/planner');
const { CommuteWatch } = require('./src/commute');
const { Accounts } = require('./src/accounts');
const { Mailer } = require('./src/mailer');
const { DailyJourneys } = require('./src/journeys');
const { Buses } = require('./src/buses');
const { BusRoutes } = require('./src/busroutes');
const { lineInfo, wikiMisses } = require('./src/line-info');

try { process.loadEnvFile(path.join(__dirname, '.env')); } catch { /* no .env – fine in demo mode */ }

const args = process.argv.slice(2);
const DEMO = args.includes('--demo') || process.env.DEMO === 'true';
const SPEED = Number((args.find(a => a.startsWith('--speed=')) || '').split('=')[1]) || 1;
const PORT = Number(process.env.PORT) || 3000;
const BROADCAST_MS = 1000;

const log = {
  info: (...a) => console.log(new Date().toISOString().slice(11, 19), ...a),
  error: (...a) => console.error(new Date().toISOString().slice(11, 19), ...a),
};

// ---------- which feeds ----------
// Darwin knows what passenger trains are going to do; Train Movements knows
// what every train, freight included, actually did. Run both and the map has
// the lot - at the cost of having to recognise when the two are describing
// the same train.
// Each feed can have a credential block of its own (DARWIN_KAFKA_* /
// TRUST_KAFKA_*). The plain unprefixed KAFKA_* block, which is what a
// single-feed setup already has, fills whichever feed has no block of its
// own - so adding a TRUST_ block to an existing Darwin .env turns both on
// without having to rename anything.
function detectFeeds() {
  const forced = (process.env.FEED || '').trim().toLowerCase();
  const prefixed = {
    darwin: !!process.env.DARWIN_KAFKA_TOPIC,
    trust: !!process.env.TRUST_KAFKA_TOPIC,
  };
  const plainTopic = process.env.KAFKA_TOPIC || '';
  const plainFeed = /darwin/i.test(plainTopic) ? 'darwin' : 'trust';

  const out = [];
  if (prefixed.darwin) out.push({ feed: 'darwin', prefix: 'DARWIN_' });
  if (prefixed.trust) out.push({ feed: 'trust', prefix: 'TRUST_' });
  if (plainTopic && !prefixed[plainFeed]) out.push({ feed: plainFeed, prefix: '' });
  if (!out.length) out.push({ feed: plainFeed, prefix: '' });

  out.sort((a, b) => (a.feed === 'darwin' ? -1 : 1));
  if (forced === 'darwin' || forced === 'trust') {
    const only = out.filter(f => f.feed === forced);
    return only.length ? only : [{ feed: forced, prefix: '' }];
  }
  return out;
}
const FEED_SPEC = DEMO ? [{ feed: 'trust', prefix: '' }] : detectFeeds();
const FEEDS = FEED_SPEC.map(f => f.feed);
const PREFIX_FOR = Object.fromEntries(FEED_SPEC.map(f => [f.feed, f.prefix]));
const FEED = FEEDS.length > 1 ? 'both' : FEEDS[0];

// ---------- data ----------
const stores = {};           // feed -> store
let demoCodes;
let track = null;
if (DEMO) {
  const { demoLocations } = require('./src/demo');
  const { map, codes } = demoLocations();
  demoCodes = codes;
  stores.trust = new TrainStore({ locations: map, tocNames: loadTocNames(), tag: 'T', src: 'trust' });
} else {
  const { stanox, tiploc } = loadLocations();
  track = new TrackNetwork();
  if (track.ok) {
    log.info(`Loaded the track network: ${track.links.length.toLocaleString()} sections`);
  } else {
    log.info('No track network found - trains will move in straight lines.');
  }
  for (const feed of FEEDS) {
    const places = feed === 'darwin' ? tiploc : stanox;
    const which = feed === 'darwin' ? 'TIPLOC (Darwin)' : 'STANOX (Train Movements)';
    if (places.size === 0) {
      log.error(`No ${which} locations found - those trains cannot be placed on the map.`);
      log.error('Run build-locations.cmd to build data/locations.json from BPLAN.');
    } else {
      log.info(`Loaded ${places.size.toLocaleString()} locations by ${which}`);
    }
    stores[feed] = feed === 'darwin'
      ? new DarwinStore({ locations: places, tocNames: loadDarwinTocNames(), track, tag: 'D', src: 'darwin' })
      : new TrainStore({ locations: places, tocNames: loadTocNames(), track, tag: 'T', src: 'trust' });
  }
}
// The extra data products (consist, TD, RTPPM, Knowledgebase, TSR).
const extras = new Extras({ log });
const consist = new ConsistStore({ log });
const CONSIST_FILE = path.join(__dirname, 'data', 'state', 'consist.json');
consist.load(CONSIST_FILE);
setInterval(() => consist.save(CONSIST_FILE), 5 * 60e3);
for (const sig of ['SIGTERM', 'SIGINT']) process.once(sig, () => consist.save(CONSIST_FILE));
extras.on('consist', xml => consist.ingest(xml));
const rtppm = new Rtppm();
extras.on('rtppm', text => rtppm.ingest(text));
const incidents = new Incidents();
extras.on('incidents', xml => incidents.ingest(xml));
const kbStations = new KbStations({ extras });
const td = new TrainDescriber({
  onEvent: (hc, stanox, event, at, plat) => (stores.trust ? stores.trust.tdEvent(hc, stanox, event, at, plat) : false),
  log,
});
extras.on('td', text => td.ingest(text));
if (stores.darwin) stores.darwin.consist = consist;
if (!DEMO) extras.start();

// How busy Underground stations are (TfL crowding API).
const crowding = new Crowding({
  // Every Underground station, from TfL's StopPoint list.
  stations: (() => {
    try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'tube-stations.json'), 'utf8')); } catch { return {}; }
  })(),
  log,
});
if (!DEMO && process.env.TUBE !== 'off') crowding.start();

// How much of a usual day's travel has happened by now: the average shape
// of every Underground station's usual day, worked out once a day.
let dayCurve = null, dayCurveFor = '';
async function refreshDayCurve() {
  const day = new Date().toISOString().slice(0, 10);
  if (dayCurveFor === day && dayCurve) return;
  // A spread of 45 stations is plenty for the shape, and kind to TfL.
  const c = await crowding.lineCurve(Object.keys(crowding.stations).filter((_, i) => i % 6 === 0)).catch(() => null);
  // An all-zero curve means TfL did not answer properly (often just after a
  // restart, while the crowding loop is busy): try again shortly.
  if (c && c.some(v => v > 0)) { dayCurve = c; dayCurveFor = day; }
  else setTimeout(refreshDayCurve, 10 * 60e3);
}
function dayShareSoFar() {
  if (!dayCurve) return null;
  const p = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' })
    .formatToParts(new Date()).reduce((o, x) => (o[x.type] = +x.value, o), {});
  const slot = (p.hour * 60 + p.minute) / 15;
  const total = dayCurve.reduce((a, b) => a + b, 0) || 1;
  let done = 0;
  for (let i = 0; i < 96; i++) done += i + 1 <= slot ? dayCurve[i] : i < slot ? dayCurve[i] * (slot - i) : 0;
  return Math.round((done / total) * 1000) / 1000;
}
if (!DEMO && process.env.TUBE !== 'off') { setTimeout(refreshDayCurve, 20000); setInterval(refreshDayCurve, 3600e3); }

// Wording for Darwin's delay and cancellation reason codes.
const reasons = new Reasons({ log });

// Typical loading from the operators' published files (see src/loading.js).
// TRUST reports by STANOX; the files use TIPLOCs, so each STANOX is matched
// to the TIPLOCs recorded at the same spot.
const typical = new TypicalLoading({ dir: path.join(__dirname, 'data', 'state', 'loading'), log });
{
  const { tiploc, stanox } = loadLocations();
  const byCoord = new Map();
  for (const [t, l] of tiploc) {
    const k = `${l.lat},${l.lon}`;
    if (!byCoord.has(k)) byCoord.set(k, []);
    byCoord.get(k).push(t);
  }
  const tiplocsAt = s => {
    const l = stanox.get(s);
    return l ? byCoord.get(`${l.lat},${l.lon}`) || [] : [];
  };
  for (const st of Object.values(stores)) {
    st.typical = typical;
    st.tiplocsAt = tiplocsAt;
  }
}
// Everything already sent was built without the new figures.
function refreshTypical() {
  for (const st of Object.values(stores)) {
    if (st.trains) for (const t of st.trains.values()) if ('dirty' in t || '_ser' in t) t.dirty = true;
  }
}

// London Underground, from TfL's own API. Not a Kafka feed and nothing to do
// with the marketplace: Underground trains do not report to Network Rail at
// all. Off in demo mode, and with TUBE=off.
const TUBE_MS = 30000;
if (!DEMO && (process.env.TUBE || '').toLowerCase() !== 'off') {
  const tube = new TubeStore({ tag: 'U', src: 'tube', links: numbatLinks });
  if (tube.ok) {
    stores.tube = tube;
    log.info(`Loaded ${tube.lines.length} TfL lines and ${tube.byName.size} stations`);
    const tick = () => tube.poll(log).catch(e => log.error('TfL poll:', e.message));
    tick();
    setInterval(tick, TUBE_MS);
  } else {
    log.info('No data/tube.json - run scripts/build-tube.cjs to add the Underground.');
  }
}

const storeList = () => Object.values(stores);

// Train Movements trains, saved the same way (see TrainStore.save). Before
// Darwin's below, whose handler ends the process.
const TRUST_STATE = path.join(__dirname, 'data', 'state', 'trust.json');
if (stores.trust && !DEMO && !process.argv.some(a => a.startsWith('--replay'))) {
  const n = stores.trust.load(TRUST_STATE);
  if (n) log.info(`Restored ${n.toLocaleString()} Train Movements trains saved before the last restart`);
  const saveTrust = () => {
    try { stores.trust.save(TRUST_STATE); } catch (e) { log.error('Could not save Train Movements state:', e.message); }
  };
  setInterval(saveTrust, 2 * 60 * 1000);
  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, () => { saveTrust(); if (!stores.darwin) process.exit(0); });
  }
}

// Darwin's timetables arrive once, so they are kept on disk across restarts.
// data/ is the one folder the service is allowed to write to.
const DARWIN_STATE = path.join(__dirname, 'data', 'state', 'darwin.json');
if (stores.darwin && !process.argv.some(a => a.startsWith('--replay'))) {
  const n = stores.darwin.load(DARWIN_STATE);
  if (n) log.info(`Restored ${n.toLocaleString()} Darwin trains saved before the last restart`);
  const saveDarwin = () => {
    try { stores.darwin.save(DARWIN_STATE); } catch (e) { log.error('Could not save Darwin state:', e.message); }
  };
  setInterval(saveDarwin, 5 * 60 * 1000);
  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, () => { saveDarwin(); process.exit(0); });
  }
}

// The stats page. Sampled every five minutes into data/state/stats.json;
// tracked routes checked every minute, because Darwin lets go of a train a
// few minutes after it terminates.
const stats = new Stats({
  file: path.join(__dirname, 'data', 'state', 'stats.json'),
  stationsFile: path.join(__dirname, 'data', 'stations.json'),
  tiplocs: loadLocations().tiploc,
  log,
});
const statsTrains = () => [...lastSent.values()];
stats.reasons = reasons.data;
stats.rtppm = rtppm;
// Where every train was, once a minute, for playing the last day back.
const replay = new Replay({ dir: path.join(__dirname, 'data', 'state', 'replay'), log });
setInterval(() => { try { replay.frame(statsTrains()); } catch (e) { log.error(`replay: ${e.message}`); } }, 60 * 1000);
stats.siteUrl = process.env.SITE_URL || '';
const { Disruptions } = require('./src/disruption');
const disruptions = new Disruptions({ incidents, stats, log });
const buses = new Buses({ log });
// The area a bus route covers, a little wider, for asking BODS for its buses.
function busRouteBox(r) {
  let w = 180, s = 90, e = -180, n = -90;
  for (const pth of r.paths || []) for (const [la, lo] of pth) { w = Math.min(w, lo); e = Math.max(e, lo); s = Math.min(s, la); n = Math.max(n, la); }
  return w > e ? null : [w - 0.01, s - 0.01, e + 0.01, n + 0.01];
}
// A day route's overnight N route (29 -> n29), if TfL lists one.
function nightOf(id) {
  const l = busRoutes.listCache && busRoutes.listCache.routes;
  const n = `n${id}`;
  return !/^n\d/.test(id) && l && l.some(r => r.id === n) ? n : null;
}
// The routes to fetch buses for: each one asked for, plus its night route,
// looked for in the day route's area (night routes often run a little further).
function withNight(list) {
  const out = [...list];
  for (const r of list) {
    const n = nightOf(r.id);
    if (n && !out.some(x => x.id === n)) out.push({ id: n, box: r.box ? [r.box[0] - 0.03, r.box[1] - 0.03, r.box[2] + 0.03, r.box[3] + 0.03] : null });
  }
  return out;
}
const busRoutes = new BusRoutes({ dir: path.join(__dirname, 'data', 'state', 'busroutes'), log });
if (!DEMO) busRoutes.list().catch(() => {});
const planner = new Planner({ stats, getDarwin: () => stores.darwin, typical, numbatLinks, log, disruptions,
  tflStations: () => (stores.tube ? stores.tube.lineDefs().flatMap(d => d.stations || []) : []) });
const accounts = new Accounts({ file: path.join(__dirname, 'data', 'state', 'accounts.json'), log });
const mailer = new Mailer({ log });
const commutes = new CommuteWatch({ file: path.join(__dirname, 'data', 'state', 'commutes.json'), planner, disruptions,
  siteUrl: process.env.SITE_URL || '', reasons: reasons.data, accounts, mailer, log });

// ---- accounts: the signed-in user, from the session cookie ----
const SESSION_COOKIE = 'tt_session';
function cookieOf(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}
const userOf = req => accounts.userFor(cookieOf(req, SESSION_COOKIE));
const sessionCookie = (token, maxAge) => `${SESSION_COOKIE}=${token ? encodeURIComponent(token) : ''}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`
  + (process.env.SECURE_COOKIES === '1' ? '; Secure' : '');
const clientIp = req => String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '';
// Changes only from this site's own pages: another site can't make a
// signed-in browser change someone's account.
function sameOrigin(req) {
  const o = req.headers.origin || req.headers.referer;
  if (!o) return true;
  try { return new URL(o).host === req.headers.host; } catch { return false; }
}
function readJson(req, max = 4000) {
  return new Promise(resolve => {
    let body = '', big = false;
    req.on('data', c => { body += c; if (body.length > max) { big = true; req.destroy(); } });
    req.on('end', () => { if (big) return resolve(null); try { resolve(JSON.parse(body || '{}')); } catch { resolve(null); } });
    req.on('error', () => resolve(null));
  });
}
const sendJson = (res, status, obj, headers = {}) => {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(obj));
};
const meOut = u => (u ? { ...accounts.view(u), emailReady: mailer.ready } : null);

async function handleAuth(req, res, p) {
  if (req.method !== 'GET' && !sameOrigin(req)) return sendJson(res, 403, { error: 'Not allowed from another site.' });
  const user = userOf(req);
  if (p === '/api/auth/me') return sendJson(res, 200, { user: meOut(user), emailReady: mailer.ready });
  if (req.method !== 'POST' && req.method !== 'DELETE') return sendJson(res, 405, { error: 'Use POST' });
  const b = await readJson(req);
  if (!b) return sendJson(res, 400, { error: 'Could not read that.' });
  if (p === '/api/auth/register' || p === '/api/auth/login') {
    const out = p === '/api/auth/register' ? accounts.register(b.email, b.password, clientIp(req)) : accounts.login(b.email, b.password, clientIp(req));
    if (out.error) return sendJson(res, out.status || 400, { error: out.error });
    // Journeys saved on this device before signing in become the account's.
    const u = accounts.get(out.user.id);
    for (const id of Array.isArray(b.claim) ? b.claim.slice(0, 50) : []) {
      const c = commutes.list.get(String(id));
      if (c && !c.owner) commutes.upsert({ id: c.id }, u);
    }
    return sendJson(res, 200, { user: meOut(u) }, { 'Set-Cookie': sessionCookie(out.token, 30 * 86400) });
  }
  if (p === '/api/auth/logout') {
    accounts.logout(cookieOf(req, SESSION_COOKIE));
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie('', 0) });
  }
  if (!user) return sendJson(res, 401, { error: 'Sign in first.' });
  if (p === '/api/auth/prefs') {
    const out = accounts.setPrefs(user.id, b);
    return sendJson(res, out.error ? out.status : 200, out.error ? { error: out.error } : { user: meOut(user) });
  }
  if (p === '/api/auth/password') {
    const out = accounts.changePassword(user.id, b.current, b.next);
    if (out.error) return sendJson(res, out.status || 400, { error: out.error });
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(out.token, 30 * 86400) });
  }
  if (p === '/api/auth/test') return sendJson(res, 200, await commutes.testUser(user));
  if (p === '/api/auth/account' && req.method === 'DELETE') {
    const out = accounts.remove(user.id, b.password);
    if (out.error) return sendJson(res, out.status || 400, { error: out.error });
    commutes.removeOwner(user.id);
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie('', 0) });
  }
  return sendJson(res, 404, { error: 'No such thing' });
}
// The long record behind the stats page, fed by the same samples.
const trends = new Trends({ file: path.join(__dirname, 'data', 'state', 'trends.json'), stats, reasons: reasons.data, log });
stats.trends = trends;
function sampleStats() {
  // Just after a restart only some of the trains are back on the map, and
  // the ones that are run later than average: a reading then would put a
  // false dip in the record. Wait until most are back, for up to 90 minutes.
  const last = stats.history[stats.history.length - 1];
  if (process.uptime() < 5400 && last && Date.now() - last.t < 2 * 3600e3 && statsTrains().length < last.onMap * 0.85) {
    log.info(`Stats: waiting for trains to load (${statsTrains().length} of about ${last.onMap})`);
    return;
  }
  stats.sample(statsTrains(), stores.darwin);
  try {
    trends.sample({ point: stats.history[stats.history.length - 1], rtppm: rtppm.latest, tfl: stats.tfl.lines,
      londonLive: londonLive(), darwinTrains: stores.darwin && stores.darwin.trains });
  } catch (e) { log.error(`trends: ${e.message}`); }
}
setTimeout(sampleStats, 60 * 1000);
setInterval(sampleStats, Stats.SAMPLE_MS);
// Train journeys by line, counted once each per day.
const journeys = new DailyJourneys({ file: path.join(__dirname, 'data', 'state', 'journeys.json'), stats, log,
  getLineDefs: () => [...getLines().all(), ...(stores.tube ? stores.tube.lineDefs() : [])] });
setTimeout(() => journeys.sample(statsTrains()), 90 * 1000);
setInterval(() => { try { journeys.sample(statsTrains()); } catch (e) { log.error(`journeys: ${e.message}`); } }, Stats.SAMPLE_MS);
setInterval(() => stats.trackRoutes(stores.darwin), 60 * 1000);
if (!DEMO && process.env.TUBE !== 'off') {
  stats.pollTfl();
  setInterval(() => stats.pollTfl(), Stats.SAMPLE_MS);
}

// Both feeds describe the same passenger trains, so one of them has to give
// way. Darwin wins where it has placed the train, because it carries the
// forecast, the calling pattern and the formation; Train Movements fills in
// everything Darwin does not have, which is freight and anything Darwin has
// not managed to place. They are matched on the schedule UID, which both
// feeds take from the same timetable.
function darwinShownUids() {
  const out = new Set();
  const d = stores.darwin;
  if (!d) return out;
  for (const t of d.trains.values()) {
    if (!t.uid) continue;
    const s = d.payload(t);
    if (s && s.ev !== 'NOT STARTED') out.add(t.uid);
  }
  return out;
}

// The merged view, keyed by the tagged id. Payloads are cached inside each
// store, so this returns the same object for an unchanged train and the diff
// below can compare by reference.
function mergedTrains() {
  const out = new Map();
  if (stores.darwin) for (const s of stores.darwin.snapshot()) out.set(s.id, s);
  if (stores.trust) {
    const dup = stores.darwin ? darwinShownUids() : null;
    // Train Movements often has no schedule UID for a train. Then the same
    // headcode placed by Darwin within 15 km is the same train.
    const byHc = new Map();
    for (const s of out.values()) {
      if (!s.hc || !s.from || !Number.isFinite(s.from.lat) || s.ev === 'NOT STARTED') continue;
      if (!byHc.has(s.hc)) byHc.set(s.hc, []);
      byHc.get(s.hc).push(s.from);
    }
    const near = s => {
      const list = s.hc && s.from && Number.isFinite(s.from.lat) ? byHc.get(s.hc) : null;
      if (!list) return false;
      const kx = Math.cos(s.from.lat * Math.PI / 180);
      return list.some(p => Math.hypot((p.lat - s.from.lat) * 111.32, (p.lon - s.from.lon) * 111.32 * kx) <= 15);
    };
    for (const s of stores.trust.snapshot()) {
      if (dup && s.uid && dup.has(s.uid)) continue;
      if (!s.uid && near(s)) continue;
      out.set(s.id, s);
    }
  }
  // The Underground, DLR and trams are in neither of the other feeds. The
  // Overground and Elizabeth line are in all three, so for each one use
  // whichever source is placing the trains: Darwin and Train Movements when
  // they have most of them (they carry real delays and calling patterns),
  // otherwise TfL. Never both, or every train would be drawn twice.
  if (stores.tube) {
    const tfl = stores.tube.snapshot();
    for (const g of TFL_RAIL) {
      const fromTfl = tfl.filter(s => g.lines.has(s.toc)).length;
      let fromFeeds = 0;
      for (const s of out.values()) if (g.codes.has(s.toc)) fromFeeds++;
      g.use = fromTfl && fromFeeds < fromTfl * 0.6 ? 'tfl' : 'feeds';
      g.counts = { feeds: fromFeeds, tfl: fromTfl };
      if (g.use === 'tfl') for (const [id, s] of out) if (g.codes.has(s.toc)) out.delete(id);
    }
    for (const s of tfl) {
      const g = TFL_RAIL.find(x => x.lines.has(s.toc));
      if (g && g.use !== 'tfl') continue;
      out.set(s.id, s);
    }
  }
  // Overground and Elizabeth line trains from the National Rail feeds: where
  // the operator gives no figure, use TfL's typical one for the link.
  for (const s of out.values()) {
    if (!s.to || Number.isFinite(s.load) || (s.loadTyp && s.loadTyp.src !== 'numbat')) continue;
    const g = TFL_RAIL.find(x => x.codes.has(s.toc));
    if (g && s.from) s.loadTyp = numbatLinks.atAny(g.lines, s.from.n, s.to.n);
  }
  return out;
}
// Operator codes: Darwin's letters and Train Movements' numbers.
const TFL_RAIL = [
  { name: 'London Overground', codes: new Set(['LO', '30']),
    lines: new Set(['liberty', 'lioness', 'mildmay', 'suffragette', 'weaver', 'windrush']) },
  { name: 'Elizabeth line', codes: new Set(['XR', '33']), lines: new Set(['elizabeth']) },
];

// Live picture of each London line for the stats explorer: trains running,
// how many are moving, and how busy they are. TfL's own feed knows which
// line each train is on; for the Elizabeth line the National Rail feed is
// used when the map uses it, as it carries live passenger counts.
const busyBand = pct => (pct <= 29 ? 0 : pct <= 59 ? 1 : pct <= 84 ? 2 : 3);
function londonLive(withTrains = null) {
  const by = {};
  const add = (line, t) => {
    const e = by[line] || (by[line] = { trains: 0, moving: 0, withLoad: 0, live: 0, pctSum: 0, people: 0, peopleN: 0, bands: [0, 0, 0, 0], list: [] });
    e.trains++;
    if (t.to) e.moving++;
    const live = Number.isFinite(t.load);
    const pct = live ? t.load : t.loadTyp && Number.isFinite(t.loadTyp.pct) ? t.loadTyp.pct : null;
    if (pct != null) {
      e.withLoad++; if (live) e.live++;
      e.pctSum += pct; e.bands[busyBand(pct)]++;
      if (t.loadTyp && Number.isFinite(t.loadTyp.people) && !live) { e.people += t.loadTyp.people; e.peopleN++; }
    }
    if (withTrains === line) {
      e.list.push({ id: t.id, hc: t.hc, pct, live, people: !live && t.loadTyp ? t.loadTyp.people ?? null : null,
        from: t.from ? t.from.n : null, to: t.to ? t.to.n : null, dest: t.dest || null });
    }
  };
  const xrFeeds = TFL_RAIL[1].use && TFL_RAIL[1].use !== 'tfl';
  if (stores.tube) for (const t of stores.tube.snapshot()) {
    if (t.toc === 'elizabeth' && xrFeeds) continue;
    add(t.toc, t);
  }
  if (xrFeeds) for (const t of mergedTrains().values()) if (TFL_RAIL[1].codes.has(t.toc)) add('elizabeth', t);
  for (const e of Object.values(by)) {
    e.avgPct = e.withLoad ? Math.round(e.pctSum / e.withLoad) : null;
    delete e.pctSum;
    if (withTrains == null) delete e.list;
    else e.list.sort((a, b) => (b.pct ?? -1) - (a.pct ?? -1));
  }
  return by;
}

function mergedSummary() {
  const out = { running: 0, onMap: 0, messages: 0, unknownLocations: 0, cats: {}, feeds: {} };
  for (const [feed, st] of Object.entries(stores)) {
    const s = st.summary();
    out.running += s.running;
    out.messages += s.messages;
    out.unknownLocations += s.unknownLocations;
    out.feeds[feed] = { running: s.running, onMap: s.onMap, messages: s.messages };
  }
  // Counted off the merged view so the totals match what is on the map.
  for (const s of lastSent.values()) {
    out.onMap++;
    out.cats[s.cat] = (out.cats[s.cat] || 0) + 1;
  }
  return out;
}

// The named lines in the sidebar are geography rather than feed data, so
// they work in demo mode too. Built on the first request: it takes a moment,
// and nothing else loads the track network when running the demo.
let lines = null;
function getLines() {
  if (!lines) {
    if (!track || !track.ok) track = new TrackNetwork();
    lines = new Lines(track, loadLocations().tiploc);
  }
  return lines;
}

// ---------- http ----------
const PUBLIC = path.join(__dirname, 'public');
const LEAFLET = path.join(__dirname, 'node_modules', 'leaflet', 'dist');
// The background map is drawn by MapLibre from vector data, so individual
// layers - the railways - can be switched off. Both served from node_modules
// like Leaflet, rather than from a CDN.
const MAPLIBRE = path.join(__dirname, 'node_modules', 'maplibre-gl', 'dist');
const MAPLIBRE_LEAFLET = path.join(__dirname, 'node_modules', '@maplibre', 'maplibre-gl-leaflet');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8' };

// Served with an ETag and no-cache, so the browser always asks whether its
// copy is still good and gets a 304 when it is. Without any validator at all
// a browser is free to keep an old app.js indefinitely, which looks exactly
// like a deploy that did not happen.
function serveFile(res, file, req) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404); return res.end('Not found'); }
    const etag = `W/"${st.size.toString(36)}-${st.mtimeMs.toString(36)}"`;
    const headers = {
      'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'ETag': etag,
      'Last-Modified': st.mtime.toUTCString(),
    };
    if (req && req.headers['if-none-match'] === etag) {
      res.writeHead(304, headers);
      return res.end();
    }
    fs.readFile(file, (e2, buf) => {
      if (e2) { res.writeHead(404); return res.end('Not found'); }
      res.writeHead(200, headers);
      res.end(buf);
    });
  });
}

// Compress text answers for browsers that accept it: the line map, stats and
// the app's own files shrink five to ten times. The same answer (a file, or
// the line map) is compressed once and remembered.
const GZ_TYPES = /json|javascript|css|html|svg|text\/plain/;
const gzCache = new Map();
function gzipAnswers(req, res) {
  if (!/\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) return;
  const writeHead = res.writeHead.bind(res), write = res.write.bind(res), end = res.end.bind(res);
  let status = null, headers = {}, flushed = false;
  const flush = () => { if (!flushed) { flushed = true; if (status !== null) writeHead(status, headers); } };
  res.writeHead = (code, a, b) => {
    status = code;
    headers = { ...(typeof a === 'object' && a ? a : typeof b === 'object' && b ? b : {}) };
    return res;
  };
  res.write = (...x) => { flush(); return write(...x); };
  res.end = (body, ...rest) => {
    if (flushed || !body || typeof body === 'function' || !(typeof body === 'string' || Buffer.isBuffer(body))) { flush(); return end(body, ...rest); }
    const type = String(headers['Content-Type'] || res.getHeader('Content-Type') || '');
    const len = Buffer.byteLength(body);
    if (len < 1400 || !GZ_TYPES.test(type) || headers['Content-Encoding'] || res.getHeader('Content-Encoding') || (status !== null && status >= 300 && status < 400)) {
      flush(); return end(body, ...rest);
    }
    const key = crypto.createHash('sha1').update(body).digest('base64');
    let z = gzCache.get(key);
    if (!z) {
      z = zlib.gzipSync(body, { level: 6 });
      gzCache.set(key, z);
      if (gzCache.size > 40) gzCache.delete(gzCache.keys().next().value);
    }
    if (status === null) status = res.statusCode || 200;
    headers = { ...headers, 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' };
    delete headers['Content-Length'];
    res.removeHeader('Content-Length');
    flushed = true;
    writeHead(status, headers);
    return end(z);
  };
}

const server = http.createServer((req, res) => {
  gzipAnswers(req, res);
  const url = new URL(req.url, 'http://x');
  let p = decodeURIComponent(url.pathname);
  // Readiness probe. Answers as soon as the server is listening, before the
  // feed connects, so the Worker in front knows the container is up.
  if (p === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end('ok');
  }
  if (p === '/api/diagnostics') {
    const per = {};
    for (const [feed, st] of Object.entries(stores)) {
      per[feed] = {
        ...st.summary(),
        breakdown: st.breakdown ? st.breakdown() : null,
        topUnknownLocations: st.topUnknown ? st.topUnknown() : null,
        // What the feed is actually sending, so the optional Push Port
        // elements can be wired up against reality, not the schema notes.
        elementsSeen: st.stats && st.stats.elements
          ? Object.fromEntries([...st.stats.elements].sort((a, b) => b[1] - a[1])) : null,
      };
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ feed: FEED, feeds: FEEDS, merged: mergedSummary(), perFeed: per, extras: extras.summary(), consist: consist.summary(), td: td.summary(), rtppmAt: rtppm.latest && rtppm.latest.at, incidentsNow: incidents.current().length, buses: buses.summary(), typicalLoading: { files: typical.summary(), onMap: (() => { let live = 0, typ = 0; for (const t of lastSent.values()) { if (Number.isFinite(t.load)) live++; else if (t.loadTyp) typ++; } return { live, typical: typ }; })() }, tflRail: TFL_RAIL.map(g => ({ name: g.name, using: g.use || null, counts: g.counts || null })),
      wikipediaTitlesNotFound: wikiMisses() }, null, 2));
  }
  // Everything known about one train, fetched when the panel opens it. Kept
  // off the websocket so the map feed stays small.
  if (p.startsWith('/api/train/')) {
    // Ids are tagged with the feed they came from: D:<rid>, T:<train id>.
    const tagged = p.slice('/api/train/'.length);
    const sep = tagged.indexOf(':');
    const tag = sep > 0 ? tagged.slice(0, sep) : '';
    const bare = sep > 0 ? tagged.slice(sep + 1) : tagged;
    const st = tag === 'D' ? stores.darwin : tag === 'T' ? stores.trust
      : tag === 'U' ? stores.tube : (stores.darwin || stores.trust);
    const d = st && st.detail ? st.detail(bare) : null;
    res.writeHead(d ? 200 : 404, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(d || { error: 'not found' }));
  }
  // Background and live status for one line, fetched on demand and cached.
  if (p.startsWith('/api/line-info/')) {
    const id = decodeURIComponent(p.slice('/api/line-info/'.length));
    lineInfo(id).then(info => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(info));
    }).catch(() => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id, wiki: null, status: null }));
    });
    return;
  }
  if (p === '/api/lines') {
    // all() hands back its cached array, so copy it before adding to it or
    // the tube lines pile up again on every request.
    const out = [...getLines().all()];
    if (stores.tube) out.push(...stores.tube.lineDefs());
    // London's bus routes, as lines without a shape: the browser fetches a
    // route's shape when it is ticked or opened.
    // A day route that runs as an N route overnight (29 and N29) says so.
    busRoutes.list().catch(() => []).then(routes => {
      const names = new Map((routes || []).map(r => [r.id, r.name]));
      for (const r of routes || []) {
        const night = names.get(`n${r.id}`);
        const day = /^n\d/.test(r.id) && names.get(r.id.slice(1));
        out.push({ id: `bus-${r.id}`, name: `Bus ${r.name}`, colour: '#e3342f', network: 'Buses', group: 'London buses',
          lazy: true, bus: r.id, between: '', places: night ? [`N${r.name}`] : [], stops: 0, stations: [],
          ...(night ? { night: `n${r.id}`, nightName: night } : {}), ...(day ? { dayName: day } : {}) });
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600' });
      res.end(JSON.stringify(out));
    });
    return;
  }
  // Everything on the map now, over plain HTTP: the same as the websocket's
  // first message, for checking the live site from outside a browser.
  if (p === '/api/snapshot') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ...hello(), trains: [...lastSent.values()], summary: mergedSummary() }));
  }
  // Raw samples from the extra feeds, to check their format (admin only).
  if (p === '/api/admin/bods') {
    // What Bus Open Data answers for a query (no key shown): ?q=lineRef=73&boundingBox=...
    const want = process.env.ADMIN_TOKEN || '';
    const got = String(req.headers['x-admin-token'] || '');
    if (!(want.length >= 16 && got.length === want.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want)))) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      return res.end('{"error":"Wrong admin token"}');
    }
    buses.debug(String(url.searchParams.get('q') || '')).then(d => {
      res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(d));
    }).catch(e => { res.writeHead(502, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: e.message })); });
    return;
  }
  if (p === '/api/admin/keys' && req.method === 'POST') {
    // Set API keys without editing the server: { "BODS_API_KEY": "...", "TFL_APP_KEY": "..." }.
    const want = process.env.ADMIN_TOKEN || '';
    const got = String(req.headers['x-admin-token'] || '');
    if (!(want.length >= 16 && got.length === want.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want)))) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      return res.end('{"error":"Wrong admin token"}');
    }
    let body = '';
    req.on('data', c => { body += c; if (body.length > 2000) req.destroy(); });
    req.on('end', () => {
      let saved = {};
      try { saved = JSON.parse(fs.readFileSync(KEYS_FILE, 'utf8')); } catch { /* none yet */ }
      let given = {};
      try { given = JSON.parse(body || '{}'); } catch { /* empty */ }
      const set = [];
      for (const k of KEY_NAMES) {
        const v = typeof given[k] === 'string' ? given[k].trim() : null;
        const ok = k === 'EMAIL_FROM' ? /^[^\s@<>]{1,64}@[^\s@<>]+\.[a-z]{2,}$/i.test(v || '') : /^[A-Za-z0-9_-]{8,128}$/.test(v || '');
        if (!v || !ok) continue;
        saved[k] = v; process.env[k] = v; set.push(k);
      }
      if (set.includes('BODS_API_KEY')) buses.setKey(process.env.BODS_API_KEY);
      if (set.includes('BREVO_API_KEY')) mailer.setKey(process.env.BREVO_API_KEY);
      if (set.includes('EMAIL_FROM')) mailer.setFrom(process.env.EMAIL_FROM);
      fs.mkdirSync(path.dirname(KEYS_FILE), { recursive: true });
      fs.writeFileSync(KEYS_FILE, JSON.stringify(saved), { mode: 0o600 });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      // Names only, never the values.
      res.end(JSON.stringify({ ok: true, set, have: KEY_NAMES.filter(k => !!process.env[k]) }));
    });
    return;
  }
  if (p === '/api/admin/typical') {
    // Which trains an operator's loading file has at a timing point, for
    // checking the journey planner's matches. ?q=CHRTSEY or a station name.
    const want = process.env.ADMIN_TOKEN || '';
    const got = String(req.headers['x-admin-token'] || '');
    if (!(want.length >= 16 && got.length === want.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want)))) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      return res.end('{"error":"Wrong admin token"}');
    }
    const q = String(url.searchParams.get('q') || '').toUpperCase();
    const day = url.searchParams.get('day') || '1';
    const st = stats.stationTiplocs(url.searchParams.get('q') || '');
    const tpls = new Set([q, ...(st ? st.tpls : [])]);
    const out = { tpls: [...tpls], stops: {}, similar: [] };
    for (const t of tpls) out.stops[t] = (typical.byStop.get(`${day}|${t}`) || []).slice().sort((a, b) => a[0] - b[0]).slice(0, 80);
    for (const k of typical.byStop.keys()) if (k.startsWith(`${day}|${q.slice(0, 3)}`)) out.similar.push(k);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(out));
  }
  if (p === '/api/admin/sample') {
    const want = process.env.ADMIN_TOKEN || '';
    const got = String(req.headers['x-admin-token'] || '');
    if (!(want.length >= 16 && got.length === want.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want)))) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      return res.end('{"error":"Wrong admin token"}');
    }
    const out = extras.sample(String(url.searchParams.get('feed') || ''));
    res.writeHead(out ? 200 : 404, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(out || { error: 'No such feed' }));
  }
  // Uploading an operator's passenger loading file. Needs ADMIN_TOKEN, set
  // in the server's environment; without it uploads are switched off.
  if (p === '/api/admin/loading' && req.method === 'POST') {
    const want = process.env.ADMIN_TOKEN || '';
    const got = String(req.headers['x-admin-token'] || '');
    const ok = want.length >= 16 && got.length === want.length
      && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want));
    if (!ok) {
      res.writeHead(want ? 403 : 503, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: want ? 'Wrong admin token' : 'Uploads are off: ADMIN_TOKEN is not set on the server' }));
    }
    const op = String(url.searchParams.get('op') || '').toLowerCase();
    const name = String(url.searchParams.get('name') || '');
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > 80 * 1024 * 1024) { res.writeHead(413); res.end('{"error":"File too large"}'); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', async () => {
      if (res.writableEnded) return;
      try {
        const report = await typical.importFile(op, Buffer.concat(chunks), name);
        refreshTypical();
        log.info(`Typical loading imported for ${op}: ${report.services} services, period ${report.period}`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(report));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }
  // A station's departures: National Rail from Darwin, TfL from its own
  // predictions. Any number of `name`s (an interchange can be named
  // differently by each).
  if (p === '/api/replay/hours') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ hours: replay.hours(), now: Date.now() }));
  }
  if (p === '/api/replay/hour') {
    const gz = replay.hourFile(String(url.searchParams.get('h') || ''));
    if (!gz) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip', 'Cache-Control': 'no-cache' });
    return res.end(gz);
  }
  if (p === '/api/incidents') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ at: incidents.at, incidents: incidents.current() }));
  }
  if (p === '/api/station-info') {
    kbStations.get(url.searchParams.get('crs')).then(out => {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600' });
      res.end(JSON.stringify(out));
    }).catch(e => { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: e.message })); });
    return;
  }
  if (p === '/api/crowding') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ at: Date.now(), stations: crowding.all() }));
  }
  if (p === '/api/crowding/station') {
    crowding.station(String(url.searchParams.get('name') || '').slice(0, 80)).then(out => {
      res.writeHead(out ? 200 : 404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(out || { error: 'Not an Underground station' }));
    });
    return;
  }
  if (p === '/api/reasons') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600' });
    return res.end(JSON.stringify({ late: reasons.data.late, cancel: reasons.data.cancel }));
  }
  if (p === '/api/board') {
    const names = [...new Set(url.searchParams.getAll('name').map(n => n.slice(0, 80)))].slice(0, 6);
    const rail = [], tfl = [];
    const seen = new Set();
    for (const n of names) {
      const st = stats.stationTiplocs(n);
      if (st && st.tpls.size && stores.darwin && stores.darwin.board) {
        for (const b of stores.darwin.board(st.tpls)) if (!seen.has(b.id)) { seen.add(b.id); rail.push(b); }
      }
      if (stores.tube) for (const b of stores.tube.board(n)) tfl.push(b);
    }
    rail.sort((a, b) => a.sched - b.sched);
    tfl.sort((a, b) => a.exp - b.exp);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    const crs = [...new Set(names.map(n => (stats.stations.find(x => x[0].toLowerCase() === n.toLowerCase()) || [])[3]).filter(Boolean))];
    return res.end(JSON.stringify({ names, crs, at: Date.now(), rail: rail.slice(0, 40), tfl: tfl.slice(0, 40) }));
  }
  if (p === '/api/kpis') {
    // Just the header's figures, so the page needn't fetch all the stats.
    const ps = stats.passengers(dayShareSoFar());
    return sendJson(res, 200, { rtppm: rtppm.latest ? { national: rtppm.latest.national } : null,
      incidents: incidents.current().filter(i => !i.planned).map(i => ({ planned: false })),
      passengers: ps ? { modes: (ps.modes || []).map(m => ({ key: m.key, soFar: m.soFar })) } : null });
  }
  if (p === '/api/stats') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ...stats.api(statsTrains(), stores.darwin), passengers: stats.passengers(dayShareSoFar()),
      rtppm: rtppm.latest, incidents: incidents.current(), londonLive: londonLive() }));
  }
  if (p === '/api/trends') return sendJson(res, 200, trends.view(Number(url.searchParams.get('days'))));
  if (p === '/api/trends/today') return sendJson(res, 200, trends.today());
  if (p === '/api/trends/operator') {
    const out = trends.operator(String(url.searchParams.get('name') || ''), Number(url.searchParams.get('days')));
    return sendJson(res, out ? 200 : 404, out || { error: 'No record for that operator' });
  }
  if (p === '/api/stats/journeys') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(journeys.view(String(url.searchParams.get('line') || 'all'))));
  }
  if (p === '/api/stats/line') {
    stats.lineStations = Object.fromEntries((stores.tube ? stores.tube.lineDefs() : []).map(d => [d.id, (d.stations || []).map(x => x[0])]));
    stats.line(String(url.searchParams.get('id') || ''), crowding).then(out => {
      // The live trains on it and what TfL's counts say about its stretches.
      const key = out && out.key;
      if (key) {
        out.live = londonLive(key)[key] || { trains: 0, moving: 0, withLoad: 0, live: 0, people: 0, bands: [0, 0, 0, 0], list: [], avgPct: null };
        out.stretches = (numbatLinks.stretches(key) || []).slice(0, 12);
        out.profile = numbatLinks.profile(key);
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(out));
    }).catch(e => { res.writeHead(500); res.end(JSON.stringify({ error: e.message })); });
    return;
  }
  if (p === '/api/busroute') {
    // One bus route's shape and stops; with live=1, the buses on it now.
    busRoutes.route(url.searchParams.get('id')).then(async r => {
      if (!r) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end('{"error":"No such route"}'); }
      let live;
      if (url.searchParams.get('live') === '1') {
        const v = await buses.forRoutes(withNight([{ id: r.id, box: busRouteBox(r) }]), 6000);
        live = { enabled: v.enabled, at: v.at || 0, buses: v.buses || [] };
      }
      res.writeHead(200, { 'Content-Type': 'application/json', ...(live ? {} : { 'Cache-Control': 'public, max-age=86400' }) });
      res.end(JSON.stringify({ ...r, live }));
    }).catch(e => { res.writeHead(502, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: e.message })); });
    return;
  }
  if (p === '/api/buses/area') {
    // Every bus in a street-level view: ?bbox=w,s,e,n
    const box = String(url.searchParams.get('bbox') || '').split(',').map(Number);
    buses.forArea(box, 6000).then(v => sendJson(res, 200, v)).catch(e => sendJson(res, 500, { error: e.message }));
    return;
  }
  if (p === '/api/buses') {
    // Only the buses on the routes asked for (the ones ticked in the list).
    if (!buses.enabled) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{"enabled":false}'); }
    const ids = [...new Set(String(url.searchParams.get('lines') || '').toLowerCase().split(',')
      .map(x => x.trim()).filter(x => /^[a-z0-9-]{1,12}$/.test(x)))].slice(0, 40);
    // The route's own area when its shape is known; otherwise (TfL busy)
    // all of Greater London, which still finds it by its number.
    // A route's outline comes from a file kept for a week; one not kept yet
    // isn't waited on for long (TfL can be slow), so the buses aren't held up.
    const quick = id => Promise.race([busRoutes.route(id).catch(() => null), new Promise(r => setTimeout(() => r(null), 2500))]);
    Promise.all(ids.map(quick)).then(async rs => {
      const v = await buses.forRoutes(withNight(ids.map((id, i) => ({ id, box: rs[i] ? busRouteBox(rs[i]) : null }))), 6000);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(v));
    }).catch(e => { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: e.message })); });
    return;
  }
  if (p === '/api/plan') {
    const q = url.searchParams;
    planner.plan({ from: q.get('from'), to: q.get('to'), date: q.get('date'), time: q.get('time'), arrive: q.get('arrive') === '1',
      buses: q.get('modes') === 'bus' })
      .then(out => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(out)); })
      .catch(e => { res.writeHead(502, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: `The journey planner did not answer (${e.message}). Try again in a moment.` })); });
    return;
  }
  if (p.startsWith('/api/auth/')) {
    handleAuth(req, res, p).catch(e => sendJson(res, 500, { error: e.message }));
    return;
  }
  if (p === '/api/commute') {
    const id = url.searchParams.get('id');
    const user = userOf(req);
    if (req.method !== 'GET' && !sameOrigin(req)) return sendJson(res, 403, { error: 'Not allowed from another site.' });
    // A signed-in user's journeys.
    if (req.method === 'GET' && url.searchParams.get('mine') === '1') {
      return sendJson(res, user ? 200 : 401, user ? { journeys: commutes.listFor(user.id) } : { error: 'Sign in first.' });
    }
    if (req.method === 'POST') {
      let body = '';
      req.on('data', c => { body += c; if (body.length > 4000) req.destroy(); });
      req.on('end', () => {
        let out;
        try { out = commutes.upsert(JSON.parse(body || '{}'), user); } catch { out = { error: 'Could not read that commute.' }; }
        // Notifications link back to the site as it was reached.
        if (!commutes.siteUrl && req.headers.host) commutes.siteUrl = `http://${req.headers.host}`;
        res.writeHead(out.error ? 400 : 200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(out));
      });
      return;
    }
    if (req.method === 'DELETE') {
      const out = commutes.remove(id, user);
      return sendJson(res, out.error ? 403 : 200, out);
    }
    const c = commutes.get(id, user);
    res.writeHead(c ? 200 : 404, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(c || { error: 'No such commute' }));
  }
  if (p === '/api/commute/status') {
    commutes.status(url.searchParams.get('id'), Date.now(), userOf(req)).then(out => {
      res.writeHead(out.error ? 404 : 200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(out));
    }).catch(e => { res.writeHead(502, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: e.message })); });
    return;
  }
  if (p === '/api/commute/test' && req.method === 'POST') {
    commutes.test(url.searchParams.get('id'), userOf(req)).then(out => {
      const ok = out.ok || (out.ntfy && out.ntfy.ok) || (out.email && out.email.ok);
      res.writeHead(ok ? 200 : 502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(out));
    });
    return;
  }
  if (p === '/api/plan/places') {
    // Every National Rail station plus the TfL stations, for suggestions.
    const names = new Set(stats.stationNames());
    for (const d of stores.tube ? stores.tube.lineDefs() : []) for (const st of d.stations || []) if (st[0]) names.add(String(st[0]).replace(/\s+(?:Underground|DLR|Rail|Overground|Elizabeth line|Tram)\s+(?:Station|Stop)$/i, '').replace(/\s+(?:Station|Stop)$/i, ''));
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600' });
    return res.end(JSON.stringify([...names].sort((a, b) => a.localeCompare(b))));
  }
  if (p === '/api/stations') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=86400' });
    return res.end(JSON.stringify(stats.stationNames()));
  }
  if (p === '/api/stats/routes' && req.method === 'POST') {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 2000) req.destroy(); });
    req.on('end', () => {
      let out;
      try {
        const { from, to } = JSON.parse(body || '{}');
        out = stats.addRoute(String(from || ''), String(to || ''));
        if (out.ok) stats.trackRoutes(stores.darwin);
      } catch { out = { error: 'Bad request' }; }
      res.writeHead(out.ok ? 200 : 400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(out));
    });
    return;
  }
  // Phone alerts: set up (makes the topic), test, and each route's settings.
  if (p === '/api/stats/alerts/setup' && req.method === 'POST') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ topic: stats.setupAlerts().topic }));
  }
  if (p === '/api/stats/alerts/test' && req.method === 'POST') {
    stats.notify('Test alert', 'Alerts from your train tracker will look like this.', 'train')
      .then(out => { res.writeHead(out.ok ? 200 : 502, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(out)); });
    return;
  }
  const alertMatch = p.match(/^\/api\/stats\/routes\/([^/]+)\/alert$/);
  if (alertMatch && req.method === 'POST') {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 2000) req.destroy(); });
    req.on('end', () => {
      let out;
      try { out = stats.setRouteAlert(decodeURIComponent(alertMatch[1]), JSON.parse(body || '{}')); } catch { out = { error: 'Bad request' }; }
      res.writeHead(out.ok ? 200 : 400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(out));
    });
    return;
  }
  if (p.startsWith('/api/stats/routes/') && req.method === 'DELETE') {
    const out = stats.removeRoute(p.slice('/api/stats/routes/'.length));
    res.writeHead(out.ok ? 200 : 404, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(out));
  }
  if (p === '/api/status') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ mode: DEMO ? 'demo' : 'live', feed: FEED, feeds: FEEDS, speed: SPEED, ...mergedSummary() }));
  }
  if (p === '/maplibre/maplibre-gl.js' || p === '/maplibre/maplibre-gl.css') {
    return serveFile(res, path.join(MAPLIBRE, p.slice('/maplibre/'.length)), req);
  }
  if (p === '/maplibre/leaflet-maplibre-gl.js') {
    return serveFile(res, path.join(MAPLIBRE_LEAFLET, 'leaflet-maplibre-gl.js'), req);
  }
  if (p.startsWith('/leaflet/')) {
    const f = path.normalize(path.join(LEAFLET, p.slice('/leaflet/'.length)));
    return f.startsWith(LEAFLET) ? serveFile(res, f, req) : (res.writeHead(403), res.end());
  }
  if (p === '/') p = '/index.html';
  const f = path.normalize(path.join(PUBLIC, p));
  if (!f.startsWith(PUBLIC)) { res.writeHead(403); return res.end(); }
  serveFile(res, f, req);
});

// ---------- websocket ----------
// Messages are compressed (most of an update is repeated text), which cuts
// what a phone downloads several times over.
const wss = new WebSocketServer({ server, path: '/ws',
  perMessageDeflate: { threshold: 1024, zlibDeflateOptions: { level: 3 }, concurrencyLimit: 4 } });

function hello() {
  return { type: 'hello', mode: DEMO ? 'demo' : 'live', feed: FEED, feeds: FEEDS, speed: SPEED, serverTime: Date.now() };
}

// What the browsers currently believe. Each store caches a train's payload
// and hands back the same object until something about that train changes,
// so comparing by reference is enough to find what moved - and diffing the
// merged view, rather than each store's own change list, means a train that
// has just been taken over by the other feed is removed correctly.
let lastSent = new Map();

wss.on('connection', ws => {
  ws.send(JSON.stringify(hello()));
  ws.send(JSON.stringify({
    type: 'snapshot', serverTime: Date.now(),
    trains: [...lastSent.values()], summary: mergedSummary(),
  }));
});

setInterval(() => {
  for (const st of storeList()) st.expire();
  const now = mergedTrains();
  const trains = [], removed = [];
  for (const [id, s] of now) if (lastSent.get(id) !== s) trains.push(s);
  for (const id of lastSent.keys()) if (!now.has(id)) removed.push(id);
  lastSent = now;
  if (!trains.length && !removed.length) return;
  const msg = JSON.stringify({
    type: 'update', serverTime: Date.now(), trains, removed, summary: mergedSummary(),
  });
  for (const c of wss.clients) if (c.readyState === 1) c.send(msg);
}, BROADCAST_MS);

// ---------- feeds ----------
let warnedXml = false;
function recordHandler(feed) {
  return raw => {
    try {
      if (feed === 'darwin') {
        const { payloads, sawXml } = darwin.parseRecord(raw);
        if (sawXml && !warnedXml) {
          warnedXml = true;
          log.error('This looks like the Darwin XML topic. Subscribe to the JSON one');
          log.error('(its name ends in -JSON) and re-run setup-credentials.cmd.');
        }
        for (const p of payloads) stores.darwin.handle(p);
      } else {
        for (const m of trust.parseRecord(raw)) stores.trust.handle(m);
      }
    } catch (e) {
      log.error(`Bad ${feed} message:`, e.message);
    }
  };
}
// Demo and replay feed whichever single store is running.
const onRecord = recordHandler(FEEDS[0]);

// --open: pop the map up in the default browser once the server is ready.
function openBrowser(url) {
  const { spawn } = require('child_process');
  const cmd = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try { spawn(cmd[0], cmd[1], { detached: true, stdio: 'ignore' }).unref(); } catch { /* open it yourself */ }
}

// The WebSocket server shares this http server and re-emits its errors,
// so both need handling or Node prints a raw stack trace.
function onServerError(e) {
  if (e.code === 'EADDRINUSE') {
    log.error(`Something is already using port ${PORT} - almost certainly another`);
    log.error('copy of this app. Close the other black window, then try again.');
    log.error('(Or set PORT to something else in .env to run both at once.)');
  } else {
    log.error('Server error:', e.message);
  }
  process.exit(1);
}
server.on('error', onServerError);
wss.on('error', onServerError);

server.listen(PORT, async () => {
  log.info(`Map: http://localhost:${PORT}  ` +
    (DEMO ? `(demo mode, ${SPEED}x speed)`
      : `(live: ${FEEDS.map(f => (f === 'darwin' ? 'Darwin' : 'Train Movements')).join(' + ')})`));
  if (args.includes('--open')) setTimeout(() => openBrowser(`http://localhost:${PORT}`), 600);
  // Testing aid: feed the app files of saved records, one per line, instead
  // of connecting to the marketplace. --replay-darwin and --replay-trust let
  // both feeds be exercised together.
  const replays = [];
  for (const [flag, feed] of [['--replay-darwin=', 'darwin'], ['--replay-trust=', 'trust'], ['--replay=', FEEDS[0]]]) {
    const file = (args.find(a => a.startsWith(flag)) || '').split('=')[1];
    if (file) replays.push([feed, file]);
  }
  if (replays.length) {
    for (const [feed, file] of replays) {
      if (!stores[feed]) { log.error(`No ${feed} store running; skipping ${path.basename(file)}`); continue; }
      const handle = recordHandler(feed);
      let n = 0;
      for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
        if (line.trim()) { handle(line); n++; }
      }
      log.info(`Replayed ${n} ${feed} records from ${path.basename(file)}`);
    }
    return;
  }
  if (DEMO) {
    require('./src/demo').startDemo(onRecord, { speed: SPEED, codes: demoCodes });
  } else {
    const { startKafka } = require('./src/kafka');
    const LABEL = { darwin: 'Darwin', trust: 'Train Movements' };
    // One consumer per feed, started independently: if one set of credentials
    // is wrong the other feed still runs rather than the map staying empty.
    for (const feed of FEEDS) {
      const prefix = PREFIX_FOR[feed] || '';
      startKafka(recordHandler(feed), log, prefix, LABEL[feed]).catch(e => {
        log.error(`Could not start the ${LABEL[feed]} consumer:`, e.message);
        log.error('The map will still load; that feed\'s trains will be missing.');
      });
    }
  }
});

setInterval(() => {
  const s = mergedSummary();
  const per = Object.entries(s.feeds)
    .map(([f, v]) => `${f} ${v.running}`).join(', ');
  log.info(`on map ${s.onMap} of ${s.running} running (${per}), messages ${s.messages}`);
}, 60000);
