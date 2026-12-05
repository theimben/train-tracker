// The extra data products: three more Kafka streams (train allocation and
// consist, Train Describer, RTPPM) and three web APIs (Knowledgebase
// incidents and stations, temporary speed restrictions).
//
// Each one is switched on by its settings in the environment. Everything
// that arrives is counted and a few raw messages are kept, so its format can
// be checked from outside (GET /api/admin/sample, with ADMIN_TOKEN) before a
// parser relies on it. Parsers register with `on(key, fn)`.

const STREAMS = [
  { key: 'consist', prefix: 'CONSIST_', label: 'Train allocation & consist' },
  { key: 'td', prefix: 'TD_', label: 'Train Describer' },
  { key: 'rtppm', prefix: 'RTPPM_', label: 'RTPPM' },
];

const APIS = [
  { key: 'incidents', label: 'Knowledgebase incidents', env: 'KB_INCIDENTS_KEY', everyMin: 5,
    url: 'https://api1.raildata.org.uk/1010-knowlegebase-incidents-xml-feed1_0/incidents.xml' },
  { key: 'kbstations', label: 'Knowledgebase stations', env: 'KB_STATIONS_KEY', everyMin: 24 * 60,
    url: 'https://api1.raildata.org.uk/1010-knowlegebase-stations-xml-feed1_1/4.0/stations-SW.xml' },
  { key: 'tsr', label: 'Temporary speed restrictions', env: 'TSR_KEY', everyMin: 6 * 60,
    url: 'https://api1.raildata.org.uk/1427-tsr_api_1_0/Scripts/tsr_endpoint.php' },
];

const KEEP_FIRST = 25, KEEP_LAST = 25, SAMPLE_CHARS = 20000;

class Extras {
  constructor({ log = console } = {}) {
    this.log = log;
    this.state = {};       // key -> { label, kind, on, count, lastAt, error, first: [], last: [] }
    this.handlers = {};    // key -> [fn(raw)]
    this.latest = {};      // key -> latest full body (APIs)
  }

  on(key, fn) { (this.handlers[key] = this.handlers[key] || []).push(fn); }

  record(key, raw) {
    const s = this.state[key];
    s.count++;
    s.lastAt = Date.now();
    const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
    const clip = text.length > SAMPLE_CHARS ? `${text.slice(0, SAMPLE_CHARS)}…[${text.length} chars]` : text;
    if (s.first.length < KEEP_FIRST) s.first.push(clip);
    else { s.last.push(clip); if (s.last.length > KEEP_LAST) s.last.shift(); }
    for (const fn of this.handlers[key] || []) {
      try { fn(text); } catch (e) { s.parseErrors = (s.parseErrors || 0) + 1; s.lastParseError = e.message; }
    }
  }

  start() {
    const { startKafka } = require('./kafka');
    for (const st of STREAMS) {
      const on = !!process.env[`${st.prefix}KAFKA_TOPIC`];
      this.state[st.key] = { label: st.label, kind: 'stream', on, count: 0, lastAt: null, first: [], last: [] };
      if (!on) continue;
      startKafka(raw => this.record(st.key, raw), this.log, st.prefix, st.label).catch(e => {
        this.state[st.key].error = e.message;
        this.log.error(`${st.label}: ${e.message}`);
      });
    }
    for (const api of APIS) {
      const key = process.env[api.env];
      this.state[api.key] = { label: api.label, kind: 'api', on: !!key, count: 0, lastAt: null, first: [], last: [] };
      if (!key) continue;
      const poll = async () => {
        try {
          const r = await fetch(api.url, { headers: { 'x-apikey': key }, signal: AbortSignal.timeout(60000) });
          const body = await r.text();
          if (!r.ok) throw new Error(`HTTP ${r.status}: ${body.slice(0, 200)}`);
          this.latest[api.key] = body;
          this.state[api.key].error = null;
          this.record(api.key, body);
        } catch (e) {
          this.state[api.key].error = e.message;
          this.log.error(`${api.label}: ${e.message}`);
        }
      };
      poll();
      setInterval(poll, api.everyMin * 60e3);
    }
  }

  // Fetch from an API on demand (e.g. one station), with that API's key.
  async get(key, url) {
    const api = APIS.find(a => a.key === key);
    const k = api && process.env[api.env];
    if (!k) throw new Error(`${key} is not set up`);
    const r = await fetch(url, { headers: { 'x-apikey': k }, signal: AbortSignal.timeout(30000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.text();
  }

  summary() {
    return Object.fromEntries(Object.entries(this.state).map(([k, s]) => [k, {
      label: s.label, on: s.on, count: s.count, lastAt: s.lastAt, error: s.error || null,
      parseErrors: s.parseErrors || 0, lastParseError: s.lastParseError || null,
    }]));
  }

  sample(key) {
    const s = this.state[key];
    return s ? { ...this.summary()[key], first: s.first, last: s.last } : null;
  }
}

module.exports = { Extras, STREAMS, APIS };
