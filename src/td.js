// Train Describer: the signalling system's berth-by-berth record of where
// each train (by headcode) is. On its own a berth has no position; Network
// Rail's SMART reference data (data/smart.csv.gz, Open Government Licence)
// says which berth steps mean a train arriving at or leaving a station, and
// how many seconds the step is from the event itself.
//
// Used to put trains into stations the moment they arrive, rather than
// waiting the half a minute or more Train Movements takes to report it.

const fs = require('fs');
const zlib = require('zlib');
const path = require('path');

function loadSmart(file = path.join(__dirname, '..', 'data', 'smart.csv.gz')) {
  const steps = new Map();   // "TD|from|to" -> { stanox, event, offset }
  let text = '';
  try { text = zlib.gunzipSync(fs.readFileSync(file)).toString('utf8'); } catch { return steps; }
  for (const line of text.split(/\r?\n/)) {
    // TD, step type, from berth, to berth, STANOX, name, event, platform, ..., offset (s), ...
    const c = line.split(',');
    if (c.length < 10 || !c[4] || !/^[ABCD]$/.test(c[6])) continue;
    steps.set(`${c[0]}|${c[2]}|${c[3]}`, { stanox: c[4], event: c[6], offset: Number(c[9]) || 0, platform: c[7] || '' });
  }
  return steps;
}

class TrainDescriber {
  constructor({ onEvent, log = console }) {
    this.steps = loadSmart();
    this.onEvent = onEvent;
    this.log = log;
    this.stats = { messages: 0, steps: 0, matched: 0, used: 0 };
  }

  ingest(text) {
    const list = JSON.parse(text);
    for (const m of Array.isArray(list) ? list : [list]) {
      this.stats.messages++;
      const ca = m && m.CA_MSG;
      if (!ca) continue;
      this.stats.steps++;
      const s = this.steps.get(`${ca.area_id}|${ca.from}|${ca.to}`);
      if (!s) continue;
      this.stats.matched++;
      const at = Number(ca.time) + s.offset * 1000;
      // A and C: arriving (up and down lines); B and D: departing.
      const arrive = s.event === 'A' || s.event === 'C';
      if (this.onEvent(String(ca.descr || '').trim(), s.stanox, arrive ? 'ARRIVAL' : 'DEPARTURE', at, s.platform)) this.stats.used++;
    }
  }

  summary() { return { berthSteps: this.steps.size, ...this.stats }; }
}

module.exports = { TrainDescriber };
