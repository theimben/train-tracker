'use strict';

// Commute watch. Someone saves their commute (stations, the days they
// travel, their usual journey each way); from a set time before each trip
// this re-plans it every few minutes and, if the usual journey is
// cancelled, running late, disrupted or likely to be packed, sends a phone
// notification with the best alternative still worth catching. Each
// problem is sent once (again only if it gets worse).
//
// Notifications go through ntfy (ntfy.sh): each commute has its own long
// random topic, so only someone who knows it gets them.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const CHECK_MS = 2 * 60e3;
const MAX_COMMUTES = 500;
const LATE_MIN = 5;          // a delay worth telling someone about
const VERY_BUSY = 85;        // % of seats: "very busy"
const BUSY_GAIN = 20;        // how much quieter an alternative must be to suggest it for crowding alone

const fmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23',
});
const parts = t => Object.fromEntries(fmt.formatToParts(new Date(t)).map(x => [x.type, x.value]));
const hm = t => { const p = parts(t); return `${p.hour}:${p.minute}`; };
const ymd = t => { const p = parts(t); return `${p.year}-${p.month}-${p.day}`; };
const DOW = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const toMin = s => { const [h, m] = String(s).split(':').map(Number); return h * 60 + m; };
const isHm = v => /^\d{2}:\d{2}$/.test(String(v || ''));

// What a journey is, independent of the day: its trains, in order.
const signature = j => j.legs.filter(l => l.mode !== 'walking').map(l => `${l.line || l.mode}:${l.from}>${l.to}`).join('|');
const trainLegs = j => j.legs.filter(l => l.mode !== 'walking');
const cancelled = j => trainLegs(j).some(l => l.live && l.live.cancelled);
const lateBy = j => Math.max(0, ...trainLegs(j).map(l => (l.live && Number.isFinite(l.live.late) ? l.live.late : 0)));
// When it will really get in: the last train's live estimate if there is one.
const arrival = j => {
  const last = trainLegs(j).slice(-1)[0];
  const est = last && last.live && last.live.arrEst;
  return est && est > j.end - 30 * 60e3 ? est : j.end + (lateBy(j) * 60e3);
};
const via = j => {
  const t = trainLegs(j);
  // With a bus in it, say each step: "by the 446 bus to Staines, then a train".
  if (t.some(l => l.mode === 'bus')) {
    return `by ${t.map(l => (l.mode === 'bus' ? `the ${l.line || l.lineName} bus to ${l.to}` : `${l.mode === 'national-rail' ? 'a train' : `the ${l.lineName || l.line}`} to ${l.to}`)).join(', then ')}`;
  }
  return t.length <= 1 ? 'direct' : `via ${t.slice(0, -1).map(l => l.to).join(' and ')}`;
};
// Warnings on a journey's legs that should make someone think again:
// closures and strikes, severe delays, incidents, and works that take
// trains off. Minor delays and "amended" timetables are mentioned only.
const SERIOUS_TFL = new Set([1, 2, 3, 4, 5, 6, 11, 16]);   // closed, suspended, part suspended, planned/part closure, severe delays, part closed, not running
const seriousAlert = a => (a.kind === 'tfl' ? SERIOUS_TFL.has(a.severity) || a.strike
  : !a.planned || /bus(?:es)? replace|no (?:trains|service)|closed|do not travel|disrupt/i.test(`${a.title} ${a.text}`));
const alertsOf = j => j.legs.flatMap(l => (l.alerts || []).map(a => ({ ...a, leg: `${l.from} to ${l.to}` })));
const avoidLines = alerts => new Set(alerts.filter(a => a.kind === 'tfl' && seriousAlert(a)).map(a => a.line));
const BUSY_NAME = pct => (pct <= 29 ? 'plenty of seats' : pct <= 59 ? 'some seats free' : pct <= 84 ? 'busy' : 'very busy');
// As the end of a sentence: "it usually has plenty of seats", "it is busy".
const busyPhrase = b => {
  const has = b.pct <= 59;
  const usually = b.src === 'live' ? '' : 'usually ';
  return has ? `${usually}has ${b.name}` : `is ${usually}${b.name}`;
};
const minsDiff = (a, b) => {
  const d = Math.round((a - b) / 60e3);
  return d > 0 ? `${d} min later than usual` : d < 0 ? `${-d} min earlier than usual` : 'same time as usual';
};

class CommuteWatch {
  constructor({ file, planner, disruptions = null, siteUrl = '', reasons = null, accounts = null, mailer = null, log = console }) {
    this.accounts = accounts;
    this.mailer = mailer;
    this.disruptions = disruptions;
    this.file = file;
    this.planner = planner;
    this.siteUrl = siteUrl;
    this.reasons = reasons;
    this.log = log;
    this.list = new Map();   // id -> commute
    this.sent = {};          // "id|date|dir|kind" -> time
    this.last = new Map();   // "id|dir" -> latest check, for the app
    this.load();
    this.timer = setInterval(() => this.tick().catch(e => this.log.error(`[commute] ${e.message}`)), CHECK_MS);
    if (this.timer.unref) this.timer.unref();
  }

  load() {
    try {
      const d = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      for (const c of d.commutes || []) this.list.set(c.id, c);
      this.sent = d.sent || {};
    } catch { /* first run */ }
  }
  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(`${this.file}.tmp`, JSON.stringify({ commutes: [...this.list.values()], sent: this.sent }));
      fs.renameSync(`${this.file}.tmp`, this.file);
    } catch (e) { this.log.error(`[commute] save: ${e.message}`); }
  }

  // Make or update a commute from what the app sends. Returns it, with its
  // id and notification topic.
  // With a signed-in user, the journey becomes theirs (one saved on a device
  // before they registered is claimed); one that belongs to someone else
  // can't be changed.
  upsert(body, user = null) {
    const b = body || {};
    let c = b.id && this.list.get(String(b.id));
    if (c && c.owner && (!user || c.owner !== user.id)) c = null;
    if (!c) {
      if (user && this.listFor(user.id).length >= 50) return { error: 'You can save up to 50 journeys.' };
      if (this.list.size >= MAX_COMMUTES) return { error: 'Too many commutes on this server.' };
      c = { id: crypto.randomBytes(9).toString('hex'), topic: `uk-commute-${crypto.randomBytes(9).toString('hex')}`, created: Date.now() };
    }
    const str = (v, n = 80) => String(v || '').trim().slice(0, n);
    if (b.from) c.from = str(b.from);
    if (b.to) c.to = str(b.to);
    if (!c.from || !c.to) return { error: 'A commute needs a station to go from and to.' };
    if (Array.isArray(b.days)) c.days = [...new Set(b.days.map(Number).filter(d => d >= 0 && d <= 6))];
    if (!c.days || !c.days.length) c.days = [1, 2, 3, 4, 5];
    if (b.lead != null) c.lead = Math.min(120, Math.max(10, Number(b.lead) || 45));
    c.lead = c.lead || 45;
    if (b.busy != null) c.busy = !!b.busy; else if (c.busy == null) c.busy = true;
    if (b.allClear != null) c.allClear = !!b.allClear; else if (c.allClear == null) c.allClear = false;
    if (b.alerts != null) c.alerts = !!b.alerts; else if (c.alerts == null) c.alerts = true;
    // Offer a bus when the trains are out or packed (and nothing else will do).
    if (b.buses != null) c.buses = !!b.buses; else if (c.buses == null) c.buses = true;
    c.trips = c.trips || {};
    for (const dir of ['out', 'back']) {
      const t = b.trips && b.trips[dir];
      if (t === null) delete c.trips[dir];
      else if (t && isHm(t.time)) c.trips[dir] = { time: t.time, sig: t.sig ? str(t.sig, 600) : null, label: t.label ? str(t.label, 120) : null };
    }
    if (user && !c.owner) c.owner = user.id;
    this.list.set(c.id, c);
    this.save();
    return this.view(c);
  }

  // Whether someone may see or change a journey: its owner, or for one with
  // no owner, anyone who has its id.
  allowed(c, user) { return !!c && (!c.owner || (user && user.id === c.owner)); }

  remove(id, user = null) {
    const c = this.list.get(String(id));
    if (!c) return { ok: false };
    if (!this.allowed(c, user)) return { error: 'That journey belongs to another account.' };
    this.list.delete(c.id);
    this.save();
    return { ok: true };
  }
  removeOwner(userId) {
    let n = 0;
    for (const [id, c] of this.list) if (c.owner === userId) { this.list.delete(id); n++; }
    if (n) this.save();
    return n;
  }
  listFor(userId) { return [...this.list.values()].filter(c => c.owner === userId).map(c => this.view(c)); }

  view(c) {
    return { id: c.id, topic: c.owner ? null : c.topic, owned: !!c.owner, from: c.from, to: c.to, days: c.days, lead: c.lead, busy: c.busy,
      allClear: c.allClear, alerts: c.alerts, buses: c.buses, trips: c.trips, created: c.created };
  }

  get(id, user = null) { const c = this.list.get(String(id)); return this.allowed(c, user) ? this.view(c) : null; }

  // The next time each trip runs: today if it has not left yet, otherwise
  // the next travel day.
  nextRun(c, dir, now = Date.now()) {
    const trip = c.trips && c.trips[dir];
    if (!trip) return null;
    for (let i = 0; i < 8; i++) {
      const t = now + i * 86400e3;
      const p = parts(t);
      if (!c.days.includes(DOW[p.weekday])) continue;
      if (i === 0 && toMin(trip.time) < toMin(`${p.hour}:${p.minute}`) - 5) continue;
      return { date: ymd(t), time: trip.time };
    }
    return null;
  }

  // Plan the trip and look at the usual journey and the others around it.
  async evaluate(c, dir, date, now = Date.now()) {
    const trip = c.trips[dir];
    const [from, to] = dir === 'out' ? [c.from, c.to] : [c.to, c.from];
    const T = toMin(trip.time);
    const early = T - 35 >= 0 ? T - 35 : T;   // earlier trains are often the way round a packed one
    const pad = m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
    const [a, b] = await Promise.all([
      this.planner.plan({ from, to, date, time: pad(early) }),
      this.planner.plan({ from, to, date, time: trip.time }),
    ]);
    if (a.error && b.error) return { error: b.error };
    const seen = new Set(), all = [];
    for (const j of [...(a.journeys || []), ...(b.journeys || [])]) {
      const k = `${j.start}|${signature(j)}`;
      if (!seen.has(k)) { seen.add(k); all.push(j); }
    }
    all.sort((x, y) => x.start - y.start);
    // The usual journey: same trains, nearest the usual time.
    const wantAt = londonEpoch(date, trip.time);
    const near = j => Math.abs(j.start - wantAt);
    let usual = null;
    const same = trip.sig ? all.filter(j => signature(j) === trip.sig && near(j) <= 20 * 60e3) : [];
    if (same.length) usual = same.reduce((p, j) => (near(j) < near(p) ? j : p));
    else if (!trip.sig) usual = all.filter(j => near(j) <= 10 * 60e3).sort((x, y) => near(x) - near(y))[0] || null;

    const issues = [];
    if (!usual) {
      if (trip.sig) {
        // Say why, if TfL has a closure or strike on one of its lines that day.
        let why = null;
        if (this.disruptions) {
          const lines = new Set(trip.sig.split('|').map(x => x.split(':')[0]));
          const st = await this.disruptions.tflDay(date, [...lines]).catch(() => []);
          const hit = (st || []).find(x => lines.has(x.line) && SERIOUS_TFL.has(x.severity)
            && (!x.periods.length || x.periods.some(([p0, p1]) => wantAt >= p0 - 30 * 60e3 && wantAt <= p1)));
          if (hit) why = `${hit.name}: ${hit.what}${hit.reason ? `. ${hit.reason.replace(/^[A-Z &]+:\s*/, '').slice(0, 200)}` : ''}`;
        }
        issues.push({ kind: 'missing', serious: true, text: `Your usual ${trip.time} journey isn't running this day${why ? ` (${why})` : ''}` });
      }
    } else {
      if (cancelled(usual)) {
        const l = trainLegs(usual).find(x => x.live && x.live.cancelled);
        issues.push({ kind: 'cancelled', text: `The ${hm(l.dep)} ${l.from} to ${l.to} is cancelled`, reason: l.live.reason });
      } else {
        const late = lateBy(usual);
        if (late >= LATE_MIN) {
          const l = trainLegs(usual).find(x => x.live && x.live.late === late);
          issues.push({ kind: 'late', band: late >= 30 ? 30 : late >= 15 ? 15 : 5, late,
            text: `The ${hm(l.dep)} from ${l.from} is ${late} min late`, reason: l.live.reason });
        }
        // A missed connection: a late train getting in after the next one leaves.
        const legs = trainLegs(usual);
        for (let i = 0; i + 1 < legs.length; i++) {
          const est = legs[i].live && legs[i].live.arrEst;
          if (est && est > legs[i + 1].dep) {
            issues.push({ kind: 'connection', text: `You'd miss the ${hm(legs[i + 1].dep)} from ${legs[i + 1].from}` });
            break;
          }
        }
      }
      // Line closures, strikes, incidents and engineering works on its legs.
      const seen = new Set();
      for (const a of alertsOf(usual)) {
        if (seen.has(a.title)) continue;
        seen.add(a.title);
        issues.push({ kind: a.kind === 'tfl' ? 'line' : a.planned ? 'works' : 'incident', serious: seriousAlert(a),
          planned: !!a.planned, line: a.line || null, title: a.title, detail: a.text, link: a.link || null,
          text: a.kind === 'tfl' ? a.title : `${a.planned ? 'Engineering works' : 'Disruption'}: ${a.title}` });
      }
      if (!issues.some(i => i.kind === 'line') && trainLegs(usual).some(l => l.disrupted)) {
        issues.push({ kind: 'disrupted', serious: false, text: 'TfL reports disruption on part of the route' });
      }
      if (c.busy && usual.worst && usual.worst.pct >= VERY_BUSY) {
        issues.push({ kind: 'busy', live: usual.worst.src === 'live', pct: usual.worst.pct,
          text: `${usual.worst.src === 'live' ? 'It is' : 'It is usually'} very busy (${usual.worst.pct}% of seats)` });
      }
    }

    // Something better to take instead: one that can still be caught, is not
    // cancelled or badly late, and gets in close to when the usual one would.
    const serious = issues.some(i => ['cancelled', 'late', 'connection', 'missing'].includes(i.kind) || i.serious);
    // Alternatives keep clear of a line that is closed, on strike or badly delayed.
    const avoid = usual ? avoidLines(alertsOf(usual)) : new Set();
    const clear = j => !alertsOf(j).some(seriousAlert) && !trainLegs(j).some(l => avoid.has(l.line));
    const target = usual ? usual.end : wantAt + 60 * 60e3;
    const usualArr = usual && !cancelled(usual) ? arrival(usual) : Infinity;
    const usualBusy = usual && usual.worst ? usual.worst.pct : null;
    const cands = all.filter(j => j !== usual && j.start >= now + 3 * 60e3 && !cancelled(j) && lateBy(j) < LATE_MIN
      && clear(j) && arrival(j) <= target + (serious ? 45 : 15) * 60e3);
    let alt = null;
    if (serious) {
      const lineTrouble = issues.some(i => i.serious && ['line', 'works', 'incident'].includes(i.kind));
      alt = cands.filter(j => lineTrouble || arrival(j) < usualArr - 2 * 60e3 || usualArr === Infinity)
        .sort((x, y) => arrival(x) - arrival(y) || (x.worst ? x.worst.pct : 50) - (y.worst ? y.worst.pct : 50))[0] || null;
    } else if (issues.some(i => i.kind === 'busy') && usualBusy != null) {
      alt = cands.filter(j => j.worst && j.worst.pct <= usualBusy - BUSY_GAIN)
        .sort((x, y) => x.worst.pct - y.worst.pct || arrival(x) - arrival(y))[0] || null;
    }
    // Nothing by train: try again with buses allowed, if wanted. A bus has
    // no busy figure, so for crowding alone it is only offered when it gets
    // in no later than the usual train.
    const wantBus = c.buses !== false && !alt && (serious || issues.some(i => i.kind === 'busy'));
    if (wantBus) {
      const [ba, bb] = await Promise.all([
        this.planner.plan({ from, to, date, time: pad(early), buses: true }),
        this.planner.plan({ from, to, date, time: trip.time, buses: true }),
      ]);
      const bus = [...(ba.journeys || []), ...(bb.journeys || [])]
        .filter(j => trainLegs(j).some(l => l.mode === 'bus') && j.start >= now + 3 * 60e3 && !cancelled(j) && clear(j))
        .filter(j => (serious ? arrival(j) <= target + 60 * 60e3 : arrival(j) <= target))
        .sort((x, y) => arrival(x) - arrival(y));
      alt = bus[0] || null;
    }
    const sum = j => j && ({
      start: j.start, end: j.end, arrive: arrival(j), duration: j.duration, via: via(j), sig: signature(j),
      busy: j.worst ? { pct: j.worst.pct, src: j.worst.src, name: BUSY_NAME(j.worst.pct) } : null,
      late: lateBy(j), cancelled: cancelled(j),
      first: trainLegs(j)[0] ? { dep: trainLegs(j)[0].dep, from: trainLegs(j)[0].from, plat: trainLegs(j)[0].live && trainLegs(j)[0].live.plat } : null,
      legs: trainLegs(j).map(l => ({ mode: l.mode, line: l.line, lineName: l.lineName, from: l.from, to: l.to, stops: l.stops, dep: l.dep, arr: l.arr })),
    });
    return { dir, date, time: trip.time, from, to, checked: now, usual: sum(usual), issues, alternative: sum(alt), ok: !issues.length };
  }

  // Every couple of minutes: trips starting within their lead time, and in
  // the evening, tomorrow's trips, for planned disruption worth knowing about
  // before bed (closures, strikes, engineering works, journeys not running).
  async tick(now = Date.now()) {
    const p = parts(now);
    const evening = +p.hour >= 18 && +p.hour < 21;
    for (const c of this.list.values()) {
      if (!c.trips) continue;
      for (const dir of ['out', 'back']) {
        const run = this.nextRun(c, dir, now);
        if (!run) continue;
        const at = londonEpoch(run.date, run.time);
        if (evening && c.alerts !== false && this.wants(c, 'ahead') && run.date === ymd(now + 86400e3) && !this.sent[`${c.id}|${run.date}|${dir}|ahead`]) {
          try {
            const r = await this.evaluate(c, dir, run.date, now);
            if (!r.error) await this.aheadAlert(c, r, now);
          } catch (e) { this.log.warn(`[commute] ahead: ${e.message}`); }
          continue;
        }
        if (now < at - c.lead * 60e3 || now > at + 5 * 60e3) continue;
        let r;
        try { r = await this.evaluate(c, dir, run.date, now); } catch (e) { this.log.warn(`[commute] ${e.message}`); continue; }
        if (r.error) continue;
        this.last.set(`${c.id}|${dir}`, r);
        if (c.alerts !== false) await this.alert(c, r, now);
      }
    }
    // Forget what was sent more than two days ago.
    for (const k of Object.keys(this.sent)) if (now - this.sent[k] > 2 * 86400e3) delete this.sent[k];
  }

  async alert(c, r, now) {
    const base = `${c.id}|${r.date}|${r.dir}`;
    const once = kind => { const k = `${base}|${kind}`; if (this.sent[k]) return false; this.sent[k] = now; this.save(); return true; };
    const usualName = r.usual ? `${hm(r.usual.start)} ${r.from} to ${r.to}` : `${r.time} ${r.from} to ${r.to}`;
    const alt = r.alternative;
    const altText = alt ? `Take the ${hm(alt.start)} ${alt.via} instead: it gets in at ${hm(alt.arrive)}${
      r.usual ? ` (${minsDiff(alt.arrive, r.usual.end)})` : ''}${
      alt.busy ? ` and ${busyPhrase(alt.busy)}` : ''}.${alt.first && alt.first.plat ? ` Platform ${alt.first.plat}.` : ''}` : null;
    const reason = i => {
      const code = String(i.reason || '');
      const w = code && this.reasons && (i.kind === 'cancelled' ? this.reasons.cancel[code] : this.reasons.late[code]);
      return w ? ` ${w.replace(/^This (train|service) has been /i, '').replace(/^./, x => x.toUpperCase())}.` : '';
    };
    const link = this.siteUrl ? `${this.siteUrl.replace(/\/$/, '')}/?plan=${encodeURIComponent(`${r.from}|${r.to}|${r.date}|${r.time}`)}` : null;
    const send = (title, body, tags, priority, kind) => this.deliver(c, kind, title, body, tags, priority, link);

    const conn = r.issues.some(i => i.kind === 'connection');
    for (const i of r.issues) {
      // A late train that breaks a connection: one message, about the connection.
      if (i.kind === 'late' && conn) continue;
      if (i.kind === 'cancelled' && once('cancelled')) {
        await send(`Cancelled: your ${usualName}`, `${i.text}.${reason(i)}\n${altText || 'There is no quicker alternative in the planner: check the app before you leave.'}`, 'x', 'high', 'cancelled');
      } else if (i.kind === 'late' && this.lateEnough(c, i.late) && once(`late${i.band}`)) {
        await send(`${i.late} min late: your ${usualName}`, `${i.text}.${reason(i)}\n${altText || "It's still your quickest way."}`, 'warning', i.band >= 15 ? 'high' : 'default', 'late');
      } else if (i.kind === 'connection' && once('connection')) {
        await send(`Connection at risk: your ${usualName}`, `${i.text}.\n${altText || 'Check the app for the next one.'}`, 'warning', 'high', 'connection');
      } else if (i.kind === 'missing' && once('missing')) {
        await send(`Not running: your ${usualName}`, `${i.text}, perhaps because of engineering works.\n${altText || 'Check the app for the alternatives.'}`, 'construction', 'default', 'disruption');
      } else if (['line', 'works', 'incident'].includes(i.kind) && (i.serious || i.kind === 'line') && once(`${i.kind}|${i.title}`)) {
        const head = i.kind === 'line' ? `${i.title.split(':')[0]} problem` : i.kind === 'works' ? 'Engineering works' : 'Disruption';
        await send(`${head}: your ${usualName}`, `${i.title}.${i.detail ? `\n${i.detail.slice(0, 300)}` : ''}\n${altText || 'The planner has nothing that avoids it: allow extra time.'}`,
          'warning', i.serious ? 'high' : 'default', 'disruption');
      } else if (i.kind === 'disrupted' && once('disrupted')) {
        await send(`Disruption on your route: ${usualName}`, `${i.text}.\n${altText || 'Your usual journey is still the planner\'s pick.'}`, 'warning', 'default', 'disruption');
      } else if (i.kind === 'busy' && alt && once(`busy${i.live ? 'live' : ''}`)) {
        // Crowding alone is only worth a message with a quieter option.
        await send(`${i.live ? 'Packed' : 'Usually packed'}: your ${usualName}`, `${i.text}.\n${altText}`, 'busts_in_silhouette', 'low', 'busy');
      }
    }
    if (r.ok && this.wants(c, 'allClear') && once('ok')) {
      const u = r.usual;
      await send(`All good: your ${usualName}`, `${u && u.busy ? `It ${busyPhrase(u.busy)}. `.replace(/^It (?:is )?usually /, 'Usually ') : ''}${
        u && u.first && u.first.plat ? `Platform ${u.first.plat}. ` : ''}Gets in at ${hm(u ? u.arrive : 0)}.`, 'white_check_mark', 'low', 'allClear');
    }
  }

  // The evening before: one message if tomorrow's trip has planned trouble.
  async aheadAlert(c, r, now) {
    const k = `${c.id}|${r.date}|${r.dir}|ahead`;
    this.sent[k] = now;
    this.save();
    const worth = r.issues.filter(i => i.kind === 'missing' || ((i.kind === 'line' || i.kind === 'works' || i.kind === 'incident') && (i.serious || i.planned)));
    if (!worth.length) return;
    const name = `${r.usual ? hm(r.usual.start) : r.time} ${r.from} to ${r.to}`;
    const alt = r.alternative;
    const body = `${worth.map(i => `- ${i.text}`).join('\n')}\n${alt ? `Tomorrow, try the ${hm(alt.start)} ${alt.via} instead: it gets in at ${hm(alt.arrive)}.`
      : 'Check the planner tomorrow and allow extra time.'}`;
    const link = this.siteUrl ? `${this.siteUrl.replace(/\/$/, '')}/?plan=${encodeURIComponent(`${r.from}|${r.to}|${r.date}|${r.time}`)}` : null;
    await this.deliver(c, 'ahead', `Tomorrow: your ${name}`, body, 'calendar', 'default', link);
  }

  // The week ahead for a trip: planned closures, strikes and engineering
  // works that would hit the usual journey's lines on the days it runs.
  async weekAhead(c, dir, legs, now = Date.now()) {
    if (!this.disruptions || !legs || !legs.length) return [];
    const out = [], seen = new Set();
    const days = [];
    for (let i = 1; i <= 7; i++) {
      const t = now + i * 86400e3;
      if (c.days.includes(DOW[parts(t).weekday])) days.push(ymd(t));
    }
    const base = legs[0].dep;
    const shifted = days.map(d => {
      const off = londonEpoch(d, hm(base)) - base;
      return { day: d, legs: legs.map(l => ({ ...l, dep: l.dep + off, arr: l.arr + off })) };
    });
    await this.disruptions.prepare(shifted);
    for (const s1 of shifted) {
      for (const l of s1.legs) {
        for (const a of this.disruptions.forLeg(l)) {
          if (!a.planned && a.kind !== 'tfl') continue;
          const key = a.title;
          if (seen.has(key)) { const o = out.find(x => x.title === key); if (o && !o.days.includes(s1.day)) o.days.push(s1.day); continue; }
          seen.add(key);
          out.push({ days: [s1.day], title: a.title, text: a.text, link: a.link || null, serious: seriousAlert(a), leg: `${l.from} to ${l.to}` });
        }
      }
    }
    return out.slice(0, 8);
  }

  // Whether a journey's owner wants this kind of message. A journey with no
  // owner goes by its own settings, as before accounts.
  wants(c, kind) {
    const p = c.owner && this.accounts && this.accounts.prefsOf(c.owner);
    if (!p) {
      if (kind === 'busy') return c.busy !== false;
      if (kind === 'allClear') return !!c.allClear;
      return true;
    }
    return p[kind] !== false;
  }
  lateEnough(c, late) {
    const p = c.owner && this.accounts && this.accounts.prefsOf(c.owner);
    if (!p) return true;
    return !!p.late && late >= (p.lateMin || 1);
  }
  // A message for a journey: to its owner's ntfy topic and/or email, or to
  // the journey's own topic if it has no owner.
  async deliver(c, kind, title, body, tags, priority, link) {
    if (kind && !this.wants(c, kind)) return { skipped: true };
    const u = c.owner && this.accounts && this.accounts.get(c.owner);
    if (!u) return this.notify(c.topic, title, body, tags, priority, link);
    const p = this.accounts.prefsOf(u.id);
    const out = {};
    if (p.ntfy) out.ntfy = await this.notify(u.topic, title, body, tags, priority, link);
    if (p.email && this.mailer) out.email = await this.mailer.send(u.email, title, body, link);
    return out;
  }
  // A test message through a user's chosen channels.
  async testUser(user) {
    const p = this.accounts.prefsOf(user.id);
    const out = {};
    if (p.ntfy) out.ntfy = await this.notify(user.topic, 'Test: UK Train Tracker alerts', 'Alerts about your journeys will arrive like this.', 'train', 'default');
    if (p.email) out.email = this.mailer ? await this.mailer.send(user.email, 'Test: UK Train Tracker alerts', 'Alerts about your journeys will arrive like this.') : { error: 'Email is not set up on this server.' };
    if (!p.ntfy && !p.email) out.none = true;
    return out;
  }

  async notify(topic, title, body, tags = 'train', priority = 'default', click = null) {
    try {
      const r = await fetch(`https://ntfy.sh/${topic}`, {
        method: 'POST', body,
        // Header values must be plain ASCII: keep titles to that.
        headers: { Title: title.replace(/[^\x20-\x7e]/g, '-'), Tags: tags, Priority: priority, ...(click ? { Click: click } : {}) },
        signal: AbortSignal.timeout(15000),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return { ok: true };
    } catch (e) {
      this.log.error(`[commute] ntfy: ${e.message}`);
      return { error: e.message };
    }
  }

  // For the app: the next trip each way, checked now.
  async status(id, now = Date.now(), user = null) {
    const c = this.list.get(String(id));
    if (!c) return { error: 'No such commute' };
    if (!this.allowed(c, user)) return { error: 'That journey belongs to another account.' };
    const out = {};
    for (const dir of ['out', 'back']) {
      const run = this.nextRun(c, dir, now);
      if (!run) continue;
      try {
        out[dir] = await this.evaluate(c, dir, run.date, now);
        const u = out[dir].usual;
        out[dir].ahead = u ? await this.weekAhead(c, dir, u.legs, londonEpoch(run.date, '12:00')) : [];
      } catch (e) { out[dir] = { error: e.message }; }
    }
    return out;
  }

  async test(id, user = null) {
    const c = this.list.get(String(id));
    if (!c) return { error: 'No such commute' };
    if (!this.allowed(c, user)) return { error: 'That journey belongs to another account.' };
    if (c.owner && user) return this.testUser(user);
    return this.notify(c.topic, 'Test: commute alerts', `Alerts for ${c.from} to ${c.to} will look like this.`, 'train', 'default');
  }
}

// A London wall-clock date and time to epoch ms.
function londonEpoch(date, time) {
  const [y, mo, d] = date.split('-').map(Number);
  const [h, m] = time.split(':').map(Number);
  const guess = Date.UTC(y, mo - 1, d, h, m);
  const p = parts(guess);
  const shown = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute);
  return guess - (shown - guess);
}

module.exports = { CommuteWatch, signature };
