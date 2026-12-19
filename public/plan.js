// Journeys, in the right-hand bar: the journeys someone makes, each checked
// before they leave (busy, late, cancelled, disrupted, with a better way and
// a phone alert), and a planner. The planner finds journeys through the
// server (TfL's planner plus our passenger figures), shows how busy each
// train is likely to be, draws the chosen one on the map, and saves it.
(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const TT = () => window.trainTracker;
  const panel = $('plan');
  const train = $('train');
  if (!panel) return;

  const TFL_COLOUR = {
    bakerloo: '#B36305', central: '#E32017', circle: '#FFD300', district: '#00782A', 'hammersmith-city': '#F3A9BB',
    jubilee: '#A0A5A9', metropolitan: '#9B0056', northern: '#000000', piccadilly: '#003688', victoria: '#0098D4',
    'waterloo-city': '#95CDBA', dlr: '#00A4A7', elizabeth: '#6950A1', liberty: '#5D6061', lioness: '#FAA61A',
    mildmay: '#0077AD', suffragette: '#5BBD72', weaver: '#823A62', windrush: '#ED1B00', tram: '#5FB526',
  };
  const RAIL = '#9fb3c4';
  const BUS = '#e3342f';
  const colourOf = l => (l.mode === 'walking' ? '#6f8798' : l.mode === 'bus' ? BUS : TT().lift(TFL_COLOUR[l.line] || RAIL));

  // ---- London time helpers ----
  const fmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' });
  const parts = t => Object.fromEntries(fmt.formatToParts(new Date(t)).map(x => [x.type, x.value]));
  const ymd = t => { const p = parts(t); return `${p.year}-${p.month}-${p.day}`; };
  const hm = t => { const p = parts(t); return `${p.hour}:${p.minute}`; };
  const dayName = (t, today) => {
    const d = ymd(t);
    if (d === ymd(today)) return 'Today';
    if (d === ymd(today + 86400e3)) return 'Tomorrow';
    return new Date(t).toLocaleDateString('en-GB', { timeZone: 'Europe/London', weekday: 'long', day: 'numeric', month: 'short' });
  };
  // The next weekday on which `time` is still to come.
  function nextWorkday(time) {
    let t = Date.now();
    for (let i = 0; i < 8; i++, t += 86400e3) {
      const p = parts(t);
      if (p.weekday === 'Sat' || p.weekday === 'Sun') continue;
      if (i === 0 && time <= hm(Date.now())) continue;
      return ymd(t);
    }
    return ymd(Date.now());
  }

  // ---- state ----
  // Saved journeys live on the server (it sends the alerts); the browser
  // keeps a copy of each and its id. As many as someone likes.
  const KEY = 'traintracker.commutes';
  let commutes = [];
  try { commutes = JSON.parse(localStorage.getItem(KEY) || '[]'); } catch { /* none */ }
  // The single commute kept before (and the older browser-only form).
  try {
    let old = JSON.parse(localStorage.getItem('traintracker.commute') || 'null');
    if (old) {
      if (!old.trips) old = { from: old.from, to: old.to, trips: { ...(old.out ? { out: { time: old.out } } : {}), ...(old.back ? { back: { time: old.back } } : {}) } };
      if (!commutes.some(c => (c.id && c.id === old.id) || (c.from === old.from && c.to === old.to))) commutes.unshift(old);
      localStorage.removeItem('traintracker.commute');
    }
  } catch { /* fine */ }
  const statuses = new Map();   // id -> the server's check of the next trip each way
  let settingsFor = null;       // the saved journey whose settings are open
  const DAYS = [[1, 'Mon'], [2, 'Tue'], [3, 'Wed'], [4, 'Thu'], [5, 'Fri'], [6, 'Sat'], [0, 'Sun']];
  const signature = j => j.legs.filter(l => l.mode !== 'walking').map(l => `${l.line || l.mode}:${l.from}>${l.to}`).join('|');
  const label = j => `${hm(j.start)}${j.changes ? ` via ${j.legs.filter(l => l.mode !== 'walking').slice(0, -1).map(l => l.to).join(', ')}` : ' direct'}`;

  // Signed in, journeys live in the account; signed out, on this device.
  const account = () => (window.trainAccount && window.trainAccount.me()) || null;
  function keep() {
    if (account()) return;
    try { localStorage.setItem(KEY, JSON.stringify(commutes)); } catch { /* fine */ }
  }
  let pending = null;   // a journey to save once someone has signed in
  async function useAccount(me) {
    statuses.clear();
    settingsFor = null;
    if (me) {
      let r = null;
      try { r = await fetch('/api/commute?mine=1', { credentials: 'same-origin' }).then(x => x.json()); } catch { /* below */ }
      if (r && r.journeys) {
        commutes = r.journeys;
        // Claimed by the account when they signed in.
        try { localStorage.removeItem(KEY); } catch { /* fine */ }
      }
      if (pending) { const p1 = pending; pending = null; await saveCommute(null, p1); st.tab = 'mine'; open('mine'); return; }
    } else {
      try { commutes = JSON.parse(localStorage.getItem(KEY) || '[]'); } catch { commutes = []; }
    }
    if (!panel.hidden) { render(); refreshStatus(); }
  }
  // Saving needs an account: ask them to sign in, then save it.
  function needAccount(patch) {
    pending = patch;
    if (window.trainAccount) window.trainAccount.open({ view: 'register', note: 'Register or sign in to save this journey. You’ll be alerted before you travel if it’s busy, late, cancelled or disrupted.' });
  }
  // Save one (by index), or add a new one with i = null.
  async function saveCommute(i, patch = {}) {
    const cur = i == null ? {} : commutes[i];
    const c = { ...cur, ...patch, trips: { ...(cur.trips || {}), ...(patch.trips || {}) } };
    for (const d of ['out', 'back']) if (c.trips[d] === null) delete c.trips[d];
    if (i == null) { commutes.push(c); i = commutes.length - 1; } else commutes[i] = c;
    keep();
    try {
      const body = { ...c, trips: { out: c.trips.out || null, back: c.trips.back || null } };
      const r = await fetch('/api/commute', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(x => x.json());
      // Removed while this was on its way: take it off the server again.
      const k = commutes.indexOf(c);
      if (!r.error && k >= 0) { commutes[k] = r; keep(); }
      else if (!r.error && k < 0) fetch(`/api/commute?id=${encodeURIComponent(r.id)}`, { method: 'DELETE' }).catch(() => {});
    } catch { /* kept in the browser; sent next time */ }
    render();
    refreshStatus();
    return i;
  }
  async function refreshStatus() {
    if (panel.hidden) return;
    await Promise.all(commutes.map(async (c, i) => {
      if (!c.id) return;
      let s1 = null;
      try { s1 = await fetch(`/api/commute/status?id=${encodeURIComponent(c.id)}`).then(r => r.json()); } catch { /* try later */ }
      const k = commutes.indexOf(c);
      if (k < 0) return;                       // removed meanwhile
      if (s1 && s1.error) {
        // Gone from the server (a reset): register it again.
        if (/No such/.test(s1.error)) { delete c.id; delete c.topic; saveCommute(k, {}); }
        return;
      }
      if (s1) statuses.set(c.id, s1);
      const box = $(`pl-status-${k}`);
      if (box) box.innerHTML = statusHtml(c);
    }));
    wireStatus();
  }
  setInterval(refreshStatus, 2 * 60e3);
  commutes.forEach((c, i) => { if (!c.id) saveCommute(i, {}); });
  // Which saved journey a search is, and which way.
  function matchFor(r) {
    if (!r) return null;
    for (let i = 0; i < commutes.length; i++) {
      const c = commutes[i];
      if (c.from === r.from.name && c.to === r.to.name) return { i, dir: 'out' };
      if (c.from === r.to.name && c.to === r.from.name) return { i, dir: 'back' };
    }
    return null;
  }
  let useBuses = false;
  try { useBuses = localStorage.getItem('traintracker.planBuses') === '1'; } catch { /* fine */ }
  const st = { tab: null, from: '', to: '', when: 'now', date: ymd(Date.now()), time: hm(Date.now() + 10 * 60e3), result: null, open: 0, busy: false, error: '' };
  let layer = null;
  let places = null;

  // ---- opening and closing ----
  function open(tab) {
    TT().closeDetails();
    panel.hidden = false;
    if (tab) st.tab = tab;
    else if (!st.tab) st.tab = commutes.length ? 'mine' : 'plan';
    render();
    refreshStatus();
    if (st.tab === 'plan' && !st.from) setTimeout(() => { const el = $('pl-from'); if (el) el.focus(); }, 0);
    drawChosen();
  }
  function close() {
    panel.hidden = true;
    clearMap();
  }
  // A train, station or line opening below takes the bar back.
  new MutationObserver(() => { if (!train.hidden && !panel.hidden) close(); })
    .observe(train, { attributes: true, attributeFilter: ['hidden'] });
  $('plan-open').addEventListener('click', () => (panel.hidden ? open() : close()));

  async function loadPlaces() {
    if (places) return;
    places = [];
    try { places = await fetch('/api/plan/places').then(r => r.json()); } catch { /* typing still works */ }
    const dl = $('pl-places');
    if (dl) dl.innerHTML = places.map(n => `<option value="${esc(n)}">`).join('');
  }

  // ---- asking ----
  async function search() {
    st.tab = 'plan';
    if (!st.from || !st.to) { st.error = 'Enter where you are going from and to.'; render(); return; }
    st.busy = true; st.error = ''; render();
    const q = new URLSearchParams({ from: st.from, to: st.to });
    if (st.when !== 'now') { q.set('date', st.date); q.set('time', st.time); if (st.when === 'arrive') q.set('arrive', '1'); }
    if (useBuses) q.set('modes', 'bus');
    try {
      const r = await fetch(`/api/plan?${q}`).then(x => x.json());
      if (r.error) { st.error = r.error; st.result = null; }
      else {
        st.result = r; st.open = Math.max(0, r.journeys.findIndex(j => j.quietest));
        if (r.from && r.from.name) st.from = r.from.name;
        if (r.to && r.to.name) st.to = r.to.name;
      }
    } catch { st.error = 'Could not reach the server. Try again in a moment.'; }
    st.busy = false;
    render();
    drawChosen();
  }
  function shift(dir) {
    const js = st.result && st.result.journeys;
    if (!js || !js.length) return;
    const t = dir < 0 ? js[0].start - 40 * 60e3 : js[js.length - 1].start + 60e3;
    st.when = 'depart'; st.date = ymd(t); st.time = hm(t);
    search();
  }

  // ---- how busy, in words ----
  function busyLine(l) {
    const b = l.busy;
    if (!b || !Number.isFinite(b.pct)) {
      if (l.mode === 'walking') return '';
      return `<p class="pl-busy none">No passenger figures for this ${l.mode === 'bus' ? 'bus' : 'train'}.</p>`;
    }
    const lv = TT().busyLevel(b.pct);
    const dot = `<i class="${b.src === 'live' ? 'live' : 'typ'}" style="--c:${lv.c}"></i>`;
    let words;
    if (b.src === 'live') words = `<b>${esc(lv.name)}</b> now: ${b.pct}% of seats taken, counted on the train.`;
    else if (b.src === 'numbat') {
      words = `Usually <b>${esc(lv.name.toLowerCase())}</b>: about ${b.people.toLocaleString()} people a train at its busiest,
        ${esc(b.from)} to ${esc(b.to)}${b.seats ? ` (roughly ${b.seats} seats)` : ''}.`;
    } else if (b.src === 'similar') {
      words = `Probably <b>${esc(lv.name.toLowerCase())}</b>: this train isn't counted, but the ${esc(b.other)} from
        ${esc(b.at)} usually has ${b.pct}% of seats taken.`;
    } else {
      words = `Usually <b>${esc(lv.name.toLowerCase())}</b>: ${b.pct}% of seats taken${b.at && b.leaving != null && b.at !== l.from
        ? ` by ${esc(b.at)}, ${b.leaving}% leaving ${esc(l.from)}` : ` leaving ${esc(b.at || l.from)}`}.`;
    }
    return `<p class="pl-busy">${dot}<span>${words}</span></p>`;
  }
  function liveLine(l) {
    const v = l.live;
    if (!v) return '';
    const late = v.cancelled ? '<b class="bad">Cancelled</b>' : v.late > 1 ? `<b class="warn">${v.late} min late</b>` : '<b class="ok">On time</b>';
    const onMap = v.id && TT().hasTrain(v.id) ? ` <button type="button" class="d-toggle pl-show" data-id="${esc(v.id)}">Show on map</button>` : '';
    return `<p class="pl-live">${late}${v.plat ? ` · platform ${esc(v.plat)}` : ''}${v.hc ? ` · ${esc(v.hc)}` : ''}${
      v.reason ? ` · ${esc(v.reason)}` : ''}${onMap}</p>`;
  }
  const legName = l => (l.mode === 'national-rail' ? l.lineName : l.mode === 'walking' ? 'Walk' : l.mode === 'bus' ? `Bus ${l.line || l.lineName}`
    : l.lineName.replace(/\s+line$/i, '') + (['tube'].includes(l.mode) ? ' line' : ''));

  // Closures, strikes, incidents and engineering works on a leg.
  const SERIOUS = new Set([1, 2, 3, 4, 5, 6, 11, 16, 99]);
  const seriousA = a => (a.kind === 'tfl' ? SERIOUS.has(a.severity) || a.strike : !a.planned || /bus(?:es)? replace|no (?:trains|service)|closed/i.test(`${a.title} ${a.text}`));
  function alertsHtml(l) {
    const as = l.alerts || [];
    if (!as.length) return l.disrupted ? '<p class="pl-dis">Disruption reported on this route.</p>' : '';
    return as.map(a => `<details class="pl-alert${seriousA(a) ? ' bad' : ''}"><summary><b>${esc(a.kind === 'nr' ? (a.planned ? 'Engineering works' : 'Disruption') : a.strike ? 'Strike' : 'Line status')}</b>
      ${esc(a.title)}</summary>${a.text ? `<p>${esc(a.text.slice(0, 500))}</p>` : ''}${a.link ? `<p><a href="${esc(a.link)}" target="_blank" rel="noopener">Details from National Rail</a></p>` : ''}</details>`).join('');
  }

  // ---- drawing the panel ----
  function render() {
    const r = st.result;
    const today = Date.now();
    const dates = Array.from({ length: 7 }, (_, i) => today + i * 86400e3);
    const tab = st.tab || 'plan';
    panel.innerHTML = `
      <div class="d-head"><h2 class="pl-title">Journeys</h2><button type="button" class="d-close" aria-label="Close">×</button></div>
      <div class="pl-tabs" role="tablist" aria-label="Journeys">
        <button type="button" role="tab" data-tab="mine" aria-selected="${tab === 'mine'}">Your journeys${commutes.length ? ` <span>${commutes.length}</span>` : ''}</button>
        <button type="button" role="tab" data-tab="plan" aria-selected="${tab === 'plan'}">Plan a journey</button>
      </div>
      ${tab === 'mine' ? mineHtml() : `
      <form id="pl-form" class="pl-form" autocomplete="off">
        <div class="pl-ends">
          <label>From<input id="pl-from" list="pl-places" value="${esc(st.from)}" placeholder="e.g. Chertsey" required></label>
          <button type="button" id="pl-swap" class="pl-swap" aria-label="Swap from and to" title="Swap">
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M5 2v11M5 13l-3-3M5 13l3-3M11 14V3M11 3L8 6M11 3l3 3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg></button>
          <label>To<input id="pl-to" list="pl-places" value="${esc(st.to)}" placeholder="e.g. Oxford Circus" required></label>
        </div>
        <div class="pl-seg" role="radiogroup" aria-label="When">
          ${[['now', 'Leave now'], ['depart', 'Leave at'], ['arrive', 'Arrive by']].map(([k, n]) =>
            `<button type="button" role="radio" aria-checked="${st.when === k}" data-when="${k}">${n}</button>`).join('')}
        </div>
        <div class="pl-seg pl-modes" role="radiogroup" aria-label="Travel by">
          <button type="button" role="radio" aria-checked="${!useBuses}" data-modes="rail">Trains only</button>
          <button type="button" role="radio" aria-checked="${useBuses}" data-modes="bus">Trains and buses</button>
        </div>
        <div class="pl-when" ${st.when === 'now' ? 'hidden' : ''}>
          <select id="pl-date" aria-label="Day">${dates.map(t => `<option value="${ymd(t)}" ${ymd(t) === st.date ? 'selected' : ''}>${esc(dayName(t, today))}</option>`).join('')}</select>
          <input id="pl-time" type="time" value="${esc(st.time)}" aria-label="Time">
        </div>
        <button type="submit" class="pl-go" ${st.busy ? 'disabled' : ''}>${st.busy ? 'Finding journeys…' : 'Find journeys'}</button>
        <datalist id="pl-places"></datalist>
      </form>
      ${st.error ? `<p class="pl-error">${esc(st.error)}</p>` : ''}
      ${r ? results(r) : `<p class="d-sub pl-intro">See how busy each train is likely to be before you set off: live counts where trains report them,
        and otherwise the usual figures for that train at that time of day.</p>`}`}`;

    if (tab === 'plan') {
      if (places) $('pl-places').innerHTML = places.map(n => `<option value="${esc(n)}">`).join('');
      else loadPlaces();
    }
    wire();
  }

  // The saved journeys, each with how its next trip looks and its alerts.
  function mineHtml() {
    const me = account();
    if (!me && !commutes.length) {
      return `<div class="pl-empty">
        <p><b>Register to save the journeys you make</b> and each one is checked before you leave: how busy your train is likely to be,
          delays, cancellations, line closures, strikes and engineering works, with a better way to go when there is one.</p>
        <p>You choose what you're alerted about, by phone and email, and the evening before planned disruption.</p>
        <div class="pl-acct-btns"><button type="button" class="pl-go" data-acct="register">Register</button>
          <button type="button" class="d-toggle" data-acct="signin">Sign in</button></div>
        <button type="button" class="d-toggle pl-add" data-tab="plan">Plan a journey</button>
      </div>
      <button type="button" class="pl-records" data-records>Punctuality records for National Rail routes</button>`;
    }
    if (!commutes.length) {
      return `<div class="pl-empty">
        <p><b>Save a journey you make often</b> and it's checked before you leave each day: how busy your train is likely to be,
          delays, cancellations, line closures, strikes and engineering works, with a better way to go when there is one.</p>
        <p>Your phone gets an alert ahead of time, and the evening before planned disruption.</p>
        <button type="button" class="pl-go" data-tab="plan">Plan a journey to save</button>
      </div>
      <button type="button" class="pl-records" data-records>Punctuality records for National Rail routes</button>`;
    }
    let sum;
    if (me) {
      const pr = me.prefs || {};
      const how = [pr.ntfy !== false ? 'the ntfy app' : '', pr.email ? 'email' : ''].filter(Boolean);
      const on = commutes.filter(c => c.alerts !== false).length;
      sum = `<p class="pl-alert-sum ${how.length && on ? 'ok' : ''}">${how.length && on
        ? `Alerts for ${on === commutes.length ? (on === 1 ? 'this journey' : `all ${on} journeys`) : `${on} of ${commutes.length} journeys`} by ${how.join(' and ')}.`
        : how.length ? 'Alerts are off for every journey.' : 'No way to alert you is switched on.'}
        <span>Choose how and what you're alerted about in <button type="button" class="pl-link" data-acct="account">Account</button>.</span></p>`;
    } else {
      const on = commutes.filter(c => c.alerts !== false && c.topic).length;
      sum = `<p class="pl-alert-sum">Saved on this device only.
        <span><button type="button" class="pl-link" data-acct="register">Register</button> or <button type="button" class="pl-link" data-acct="signin">sign in</button>
        to keep ${commutes.length === 1 ? 'it' : 'them'} in an account and choose what you're alerted about${on ? '' : ''}.</span></p>`;
    }
    return `<section class="pl-saved-list">
        ${sum}
        ${commutes.map((c, i) => commuteHtml(c, i)).join('')}
      </section>
      <button type="button" class="d-toggle pl-add" data-tab="plan">Add another journey</button>
      <button type="button" class="pl-records" data-records>Punctuality records for National Rail routes</button>`;
  }

  function daysWords(days) {
    const d = (days || [1, 2, 3, 4, 5]).slice().sort();
    if (d.join() === '1,2,3,4,5') return 'weekdays';
    if (d.length === 7) return 'every day';
    return DAYS.filter(([n]) => d.includes(n)).map(([, w]) => w).join(', ');
  }
  function commuteHtml(c, i) {
    const trip = dir => c.trips && c.trips[dir];
    const btn = (dir, to) => (trip(dir)
      ? `<button type="button" data-go="${i}|${dir}"><b>To ${esc(to)}</b><span>${esc(trip(dir).label || trip(dir).time)}, ${esc(daysWords(c.days))}</span></button>`
      : `<button type="button" class="unset" data-go="${i}|${dir}"><b>To ${esc(to)}</b><span>Pick your usual train</span></button>`);
    const open = settingsFor === i;
    return `<div class="pl-commute-card">
      <h3 class="pl-ctitle">${esc(c.from)} <span>and</span> ${esc(c.to)}</h3>
      <div class="pl-commute">${btn('out', c.to)}${btn('back', c.from)}</div>
      <div id="pl-status-${i}" class="pl-status">${statusHtml(c)}</div>
      <p class="pl-alerts">${c.alerts === false ? 'Alerts off' : `Alerts ${c.lead || 45} min before you leave`}${
        c.topic || c.owned ? '' : ' (not set up yet)'}
        <button type="button" class="d-toggle" data-set="${i}" aria-expanded="${open}">${open ? 'Done' : 'Settings'}</button></p>
      ${open ? settingsHtml(c, i) : ''}
    </div>`;
  }
  function statusHtml(c) {
    if (!c || !c.id) return '';
    const status = statuses.get(c.id);
    if (!status) return '<p class="pl-st muted">Checking your next trips…</p>';
    return ['out', 'back'].filter(d => status[d] && !status[d].error).map(d => {
      const r = status[d];
      const day = dayName(new Date(`${r.date}T12:00:00Z`).getTime(), Date.now());
      const u = r.usual;
      const head = `${esc(day)} ${esc(u ? hm(u.start) : r.time)} to ${esc(r.to)}`;

      const a = r.alternative;
      const ahead = aheadHtml(r);
      if (r.ok && !u) return `<p class="pl-st muted"><b>${head}</b>Not found in the planner yet.</p>${ahead}`;
      const shown = r.issues.filter(i => i.serious || ['cancelled', 'late', 'connection', 'missing', 'busy'].includes(i.kind));
      const notes = r.issues.filter(i => !shown.includes(i));
      if (!shown.length) {
        return `<p class="pl-st ok"><b>${head}</b>${u && u.late ? `${u.late} min late` : 'On time so far'}${u && u.busy ? `, ${u.busy.src === 'live' ? '' : 'usually '}${esc(u.busy.name)}` : ''}.${
          notes.length ? `<span class="pl-note">${notes.map(i => esc(i.text)).join('. ')}.</span>` : ''}</p>${ahead}`;
      }
      return `<div class="pl-st warn"><b>${head}</b>${shown.map(i => esc(i.text)).join('. ')}.${a
        ? ` Better: the ${esc(hm(a.start))} ${esc(a.via)}, in at ${esc(hm(a.arrive))}${a.busy ? `, ${a.busy.src === 'live' ? '' : 'usually '}${esc(a.busy.name)}` : ''}.
          <button type="button" class="d-toggle" data-alt="${esc(c.id)}|${d}">Show me</button>` : ''}</div>${ahead}`;
    }).join('') || '<p class="pl-st muted">No trips on the days you travel this week.</p>';
  }
  // Planned trouble in the week after the next trip.
  function aheadHtml(r) {
    if (!r.ahead || !r.ahead.length) return '';
    const dd = d => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
    return `<div class="pl-ahead"><b>Coming up, ${esc(r.from)} to ${esc(r.to)}</b>${r.ahead.map(a => `<p class="${a.serious ? 'bad' : ''}">${esc(a.days.map(dd).join(', '))}: ${esc(a.title)}${
      a.link ? ` <a href="${esc(a.link)}" target="_blank" rel="noopener">Details</a>` : ''}</p>`).join('')}</div>`;
  }
  function settingsHtml(c, i) {
    return `<div class="pl-settings" data-i="${i}">
      <p class="pl-sl">Days you travel</p>
      <div class="pl-days">${DAYS.map(([n, w]) => `<label><input type="checkbox" data-day="${n}" ${(c.days || [1, 2, 3, 4, 5]).includes(n) ? 'checked' : ''}>${w}</label>`).join('')}</div>
      <label class="pl-row">Warn me<select data-k="lead">${[15, 30, 45, 60, 90].map(m => `<option value="${m}" ${(c.lead || 45) === m ? 'selected' : ''}>${m} min before</option>`).join('')}</select></label>
      <label class="sw"><input type="checkbox" data-k="alerts" ${c.alerts !== false ? 'checked' : ''}> Alerts for this journey</label>
      ${c.owned ? '' : `<label class="sw"><input type="checkbox" data-k="busy" ${c.busy !== false ? 'checked' : ''}> Suggest a quieter train when mine is very busy</label>`}
      <label class="sw"><input type="checkbox" data-k="buses" ${c.buses !== false ? 'checked' : ''}> Offer a bus when the trains are out or packed</label>
      ${c.owned ? `<p class="d-foot">What you're alerted about, and how, is set in <button type="button" class="pl-link" data-acct="account">Account</button> for all your journeys.</p>`
        : `<label class="sw"><input type="checkbox" data-k="allClear" ${c.allClear ? 'checked' : ''}> Tell me when everything looks fine too</label>`}
      ${c.topic ? `<div class="pl-ntfy">
        <p>Alerts arrive through <b>ntfy</b>, a free app for Android and iPhone. Install it, tap <b>+</b> and subscribe to this topic (server ntfy.sh):</p>
        <p><code>${esc(c.topic)}</code> <button type="button" class="d-toggle" data-copy>Copy</button></p>
        <p><a href="https://ntfy.sh/${esc(c.topic)}" target="_blank" rel="noopener">Or open the alerts in a browser</a> ·
          <button type="button" class="d-toggle" data-test>Send a test</button> <span class="pl-test-out"></span></p>
        <p class="d-foot">Each saved journey has its own topic. Anyone who knows it can read these alerts, so keep it to yourself.</p>
      </div>` : ''}
      <button type="button" class="d-toggle pl-remove" data-remove>Remove this journey</button>
    </div>`;
  }

  function results(r) {
    const when = r.arrive ? `arriving by ${r.time}` : `leaving from ${r.time}`;
    const day = new Date(`${r.date}T12:00:00Z`);
    const dayWords = dayName(day.getTime(), Date.now());
    if (!r.journeys.length) return `<p class="pl-error">No journeys found ${esc(when)}. Try another time.</p>`;
    const m = matchFor(r);
    const openJ = r.journeys[st.open];
    const c = m && commutes[m.i];
    const isUsual = openJ && m && c.trips && c.trips[m.dir] && c.trips[m.dir].sig === signature(openJ) && c.trips[m.dir].time === hm(openJ.start);
    const action = !openJ ? ''
      : isUsual ? `<span class="pl-saved">Your usual journey ${m.dir === 'out' ? 'there' : 'back'}</span>`
        : m ? `<button type="button" class="d-toggle" id="pl-save" data-i="${m.i}" data-dir="${m.dir}">Make the ${esc(hm(openJ.start))} my usual journey ${m.dir === 'out' ? 'there' : 'back'}</button>`
          : `<button type="button" class="d-toggle" id="pl-save" data-dir="new">Save the ${esc(hm(openJ.start))} to your journeys</button>`;
    return `
      <div class="pl-rhead">
        <p><b>${esc(r.from.name)}</b> to <b>${esc(r.to.name)}</b><span>${esc(dayWords)}, ${esc(when)}</span></p>
      </div>
      <ol class="pl-list">${r.journeys.map((j, i) => journeyCard(j, i)).join('')}</ol>
      <div class="pl-more">
        <button type="button" class="d-toggle" data-shift="-1">Earlier</button>
        <button type="button" class="d-toggle" data-shift="1">Later</button>
        ${action}
      </div>
      <p class="d-foot">Journeys from TfL's Journey Planner${r.buses ? ', buses included' : ', trains and trams only'}. How busy: live counts from National Rail's Darwin where a train
        reports them; otherwise operators' own counts (South Western Railway so far) and TfL's counts for its lines. Usual
        figures are averages, so a train can be busier on the day.</p>`;
  }

  function journeyCard(j, i) {
    const open = i === st.open;
    const r = st.result;
    const m = matchFor(r);
    const ct = m && commutes[m.i].trips && commutes[m.i].trips[m.dir];
    const usual = ct && ct.sig === signature(j) && ct.time === hm(j.start);
    const total = j.legs.reduce((a, l) => a + (l.mins || 0), 0) || 1;
    const worst = j.worst ? TT().busyLevel(j.worst.pct) : null;
    // Each leg in its line's colour, with a dot for how busy it is likely to be.
    const strip = j.legs.map(l => {
      const b = l.busy && Number.isFinite(l.busy.pct) ? TT().busyLevel(l.busy.pct) : null;
      return `<span class="seg ${l.mode === 'walking' ? 'walk' : ''}" style="flex:${Math.max(l.mins || 1, 2)};--c:${colourOf(l)}"
        title="${esc(legName(l))}${l.mode !== 'walking' ? `, ${hm(l.dep)} to ${hm(l.arr)}${b ? `: ${b.name.toLowerCase()}` : ''}` : ''}">${
        b ? `<i class="${l.busy.src === 'live' ? 'live' : 'typ'}" style="--c:${b.c}"></i>` : ''}</span>`;
    }).join('');
    const trains = j.legs.filter(l => l.mode !== 'walking');
    const live = trains.find(l => l.live && (l.live.cancelled || l.live.late > 1));
    return `<li class="pl-j${open ? ' open' : ''}${j.quietest ? ' quiet' : ''}">
      <button type="button" class="pl-jhead" data-open="${i}" aria-expanded="${open}">
        <span class="pl-times"><b>${hm(j.start)}</b><span aria-hidden="true">→</span><b>${hm(j.end)}</b></span>
        <span class="pl-meta">${j.duration} min · ${j.changes ? `${j.changes} change${j.changes > 1 ? 's' : ''}` : 'direct'}${
          live ? ` · <em>${live.live.cancelled ? 'cancelled' : `${live.live.late} min late`}</em>` : ''}${
          j.legs.some(l => (l.alerts || []).some(seriousA)) ? ' · <em>disruption</em>' : j.alerts ? ' · <span class="pl-info">works or notices</span>' : ''}</span>
        <span class="pl-strip">${strip}</span>
        <span class="pl-sum">${worst ? `${
          j.rated ? esc(worst.name) : `Up to ${esc(worst.name.toLowerCase())}`}` : '<span class="none">No figures</span>'}${j.quietest ? '<span class="pl-q">Quietest</span>' : ''}${usual ? '<span class="pl-q usual">Your usual</span>' : ''}</span>
      </button>
      ${open ? `<div class="pl-legs">${legs(j)}</div>` : ''}
    </li>`;
  }

  function legs(j) {
    let html = '';
    j.legs.forEach((l, k) => {
      if (l.mode === 'walking') {
        if (l.mins >= 1) html += `<div class="pl-walk"><span>${hm(l.dep)}</span><p>Walk ${l.mins} min${l.to ? ` to ${esc(l.to)}` : ''}</p></div>`;
        return;
      }
      const next = j.legs.slice(k + 1).find(x => x.mode !== 'walking');
      const wait = next ? Math.round((next.dep - l.arr) / 60e3) : null;
      html += `<div class="pl-leg" style="--c:${colourOf(l)}">
        <span class="pl-t">${hm(l.dep)}<small>${hm(l.arr)}</small></span>
        <div>
          <p class="pl-ln"><b>${esc(legName(l))}</b>${l.towards ? ` towards ${esc(l.towards)}` : ''}</p>
          <p class="pl-ft">${esc(l.from)} → ${esc(l.to)}<span>${l.mins} min${l.stops.length > 1 ? `, ${l.stops.length - 1} stop${l.stops.length > 2 ? 's' : ''} between` : ''}</span></p>
          ${liveLine(l)}
          ${busyLine(l)}
          ${alertsHtml(l)}
        </div>
      </div>
      ${next && wait != null ? `<p class="pl-change">Change at ${esc(l.to)}${wait > 0 ? `, ${wait} min` : ''}</p>` : ''}`;
    });
    return html;
  }

  function wire() {
    panel.querySelector('.d-close').onclick = close;
    for (const b of panel.querySelectorAll('[data-tab]')) {
      b.onclick = () => {
        if ($('pl-from')) { st.from = $('pl-from').value.trim(); st.to = $('pl-to').value.trim(); }
        st.tab = b.dataset.tab; render(); refreshStatus(); drawChosen();
        if (st.tab === 'plan' && !st.from) $('pl-from').focus();
      };
    }
    for (const b of panel.querySelectorAll('[data-acct]')) {
      b.onclick = () => { if (window.trainAccount) window.trainAccount.open(b.dataset.acct === 'account' ? {} : { view: b.dataset.acct }); };
    }
    for (const b of panel.querySelectorAll('[data-records]')) {
      b.onclick = () => { close(); if (window.trainStats) window.trainStats.openRecords(); };
    }
    const f = $('pl-form');
    if (f) wireForm(f);
    wireSaved();
  }
  function wireForm(f) {
    f.onsubmit = e => {
      e.preventDefault();
      st.from = $('pl-from').value.trim(); st.to = $('pl-to').value.trim();
      if (st.when !== 'now') { st.date = $('pl-date').value; st.time = $('pl-time').value || st.time; }
      search();
    };
    $('pl-swap').onclick = () => {
      st.from = $('pl-to').value.trim(); st.to = $('pl-from').value.trim();
      render();
    };
    for (const b of panel.querySelectorAll('[data-modes]')) {
      b.onclick = () => {
        st.from = $('pl-from').value.trim(); st.to = $('pl-to').value.trim();
        useBuses = b.dataset.modes === 'bus';
        try { localStorage.setItem('traintracker.planBuses', useBuses ? '1' : '0'); } catch { /* fine */ }
        if (st.result && st.from && st.to) search(); else render();
      };
    }
    for (const b of panel.querySelectorAll('[data-when]')) {
      b.onclick = () => {
        st.from = $('pl-from').value.trim(); st.to = $('pl-to').value.trim();
        st.when = b.dataset.when;
        render();
      };
    }
    const keepWhen = () => { st.date = $('pl-date').value; st.time = $('pl-time').value || st.time; };
    if ($('pl-date')) { $('pl-date').onchange = keepWhen; $('pl-time').onchange = keepWhen; }
    for (const b of panel.querySelectorAll('[data-open]')) {
      b.onclick = () => { const i = +b.dataset.open; st.open = st.open === i ? -1 : i; render(); drawChosen(); };
    }
    for (const b of panel.querySelectorAll('[data-shift]')) b.onclick = () => shift(+b.dataset.shift);
    for (const b of panel.querySelectorAll('.pl-show')) b.onclick = () => { close(); TT().focusTrain(b.dataset.id); };
    const save = $('pl-save');
    if (save) {
      save.onclick = () => {
        const r = st.result, j = r.journeys[st.open];
        if (!j) return;
        const trip = { time: hm(j.start), sig: signature(j), label: label(j) };
        const fresh = { from: r.from.name, to: r.to.name, days: [1, 2, 3, 4, 5], trips: { out: trip } };
        if (save.dataset.dir === 'new' && !account()) { needAccount(fresh); return; }
        if (save.dataset.dir === 'new') saveCommute(null, fresh);
        else saveCommute(+save.dataset.i, { trips: { [save.dataset.dir]: trip } });
      };
    }
  }
  function wireSaved() {
    for (const b of panel.querySelectorAll('[data-go]')) {
      b.onclick = () => {
        const [i, dir] = b.dataset.go.split('|');
        const c = commutes[+i];
        const out = dir === 'out';
        const trip = c.trips && c.trips[dir];
        st.from = out ? c.from : c.to;
        st.to = out ? c.to : c.from;
        st.when = 'depart';
        st.time = trip ? trip.time : out ? '07:30' : '17:30';
        st.date = nextWorkday(st.time);
        search();
      };
    }
    for (const b of panel.querySelectorAll('[data-set]')) {
      b.onclick = () => { const i = +b.dataset.set; settingsFor = settingsFor === i ? null : i; render(); };
    }
    for (const box of panel.querySelectorAll('.pl-settings')) {
      const i = +box.dataset.i;
      const c = commutes[i];
      for (const cb of box.querySelectorAll('[data-day]')) {
        cb.onchange = () => saveCommute(i, { days: [...box.querySelectorAll('[data-day]:checked')].map(x => +x.dataset.day) });
      }
      for (const el of box.querySelectorAll('[data-k]')) {
        el.onchange = () => saveCommute(i, { [el.dataset.k]: el.type === 'checkbox' ? el.checked : +el.value });
      }
      const cp = box.querySelector('[data-copy]');
      if (cp) cp.onclick = () => navigator.clipboard && navigator.clipboard.writeText(c.topic);
      const tb = box.querySelector('[data-test]');
      if (tb) {
        tb.onclick = async () => {
          const o = box.querySelector('.pl-test-out');
          o.textContent = 'Sending…';
          const r = await fetch(`/api/commute/test?id=${encodeURIComponent(c.id)}`, { method: 'POST' }).then(x => x.json()).catch(() => ({}));
          o.textContent = r.ok ? 'Sent' : 'Could not send';
        };
      }
      box.querySelector('[data-remove]').onclick = async () => {
        if (c.id) await fetch(`/api/commute?id=${encodeURIComponent(c.id)}`, { method: 'DELETE' }).catch(() => {});
        if (c.id) statuses.delete(c.id);
        commutes.splice(i, 1);
        settingsFor = null;
        keep();
        render();
      };
    }
    wireStatus();
  }

  // "Show me" on a better journey: plan that trip and open the alternative.
  function wireStatus() {
    for (const b of panel.querySelectorAll('[data-alt]')) b.onclick = () => altClick(b);
  }
  // "Show me" on a better journey: plan that trip and open the alternative.
  async function altClick(b) {
    const [id, dir] = b.dataset.alt.split('|');
    const s1 = statuses.get(id);
    const r = s1 && s1[dir];
    if (!r || !r.alternative) return;
    st.from = r.from; st.to = r.to; st.when = 'depart'; st.date = r.date;
    st.time = hm(r.alternative.start - 15 * 60e3);
    await search();
    const i = st.result ? st.result.journeys.findIndex(j => j.start === r.alternative.start && signature(j) === r.alternative.sig) : -1;
    if (i >= 0) { st.open = i; render(); drawChosen(); }
  }

  // A link from an alert: ?plan=from|to|date|time opens that trip.
  {
    const q = new URLSearchParams(location.search).get('plan');
    if (q) {
      const [f, t, d, tm] = q.split('|');
      if (f && t) {
        st.from = f; st.to = t;
        if (/^\d{4}-\d{2}-\d{2}$/.test(d || '') && /^\d{2}:\d{2}$/.test(tm || '')) { st.when = 'depart'; st.date = d; st.time = tm; }
        setTimeout(() => { open(); search(); }, 300);
      }
    }
  }

  // For other pages: open the planner on a trip.
  window.trainPlanner = {
    plan(from, to) { st.from = from; st.to = to; st.when = 'now'; open(); search(); },
    show(tab) { open(tab); },
    close() { close(); },
    deviceIds: () => (account() ? [] : commutes.filter(c => c.id && !c.owned).map(c => c.id)),
    // For My routes: saved journeys, their status, adding and removing.
    list: () => commutes.slice(),
    statusHtml: c => statusHtml(c),
    daysWords,
    async refresh() {
      await Promise.all(commutes.map(async c => {
        if (!c.id) return;
        try { const s1 = await fetch(`/api/commute/status?id=${encodeURIComponent(c.id)}`).then(r => r.json()); if (!s1.error) statuses.set(c.id, s1); } catch { /* later */ }
      }));
    },
    async add(from, to, time) {
      const i = commutes.findIndex(c => c.from === from && c.to === to);
      if (i < 0 && !account()) { needAccount({ from, to, days: [1, 2, 3, 4, 5], trips: { out: { time } } }); return null; }
      if (i >= 0) return saveCommute(i, { trips: { out: { time } } });
      return saveCommute(null, { from, to, days: [1, 2, 3, 4, 5], trips: { out: { time } } });
    },
    async remove(id) {
      const i = commutes.findIndex(c => c.id === id);
      if (i < 0) return;
      await fetch(`/api/commute?id=${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => {});
      statuses.delete(id);
      commutes.splice(i, 1);
      keep();
      if (!panel.hidden) render();
    },
    openTrip(id, dir) {
      const c = commutes.find(x => x.id === id);
      if (!c) return;
      const out = dir !== 'back';
      const trip = c.trips && c.trips[out ? 'out' : 'back'];
      st.from = out ? c.from : c.to; st.to = out ? c.to : c.from; st.when = 'depart';
      st.time = trip ? trip.time : out ? '08:00' : '17:30';
      st.date = nextWorkday(st.time);
      open(); search();
    },
    showAlt(id, dir) {
      const b = document.createElement('button');
      b.dataset.alt = `${id}|${dir}`;
      open();
      altClick(b);
    },
  };

  // Who is signed in decides whose journeys these are.
  {
    let first = true;
    const hook = () => window.trainAccount.onChange(me => { if (first && !me) { first = false; return; } first = false; useAccount(me); });
    if (window.trainAccount) hook(); else addEventListener('load', () => { if (window.trainAccount) hook(); });
  }

  // ---- the chosen journey on the map ----
  function clearMap() { if (layer) { layer.remove(); layer = null; } }
  function drawChosen() {
    clearMap();
    const j = st.result && st.result.journeys[st.open];
    if (!j || panel.hidden || st.tab !== 'plan') return;
    const map = TT().map;
    layer = L.layerGroup().addTo(map);
    const all = [];
    for (const l of j.legs) {
      if (!l.path) continue;
      all.push(...l.path);
      if (l.mode === 'walking') {
        L.polyline(l.path, { color: '#b9c7d2', weight: 3, opacity: 0.9, dashArray: '2 6', lineCap: 'round', interactive: false }).addTo(layer);
      } else {
        L.polyline(l.path, { color: '#07121a', weight: 9, opacity: 0.85, interactive: false }).addTo(layer);
        L.polyline(l.path, { color: colourOf(l), weight: 5, opacity: 1, interactive: false }).addTo(layer);
      }
    }
    // Where it starts, changes and ends.
    const trains = j.legs.filter(l => l.mode !== 'walking' && l.path);
    trains.forEach((l, k) => {
      const a = l.path[0];
      L.circleMarker(a, { radius: k ? 5 : 7, weight: 2.5, color: k ? '#ffffff' : '#ffb81c', fillColor: '#07121a', fillOpacity: 1, interactive: false })
        .bindTooltip(`${hm(l.dep)} ${esc(l.from)}`, { direction: 'top', className: 'hc-tip' }).addTo(layer);
    });
    const last = trains[trains.length - 1];
    if (last) {
      L.circleMarker(last.path[last.path.length - 1], { radius: 7, weight: 2.5, color: '#ffb81c', fillColor: '#ffb81c', fillOpacity: 1, interactive: false })
        .bindTooltip(`${hm(last.arr)} ${esc(last.to)}`, { direction: 'top', className: 'hc-tip' }).addTo(layer);
    }
    if (all.length > 1) map.fitBounds(L.latLngBounds(all), { padding: [40, 40], maxZoom: 14 });
  }
})();
