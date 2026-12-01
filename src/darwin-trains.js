// Train state built from the Darwin Push Port feed.
//
// Darwin tells us two things: a schedule (the ordered list of places a train
// will call at or pass) and a stream of forecasts (actual and estimated times
// at those places). Position comes from combining them:
//
//   * the last place with an ACTUAL time is where the train definitely was;
//   * if that actual was a departure or a pass, the train is running towards
//     the next place, due at its estimated time, so the browser interpolates
//     between the two;
//   * if it was only an arrival, the train is standing at that place until a
//     departure is reported.
//
// The shape sent to the browser matches the Train Movements version exactly,
// so the map itself does not care which feed is behind it.

const { asArray, textOf, timeOfDay, ssdToEpoch, unwrap } = require('./darwin');
const { categoryFromHeadcode } = require('./trust');

const SCHEDULE_KEYS = ['OR', 'OPOR', 'IP', 'OPIP', 'PP', 'DT', 'OPDT'];
const STALE_AFTER_MS = 60 * 60 * 1000;
const TERMINATED_LINGER_MS = 3 * 60 * 1000;
const TRAIL_LENGTH = 12;

class DarwinStore {
  constructor({ locations, tocNames = {}, track = null }) {
    this.locations = locations; // Map tiploc -> { name, lat, lon }
    this.tocNames = tocNames;
    this.track = track;         // optional TrackNetwork, for following the rails
    this.trains = new Map(); // rid -> state
    this.changed = new Set();
    this.removed = new Set();
    this.stats = { messages: 0, schedules: 0, forecasts: 0, unknownLocations: new Map(), xmlSeen: 0 };
  }

  // Mark a train as needing its map payload rebuilt. Everything else reads
  // the cached payload, so a snapshot of a few thousand trains stays cheap.
  touch(rid) {
    const t = this.trains.get(rid);
    if (t) t.dirty = true;
    this.changed.add(rid);
  }

  payload(t) {
    if (!t.dirty && t._ser !== undefined) return t._ser;
    t._ser = this.serialise(t);
    t.dirty = false;
    return t._ser;
  }

  loc(tpl) {
    if (!tpl) return null;
    const l = this.locations.get(tpl);
    if (!l) {
      this.stats.unknownLocations.set(tpl, (this.stats.unknownLocations.get(tpl) || 0) + 1);
      return null;
    }
    return { tpl, name: l.name, lat: l.lat, lon: l.lon };
  }

  handle(payload) {
    this.stats.messages++;
    for (const uR of asArray(payload.uR)) {
      for (const s of asArray(uR.schedule)) this.onSchedule(s);
      for (const ts of asArray(uR.TS)) this.onTS(ts);
      for (const d of asArray(uR.deactivated)) this.onDeactivated(d);
    }
  }

  onSchedule(s) {
    if (!s || !s.rid) return;
    this.stats.schedules++;
    if (s.deleted === 'true' || s.deleted === true) {
      if (this.trains.delete(s.rid)) { this.changed.delete(s.rid); this.removed.add(s.rid); }
      return;
    }

    // Gather every calling and passing point. In this JSON rendering the
    // elements are grouped by type, which loses their document order, so
    // they are put back in order by their working times below.
    const raw = [];
    for (const key of SCHEDULE_KEYS) {
      for (const l of asArray(s[key])) {
        if (!l || !l.tpl) continue;
        const wt = timeOfDay(l.wtd) ?? timeOfDay(l.wtp) ?? timeOfDay(l.wta);
        if (wt == null) continue;
        raw.push({
          tpl: String(l.tpl).trim(),
          kind: key,
          wtaRaw: timeOfDay(l.wta), wtdRaw: timeOfDay(l.wtd), wtpRaw: timeOfDay(l.wtp),
          ptaRaw: timeOfDay(l.pta), ptdRaw: timeOfDay(l.ptd),
          sortRaw: wt,
          cancelled: l.can === 'true' || l.can === true,
        });
      }
    }
    if (!raw.length) return;

    // Anchor on the origin's time, then unwrap everything past midnight.
    const originKey = raw.find(l => l.kind === 'OR' || l.kind === 'OPOR');
    const anchor = originKey ? originKey.sortRaw : Math.min(...raw.map(l => l.sortRaw));
    for (const l of raw) {
      l.sort = unwrap(l.sortRaw, anchor);
      l.wta = unwrap(l.wtaRaw, anchor); l.wtd = unwrap(l.wtdRaw, anchor); l.wtp = unwrap(l.wtpRaw, anchor);
      l.pta = unwrap(l.ptaRaw, anchor); l.ptd = unwrap(l.ptdRaw, anchor);
    }
    raw.sort((a, b) => a.sort - b.sort);

    const locs = raw.map(l => ({ ...l, place: this.loc(l.tpl) }));
    const existing = this.trains.get(s.rid);
    const hc = String(s.trainId || existing?.hc || '').trim();

    this.trains.set(s.rid, {
      rid: s.rid,
      uid: s.uid || '',
      hc,
      category: categoryFromHeadcode(hc),
      toc: s.toc || '',
      tocName: this.tocNames[s.toc] || '',
      ssd: s.ssd || '',
      cancelled: !!s.cancelReason,
      locs,
      forecast: existing ? existing.forecast : new Map(),
      trail: existing ? existing.trail : [],
      lastSeen: Date.now(),
      terminated: existing ? existing.terminated : false,
    });
    this.touch(s.rid);
  }

  onTS(ts) {
    if (!ts || !ts.rid) return;
    this.stats.forecasts++;
    const t = this.trains.get(ts.rid);
    if (!t) return; // forecast for a schedule we have not been sent
    t.lastSeen = Date.now();

    for (const l of asArray(ts.Location)) {
      if (!l || !l.tpl) continue;
      const tpl = String(l.tpl).trim();
      const f = t.forecast.get(tpl) || {};
      for (const ev of ['arr', 'dep', 'pass']) {
        const e = l[ev];
        if (!e || typeof e !== 'object') continue;
        const at = timeOfDay(e.at), et = timeOfDay(e.et);
        if (at != null || et != null) {
          f[ev] = { ...(f[ev] || {}), ...(at != null ? { at } : {}), ...(et != null ? { et } : {}) };
        }
      }
      const plat = textOf(l.plat);
      if (plat) f.plat = plat;
      t.forecast.set(tpl, f);
    }
    this.touch(ts.rid);
  }

  onDeactivated(d) {
    const rid = d && (typeof d === 'string' ? d : d.rid);
    if (rid && this.trains.delete(rid)) { this.changed.delete(rid); this.removed.add(rid); }
  }

  // Resolve each scheduled location to the best time we know and whether it
  // has actually happened. Times come back unwrapped, matching locs[].sort.
  timeline(t) {
    const anchorRef = t.locs.length ? t.locs[0].sort : 0;
    return t.locs.map(l => {
      const f = t.forecast.get(l.tpl) || {};
      const pick = ev => {
        const e = f[ev];
        if (!e) return {};
        return {
          at: e.at != null ? unwrap(e.at, anchorRef) : null,
          et: e.et != null ? unwrap(e.et, anchorRef) : null,
        };
      };
      const arr = pick('arr'), dep = pick('dep'), pass = pick('pass');
      const actualDepart = dep.at ?? pass.at ?? null;
      const actualArrive = arr.at ?? null;
      // Scheduled time for each kind of event, so a forecast is only ever
      // compared against the timetable entry of the same kind.
      const schedArr = l.pta ?? l.wta ?? null;
      const schedDep = l.ptd ?? l.wtd ?? null;
      const schedPass = l.wtp ?? null;
      const best = actualDepart ?? actualArrive ?? dep.et ?? pass.et ?? arr.et
        ?? l.wtd ?? l.wtp ?? l.wta;
      // When the train reaches this place - the target to interpolate towards.
      const arriveBest = arr.at ?? pass.at ?? arr.et ?? pass.et ?? schedArr ?? schedPass ?? best;
      return { ...l, plat: f.plat || '', arr, dep, pass, actualDepart, actualArrive,
        best, arriveBest, schedArr, schedDep, schedPass };
    });
  }

  serialise(t) {
    const line = this.timeline(t);
    const placed = line.filter(l => l.place);
    if (!placed.length) return null;

    // Last point the train has actually been reported at.
    let lastIdx = -1;
    for (let i = 0; i < line.length; i++) {
      if (line[i].actualDepart != null || line[i].actualArrive != null) lastIdx = i;
    }

    const toEpoch = secs => ssdToEpoch(t.ssd, secs);
    const first = placed[0];
    let from = null, to = null, dep = null, run = 0, event = '', platform = '', path = null;
    let terminated = t.terminated;

    if (lastIdx === -1) {
      from = first.place;
      event = 'NOT STARTED';
      platform = first.plat;
    } else {
      const here = line[lastIdx];
      platform = here.plat;
      const moving = here.actualDepart != null;
      // Walk forward to the next location we can actually draw.
      let next = null;
      if (moving) {
        for (let j = lastIdx + 1; j < line.length; j++) {
          if (line[j].place && line[j].arriveBest != null && line[j].arriveBest > here.actualDepart) { next = line[j]; break; }
        }
      }
      const herePlace = here.place || [...placed].reverse().find(p => p.sort <= here.sort) || first;
      from = herePlace;
      event = moving ? (here.pass.at != null ? 'PASS' : 'DEPARTURE') : 'ARRIVAL';
      if (next) {
        to = next.place;
        dep = toEpoch(here.actualDepart);
        run = Math.max(30000, toEpoch(next.arriveBest) - dep);
        if (this.track) path = this.track.route('tiploc', herePlace.tpl, next.place.tpl);
      } else if (!moving && lastIdx === line.length - 1) {
        terminated = true;
      }
    }

    if (from && from.lat != null) {
      const last = t.trail[t.trail.length - 1];
      if (!last || last[0] !== from.lat || last[1] !== from.lon) {
        t.trail.push([from.lat, from.lon]);
        if (t.trail.length > TRAIL_LENGTH) t.trail.shift();
      }
    }
    t.terminated = terminated;
    if (!from || from.lat == null) return null;

    // Lateness. Darwin's worth is its forecast, so prefer the next place it
    // has estimated a time for - that is how late the train is going to be,
    // which is what a passenger cares about. Fall back to the last report.
    let variation = 0, status = 'ON TIME';
    // Pair each forecast with the timetable entry of the same kind.
    const pairs = l => [
      [l.arr.et, l.schedArr], [l.pass.et, l.schedPass], [l.dep.et, l.schedDep],
    ].find(([a, b]) => a != null && b != null);
    let got = null;
    for (let i = lastIdx + 1; i < line.length && !got; i++) got = pairs(line[i]);
    if (!got && lastIdx >= 0) {
      const h = line[lastIdx];
      got = [
        [h.dep.at, h.schedDep], [h.pass.at, h.schedPass], [h.arr.at, h.schedArr],
      ].find(([a, b]) => a != null && b != null);
    }
    if (got) {
      variation = Math.round((got[0] - got[1]) / 60);
      status = variation > 0 ? 'LATE' : variation < 0 ? 'EARLY' : 'ON TIME';
    }
    if (t.cancelled) status = 'OFF ROUTE';

    return {
      id: t.rid,
      hc: t.hc || t.uid || t.rid.slice(-6),
      cat: t.category,
      toc: t.toc,
      tocName: t.tocName,
      status,
      var: variation,
      ev: event,
      plat: platform,
      origin: first ? first.place.name : null,
      originDep: first ? toEpoch(first.best) : null,
      from: { n: from.name, lat: from.lat, lon: from.lon },
      to: to ? { n: to.name, lat: to.lat, lon: to.lon } : null,
      dep,
      run,
      path,
      last: lastIdx >= 0 ? toEpoch(line[lastIdx].best) : null,
      term: terminated,
      trail: t.trail,
    };
  }

  expire(now = Date.now()) {
    for (const [rid, t] of this.trains) {
      const age = now - t.lastSeen;
      if (age > STALE_AFTER_MS || (t.terminated && age > TERMINATED_LINGER_MS)) {
        this.trains.delete(rid);
        this.changed.delete(rid);
        this.removed.add(rid);
      }
    }
  }

  snapshot() {
    const out = [];
    for (const t of this.trains.values()) {
      const s = this.payload(t);
      if (s && s.ev !== 'NOT STARTED') out.push(s);
    }
    return out;
  }

  drainChanges() {
    const trains = [];
    for (const rid of this.changed) {
      const t = this.trains.get(rid);
      const s = t && this.payload(t);
      if (s && s.ev !== 'NOT STARTED') trains.push(s);
    }
    const removed = [...this.removed];
    this.changed.clear();
    this.removed.clear();
    return { trains, removed };
  }

  // Why each train is or is not on the map. Used by /api/diagnostics.
  breakdown() {
    let placed = 0, notStarted = 0, noKnownPlace = 0, someUnknown = 0;
    for (const t of this.trains.values()) {
      const known = t.locs.filter(l => l.place).length;
      if (known === 0) { noKnownPlace++; continue; }
      if (known < t.locs.length) someUnknown++;
      const s = this.payload(t);
      if (s && s.ev !== 'NOT STARTED') placed++;
      else notStarted++;
    }
    return { placed, notStarted, noKnownPlace, withSomeUnknownStops: someUnknown };
  }

  topUnknown(n = 40) {
    return [...this.stats.unknownLocations.entries()]
      .sort((a, b) => b[1] - a[1]).slice(0, n)
      .map(([tpl, hits]) => ({ tpl, hits }));
  }

  summary() {
    let placed = 0;
    for (const t of this.trains.values()) {
      const s = this.payload(t);
      if (s && s.ev !== 'NOT STARTED') placed++;
    }
    return {
      running: this.trains.size,
      onMap: placed,
      messages: this.stats.messages,
      unknownLocations: this.stats.unknownLocations.size,
    };
  }
}

module.exports = { DarwinStore };
