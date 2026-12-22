// Keeps the latest known state of every running train and turns TRUST
// messages into something a map can animate.
//
// Positioning model (v1):
//   * ARRIVAL at a location     -> the train sits at that location.
//   * DEPARTURE from a location -> the train moves from that location towards
//     next_report_stanox, taking next_report_run_time minutes.
//   The browser interpolates along that segment, so trains glide between
//   reports instead of jumping. (v2 idea: follow track geometry, not a straight line.)

const { trustTimeToEpoch, headcodeFromTrainId, categoryFromHeadcode, bool } = require('./trust');

const STALE_AFTER_MS = 60 * 60 * 1000;    // no report for an hour -> drop
const TERMINATED_LINGER_MS = 3 * 60 * 1000; // keep finished trains briefly
const TRAIL_LENGTH = 12;

// Today's weekday in London, 0 = Sunday.
// Formatters are slow to make, so made once.
const WEEKDAY_FMT = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', weekday: 'short' });
const HM_FMT = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' });
const londonWeekday = () => ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(WEEKDAY_FMT.format(new Date()));

// Minutes after midnight in London for a time in ms, or null.
function londonMinute(ms) {
  if (!ms) return null;
  const p = HM_FMT.formatToParts(new Date(ms)).reduce((o, x) => (o[x.type] = +x.value, o), {});
  return p.hour * 60 + p.minute;
}

const fs = require('fs');
const path = require('path');

class TrainStore {
  constructor({ locations, tocNames = {}, track = null, tag = 'T', src = 'trust' }) {
    // Ids carry the feed they came from, so two feeds can share one map
    // without colliding and the browser can ask the right store for detail.
    this.tag = tag;
    this.src = src;
    this.locations = locations; // Map stanox -> { name, lat, lon }
    this.tocNames = tocNames;
    this.track = track;         // optional TrackNetwork, for following the rails
    this.trains = new Map();    // train_id -> state
    this.changed = new Set();
    this.removed = new Set();
    this.stats = { messages: 0, movements: 0, unknownLocations: new Set() };
  }

  loc(stanox) {
    if (!stanox) return null;
    const l = this.locations.get(stanox);
    if (!l) {
      if (stanox !== '00000') this.stats.unknownLocations.add(stanox);
      return { stanox, name: stanox, lat: null, lon: null };
    }
    return { stanox, name: l.name, lat: l.lat, lon: l.lon };
  }

  handle(msg) {
    this.stats.messages++;
    const type = msg.header.msg_type;
    const b = msg.body;
    const hint = Number(msg.header.msg_queue_timestamp) || Date.now();
    switch (type) {
      case '0001': return this.onActivation(b, hint);
      case '0002': return this.onCancellation(b);
      case '0003': return this.onMovement(b, hint);
      case '0007': return this.onChangeOfIdentity(b);
      default: return; // 0005 reinstatement / 0006 change of origin: ignored in v1
    }
  }

  getOrCreate(trainId, tocId) {
    let t = this.trains.get(trainId);
    if (!t) {
      const headcode = headcodeFromTrainId(trainId);
      t = {
        id: trainId,
        headcode,
        category: categoryFromHeadcode(headcode),
        toc: tocId || '',
        tocName: this.tocNames[tocId] || '',
        uid: '',
        origin: null,
        originDep: null,
        status: '',
        variation: 0,
        event: '',
        from: null,
        to: null,
        departedAt: null,
        runTimeMs: 0,
        lastReportAt: null,
        lastSeen: Date.now(),
        terminated: false,
        platform: '',
        trail: [],
      };
      this.trains.set(trainId, t);
    }
    return t;
  }

  // Kept on disk across restarts, so the map doesn't empty and refill over
  // the next hour as each train happens to report.
  save(file) {
    const out = [...this.trains.values()].map(t => ({ ...t, _ser: undefined }));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify({ savedAt: Date.now(), trains: out }));
    fs.renameSync(`${file}.tmp`, file);
    return out.length;
  }
  // Anything saved long ago says nothing about now.
  load(file, maxAgeMs = 30 * 60e3) {
    let doc;
    try { doc = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return 0; }
    if (!doc.savedAt || Date.now() - doc.savedAt > maxAgeMs) return 0;
    for (const t of doc.trains || []) {
      if (!t || !t.id) continue;
      t.trail = t.trail || [];
      this.trains.set(t.id, t);
      this.touch(t);
    }
    this.expire();
    return this.trains.size;
  }

  onActivation(b, hint) {
    const t = this.getOrCreate(b.train_id, b.toc_id);
    t.uid = b.train_uid || '';
    t.origin = this.loc(b.sched_origin_stanox);
    t.originDep = trustTimeToEpoch(b.origin_dep_timestamp, hint) || null;
    if (!t.from && t.origin && t.origin.lat != null) {
      // Park new trains at their origin until they report.
      t.from = t.origin;
      t.event = 'ACTIVATED';
    }
    t.lastSeen = Date.now();
    this.touch(t);
  }

  onCancellation(b) {
    if (this.trains.delete(b.train_id)) {
      this.changed.delete(b.train_id);
      this.removed.add(b.train_id);
    }
  }

  onChangeOfIdentity(b) {
    const t = this.trains.get(b.train_id);
    if (!t || !b.revised_train_id) return;
    this.trains.delete(b.train_id);
    this.removed.add(b.train_id);
    t.id = b.revised_train_id;
    t.headcode = headcodeFromTrainId(t.id);
    this.trains.set(t.id, t);
    this.touch(t);
  }

  onMovement(b, hint) {
    this.stats.movements++;
    const t = this.getOrCreate(b.train_id, b.toc_id);
    const actual = trustTimeToEpoch(b.actual_timestamp, hint) || Date.now();

    // Ignore reports older than the one we already applied (replays, corrections out of order).
    if (t.lastReportAt && actual < t.lastReportAt && !bool(b.correction_ind)) return;

    const here = this.loc(b.loc_stanox);
    const next = this.loc(b.next_report_stanox);
    const runMins = Number(b.next_report_run_time) || 0;

    if (b.toc_id && !t.toc) {
      t.toc = b.toc_id;
      t.tocName = this.tocNames[b.toc_id] || '';
    }
    t.status = b.variation_status || '';
    t.variation = Number(b.timetable_variation) || 0;
    if (t.status === 'EARLY') t.variation = -t.variation;
    t.event = b.event_type || '';
    t.platform = (b.platform || '').trim();
    t.lastReportAt = actual;
    t.lastSeen = Date.now();
    t.terminated = bool(b.train_terminated);

    if (here.lat != null) {
      t.trail.push([here.lat, here.lon]);
      if (t.trail.length > TRAIL_LENGTH) t.trail.shift();
    }

    if (t.event === 'DEPARTURE' && !t.terminated && next && next.lat != null && runMins > 0) {
      t.from = here.lat != null ? here : t.from;
      t.to = next;
      t.departedAt = actual;
      t.runTimeMs = runMins * 60 * 1000;
    } else {
      if (here.lat != null) t.from = here;
      t.to = null;
      t.departedAt = null;
      t.runTimeMs = 0;
    }
    this.touch(t);
  }

  // From the Train Describer: a train with this headcode has arrived at (or
  // left) this STANOX. An arrival puts a train that was heading there into
  // the station straight away; a departure just shows it is still about.
  // Returns true if a train was updated.
  tdEvent(headcode, stanox, event, at, platform) {
    if (!/^[0-9][A-Z][0-9]{2}$/.test(headcode)) return false;
    for (const t of this.trains.values()) {
      if (t.headcode !== headcode || t.terminated) continue;
      if (event === 'ARRIVAL' && t.to && t.to.stanox === stanox && (!t.lastReportAt || at > t.lastReportAt)) {
        t.from = t.to;
        t.to = null;
        t.departedAt = null;
        t.runTimeMs = 0;
        t.event = 'ARRIVAL';
        if (platform) t.platform = platform;
        t.lastReportAt = at;
        t.lastSeen = Date.now();
        if (t.from.lat != null) { t.trail.push([t.from.lat, t.from.lon]); if (t.trail.length > TRAIL_LENGTH) t.trail.shift(); }
        this.touch(t);
        this.stats.tdArrivals = (this.stats.tdArrivals || 0) + 1;
        return true;
      }
      if (event === 'DEPARTURE' && t.from && t.from.stanox === stanox && !t.to) {
        t.lastSeen = Date.now();
        return true;
      }
    }
    return false;
  }

  // A train has changed: rebuild what the browsers get for it next time.
  // Until then the same object is handed out, so the server can tell what
  // changed by reference and send only that.
  touch(t) {
    t._ser = undefined;
    this.changed.add(t.id);
  }
  payload(t) {
    if (t._ser === undefined) t._ser = this.serialise(t);
    return t._ser;
  }

  expire(now = Date.now()) {
    for (const [id, t] of this.trains) {
      const age = now - t.lastSeen;
      if (age > STALE_AFTER_MS || (t.terminated && age > TERMINATED_LINGER_MS)) {
        this.trains.delete(id);
        this.changed.delete(id);
        this.removed.add(id);
      }
    }
  }

  // Shape sent to browsers. Trains with no placeable location are left out.
  serialise(t) {
    if (!t.from || t.from.lat == null) return null;
    const path = t.to && this.track ? this.track.route('stanox', t.from.stanox, t.to.stanox) : null;
    return {
      id: `${this.tag}:${t.id}`,
      src: this.src,
      // The schedule UID is how the two feeds recognise the same train.
      uid: t.uid || '',
      hc: t.headcode,
      cat: t.category,
      toc: t.toc,
      tocName: t.tocName,
      status: t.status,
      var: t.variation,
      ev: t.event,
      plat: t.platform,
      origin: t.origin ? t.origin.name : null,
      originDep: t.originDep,
      from: { n: t.from.name, lat: t.from.lat, lon: t.from.lon },
      to: t.to ? { n: t.to.name, lat: t.to.lat, lon: t.to.lon } : null,
      // How full it usually is leaving here, from the operator's averages.
      loadTyp: this.typical && this.tiplocsAt
        ? this.typical.lookup({ uid: t.uid, hc: t.headcode, day: londonWeekday(),
          tpls: this.tiplocsAt(t.from.stanox), depMin: londonMinute(t.departedAt) }) : null,
      dep: t.departedAt,
      run: t.runTimeMs,
      path,
      // Changes only when the train reports somewhere new, so the browser can
      // tell a genuine new leg from a revised estimate for the current one.
      legId: t.to ? `${t.from.stanox}>${t.to.stanox}@${t.departedAt}` : '',
      last: t.lastReportAt,
      term: t.terminated,
      trail: t.trail,
    };
  }

  // Train Movements carries far less than Darwin: no calling pattern, no
  // formation, no loading. Report what there is in the same shape so the
  // panel can render either feed.
  detail(id) {
    const t = this.trains.get(id);
    if (!t) return null;
    const s = this.serialise(t);
    return {
      feed: this.src,
      id: `${this.tag}:${t.id}`,
      hc: t.headcode,
      uid: t.uid || '',
      toc: t.toc,
      tocName: t.tocName,
      cat: t.category,
      status: t.status,
      var: t.variation,
      ev: t.event,
      terminated: !!t.terminated,
      origin: t.origin ? { name: t.origin.name, sched: null, act: t.originDep } : null,
      destination: null,
      position: s ? { from: s.from, to: s.to, plat: s.plat, dep: s.dep, run: s.run } : null,
      lastSeen: t.lastSeen,
      calls: [],
    };
  }

  snapshot() {
    const out = [];
    for (const t of this.trains.values()) {
      const s = this.payload(t);
      if (s) out.push(s);
    }
    return out;
  }

  drainChanges() {
    const trains = [];
    for (const id of this.changed) {
      const t = this.trains.get(id);
      const s = t && this.payload(t);
      if (s) trains.push(s);
    }
    const removed = [...this.removed];
    this.changed.clear();
    this.removed.clear();
    return { trains, removed };
  }

  summary() {
    let placed = 0;
    for (const t of this.trains.values()) if (t.from && t.from.lat != null) placed++;
    const cats = {};
    for (const t of this.trains.values()) cats[t.category] = (cats[t.category] || 0) + 1;
    return {
      running: this.trains.size,
      onMap: placed,
      messages: this.stats.messages,
      unknownLocations: this.stats.unknownLocations.size,
      cats,
    };
  }
}

module.exports = { TrainStore };
