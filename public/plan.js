// Journey planner, in the right-hand bar. Finds journeys through the server
// (TfL's planner plus our passenger figures), shows how busy each train is
// likely to be, draws the chosen one on the map, and remembers a commute.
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
  const colourOf = l => (l.mode === 'walking' ? '#6f8798' : TT().lift(TFL_COLOUR[l.line] || RAIL));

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
  const KEY = 'traintracker.commute';
  let commute = null;
  try { commute = JSON.parse(localStorage.getItem(KEY) || 'null'); } catch { /* none */ }
  const st = { from: '', to: '', when: 'now', date: ymd(Date.now()), time: hm(Date.now() + 10 * 60e3), result: null, open: 0, busy: false, error: '' };
  let layer = null;
  let places = null;

  // ---- opening and closing ----
  function open() {
    TT().closeDetails();
    panel.hidden = false;
    render();
    if (!st.from) setTimeout(() => { const el = $('pl-from'); if (el) el.focus(); }, 0);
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
    if (!st.from || !st.to) { st.error = 'Enter where you are going from and to.'; render(); return; }
    st.busy = true; st.error = ''; render();
    const q = new URLSearchParams({ from: st.from, to: st.to });
    if (st.when !== 'now') { q.set('date', st.date); q.set('time', st.time); if (st.when === 'arrive') q.set('arrive', '1'); }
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
      return '<p class="pl-busy none">No passenger figures for this train.</p>';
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
  const legName = l => (l.mode === 'national-rail' ? l.lineName : l.mode === 'walking' ? 'Walk' : l.lineName.replace(/\s+line$/i, '') + (['tube'].includes(l.mode) ? ' line' : ''));

  // ---- drawing the panel ----
  function render() {
    const r = st.result;
    const today = Date.now();
    const dates = Array.from({ length: 7 }, (_, i) => today + i * 86400e3);
    panel.innerHTML = `
      <div class="d-head"><h2 class="pl-title">Plan a journey</h2><button type="button" class="d-close" aria-label="Close">×</button></div>
      ${commute ? `<div class="pl-commute">
          <button type="button" data-go="out"><b>To ${esc(commute.to)}</b><span>${esc(commute.out)} weekdays</span></button>
          <button type="button" data-go="back"><b>To ${esc(commute.from)}</b><span>${esc(commute.back)} weekdays</span></button>
        </div>` : ''}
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
        <div class="pl-when" ${st.when === 'now' ? 'hidden' : ''}>
          <select id="pl-date" aria-label="Day">${dates.map(t => `<option value="${ymd(t)}" ${ymd(t) === st.date ? 'selected' : ''}>${esc(dayName(t, today))}</option>`).join('')}</select>
          <input id="pl-time" type="time" value="${esc(st.time)}" aria-label="Time">
        </div>
        <button type="submit" class="pl-go" ${st.busy ? 'disabled' : ''}>${st.busy ? 'Finding journeys…' : 'Find journeys'}</button>
        <datalist id="pl-places"></datalist>
      </form>
      ${st.error ? `<p class="pl-error">${esc(st.error)}</p>` : ''}
      ${r ? results(r) : `<p class="d-sub pl-intro">See how busy each train is likely to be before you set off: live counts where trains report them,
        and otherwise the usual figures for that train at that time of day.</p>`}`;

    if (places) $('pl-places').innerHTML = places.map(n => `<option value="${esc(n)}">`).join('');
    else loadPlaces();
    wire();
  }

  function results(r) {
    const when = r.arrive ? `arriving by ${r.time}` : `leaving from ${r.time}`;
    const day = new Date(`${r.date}T12:00:00Z`);
    const dayWords = dayName(day.getTime(), Date.now());
    if (!r.journeys.length) return `<p class="pl-error">No journeys found ${esc(when)}. Try another time.</p>`;
    const saved = commute && commute.from === r.from.name && commute.to === r.to.name;
    return `
      <div class="pl-rhead">
        <p><b>${esc(r.from.name)}</b> to <b>${esc(r.to.name)}</b><span>${esc(dayWords)}, ${esc(when)}</span></p>
      </div>
      <ol class="pl-list">${r.journeys.map((j, i) => journeyCard(j, i)).join('')}</ol>
      <div class="pl-more">
        <button type="button" class="d-toggle" data-shift="-1">Earlier</button>
        <button type="button" class="d-toggle" data-shift="1">Later</button>
        ${saved ? '<span class="pl-saved">Saved as your commute</span>'
          : '<button type="button" class="d-toggle" id="pl-save">Save as my commute</button>'}
      </div>
      <p class="d-foot">Journeys from TfL's Journey Planner. How busy: live counts from National Rail's Darwin where a train
        reports them; otherwise operators' own counts (South Western Railway so far) and TfL's counts for its lines. Usual
        figures are averages, so a train can be busier on the day.</p>`;
  }

  function journeyCard(j, i) {
    const open = i === st.open;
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
          live ? ` · <em>${live.live.cancelled ? 'cancelled' : `${live.live.late} min late`}</em>` : ''}</span>
        <span class="pl-strip">${strip}</span>
        <span class="pl-sum">${worst ? `${
          j.rated ? esc(worst.name) : `Up to ${esc(worst.name.toLowerCase())}`}` : '<span class="none">No figures</span>'}${j.quietest ? '<span class="pl-q">Quietest</span>' : ''}</span>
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
          ${l.disrupted ? '<p class="pl-dis">Disruption reported on this route.</p>' : ''}
        </div>
      </div>
      ${next && wait != null ? `<p class="pl-change">Change at ${esc(l.to)}${wait > 0 ? `, ${wait} min` : ''}</p>` : ''}`;
    });
    return html;
  }

  function wire() {
    panel.querySelector('.d-close').onclick = close;
    const f = $('pl-form');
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
    for (const b of panel.querySelectorAll('[data-when]')) {
      b.onclick = () => {
        st.from = $('pl-from').value.trim(); st.to = $('pl-to').value.trim();
        st.when = b.dataset.when;
        render();
      };
    }
    const keep = () => { st.date = $('pl-date').value; st.time = $('pl-time').value || st.time; };
    if ($('pl-date')) { $('pl-date').onchange = keep; $('pl-time').onchange = keep; }
    for (const b of panel.querySelectorAll('[data-open]')) {
      b.onclick = () => { const i = +b.dataset.open; st.open = st.open === i ? -1 : i; render(); drawChosen(); };
    }
    for (const b of panel.querySelectorAll('[data-shift]')) b.onclick = () => shift(+b.dataset.shift);
    for (const b of panel.querySelectorAll('.pl-show')) b.onclick = () => { close(); TT().focusTrain(b.dataset.id); };
    for (const b of panel.querySelectorAll('[data-go]')) {
      b.onclick = () => {
        const out = b.dataset.go === 'out';
        st.from = out ? commute.from : commute.to;
        st.to = out ? commute.to : commute.from;
        st.when = 'depart';
        st.time = out ? commute.out : commute.back;
        st.date = nextWorkday(st.time);
        search();
      };
    }
    const save = $('pl-save');
    if (save) {
      save.onclick = () => {
        const r = st.result;
        const t = r.arrive ? r.time : hm(r.journeys[0] ? r.journeys[0].start : Date.now());
        commute = { from: r.from.name, to: r.to.name, out: t, back: (commute && commute.back) || '17:30' };
        try { localStorage.setItem(KEY, JSON.stringify(commute)); } catch { /* fine */ }
        render();
      };
    }
  }

  // ---- the chosen journey on the map ----
  function clearMap() { if (layer) { layer.remove(); layer = null; } }
  function drawChosen() {
    clearMap();
    const j = st.result && st.result.journeys[st.open];
    if (!j || panel.hidden) return;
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
