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

const fs = require('fs');
const path = require('path');
const { asArray, textOf, timeOfDay, ssdToEpoch, unwrap } = require('./darwin');
const { categoryFromHeadcode } = require('./trust');

const SCHEDULE_KEYS = ['OR', 'OPOR', 'IP', 'OPIP', 'PP', 'DT', 'OPDT'];
const STALE_AFTER_MS = 60 * 60 * 1000;
const TERMINATED_LINGER_MS = 3 * 60 * 1000;
const TRAIL_LENGTH = 12;
const ASSUMED_KPH = 90;  // only used when Darwin has not forecast the next arrival

// The first of these that holds a number, as a number; null if none does.
// An empty string is not zero.
function numberIn(...vs) {
  for (const v of vs) {
    if (v == null) continue;
    const t = typeof v === 'number' ? String(v) : textOf(v);
    if (t === '') continue;
    const n = Number(t);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function metres(a, b) {
  const R = 6371000, toR = Math.PI / 180;
  const dLat = (b[0] - a[0]) * toR, dLon = (b[1] - a[1]) * toR;
  const h = Math.sin(dLat / 2) ** 2 +
    Math.cos(a[0] * toR) * Math.cos(b[0] * toR) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function lineMetres(pts) {
  let d = 0;
  for (let i = 1; i < pts.length; i++) d += metres(pts[i - 1], pts[i]);
  return d;
}

// Distance from one place to the next, down the rails where we know them.
function legMetres(from, to, path) {
  if (path && path.length > 1) return lineMetres(path);
  if (from && to && from.lat != null && to.lat != null) {
    return metres([from.lat, from.lon], [to.lat, to.lon]);
  }
  return 0;
}

class DarwinStore {
  constructor({ locations, tocNames = {}, track = null, tag = 'D', src = 'darwin' }) {
    // Ids carry the feed they came from, so two feeds can share one map
    // without colliding and the browser can ask the right store for detail.
    this.tag = tag;
    this.src = src;
    this.locations = locations; // Map tiploc -> { name, lat, lon }
    this.tocNames = tocNames;
    this.track = track;         // optional TrackNetwork, for following the rails
    this.trains = new Map(); // rid -> state
    this.changed = new Set();
    this.removed = new Set();
    this.stats = { messages: 0, schedules: 0, forecasts: 0, unknownLocations: new Map(), xmlSeen: 0,
      // Which child elements the feed actually carries. The published schema
      // docs are vague about the newer ones, so count them and wire up what
      // turns up rather than guessing. Exposed by /api/diagnostics.
      elements: new Map() };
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
      for (const key of Object.keys(uR)) {
        if (key.startsWith('@') || key === '') continue;
        this.stats.elements.set(key, (this.stats.elements.get(key) || 0) + 1);
      }
      for (const s of asArray(uR.schedule)) this.onSchedule(s);
      for (const ts of asArray(uR.TS)) this.onTS(ts);
      for (const d of asArray(uR.deactivated)) this.onDeactivated(d);
      // Names vary between renderings of the schema, so accept either case.
      for (const f of asArray(uR.formationLoading ?? uR.FormationLoading)) this.onLoading(f);
      for (const f of asArray(uR.serviceLoading ?? uR.ServiceLoading)) this.onServiceLoading(f);
      for (const f of asArray(uR.scheduleFormations ?? uR.ScheduleFormations)) this.onFormation(f);
      for (const o of asArray(uR.trainOrder ?? uR.TrainOrder)) this.onTrainOrder(o);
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
      cancelReason: textOf(s.cancelReason),
      trainCat: (s.trainCat || '').trim(),
      forecast: existing ? existing.forecast : new Map(),
      trail: existing ? existing.trail : [],
      lastSeen: Date.now(),
      terminated: existing ? existing.terminated : false,
      length: existing ? existing.length : null,
      coaches: existing ? existing.coaches : null,
      loading: existing ? existing.loading : null,
      order: existing ? existing.order : null,
      lateReason: existing ? existing.lateReason : '',
    });
    this.touch(s.rid);
  }

  onTS(ts) {
    if (!ts || !ts.rid) return;
    this.stats.forecasts++;
    const t = this.trains.get(ts.rid);
    if (!t) return; // forecast for a schedule we have not been sent
    t.lastSeen = Date.now();

    const reason = textOf(ts.LateReason ?? ts.lateReason);
    if (reason) t.lateReason = reason;

    for (const l of asArray(ts.Location)) {
      if (!l || !l.tpl) continue;
      const tpl = String(l.tpl).trim();
      const f = t.forecast.get(tpl) || {};
      for (const ev of ['arr', 'dep', 'pass']) {
        const e = l[ev];
        if (!e || typeof e !== 'object') continue;
        const at = timeOfDay(e.at), et = timeOfDay(e.et);
        if (at != null || et != null) {
          f[ev] = {
            ...(f[ev] || {}),
            ...(at != null ? { at } : {}),
            ...(et != null ? { et } : {}),
            // Who reported it: TRUST, TD, CIS, Darwin or a human. Worth
            // showing - a Darwin guess reads differently from a TRUST fact.
            ...(e.src ? { src: String(e.src) } : {}),
          };
        }
      }
      const plat = textOf(l.plat);
      if (plat) f.plat = plat;
      // Platform may be withheld from the public even when Darwin knows it.
      const pl = l.plat;
      if (pl && typeof pl === 'object') {
        f.platSup = pl.platsup === 'true' || pl.cisPlatsup === 'true';
        f.platConf = pl.conf === 'true' || textOf(pl.conf) === 'true';
      }
      if (l.suppr === 'true' || l.suppr === true) f.suppr = true;
      const len = Number(textOf(l.length) || l.length);
      if (Number.isFinite(len) && len > 0) { f.length = len; t.length = len; }
      t.forecast.set(tpl, f);
    }
    this.touch(ts.rid);
  }

  // How full the train is, coach by coach, where the operator provides it.
  onLoading(fl) {
    const rid = fl && (fl.rid || fl.RID);
    const t = rid && this.trains.get(rid);
    if (!t) return;
    const coaches = [];
    for (const c of asArray(fl.Loading ?? fl.loading)) {
      if (!c) continue;
      const num = textOf(c.coachNumber) || String(c.coachNumber ?? '').trim();
      // In this JSON rendering an element's text is under the '' key:
      // <loading coachNumber="1">23</loading> is {"coachNumber":"1","":"23"}.
      const pct = numberIn(c, c.loadingValue, c.value);
      if (pct != null) coaches.push({ num, pct });
    }
    if (!coaches.length) return;
    t.loading = {
      tpl: fl.tpl ? String(fl.tpl).trim() : '',
      coaches,
      pct: Math.round(coaches.reduce((a, c) => a + c.pct, 0) / coaches.length),
      at: Date.now(),
      v: 2,
    };
    this.touch(rid);
  }

  // How full the whole train is, where an operator gives one figure rather
  // than coach by coach. Coach figures, where we have them, win.
  onServiceLoading(sl) {
    const rid = sl && (sl.rid || sl.RID);
    const t = rid && this.trains.get(rid);
    if (!t) return;
    // Can be given twice, as the typical figure and the expected one for
    // this run; the expected one wins.
    const all = asArray(sl.loadingPercentage ?? sl.LoadingPercentage ?? sl.loading);
    const pick = all.find(x => x && /expected/i.test(x.type || x.Type || '')) || all[0];
    const pct = numberIn(pick);
    if (pct == null) return;
    if (t.loading && t.loading.coaches && t.loading.coaches.length) return;
    t.loading = { tpl: sl.tpl ? String(sl.tpl).trim() : '', coaches: [], pct: Math.round(pct), at: Date.now(), v: 2 };
    this.touch(rid);
  }

  // Coach-by-coach make-up of the train, when published.
  onFormation(f) {
    const rid = f && (f.rid || f.RID);
    const t = rid && this.trains.get(rid);
    if (!t) return;
    const coaches = asArray(f.coaches ?? f.Coaches);
    const n = coaches.length || asArray(f.Coach ?? f.coach).length;
    if (n > 0) { t.coaches = n; this.touch(rid); }
  }

  // Which end of the platform the train will be at.
  onTrainOrder(o) {
    const tpl = o && o.tpl ? String(o.tpl).trim() : '';
    if (!tpl) return;
    for (const key of ['first', 'second', 'third']) {
      const slot = o[key];
      const rid = slot && (slot.rid || (slot.train && slot.train.rid));
      const t = rid && this.trains.get(rid);
      if (t) { t.order = { tpl, place: key, plat: textOf(o.plat) }; this.touch(rid); }
    }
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
    // Where the train last left (or will first leave), for typical loading.
    const typAt = lastIdx >= 0 ? line[lastIdx] : first;
    const typTpls = [typAt.tpl];
    const typDep = typAt.schedDep ?? typAt.schedPass ?? typAt.schedArr;
    let from = null, to = null, dep = null, run = 0, event = '', platform = '', path = null;
    let legId = '';
    let terminated = t.terminated;

    if (lastIdx === -1) {
      from = first.place;
      event = 'NOT STARTED';
      platform = first.plat;
    } else {
      const here = line[lastIdx];
      platform = here.plat;
      const moving = here.actualDepart != null;
      // The next place we can draw. Deliberately not filtered on time: if a
      // stop whose timetabled time has already gone by is skipped, a later
      // revised estimate puts it back in play and the train snaps backwards
      // onto a shorter leg, taking a different route through the junctions.
      // The target must depend only on how far the train has reported, so it
      // changes exactly once per leg.
      let next = null;
      if (moving) {
        for (let j = lastIdx + 1; j < line.length; j++) {
          if (line[j].place) { next = line[j]; break; }
        }
      }
      const herePlace = here.place || [...placed].reverse().find(p => p.sort <= here.sort) || first;
      from = herePlace;
      event = moving ? (here.pass.at != null ? 'PASS' : 'DEPARTURE') : 'ARRIVAL';
      if (next) {
        to = next.place;
        dep = toEpoch(here.actualDepart);
        if (this.track) path = this.track.route('tiploc', herePlace.tpl, next.place.tpl);
        const due = next.arriveBest != null ? toEpoch(next.arriveBest) : null;
        // A forecast arrival that is already in the past would mean an
        // instant hop, so fall back to a plain distance-over-speed guess.
        run = due != null && due > dep + 20000
          ? due - dep
          : Math.min(30 * 60000, Math.max(60000,
              legMetres(herePlace, next.place, path) / (ASSUMED_KPH / 3.6) * 1000));
        legId = `${herePlace.tpl}>${next.place.tpl}@${dep}`;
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
      id: `${this.tag}:${t.rid}`,
      src: this.src,
      uid: t.uid || '',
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
      legId,
      last: lastIdx >= 0 ? toEpoch(line[lastIdx].best) : null,
      term: terminated,
      trail: t.trail,
      // How full, 0-100, where the operator publishes it live; failing that,
      // how full it usually is leaving here (operators' period averages).
      load: t.loading && Number.isFinite(t.loading.pct) ? t.loading.pct : null,
      loadTyp: t.loading && Number.isFinite(t.loading.pct) ? null : this.typicalAt(t, typTpls, typDep),
    };
  }

  // Per-leg distances down the rails, worked out once per train. A long
  // journey is fifty-odd A* searches the first time and nothing thereafter,
  // and this only runs when somebody opens a train.
  legDistances(t, placed) {
    if (t._legM && t._legM.n === placed.length) return t._legM;
    const each = [];
    for (let i = 1; i < placed.length; i++) {
      const a = placed[i - 1], b = placed[i];
      const path = this.track ? this.track.route('tiploc', a.tpl, b.tpl) : null;
      each.push(legMetres(a.place, b.place, path));
    }
    t._legM = { n: placed.length, each, total: each.reduce((x, y) => x + y, 0) };
    return t._legM;
  }

  // Everything known about one train. Built on demand for the panel, so it
  // can be as full as it likes without weighing down the map feed.
  detail(rid) {
    const t = this.trains.get(rid);
    if (!t) return null;
    const line = this.timeline(t);
    const toEpoch = secs => (secs == null ? null : ssdToEpoch(t.ssd, secs));

    let lastIdx = -1;
    for (let i = 0; i < line.length; i++) {
      if (line[i].actualDepart != null || line[i].actualArrive != null) lastIdx = i;
    }

    const placed = line.filter(l => l.place);
    const dist = this.legDistances(t, placed);
    // Distance from the origin to each call, so the route strip can space the
    // stations by how far apart they actually are.
    const atM = new Map();
    let run = 0;
    placed.forEach((l, i) => {
      if (i > 0) run += dist.each[i - 1];
      atM.set(l, run);
    });
    let carry = 0;
    for (const l of line) {
      if (atM.has(l)) carry = atM.get(l);
      else atM.set(l, carry);   // an unplaced call sits with the last known one
    }

    // OP* are operational points the public timetable does not show; PP is a
    // passing point. Everything else is a station the train calls at.
    const PASSING = new Set(['PP', 'OPOR', 'OPIP', 'OPDT']);
    const calls = line.map((l, i) => {
      const f = t.forecast.get(l.tpl) || {};
      const src = (f.dep && f.dep.src) || (f.arr && f.arr.src) || (f.pass && f.pass.src) || '';
      return {
        tpl: l.tpl,
        name: l.place ? l.place.name : l.tpl,
        placed: !!l.place,
        lat: l.place ? l.place.lat : null,
        lon: l.place ? l.place.lon : null,
        passing: PASSING.has(l.kind),
        cancelled: !!l.cancelled,
        suppressed: !!f.suppr,
        plat: f.platSup ? '' : (l.plat || ''),
        platConfirmed: !!f.platConf,
        schedArr: toEpoch(l.schedArr), schedDep: toEpoch(l.schedDep), schedPass: toEpoch(l.schedPass),
        estArr: toEpoch(l.arr.et), estDep: toEpoch(l.dep.et), estPass: toEpoch(l.pass.et),
        actArr: toEpoch(l.arr.at), actDep: toEpoch(l.dep.at), actPass: toEpoch(l.pass.at),
        src,
        atM: Math.round(atM.get(l) || 0),
        // How full it usually is leaving here (operators' averages).
        loadTyp: !PASSING.has(l.kind) && l.ptd != null ? this.typicalAt(t, [l.tpl], l.ptd) : null,
        done: i <= lastIdx,
        here: i === lastIdx,
      };
    });

    // How much of the journey is behind the train.
    let doneM = 0;
    const lastPlacedPos = lastIdx < 0 ? -1
      : placed.findIndex(p => p === line[lastIdx]);
    for (let i = 0; i < Math.max(0, lastPlacedPos); i++) doneM += dist.each[i];

    const first = line[0], final = line[line.length - 1];
    const startedAt = toEpoch(first && (first.actualDepart ?? first.actualArrive));
    const lastReport = lastIdx >= 0 ? toEpoch(line[lastIdx].best) : null;
    const elapsedMs = startedAt && lastReport ? lastReport - startedAt : 0;
    const stops = line.filter(l => !PASSING.has(l.kind)).length;

    const payload = this.payload(t);
    return {
      feed: this.src,
      id: `${this.tag}:${t.rid}`,
      hc: t.hc,
      uid: t.uid,
      ssd: t.ssd,
      toc: t.toc,
      tocName: t.tocName,
      cat: t.category,
      trainCat: t.trainCat || '',
      status: payload ? payload.status : 'ON TIME',
      var: payload ? payload.var : 0,
      ev: payload ? payload.ev : '',
      cancelled: !!t.cancelled,
      cancelReasonCode: t.cancelReason || '',
      lateReasonCode: t.lateReason || '',
      consist: this.consistFor(t),
      terminated: !!t.terminated,
      origin: first ? { name: first.place ? first.place.name : first.tpl,
                        sched: toEpoch(first.schedDep ?? first.best),
                        act: toEpoch(first.actualDepart) } : null,
      destination: final ? { name: final.place ? final.place.name : final.tpl,
                             sched: toEpoch(final.schedArr ?? final.best),
                             est: toEpoch(final.arr.et ?? final.arr.at) } : null,
      position: payload ? { from: payload.from, to: payload.to, plat: payload.plat,
                            dep: payload.dep, run: payload.run } : null,
      stops,
      callsTotal: line.length,
      callsDone: lastIdx + 1,
      distanceM: Math.round(dist.total),
      distanceDoneM: Math.round(doneM),
      elapsedMs,
      avgKph: elapsedMs > 60000 ? Math.round(doneM / 1000 / (elapsedMs / 3600000)) : null,
      length: t.length || null,
      coaches: t.coaches || null,
      loading: t.loading || null,
      order: t.order || null,
      lastSeen: t.lastSeen,
      calls,
    };
  }

  // ---- surviving a restart ----
  // Darwin sends each timetable once, so anything only held in memory is
  // lost when the server restarts - which it does after every update - and
  // every later message for those trains is then ignored. The store is
  // written to disk every few minutes and on shutdown, and read back at start.
  save(file) {
    const out = [];
    for (const t of this.trains.values()) {
      out.push({
        ...t,
        locs: t.locs.map(({ place, ...l }) => l),   // places are looked up again on load
        forecast: [...t.forecast],
        _ser: undefined, _legM: undefined, dirty: undefined,
      });
    }
    const tmp = `${file}.tmp`;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify({ savedAt: Date.now(), trains: out }));
    fs.renameSync(tmp, file);
    return out.length;
  }

  load(file) {
    let doc;
    try { doc = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return 0; }
    let n = 0;
    for (const t of doc.trains || []) {
      if (!t || !t.rid || !Array.isArray(t.locs)) continue;
      t.locs = t.locs.map(l => ({ ...l, place: this.loc(l.tpl) }));
      t.forecast = new Map(t.forecast || []);
      t.trail = t.trail || [];
      // Saved before loading figures were read correctly, when a missing
      // figure came out as 0%. Anything read since carries v: 2.
      if (t.loading && t.loading.v !== 2 && !(t.loading.pct > 0)) t.loading = null;
      t.dirty = true;
      this.trains.set(t.rid, t);
      this.changed.add(t.rid);
      n++;
    }
    this.expire();
    return n;
  }

  // When a train's timetable says it should be finished.
  // The units making up this train, from the allocation and consist feed,
  // matched on headcode, date and where and when it starts.
  consistFor(t) {
    if (!this.consist || !t.locs.length) return null;
    const o = t.locs[0];
    const secs = o.wtd ?? o.ptd ?? o.wtp;
    if (secs == null) return null;
    const m = Math.floor(secs / 60) % 1440;
    const hhmm = `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
    return this.consist.get(t.hc, t.ssd, o.tpl, hhmm);
  }

  // Typical loading for this train leaving one of `tpls`, on its own day.
  typicalAt(t, tpls, depSecs) {
    if (!this.typical || !t.ssd) return null;
    // Times run past midnight as 24:xx; the day is the timetable's day.
    const day = new Date(`${t.ssd}T12:00:00Z`).getUTCDay();
    const depMin = Number.isFinite(depSecs) ? Math.floor(depSecs / 60) % 1440 : null;
    return this.typical.lookup({ uid: t.uid, hc: t.hc, day, tpls, depMin });
  }

  // A departure board for a station: every train with a public departure
  // from one of `tpls` from a few minutes ago to `aheadMin` minutes ahead.
  board(tpls, now = Date.now(), aheadMin = 120) {
    const out = [];
    for (const t of this.trains.values()) {
      const i = t.locs.findIndex(l => tpls.has(l.tpl) && l.ptd != null);
      if (i < 0) continue;
      const sched = ssdToEpoch(t.ssd, t.locs[i].ptd);
      if (sched < now - 15 * 60e3 || sched > now + aheadMin * 60e3) continue;
      const line = this.timeline(t);
      const here = line[i];
      // Forecasts can come back a day out across midnight wrapping; put
      // each within twelve hours of the timetabled time.
      const near = secs => {
        if (secs == null) return null;
        let ms = ssdToEpoch(t.ssd, secs);
        while (ms - sched > 12 * 3600e3) ms -= 86400e3;
        while (sched - ms > 12 * 3600e3) ms += 86400e3;
        return ms;
      };
      const at = near(here.dep.at);
      const et = near(here.dep.et);
      // Gone more than a couple of minutes ago: off the board.
      if (at && at < now - 2 * 60e3) continue;
      const cancelled = !!(t.cancelled || here.cancelled);
      const ends = [...t.locs].reverse().find(l => l.pta != null) || t.locs[t.locs.length - 1];
      // Timing-point names carry suffixes passengers never see:
      // "Clapham Junction (M)", "Reading Platforms 4a/4b".
      const name = l => String(l.place ? l.place.name : l.tpl)
        .replace(/\s*\((?:[A-Z]|Main|[A-Z] ?\d+|[A-Z]{1,2})\)$/i, '')
        .replace(/\s+Platforms?\b.*$/i, '').trim();
      // Public stops still to come, for "calling at".
      const calls = t.locs.slice(i + 1).filter(l => l.pta != null || l.ptd != null).map(name);
      out.push({
        id: `${this.tag}:${t.rid}`,
        hc: t.hc,
        toc: t.tocName || t.toc,
        dest: name(ends),
        origin: name(t.locs[0]),
        sched, exp: at ?? et, departed: !!at, cancelled,
        plat: here.plat || '',
        calls: calls.slice(0, 30),
        load: t.loading && Number.isFinite(t.loading.pct) ? t.loading.pct : null,
        loadTyp: t.loading ? null : this.typicalAt(t, [t.locs[i].tpl], t.locs[i].ptd),
        reason: cancelled ? (t.cancelReason || '') : (t.lateReason || ''),
      });
    }
    return out.sort((a, b) => a.sched - b.sched);
  }

  // Trains that call at one of `fromTpls` and later at one of `toTpls`, as
  // the stats page's route tracker wants them: when each was due and when it
  // actually went, in epoch ms. Public calls only, so a train running
  // through without stopping does not count.
  journeys(fromTpls, toTpls) {
    const out = [];
    for (const t of this.trains.values()) {
      let a = -1, b = -1;
      for (let i = 0; i < t.locs.length; i++) {
        const l = t.locs[i];
        if (a < 0 && fromTpls.has(l.tpl) && l.ptd != null) a = i;
        else if (a >= 0 && toTpls.has(l.tpl) && l.pta != null) { b = i; break; }
      }
      if (a < 0 || b < 0) continue;
      const line = this.timeline(t);
      const A = line[a], B = line[b];
      const at = secs => (secs == null ? null : ssdToEpoch(t.ssd, secs));
      out.push({
        id: `${this.tag}:${t.rid}`,
        rid: t.rid,
        hc: t.hc,
        toc: t.tocName || t.toc,
        depSched: at(A.ptd),
        depAct: at(A.actualDepart),
        arrSched: at(B.pta),
        arrAct: at(B.arr.at ?? B.pass.at),
        arrEst: at(B.arr.et),
        cancelled: !!(t.cancelled || A.cancelled || B.cancelled),
        terminated: !!t.terminated,
        depEst: at(A.dep.et),
        plat: A.plat || '',
        load: t.loading && Number.isFinite(t.loading.pct) ? t.loading.pct : null,
        loadTyp: t.loading ? null : this.typicalAt(t, [A.tpl], A.ptd),
        reason: t.cancelled || A.cancelled || B.cancelled ? (t.cancelReason || '') : (t.lateReason || ''),
      });
    }
    return out;
  }

  // Today's timetable by operator: how many trains, how many cancelled
  // outright, and how many with part of the journey cancelled.
  cancellations(ssd) {
    const by = new Map();
    for (const t of this.trains.values()) {
      if (t.ssd !== ssd || t.category !== 'passenger') continue;
      const k = t.tocName || t.toc || 'Unknown';
      const o = by.get(k) || { name: k, trains: 0, cancelled: 0, part: 0 };
      o.trains++;
      if (t.cancelled || t.locs.every(l => l.cancelled)) o.cancelled++;
      else if (t.locs.some(l => l.cancelled)) o.part++;
      by.set(k, o);
    }
    return [...by.values()];
  }

  scheduledEnd(t) {
    const last = t.locs && t.locs[t.locs.length - 1];
    return last ? ssdToEpoch(t.ssd, last.sort) : 0;
  }

  // Darwin often sends a timetable hours before the train runs and then says
  // nothing until near departure, so an hour of silence is not a reason to
  // forget a train that has not run yet: it is kept until two hours after its
  // scheduled finish. Once that has passed, an hour of silence means it has
  // gone, as before.
  expire(now = Date.now()) {
    for (const [rid, t] of this.trains) {
      const age = now - t.lastSeen;
      const end = this.scheduledEnd(t);
      const pending = end && now < end + 2 * 60 * 60 * 1000;
      if ((!pending && age > STALE_AFTER_MS) || (t.terminated && age > TERMINATED_LINGER_MS)) {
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
    // Trains with a loading figure, and how many of those are on the map
    // now (most figures are for trains that have finished or not started).
    let withLoading = 0, withLoadingOnMap = 0;
    for (const t of this.trains.values()) {
      if (!t.loading) continue;
      withLoading++;
      const s = this.payload(t);
      if (s && s.ev !== 'NOT STARTED') withLoadingOnMap++;
    }
    return { placed, notStarted, noKnownPlace, withSomeUnknownStops: someUnknown, withLoading, withLoadingOnMap };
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
    // What the feed is actually carrying, so nobody has to guess why a
        // filter looks broken. Darwin is passenger information and has no
        // freight in it at all; Train Movements has the lot.
    const cats = {};
    for (const t of this.trains.values()) {
      cats[t.category] = (cats[t.category] || 0) + 1;
    }
    return {
      running: this.trains.size,
      onMap: placed,
      messages: this.stats.messages,
      unknownLocations: this.stats.unknownLocations.size,
      cats,
    };
  }
}

module.exports = { DarwinStore };
