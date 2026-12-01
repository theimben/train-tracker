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

  function progress(t, at = now()) {
    if (!t.to || !t.dep || !t.run) return 0;
    // Hold just short of the next point until the train actually reports there.
    return Math.min(0.98, Math.max(0, (at - t.dep) / t.run));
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

  function position(t, at = now(), metrics = null) {
    if (!t.to) return [t.from.lat, t.from.lon];
    const f = progress(t, at);
    if (metrics && metrics.pts.length > 1) return alongPath(metrics, f);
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
      const marker = L.circleMarker(position(t, now(), metrics), {
        radius: radius(), weight: 1.5, color: '#fff', fillOpacity: 0.95, fillColor: colourFor(t),
      });
      marker.bindTooltip('', { className: 'hc-tip', direction: 'top', offset: [0, -6] });
      marker.on('click', () => select(marker._trainId));
      entry = { data: t, marker };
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
    for (const { data, marker, metrics } of trains.values()) {
      if (!trainLayer.hasLayer(marker)) continue;
      const p = position(data, at, metrics);
      if (bounds.contains(p) || bounds.contains(marker.getLatLng())) marker.setLatLng(p);
    }
    if (selectedId) renderDetails();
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

  function select(id) {
    selectedId = id;
    selectionLayer.clearLayers();
    for (const { marker } of trains.values()) marker.setStyle({ weight: 1.5, color: '#fff' });
    if (!id || !trains.has(id)) {
      $('details').hidden = true;
      return;
    }
    const { data, marker } = trains.get(id);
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
    $('details').hidden = false;
    renderDetails();
  }

  function renderDetails() {
    const entry = trains.get(selectedId);
    if (!entry) return;
    const t = entry.data;
    const moving = !!t.to;
    const f = progress(t);
    const dueIn = moving ? Math.max(0, Math.round((t.dep + t.run - now()) / 60000)) : null;
    const where = moving
      ? `Between ${esc(t.from.n)} and ${esc(t.to.n)}`
      : `${t.term ? 'Terminated at' : t.ev === 'ACTIVATED' ? 'Waiting at' : 'At'} ${esc(t.from.n)}${t.plat ? `, platform ${esc(t.plat)}` : ''}`;

    $('details').innerHTML = `
      <div class="d-head">
        <span class="d-hc">${esc(t.hc)}</span>
        <button class="d-close" title="Close" aria-label="Close">×</button>
      </div>
      <div class="d-toc">${esc(t.tocName || (t.toc ? `Operator ${t.toc}` : 'Unknown operator'))}</div>
      <span class="pill" style="--c:${colourFor(t)}">${esc(statusText(t))}</span>
      <dl class="d-rows">
        <dt>Now</dt><dd>${where}</dd>
        ${moving ? `<dt>${feed === 'darwin' ? 'Due at' : 'Next report'}</dt><dd>${esc(t.to.n)}${dueIn > 0 ? `, about ${dueIn} min` : ', any moment'}</dd>` : ''}
        ${t.origin ? `<dt>Started</dt><dd>${esc(t.origin)}${t.originDep ? ` at ${fmtTime(t.originDep)}` : ''}</dd>` : ''}
        <dt>Last report</dt><dd>${t.ev ? esc(t.ev.toLowerCase()) + ', ' : ''}${ago(t.last)}</dd>
        <dt>Type</dt><dd>${esc(t.cat === 'other' ? 'Empty stock / other' : t.cat[0].toUpperCase() + t.cat.slice(1))}</dd>
        <dt>${feed === 'darwin' ? 'Service ID' : 'Train ID'}</dt><dd><code>${esc(t.id)}</code></dd>
      </dl>
      ${moving ? `<div class="d-progress"><div style="width:${(f * 100).toFixed(1)}%"></div></div>` : ''}
    `;
    $('details').querySelector('.d-close').onclick = () => select(null);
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
        if (selectedId && msg.trains.some(t => t.id === selectedId)) select(selectedId);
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
