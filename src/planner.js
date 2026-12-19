'use strict';

// Journey planner. TfL's Journey Planner finds the journeys (it covers
// National Rail across the South East as well as TfL's own lines, for any
// date and time); this adds how busy each train is likely to be:
//
//   National Rail legs - a live count from Darwin when the train is close
//     enough to be in the live feed, otherwise the operator's own typical
//     figures (where an operator publishes them), by train and stop.
//   Tube, DLR, Overground and Elizabeth line legs - TfL's NUMBAT counts of
//     people per train on each stretch at that hour of that kind of day.
//
// Everything here is advice about likely conditions, never a promise.

const JP = 'https://api.tfl.gov.uk/Journey/JourneyResults';
const SEARCH = 'https://api.tfl.gov.uk/StopPoint/Search';
const MODES = 'national-rail,tube,dlr,overground,elizabeth-line,tram';
const UA = 'uk-train-tracker (github.com/theimben/train-tracker)';

async function getJson(url, ms = 15000, tries = 2) {
  const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(ms) });
  // TfL limits requests without a key; the rest of the server uses some
  // of that allowance, so wait a moment and try again once.
  if (r.status === 429 && tries > 1) {
    await new Promise(res => setTimeout(res, 2500));
    return getJson(url, ms, tries - 1);
  }
  // 300 is TfL asking which of several places was meant: still JSON.
  if (!r.ok && r.status !== 300) { const e = new Error(`TfL answered ${r.status}`); e.status = r.status; throw e; }
  return { status: r.status, body: await r.json() };
}

// TfL gives times as London wall-clock time without an offset.
const londonParts = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
function londonToEpoch(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(String(s || ''));
  if (!m) return null;
  const guess = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  const p = Object.fromEntries(londonParts.formatToParts(new Date(guess)).map(x => [x.type, x.value]));
  const shown = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute);
  return guess - (shown - guess);
}
function londonNow() {
  const p = Object.fromEntries(londonParts.formatToParts(new Date()).map(x => [x.type, x.value]));
  return { date: `${p.year}${p.month}${p.day}`, time: `${p.hour}${p.minute}` };
}

const cleanName = s => String(s || '')
  .replace(/\s+(?:Rail|Underground|DLR|Elizabeth line|Overground|Tram)\s+(?:Station|Stop)$/i, '')
  .replace(/\s+(?:Station|Stop)$/i, '').trim();

const TFL_LINE_MODES = new Set(['tube', 'dlr', 'overground', 'elizabeth-line']);

class Planner {
  constructor({ stats, getDarwin, typical, numbatLinks, tflStations = () => [], disruptions = null, log = console }) {
    this.disruptions = disruptions;
    this.stats = stats;
    this.tflStations = tflStations;   // [[name, lat, lon]] for TfL's own stations
    this.getDarwin = getDarwin;
    this.typical = typical;
    this.links = numbatLinks;
    // The server's logger has no warn; fall back to error.
    this.log = { ...log, warn: (log.warn || log.error || console.warn).bind(log) };
    this.places = new Map();   // typed name -> { id, name } (or null for no match)
    this.cache = new Map();    // url -> { at, value }
  }

  // A typed station name to something TfL's planner understands.
  async place(q) {
    const name = String(q || '').trim().slice(0, 80);
    if (!name) return null;
    if (/^(?:910G|940G|HUB|490|9400)[A-Z0-9]+$/i.test(name)) return { id: name.toUpperCase(), name };
    const k = name.toLowerCase();
    if (this.places.has(k)) return this.places.get(k);
    let hit = null;
    try {
      const { body } = await getJson(`${SEARCH}/${encodeURIComponent(name)}?modes=${MODES}&maxResults=5`);
      const ms = (body && body.matches) || [];
      // An exact name first ("Waterloo" should not become "Waterloo East").
      const exact = ms.find(m => cleanName(m.name).toLowerCase() === k.replace(/^london\s+/, '')
        || cleanName(m.name).toLowerCase() === k);
      const m = exact || ms[0];
      if (m) hit = { id: m.id, name: cleanName(m.name) };
      // The planner cannot route from an interchange "hub": use one of its
      // stations, National Rail first, then the Tube, Elizabeth line, DLR.
      if (hit && /^HUB/.test(hit.id)) {
        const { body: hub } = await getJson(`https://api.tfl.gov.uk/StopPoint/${hit.id}`);
        const kids = [];
        const walk = x => { for (const c of (x && x.children) || []) {
          if (c.stopType === 'NaptanRailStation' || c.stopType === 'NaptanMetroStation') kids.push(c);
          walk(c);
        } };
        walk(hub);
        const rank = c => { const md = c.modes || [];
          return md.includes('national-rail') ? 0 : md.includes('tube') ? 1 : md.includes('elizabeth-line') ? 2
            : md.includes('overground') ? 3 : md.includes('dlr') ? 4 : 5; };
        kids.sort((x, y) => rank(x) - rank(y));
        if (kids[0]) hit.id = kids[0].naptanId;
        else hit = null;
      }
    } catch (e) { this.log.warn(`[planner] search ${name}: ${e.message}`); }
    // Not found (or TfL busy): the station's position from our own lists.
    // TfL's planner works from a position too, with a short walk added.
    if (!hit) {
      const plain = s => s.toLowerCase().replace(/\s*\([^)]*\)/g, '').replace(/[^a-z0-9]/g, '');
      const st = (this.stats.stations || []).find(s => plain(s[0]) === plain(name))
        || (this.tflStations() || []).find(s => plain(s[0]) === plain(name));
      if (st) {
        // Not remembered: next time TfL's search may answer properly.
        return { id: `${(+st[1]).toFixed(5)},${(+st[2]).toFixed(5)}`, name: st[0] };
      }
    }
    if (this.places.size > 2000) this.places.clear();
    if (hit) this.places.set(k, hit);
    return hit;
  }

  // TIPLOCs for a National Rail stop on a TfL leg: its NaPTAN code is
  // usually the TIPLOC, and the station's name finds the rest.
  railTpls(point) {
    const out = new Set();
    const id = point && (point.naptanId || point.id || '');
    if (/^910G/.test(id)) out.add(id.slice(4));
    const nm = cleanName(point && (point.commonName || point.name));
    const st = nm && this.stats.stationTiplocs && (this.stats.stationTiplocs(nm) || this.stats.stationTiplocs(`London ${nm}`));
    if (st) for (const t of st.tpls) out.add(t);
    return out;
  }

  // buses: true to include buses (TfL's planner covers London's and many
  // around it); otherwise trains, trams and walking only.
  async plan({ from, to, date, time, arrive = false, buses = false }) {
    const [A, B] = await Promise.all([this.place(from), this.place(to)]);
    if (!A) return { error: `Could not find a station called "${from}".` };
    if (!B) return { error: `Could not find a station called "${to}".` };
    const now = londonNow();
    const d = /^\d{4}-\d{2}-\d{2}$/.test(date || '') ? date.replace(/-/g, '') : now.date;
    const t = /^\d{2}:\d{2}$/.test(time || '') ? time.replace(':', '') : now.time;
    const query = (a, b) => `${JP}/${encodeURIComponent(a)}/to/${encodeURIComponent(b)}?date=${d}&time=${t}`
      + `&timeIs=${arrive ? 'Arriving' : 'Departing'}&nationalSearch=true&walkingSpeed=Average`
      + `&mode=${encodeURIComponent(`${MODES},${buses ? 'bus,' : ''}walking`)}`;
    let url = query(A.id, B.id);
    const hit = this.cache.get(url);
    let body;
    if (hit && Date.now() - hit.at < 90e3) body = hit.value;
    else {
      let r;
      try { r = await getJson(url); } catch (e) {
        // TfL answers "not found" when nothing runs at all (Christmas Day).
        if (e.status === 404) return { from: A, to: B, date: `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}`, time: `${t.slice(0, 2)}:${t.slice(2)}`, arrive: !!arrive, journeys: [],
          note: 'TfL found no journeys at that time: services may not be running (on Christmas Day, for example, nothing runs).' };
        throw e;
      }
      // An interchange (Clapham Junction, Canary Wharf) comes back as a
      // list of the stops there: take TfL's own best match for each end.
      if (r.status === 300) {
        const pick = (dis, fallback) => {
          const opts = ((dis && dis.disambiguationOptions) || []).filter(o => o.place && /StopPoint/i.test(o.place.placeType || '') && /^(?:910G|940G)/.test(o.parameterValue || ''));
          if (!opts.length) return fallback;
          const best = opts.slice().sort((x, y) => (y.matchQuality || 0) - (x.matchQuality || 0))[0];
          return best.parameterValue || fallback;
        };
        const a2 = pick(r.body.fromLocationDisambiguation, A.id), b2 = pick(r.body.toLocationDisambiguation, B.id);
        r = await getJson(query(a2, b2));
        if (r.status === 300) return { error: 'TfL could not tell which stations were meant. Try the full station name.' };
      }
      body = r.body;
      this.cache.set(url, { at: Date.now(), value: body });
      if (this.cache.size > 300) this.cache.delete(this.cache.keys().next().value);
    }
    const journeys = (body.journeys || []).slice(0, 6).map(j => this.journey(j));
    // Line closures, strikes, engineering works and incidents on each leg.
    if (this.disruptions) {
      try {
        await this.disruptions.prepare(journeys);
        for (const j of journeys) {
          for (const l of j.legs) l.alerts = this.disruptions.forLeg(l);
          j.alerts = j.legs.reduce((n, l) => n + ((l.alerts && l.alerts.length) || 0), 0);
        }
      } catch (e) { this.log.warn(`[planner] disruption: ${e.message}`); }
    }
    // The quietest choice, among journeys where every train leg has a figure.
    const rated = journeys.filter(j => j.rated);
    if (rated.length > 1) {
      const q = rated.reduce((a, j) => (j.worst.pct < a.worst.pct ? j : a));
      if (rated.some(j => j !== q && j.worst.pct - q.worst.pct >= 10)) q.quietest = true;
    }
    return {
      from: A, to: B, date: `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}`, time: `${t.slice(0, 2)}:${t.slice(2)}`,
      arrive: !!arrive, buses: !!buses, journeys,
    };
  }

  journey(j) {
    const legs = (j.legs || []).map(l => this.leg(l));
    const train = legs.filter(l => l.mode !== 'walking');
    const withBusy = train.filter(l => l.busy && Number.isFinite(l.busy.pct));
    const worst = withBusy.length ? withBusy.reduce((a, l) => (l.busy.pct > a.busy.pct ? l : a)).busy : null;
    return {
      start: londonToEpoch(j.startDateTime), end: londonToEpoch(j.arrivalDateTime), duration: j.duration,
      changes: Math.max(0, train.length - 1), legs,
      worst: worst ? { pct: worst.pct, src: worst.src } : null,
      rated: train.length > 0 && withBusy.length === train.length,
      rail: train.filter(l => l.mode === 'national-rail').length,
    };
  }

  leg(l) {
    const mode = l.mode && l.mode.id;
    const ro = (l.routeOptions || [])[0] || {};
    const lineId = ro.lineIdentifier && ro.lineIdentifier.id;
    const dep = londonToEpoch(l.departureTime), arr = londonToEpoch(l.arrivalTime);
    const stops = ((l.path && l.path.stopPoints) || []).map(s => cleanName(s.name));
    const out = {
      mode, line: lineId || null, lineName: ro.name || (l.mode && l.mode.name) || '',
      from: cleanName(l.departurePoint && l.departurePoint.commonName),
      to: cleanName(l.arrivalPoint && l.arrivalPoint.commonName),
      dep, arr, mins: l.duration, stops,
      towards: (ro.directions || [])[0] ? cleanName(ro.directions[0]) : null,
      summary: (l.instruction && l.instruction.summary) || '',
      disrupted: !!l.isDisrupted,
      path: this.path(l.path && l.path.lineString),
      busy: null, live: null,
    };
    try {
      if (mode === 'national-rail') this.rail(l, out);
      else if (TFL_LINE_MODES.has(mode) && lineId) this.tfl(out);
    } catch (e) { this.log.warn(`[planner] busy ${mode}: ${e.message}`); }
    return out;
  }

  // TfL's route drawing, thinned to keep the answer small.
  path(lineString) {
    let pts;
    try { pts = JSON.parse(lineString || '[]'); } catch { return null; }
    if (!Array.isArray(pts) || pts.length < 2) return null;
    const step = Math.max(1, Math.floor(pts.length / 120));
    const out = pts.filter((_, i) => i % step === 0 || i === pts.length - 1)
      .map(p => [+(+p[0]).toFixed(5), +(+p[1]).toFixed(5)]);
    return out;
  }

  rail(l, out) {
    const fromT = this.railTpls(l.departurePoint);
    const toT = this.railTpls(l.arrivalPoint);
    const darwin = this.getDarwin();
    // Live: the same train in Darwin, leaving within two minutes of the time.
    if (darwin && darwin.journeys && fromT.size && toT.size) {
      const m = darwin.journeys(fromT, toT).find(x => Math.abs(x.depSched - out.dep) <= 2 * 60e3);
      if (m) {
        out.live = {
          id: m.id || null, hc: m.hc, toc: m.toc, plat: m.plat || null,
          depEst: m.depAct || m.depEst || null, arrEst: m.arrAct || m.arrEst || null,
          late: m.depEst && m.depSched ? Math.round((m.depEst - m.depSched) / 60e3) : null,
          cancelled: m.cancelled, reason: m.reason || null,
        };
        if (Number.isFinite(m.load)) out.busy = { pct: m.load, src: 'live' };
        else if (m.loadTyp && Number.isFinite(m.loadTyp.pct)) out.busy = { pct: m.loadTyp.pct, src: 'typical', at: out.from };
      }
    }
    // Usual figures from the operator's file, by stop and time.
    if (this.typical && this.typical.findTrain && fromT.size) {
      const dt = new Date(out.dep);
      const p = Object.fromEntries(londonParts.formatToParts(dt).map(x => [x.type, x.value]));
      const day = new Date(Date.UTC(+p.year, +p.month - 1, +p.day)).getUTCDay();
      const depMin = (+p.hour % 24) * 60 + +p.minute;
      const arrP = Object.fromEntries(londonParts.formatToParts(new Date(out.arr)).map(x => [x.type, x.value]));
      let arrMin = (+arrP.hour % 24) * 60 + +arrP.minute;
      if (arrMin < depMin) arrMin += 1440;
      const stopPts = ((l.path && l.path.stopPoints) || []);
      const along = stopPts.slice(0, -1).map(sp => [...this.railTpls(sp)]);
      const f = this.typical.findTrain({ day, tpls: [...fromT], depMin, along, arrMin });
      if (f && f.similar) {
        const t = `${String(Math.floor(f.similar.m / 60) % 24).padStart(2, '0')}:${String(f.similar.m % 60).padStart(2, '0')}`;
        out.typical = { pct: f.pct, similar: t, hc: f.hc };
        if (!out.busy) out.busy = { pct: f.pct, src: 'similar', at: out.from, other: t };
      } else if (f) {
        const at = f.peak.i === 0 ? out.from : cleanName(stopPts[f.peak.i - 1].name);
        out.typical = { pct: f.pct, peak: f.peak.pct, at, hc: f.hc, offBy: f.offBy };
        if (!out.busy || out.busy.src !== 'live') out.busy = { pct: f.peak.pct, src: 'typical', at, leaving: f.pct };
      }
    }
  }

  tfl(out) {
    if (!this.links) return;
    const seq = [out.from, ...out.stops];
    const n = seq.length - 1;
    if (n < 1) return;
    let peak = null, sum = 0, k = 0, seats = null;
    for (let i = 0; i < n; i++) {
      const at = out.dep + ((out.arr - out.dep) * i) / n;
      const r = this.links.at(out.line, seq[i], seq[i + 1], at);
      if (!r) continue;
      seats = r.seats;
      sum += r.people; k++;
      if (!peak || r.people > peak.people) peak = { people: r.people, pct: r.pct, from: seq[i], to: seq[i + 1] };
    }
    if (!peak) return;
    out.busy = {
      pct: peak.pct, src: 'numbat', people: peak.people, from: peak.from, to: peak.to,
      avg: Math.round(sum / k), seats, stretches: k, of: n,
    };
  }
}

module.exports = { Planner, londonToEpoch };
