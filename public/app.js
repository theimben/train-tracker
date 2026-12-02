// UK Train Tracker – browser side.
// Receives train state over a WebSocket and animates each train along its
// current segment (from last reported location towards the next one).

(() => {
  const COLORS = {
    ontime: getVar('--ontime'), late1: getVar('--late1'), late2: getVar('--late2'),
    late3: getVar('--late3'), offroute: getVar('--offroute'),
  };
  const FRAME_MS = 200; // position refresh rate (5 fps is plenty for trains)

  // ---------- map ----------
  const map = L.map('map', { preferCanvas: true, zoomControl: false, worldCopyJump: false, minZoom: 5 });
  L.control.zoom({ position: 'topright' }).addTo(map);
  map.fitBounds([[49.9, -6.4], [58.7, 1.8]], { paddingTopLeft: [320, 0] });

  // Standard OpenStreetMap tiles: no API key needed. (CARTO's basemaps now
  // require one and serve an "API KEY REQUIRED" image without it.)
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  }).addTo(map);

  L.tileLayer('https://{s}.tiles.openrailwaymap.org/standard/{z}/{x}/{y}.png', {
    maxZoom: 19, subdomains: 'abc', opacity: 0.75,
    attribution: 'Railway overlay &copy; <a href="https://www.openrailwaymap.org/">OpenRailwayMap</a> (CC-BY-SA)',
  }).addTo(map);

  // Route lines for the selected train get their own pane underneath the trains.
  map.createPane('selection').style.zIndex = 390;
  const selectionRenderer = L.canvas({ pane: 'selection' });
  const trainLayer = L.layerGroup().addTo(map);
  const selectionLayer = L.layerGroup().addTo(map);

  // ---------- state ----------
  const trains = new Map(); // id -> { data, marker }
  let clockOffset = 0;      // serverTime - clientTime
  let selectedId = null;
  let feed = 'trust';
  const filters = { cats: new Set(['passenger', 'freight', 'other']), toc: '', search: '' };
  const $ = id => document.getElementById(id);

  // ---------- helpers ----------
  function getVar(name) { return getComputedStyle(document.documentElement).getPropertyValue(name).trim(); }
  const now = () => Date.now() + clockOffset;
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function colourFor(t) {
    if (t.status === 'OFF ROUTE') return COLORS.offroute;
    if (t.var <= 0) return COLORS.ontime;
    if (t.var <= 5) return COLORS.late1;
    if (t.var <= 15) return COLORS.late2;
    return COLORS.late3;
  }

  function statusText(t) {
    if (t.status === 'OFF ROUTE') return 'Off route';
    if (t.var > 0) return `${t.var} min late`;
    if (t.var < 0) return `${-t.var} min early`;
    return 'On time';
  }

  function rawProgress(t, at = now()) {
    if (!t.to || !t.dep || !t.run) return 0;
    // Hold just short of the next point until the train actually reports there.
    return Math.min(0.98, Math.max(0, (at - t.dep) / t.run));
  }

  // Trains never run backwards. Darwin revises its forecasts constantly, and a
  // later estimate for the next stop stretches the leg, which on its own would
  // drag the marker back down the line. Keep the furthest point reached until
  // the train reports somewhere new: a train that has stopped then looks
  // stopped, which is what is actually happening.
  function progressFor(entry, at = now()) {
    const f = rawProgress(entry.data, at);
    if (entry.legId !== entry.data.legId) {
      entry.legId = entry.data.legId;
      entry.maxF = f;
      return f;
    }
    entry.maxF = Math.max(entry.maxF ?? 0, f);
    return entry.maxF;
  }

  // Distance along a line of lat/lon points, so a train can be placed at a
  // fraction of the way along the actual track rather than across country.
  function measure(pts) {
    const cum = [0];
    for (let i = 1; i < pts.length; i++) {
      const [a, b] = [pts[i - 1], pts[i]];
      const dy = b[0] - a[0];
      const dx = (b[1] - a[1]) * Math.cos((a[0] + b[0]) / 2 * Math.PI / 180);
      cum.push(cum[i - 1] + Math.hypot(dy, dx));
    }
    return { pts, cum, total: cum[cum.length - 1] };
  }

  function alongPath(m, f) {
    const target = m.total * f;
    if (!(m.total > 0)) return m.pts[0];
    let lo = 0, hi = m.cum.length - 1;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (m.cum[mid] < target) lo = mid + 1; else hi = mid; }
    const i = Math.max(1, lo);
    const span = m.cum[i] - m.cum[i - 1];
    const k = span > 0 ? (target - m.cum[i - 1]) / span : 0;
    const a = m.pts[i - 1], b = m.pts[i];
    return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k];
  }

  function position(entry, at = now()) {
    const t = entry.data;
    if (!t.to) return [t.from.lat, t.from.lon];
    const f = progressFor(entry, at);
    const m = entry.metrics;
    if (m && m.pts.length > 1) return alongPath(m, f);
    return [t.from.lat + (t.to.lat - t.from.lat) * f, t.from.lon + (t.to.lon - t.from.lon) * f];
  }

  function radius() {
    const z = map.getZoom();
    return z <= 6 ? 3.5 : z <= 8 ? 4.5 : z <= 10 ? 6 : 7.5;
  }

  function visible(t) {
    if (!filters.cats.has(t.cat)) return false;
    if (filters.toc && t.toc !== filters.toc) return false;
    if (filters.search && !t.hc.toUpperCase().startsWith(filters.search)) return false;
    return true;
  }

  function fmtTime(ms) {
    if (!ms) return '–';
    return new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' });
  }

  function ago(ms) {
    if (!ms) return '–';
    const s = Math.max(0, Math.round((now() - ms) / 1000));
    if (s < 60) return `${s}s ago`;
    const m = Math.round(s / 60);
    return m < 60 ? `${m} min ago` : `${Math.floor(m / 60)} h ${m % 60} min ago`;
  }

  // ---------- markers ----------
  function upsert(t) {
    let entry = trains.get(t.id);
    const metrics = t.path && t.path.length > 1 ? measure(t.path) : null;
    if (!entry) {
      entry = { data: t, metrics, legId: t.legId, maxF: 0, marker: null };
      const marker = L.circleMarker(position(entry), {
        radius: radius(), weight: 1.5, color: '#fff', fillOpacity: 0.95, fillColor: colourFor(t),
      });
      marker.bindTooltip('', { className: 'hc-tip', direction: 'top', offset: [0, -6] });
      marker.on('click', () => select(marker._trainId));
      entry.marker = marker;
      trains.set(t.id, entry);
    }
    entry.data = t;
    entry.metrics = metrics;
    entry.marker._trainId = t.id;
    entry.marker.setStyle({ fillColor: colourFor(t) });
    entry.marker.setTooltipContent(`${esc(t.hc)} · ${esc(statusText(t))}`);
    applyVisibility(entry);
  }

  function remove(id) {
    const entry = trains.get(id);
    if (!entry) return;
    trainLayer.removeLayer(entry.marker);
    trains.delete(id);
    if (selectedId === id) select(null);
  }

  function applyVisibility(entry) {
    const show = visible(entry.data);
    const shown = trainLayer.hasLayer(entry.marker);
    if (show && !shown) trainLayer.addLayer(entry.marker);
    if (!show && shown) trainLayer.removeLayer(entry.marker);
  }

  function refreshAll() {
    for (const e of trains.values()) applyVisibility(e);
    updateCounts();
  }

  function tick() {
    const at = now();
    const bounds = map.getBounds().pad(0.2);
    for (const entry of trains.values()) {
      const marker = entry.marker;
      if (!trainLayer.hasLayer(marker)) continue;
      const p = position(entry, at);
      if (bounds.contains(p) || bounds.contains(marker.getLatLng())) marker.setLatLng(p);
    }
    if (selectedId) tickPanel();
  }
  setInterval(tick, FRAME_MS);

  map.on('zoomend', () => {
    const r = radius();
    for (const { marker } of trains.values()) marker.setRadius(r);
  });

  // ---------- panel ----------
  function updateCounts(summary) {
    let shown = 0;
    for (const e of trains.values()) if (trainLayer.hasLayer(e.marker)) shown++;
    const total = trains.size;
    const extra = summary && summary.running > summary.onMap
      ? ` · ${summary.running - summary.onMap} not placeable yet` : '';
    $('summary').textContent = `${shown.toLocaleString()} of ${total.toLocaleString()} trains shown${extra}`;
  }

  function updateTocOptions() {
    const seen = new Map();
    for (const { data } of trains.values()) if (data.toc) seen.set(data.toc, data.tocName || `Operator ${data.toc}`);
    const sel = $('toc');
    const current = sel.value;
    const opts = [...seen.entries()].sort((a, b) => a[1].localeCompare(b[1]));
    const key = opts.map(o => o[0]).join(',');
    if (sel.dataset.key === key) return;
    sel.dataset.key = key;
    sel.innerHTML = '<option value="">All operators</option>' +
      opts.map(([code, name]) => `<option value="${esc(code)}">${esc(name)}</option>`).join('');
    sel.value = current;
  }

  // ---------- selected train ----------
  const trainPanel = $('train');
  let detail = null;      // last /api/train payload
  let detailFor = null;   // the id it belongs to
  let detailTimer = null;
  let showPassing = false;

  const MI = 1609.344;
  const fmtDist = m => {
    const v = m / MI;
    return v >= 10 ? `${Math.round(v)} mi` : `${v.toFixed(1)} mi`;
  };
  const fmtDur = ms => {
    const m = Math.round(ms / 60000);
    return m < 60 ? `${m} min` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
  };
  // Pick one event at a call - arrival at a stop, departure at the origin -
  // and take the actual, the estimate and the timetable all from that same
  // event. Comparing a departure against an arrival timetable reads as a
  // minute or two of delay that is not there.
  function callEvent(c, isOrigin) {
    for (const k of isOrigin ? ['Dep', 'Pass', 'Arr'] : ['Arr', 'Pass', 'Dep']) {
      const act = c['act' + k], est = c['est' + k], sch = c['sched' + k];
      if (act != null || est != null || sch != null) return { act, est, sch };
    }
    return { act: null, est: null, sch: null };
  }

  function diffChip(actualOrEst, sched) {
    if (!actualOrEst || !sched) return '';
    const d = Math.round((actualOrEst - sched) / 60000);
    if (d === 0) return '';
    return `<em class="${d > 0 ? 'late' : 'early'}">${d > 0 ? '+' : ''}${d}</em>`;
  }

  function select(id) {
    selectedId = id;
    clearTimeout(detailTimer);
    if (!id || !trains.has(id)) {
      selectionLayer.clearLayers();
      for (const { marker } of trains.values()) marker.setStyle({ weight: 1.5, color: '#fff' });
      trainPanel.hidden = true;
      detail = null; detailFor = null;
      return;
    }
    if (detailFor !== id) { detail = null; detailFor = id; }
    drawSelection();
    trainPanel.hidden = false;
    renderTrain();
    fetchDetail(id);
  }

  // Redraw the highlight and refresh the panel, without refetching the
  // detail - called whenever the websocket moves the selected train on.
  function updateSelection() {
    if (!selectedId || !trains.has(selectedId)) return;
    drawSelection();
    renderTrain();
  }

  function drawSelection() {
    selectionLayer.clearLayers();
    for (const { marker } of trains.values()) marker.setStyle({ weight: 1.5, color: '#fff' });
    const entry = trains.get(selectedId);
    if (!entry) return;
    const { data, marker } = entry;
    marker.setStyle({ weight: 3, color: '#1c2430' });
    if (data.trail && data.trail.length > 1) {
      L.polyline(data.trail, { renderer: selectionRenderer, color: '#1c2430', weight: 3, opacity: 0.35 }).addTo(selectionLayer);
    }
    if (data.to) {
      const line = data.path && data.path.length > 1
        ? data.path
        : [[data.from.lat, data.from.lon], [data.to.lat, data.to.lon]];
      L.polyline(line, { renderer: selectionRenderer, color: '#1f5fbf', weight: 2.5, dashArray: '6 6' }).addTo(selectionLayer);
    }
    marker.bringToFront();
  }

  async function fetchDetail(id) {
    try {
      const r = await fetch(`/api/train/${encodeURIComponent(id)}`);
      if (r.ok) {
        const d = await r.json();
        if (selectedId !== id) return;
        detail = d; detailFor = id;
        renderTrain();
      }
    } catch { /* keep whatever the panel already has */ }
    // Darwin revises constantly, so keep the calling pattern fresh.
    if (selectedId === id) detailTimer = setTimeout(() => fetchDetail(id), 15000);
  }

  function renderTrain() {
    const entry = trains.get(selectedId);
    if (!entry) return;
    const t = entry.data;
    const d = detail && detail.id === selectedId ? detail : null;
    const moving = !!t.to;
    const f = progressFor(entry);
    const dueIn = moving ? Math.max(0, Math.round((t.dep + t.run - now()) / 60000)) : null;

    const where = moving
      ? `Between ${esc(t.from.n)} and ${esc(t.to.n)}`
      : `${t.term ? 'Terminated at' : 'At'} ${esc(t.from.n)}${t.plat ? `, platform ${esc(t.plat)}` : ''}`;

    const catName = t.cat === 'other' ? 'Empty stock / other' : t.cat[0].toUpperCase() + t.cat.slice(1);

    let html = `
      <div class="d-head">
        <span class="d-hc">${esc(t.hc)}</span>
        <button class="d-close" title="Close" aria-label="Close">&times;</button>
      </div>
      <div class="d-toc">${esc(t.tocName || (t.toc ? `Operator ${t.toc}` : 'Unknown operator'))}</div>
      <div class="d-pills">
        <span class="pill" style="--c:${colourFor(t)}">${esc(statusText(t))}</span>
        <span class="pill ghost">${esc(catName)}</span>
        ${d && d.cancelled ? '<span class="pill" style="--c:var(--late3)">Cancelled</span>' : ''}
      </div>`;

    // Origin and destination, with the whole journey's timings.
    if (d && (d.origin || d.destination)) {
      const o = d.origin, dest = d.destination;
      html += `<div class="d-od">
        ${o ? `<span class="t">${fmtTime(o.act || o.sched)}</span><span class="p">${esc(o.name)}</span>` : ''}
        ${dest ? `<span class="t">${fmtTime(dest.est || dest.sched)}</span><span class="p">${esc(dest.name)}
          ${diffChip(dest.est, dest.sched)}</span>` : ''}
      </div>`;
    }

    html += `<h3>Right now</h3>
      <p class="d-note" id="t-where">${where}</p>`;
    if (moving) {
      html += `<p class="d-sub" id="t-next">Next: ${esc(t.to.n)}${dueIn > 0 ? `, about ${dueIn} min` : ', any moment'}</p>
        <div class="d-progress"><div id="t-bar" style="width:${(f * 100).toFixed(1)}%"></div></div>`;
    }
    html += `<p class="d-sub">Last report: ${t.ev ? esc(t.ev.toLowerCase()) + ', ' : ''}<span id="t-ago">${ago(t.last)}</span></p>`;

    // The journey as a whole.
    if (d && d.distanceM) {
      const pctRun = d.distanceM ? Math.round(100 * d.distanceDoneM / d.distanceM) : 0;
      html += `<h3>Journey</h3><div class="d-od">
        <span class="t">Route</span><span>${fmtDist(d.distanceM)} end to end${
          d.distanceDoneM ? ` · ${fmtDist(d.distanceDoneM)} run (${pctRun}%)` : ''}</span>
        ${d.avgKph ? `<span class="t">Average</span><span>${Math.round(d.avgKph / 1.609)} mph since starting</span>` : ''}
        ${d.elapsedMs ? `<span class="t">Running</span><span>${fmtDur(d.elapsedMs)}</span>` : ''}
        <span class="t">Calls</span><span>${d.stops} station${d.stops === 1 ? '' : 's'}${
          d.callsTotal > d.stops
            ? `, ${d.callsTotal - d.stops} passing point${d.callsTotal - d.stops === 1 ? '' : 's'}`
            : ''}</span>
      </div>`;
    }

    // Formation: how long the train is and how full, where published.
    if (d && (d.length || d.coaches || d.loading || d.order)) {
      html += `<h3>The train</h3><div class="d-od">
        ${d.length || d.coaches ? `<span class="t">Length</span><span>${d.length || d.coaches} coaches</span>` : ''}
        ${d.order ? `<span class="t">Stops</span><span>at the ${
          { first: 'front', second: 'middle', third: 'rear' }[d.order.place] || d.order.place
        } of the platform</span>` : ''}
      </div>`;
      if (d.loading && d.loading.coaches.length) {
        html += `<p class="d-sub">About ${d.loading.pct}% full</p><div class="bars">` +
          d.loading.coaches.map(c => {
            const cls = c.pct >= 80 ? 'full' : c.pct >= 50 ? 'busy' : '';
            return `<div class="bar"><span>${esc(c.num || '–')}</span>
              <span class="track"><span class="fill ${cls}" style="width:${Math.min(100, c.pct)}%"></span></span>
              <span>${c.pct}%</span></div>`;
          }).join('') + `</div>`;
      }
    }

    // Reason codes. Darwin sends numbers; the words live in a separate
    // reference feed, so show the code rather than invent the text.
    if (d && (d.lateReasonCode || d.cancelReasonCode)) {
      html += `<p class="d-sub">${d.cancelReasonCode ? `Cancellation reason code ${esc(d.cancelReasonCode)}. ` : ''}${
        d.lateReasonCode ? `Delay reason code ${esc(d.lateReasonCode)}.` : ''}</p>`;
    }

    // Calling pattern.
    if (d && d.calls && d.calls.length) {
      const hidden = d.calls.filter(c => c.passing).length;
      html += `<h3>Calling pattern ${hidden ? `<button class="d-toggle" id="t-pass">${
        showPassing ? 'Hide' : 'Show'} ${hidden} passing</button>` : ''}</h3><ul class="calls">`;
      for (const c of d.calls) {
        if (c.passing && !showPassing) continue;
        const { act, est, sch } = callEvent(c, c === d.calls[0]);
        const show = act ?? est ?? sch;
        const cls = [c.done ? 'done' : '', c.here ? 'here' : '', c.passing ? 'pass' : '',
          c.cancelled ? 'cancelled' : ''].filter(Boolean).join(' ');
        html += `<li class="${cls}">
          <span class="time">${fmtTime(show)}</span>
          <span class="nm">${esc(c.name)} ${diffChip(act ?? est, sch)}</span>
          <span class="pl">${c.plat ? `P${esc(c.plat)}` : ''}</span>
        </li>`;
      }
      html += `</ul>`;
    }

    html += `<div class="d-ids">
      ${feed === 'darwin' ? 'Service' : 'Train'} ID <code>${esc(t.id)}</code>
      ${d && d.uid ? `<br>Schedule UID <code>${esc(d.uid)}</code>` : ''}
      ${d && d.ssd ? `<br>Running on ${esc(d.ssd)}` : ''}
    </div>`;

    trainPanel.innerHTML = html;
    trainPanel.querySelector('.d-close').onclick = () => select(null);
    const toggle = $('t-pass');
    if (toggle) toggle.onclick = () => { showPassing = !showPassing; renderTrain(); };
  }

  // Cheap per-frame refresh of the few live numbers, so the whole panel (and
  // its scroll position) is not rebuilt five times a second.
  function tickPanel() {
    const entry = trains.get(selectedId);
    if (!entry || trainPanel.hidden) return;
    const t = entry.data;
    const bar = $('t-bar'), agoEl = $('t-ago'), next = $('t-next');
    if (bar) bar.style.width = `${(progressFor(entry) * 100).toFixed(1)}%`;
    if (agoEl) agoEl.textContent = ago(t.last);
    if (next && t.to) {
      const dueIn = Math.max(0, Math.round((t.dep + t.run - now()) / 60000));
      next.textContent = `Next: ${t.to.n}${dueIn > 0 ? `, about ${dueIn} min` : ', any moment'}`;
    }
  }

  $('cats').addEventListener('change', e => {
    if (e.target.checked) filters.cats.add(e.target.value); else filters.cats.delete(e.target.value);
    refreshAll();
  });
  $('toc').addEventListener('change', e => { filters.toc = e.target.value; refreshAll(); });
  $('search').addEventListener('input', e => {
    filters.search = e.target.value.trim().toUpperCase();
    refreshAll();
    // Jump to a single exact match.
    if (filters.search.length === 4) {
      const hits = [...trains.values()].filter(x => x.data.hc.toUpperCase() === filters.search);
      if (hits.length === 1) {
        map.setView(hits[0].marker.getLatLng(), Math.max(map.getZoom(), 10));
        select(hits[0].data.id);
      }
    }
  });
  map.on('click', () => select(null));

  // ---------- websocket ----------
  let lastSummary = null;
  let tocTimer = null;

  function connect() {
    const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
    ws.onmessage = ev => {
      const msg = JSON.parse(ev.data);
      if (msg.serverTime) clockOffset = msg.serverTime - Date.now();
      if (msg.type === 'hello') {
        const badge = $('mode');
        badge.className = 'badge ' + (msg.mode === 'live' ? 'live' : 'demo');
        badge.textContent = msg.mode === 'live' ? 'Live' : `Demo${msg.speed !== 1 ? ` · ${msg.speed}×` : ''}`;
        feed = msg.feed || 'trust';
        // Only the method line changes; the data credit is a licence
        // condition and stays put.
        const method = document.getElementById('method');
        if (method) {
          method.textContent = feed === 'darwin'
            ? 'Positions estimated from Darwin arrival and departure times.'
            : 'Positions are estimated between TRUST reports.';
        }
      }
      if (msg.type === 'snapshot') {
        for (const id of [...trains.keys()]) remove(id);
        msg.trains.forEach(upsert);
      }
      if (msg.type === 'update') {
        msg.removed.forEach(remove);
        msg.trains.forEach(upsert);
        if (selectedId && msg.trains.some(t => t.id === selectedId)) updateSelection();
      }
      if (msg.summary) lastSummary = msg.summary;
      updateCounts(lastSummary);
      clearTimeout(tocTimer);
      tocTimer = setTimeout(updateTocOptions, 500);
    };
    ws.onclose = () => {
      const badge = $('mode');
      badge.className = 'badge down';
      badge.textContent = 'Reconnecting…';
      setTimeout(connect, 3000);
    };
  }
  connect();
})();
