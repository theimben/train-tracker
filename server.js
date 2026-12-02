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

const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const { TrainStore } = require('./src/trains');
const { DarwinStore } = require('./src/darwin-trains');
const trust = require('./src/trust');
const darwin = require('./src/darwin');
const { loadLocations, loadTocNames, loadDarwinTocNames } = require('./src/locations');
const { TrackNetwork } = require('./src/track');
const { Lines } = require('./src/lines');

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

// ---------- which feed ----------
function detectFeed() {
  const forced = (process.env.FEED || '').trim().toLowerCase();
  if (forced === 'darwin' || forced === 'trust') return forced;
  return /darwin/i.test(process.env.KAFKA_TOPIC || '') ? 'darwin' : 'trust';
}
const FEED = DEMO ? 'trust' : detectFeed();

// ---------- data ----------
let store;
let demoCodes;
let track = null;
if (DEMO) {
  const { demoLocations } = require('./src/demo');
  const { map, codes } = demoLocations();
  demoCodes = codes;
  store = new TrainStore({ locations: map, tocNames: loadTocNames() });
} else {
  const { stanox, tiploc } = loadLocations();
  const places = FEED === 'darwin' ? tiploc : stanox;
  const which = FEED === 'darwin' ? 'TIPLOC (Darwin)' : 'STANOX (Train Movements)';
  if (places.size === 0) {
    log.error(`No ${which} locations found - trains cannot be placed on the map.`);
    log.error('Run build-locations.cmd to build data/locations.json from BPLAN.');
  } else {
    log.info(`Loaded ${places.size.toLocaleString()} locations by ${which}`);
  }
  track = new TrackNetwork();
  if (track.ok) {
    log.info(`Loaded the track network: ${track.links.length.toLocaleString()} sections`);
  } else {
    log.info('No track network found - trains will move in straight lines.');
  }
  store = FEED === 'darwin'
    ? new DarwinStore({ locations: places, tocNames: loadDarwinTocNames(), track })
    : new TrainStore({ locations: places, tocNames: loadTocNames(), track });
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
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json' };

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

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  let p = decodeURIComponent(url.pathname);
  // Readiness probe. Answers as soon as the server is listening, before the
  // feed connects, so the Worker in front knows the container is up.
  if (p === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end('ok');
  }
  if (p === '/api/diagnostics') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      feed: FEED,
      ...store.summary(),
      breakdown: store.breakdown ? store.breakdown() : null,
      topUnknownLocations: store.topUnknown ? store.topUnknown() : null,
      // What the feed is actually sending, so optional Push Port elements can
      // be wired up against reality rather than the schema notes.
      elementsSeen: store.stats && store.stats.elements
        ? Object.fromEntries([...store.stats.elements].sort((a, b) => b[1] - a[1])) : null,
    }, null, 2));
  }
  // Everything known about one train, fetched when the panel opens it. Kept
  // off the websocket so the map feed stays small.
  if (p.startsWith('/api/train/')) {
    const id = p.slice('/api/train/'.length);
    const d = store.detail ? store.detail(id) : null;
    res.writeHead(d ? 200 : 404, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(d || { error: 'not found' }));
  }
  if (p === '/api/lines') {
    const out = getLines().all();
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600' });
    return res.end(JSON.stringify(out));
  }
  if (p === '/api/status') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ mode: DEMO ? 'demo' : 'live', feed: FEED, speed: SPEED, ...store.summary() }));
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
const wss = new WebSocketServer({ server, path: '/ws' });

function hello() {
  return { type: 'hello', mode: DEMO ? 'demo' : 'live', feed: FEED, speed: SPEED, serverTime: Date.now() };
}

wss.on('connection', ws => {
  ws.send(JSON.stringify(hello()));
  ws.send(JSON.stringify({ type: 'snapshot', serverTime: Date.now(), trains: store.snapshot(), summary: store.summary() }));
});

setInterval(() => {
  store.expire();
  const { trains, removed } = store.drainChanges();
  if (!trains.length && !removed.length) return;
  const msg = JSON.stringify({ type: 'update', serverTime: Date.now(), trains, removed, summary: store.summary() });
  for (const c of wss.clients) if (c.readyState === 1) c.send(msg);
}, BROADCAST_MS);

// ---------- feed ----------
let warnedXml = false;
const onRecord = raw => {
  try {
    if (FEED === 'darwin' && !DEMO) {
      const { payloads, sawXml } = darwin.parseRecord(raw);
      if (sawXml && !warnedXml) {
        warnedXml = true;
        log.error('This looks like the Darwin XML topic. Subscribe to the JSON one');
        log.error('(its name ends in -JSON) and re-run setup-credentials.cmd.');
      }
      for (const p of payloads) store.handle(p);
    } else {
      for (const m of trust.parseRecord(raw)) store.handle(m);
    }
  } catch (e) {
    log.error('Bad message:', e.message);
  }
};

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
    (DEMO ? `(demo mode, ${SPEED}x speed)` : `(live: ${FEED === 'darwin' ? 'Darwin' : 'Train Movements'})`));
  if (args.includes('--open')) setTimeout(() => openBrowser(`http://localhost:${PORT}`), 600);
  const replay = (args.find(a => a.startsWith('--replay=')) || '').split('=')[1];
  if (replay) {
    // Testing aid: feed the app a file of saved feed records, one per line,
    // instead of connecting to the marketplace.
    let n = 0;
    for (const line of fs.readFileSync(replay, 'utf8').split(/\r?\n/)) {
      if (line.trim()) { onRecord(line); n++; }
    }
    log.info(`Replayed ${n} records from ${path.basename(replay)}`);
    return;
  }
  if (DEMO) {
    require('./src/demo').startDemo(onRecord, { speed: SPEED, codes: demoCodes });
  } else {
    try {
      const { startKafka } = require('./src/kafka');
      await startKafka(onRecord, log);
    } catch (e) {
      log.error('Could not start the Kafka consumer:', e.message);
      log.error('The map will still load, but no trains will arrive. Try "npm run demo" to test the map.');
    }
  }
});

setInterval(() => {
  const s = store.summary();
  log.info(`trains running ${s.running}, on map ${s.onMap}, messages ${s.messages}, unknown locations ${s.unknownLocations}`);
}, 60000);
