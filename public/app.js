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
  L.control.zoom({ position: 'bottomright' }).addTo(map);
  // Opens on London, where the Underground, DLR, Elizabeth line and
  // Overground are; zoom out for the rest of the country.
  map.fitBounds([[51.40, -0.42], [51.62, 0.12]]);

  // The background. OpenStreetMap's standard tiles are pictures with every
  // railway drawn into them, which cannot be taken out - so the background
  // is drawn instead by MapLibre from OpenFreeMap's vector data (free, no
  // key, OpenStreetMap underneath), where the railway layers can be switched
  // off and the only lines on the map are ours. The plain picture tiles stay
  // as a fallback for a browser that cannot draw vector maps.
  const OSM_ATTR = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';
  const rasterLayer = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19, className: 'base-tiles', attribution: OSM_ATTR,
  });
  const VECTOR_STYLE = {
    muted: 'https://tiles.openfreemap.org/styles/positron',
    full: 'https://tiles.openfreemap.org/styles/liberty',
  };
  const VECTOR_ATTR = '<a href="https://openfreemap.org">OpenFreeMap</a> &copy; '
    + '<a href="https://www.openmaptiles.org/">OpenMapTiles</a> ' + OSM_ATTR;

  const railLayer = L.tileLayer('https://{s}.tiles.openrailwaymap.org/standard/{z}/{x}/{y}.png', {
    maxZoom: 19, subdomains: 'abc', opacity: 0.75,
    attribution: 'Railway overlay &copy; <a href="https://www.openrailwaymap.org/">OpenRailwayMap</a> (CC-BY-SA)',
  });   // added only if switched on, below - so it never flashes up first

  // Route lines for the selected train get their own pane underneath the trains.
  map.createPane('selection').style.zIndex = 390;
  const selectionRenderer = L.canvas({ pane: 'selection' });
  const trainLayer = L.layerGroup().addTo(map);
  const selectionLayer = L.layerGroup().addTo(map);

  // ---------- state ----------
  const trains = new Map(); // id -> { data, marker }
  let clockOffset = 0;      // serverTime - clientTime
  let selectedId = null;
  let selectedLine = null;
  let lineTimer = null;
  let lineSig = null;
  // Leaflet fires a layer's click and then the map's. Without this the map
  // handler would close the panel the layer just opened.
  let layerClickAt = 0;
  let feed = 'trust';
  const $ = id => document.getElementById(id);

  // ---------- helpers ----------
  function getVar(name) { return getComputedStyle(document.documentElement).getPropertyValue(name).trim(); }
  // The map is dark, so a line colour that is nearly black (the Northern
  // line) or a deep navy (the Piccadilly) would disappear into it. Those are
  // lifted towards white; every other colour is left exactly as published.
  const liftCache = new Map();
  function lift(c) {
    if (!c || typeof c !== 'string' || !/^#[0-9a-f]{6}$/i.test(c)) return c;
    if (liftCache.has(c)) return liftCache.get(c);
    const ch = [1, 3, 5].map(i => parseInt(c.slice(i, i + 2), 16) / 255);
    const lin = ch.map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    const lum = 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
    let out = c;
    if (lum < 0.06) {
      const amt = lum < 0.01 ? 0.9 : 0.4;
      out = '#' + ch.map(v => Math.round((v + (1 - v) * amt) * 255).toString(16).padStart(2, '0')).join('');
    }
    liftCache.set(c, out);
    return out;
  }
  // Trains sit on a thin ring of the map's own colour, which keeps
  // neighbouring dots apart without a bright outline on each.
  const RING = '#07121a';
  const now = () => Date.now() + clockOffset;
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // How full a train is, where the operator publishes it. One blue, light
  // to dark; grey where there is no figure.
  // One blue, dim to bright: on the dark map the busiest trains are the
  // ones that stand out.
  const BUSY = [
    { max: 29, name: 'Plenty of seats', c: '#2f6fb8' },
    { max: 59, name: 'Some seats free', c: '#4f98e6' },
    { max: 84, name: 'Busy', c: '#8cc0f5' },
    { max: Infinity, name: 'Very busy', c: '#dcecff' },
  ];
  const NO_LOAD = '#4a5b69';
  // How busy a train is, for lists: a live count if there is one, otherwise
  // the usual figure for this train or this stretch.
  function busyOf(t) {
    if (Number.isFinite(t.load)) return { pct: t.load, live: true };
    const ty = t.loadTyp;
    if (ty && Number.isFinite(ty.pct)) return { pct: ty.pct, live: false, people: ty.src === 'numbat' ? ty.people : null };
    return null;
  }
  function busyCell(t) {
    const b = busyOf(t);
    if (!b) return '<span class="bzc none" title="No passenger figures for this train">–</span>';
    const lv = busyLevel(b.pct);
    const what = b.people != null ? `~${b.people.toLocaleString()}` : `${b.pct}%`;
    const title = `${lv.name}: ${b.live ? 'live count from the train' : 'usual for this time'}, `
      + (b.people != null ? `about ${b.people.toLocaleString()} people aboard` : `${b.pct}% of seats taken`);
    return `<span class="bzc" title="${esc(title)}"><i class="${b.live ? 'live' : 'typ'}" style="--c:${lv.c}"></i>${what}</span>`;
  }
  const busyLevel = pct => (Number.isFinite(pct) ? BUSY.find(b => pct <= b.max) : null);
  let colourBy = 'punctuality';
  try { if (localStorage.getItem('traintracker.colourby') === 'busy') colourBy = 'busy'; } catch { /* fine */ }

  // Live figure if there is one, else the operator's typical one.
  const loadOf = t => (Number.isFinite(t.load) ? t.load : t.loadTyp ? t.loadTyp.pct : null);
  // Typical figures get a grey ring instead of white, so live stands out.
  const ringFor = t => (colourBy === 'busy' && !Number.isFinite(t.load) && t.loadTyp ? '#9fb0bf' : RING);

  function colourFor(t) {
    if (colourBy === 'busy') {
      const b = busyLevel(loadOf(t));
      return b ? b.c : NO_LOAD;
    }
    // The Underground has no delay figures, so those trains carry their
    // line's own colour rather than a punctuality one.
    if (t.colour) return t.colour;
    if (t.status === 'OFF ROUTE') return COLORS.offroute;
    if (t.var <= 0) return COLORS.ontime;
    if (t.var <= 5) return COLORS.late1;
    if (t.var <= 15) return COLORS.late2;
    return COLORS.late3;
  }

  function punctualityColour(t) {
    const keep = colourBy;
    colourBy = 'punctuality';
    const c = colourFor(t);
    colourBy = keep;
    return c;
  }

  function statusText(t) {
    if (t.nodelay) return 'No delay data';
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

  // Every train on a ticked line is shown; there are no other filters.
  function visible() { return true; }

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
    if (t.colour) t.colour = lift(t.colour);
    let entry = trains.get(t.id);
    const metrics = t.path && t.path.length > 1 ? measure(t.path) : null;
    if (!entry) {
      entry = { data: t, metrics, legId: t.legId, maxF: 0, marker: null };
      const marker = L.circleMarker(position(entry), {
        radius: radius(), weight: 1.5, color: RING, fillOpacity: 0.95, fillColor: colourFor(t),
      });
      marker.bindTooltip('', { className: 'hc-tip', direction: 'top', offset: [0, -6] });
      marker.on('click', () => { layerClickAt = performance.now(); select(marker._trainId); });
      entry.marker = marker;
      trains.set(t.id, entry);
    }
    entry.data = t;
    entry.metrics = metrics;
    entry.marker._trainId = t.id;
    entry.marker.setStyle({ fillColor: colourFor(t), color: ringFor(t) });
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
    const show = visible(entry.data) && onShownLines(entry);
    const shown = trainLayer.hasLayer(entry.marker);
    if (show && !shown) trainLayer.addLayer(entry.marker);
    if (!show && shown) trainLayer.removeLayer(entry.marker);
  }

  function refreshAll() {
    for (const e of trains.values()) applyVisibility(e);
    updateCounts();
  }

  // Following: the map keeps the selected train in the middle until the
  // person drags the map or picks something else.
  let followId = null;
  function follow(id) {
    followId = id;
    const b = $('t-follow');
    if (b) { b.textContent = id ? 'Following' : 'Follow'; b.classList.toggle('on', !!id); }
  }
  map.on('dragstart', () => { if (followId) follow(null); });

  // Drawing. Positions are worked out every screen frame (up to ~30 a
  // second) rather than five times a second, and a marker glides to where
  // it should be instead of jumping: when a report corrects a train's
  // position it eases there over about a second. A big jump (back to a tab
  // left in the background, or a new snapshot) is taken straight away.
  const GLIDE_S = 0.35;           // time constant of the ease
  const SNAP_PX = 160;            // further than this, just jump
  let lastFrame = 0;
  function frame(ts) {
    requestAnimationFrame(frame);
    if (ts - lastFrame < 30) return;          // about 30 frames a second is plenty
    const dt = Math.min(1, (ts - (lastFrame || ts)) / 1000);
    lastFrame = ts;
    const at = now();
    const k = 1 - Math.exp(-dt / GLIDE_S);
    const bounds = map.getBounds().pad(0.2);
    for (const entry of trains.values()) {
      const marker = entry.marker;
      if (!trainLayer.hasLayer(marker)) { entry.shown = null; continue; }
      const p = position(entry, at);
      const cur = entry.shown;
      if (!bounds.contains(p) && !(cur && bounds.contains(cur))) { entry.shown = p; continue; }
      let next = p;
      if (cur) {
        const a = map.latLngToContainerPoint(cur), b = map.latLngToContainerPoint(p);
        const d = a.distanceTo(b);
        if (d < 0.15) continue;                        // nothing visible to do
        if (d < SNAP_PX) next = [cur[0] + (p[0] - cur[0]) * k, cur[1] + (p[1] - cur[1]) * k];
        // Close enough to be moving normally: stay on the line exactly.
        if (d < 1.5) next = p;
      }
      entry.shown = next;
      marker.setLatLng(next);
    }
    if (followId && followId === selectedId) {
      const e = trains.get(followId);
      if (e && e.shown) {
        const c = map.latLngToContainerPoint(e.shown), m = map.getSize().divideBy(2);
        if (Math.abs(c.x - m.x) > 0.5 || Math.abs(c.y - m.y) > 0.5) map.panTo(e.shown, { animate: false });
      }
    }
  }
  requestAnimationFrame(frame);
  // The panel's text only needs a few updates a second.
  setInterval(() => { if (selectedId) tickPanel(); }, FRAME_MS);
  // Zooming moves every marker on screen at once: put them straight where
  // they belong rather than gliding.
  map.on('zoomstart', () => { for (const e of trains.values()) e.shown = null; });

  map.on('zoomend', () => {
    const r = radius();
    for (const { marker } of trains.values()) marker.setRadius(r);
  });

  // ---------- panel ----------
  // The server's summary arrives with each update, but the count is redrawn
  // far more often (every tick of a line box), so keep the last one rather
  // than dropping the extra text in between and making the header jump.
  function updateCounts() {
    const summary = lastSummary;
    let shown = 0;
    for (const e of trains.values()) if (trainLayer.hasLayer(e.marker)) shown++;
    const total = trains.size;
    const el = $('summary');
    if (mode === 'bus') { el.textContent = busCount.toLocaleString(); el.title = ''; return; }
    el.innerHTML = `${shown.toLocaleString()}<small> of ${total.toLocaleString()}</small>`;
    el.title = summary && summary.running > summary.onMap
      ? `${(summary.running - summary.onMap).toLocaleString()} more are running but can't be placed `
        + 'on the map yet (no position reported so far)' : '';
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
  // CIF service categories, as Darwin passes them through. Only the ones
  // worth naming; anything else is shown as its raw code.
  const SERVICE = {
    OO: 'Ordinary passenger', XX: 'Express passenger', XZ: 'Sleeper',
    XD: 'Sleeper (Europe)', XI: 'International', XC: 'Channel Tunnel',
    OL: 'Metro service', OU: 'Unadvertised passenger', XU: 'Unadvertised express',
    OS: 'Staff train', BR: 'Replacement bus', BS: 'Timetabled bus', SS: 'Ship',
    EE: 'Empty coaching stock', EL: 'Empty stock, metro', ES: 'Empty stock and staff',
    JJ: 'Postal', PM: 'Parcels', PP: 'Parcels', PV: 'Empty parcels stock',
    DD: 'Departmental', DH: 'Civil engineer', DT: 'Test train', DQ: 'Stores',
    ZB: 'Locomotive and brake van', ZZ: 'Light locomotive',
  };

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
    if (id) closeStation();
    if (id !== followId) follow(null);
    selectedId = id;
    clearTimeout(detailTimer);
    if (id && selectedLine) {
      selectedLine = null;
      clearTimeout(lineTimer);
      for (const b of $('lines').querySelectorAll('.lname.on')) b.classList.remove('on');
      for (const lid of lineObjs.keys()) styleLine(lid, null);
      refreshAll();
    }
    if (!id || !trains.has(id)) {
      selectionLayer.clearLayers();
      for (const e of trains.values()) e.marker.setStyle({ weight: 1.5, color: ringFor(e.data) });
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
    for (const e of trains.values()) e.marker.setStyle({ weight: 1.5, color: ringFor(e.data) });
    const entry = trains.get(selectedId);
    if (!entry) return;
    const { data, marker } = entry;
    marker.setStyle({ weight: 3, color: '#ffffff' });
    if (data.trail && data.trail.length > 1) {
      L.polyline(data.trail, { renderer: selectionRenderer, color: '#ffffff', weight: 3, opacity: 0.25 }).addTo(selectionLayer);
    }
    if (data.to) {
      const line = data.path && data.path.length > 1
        ? data.path
        : [[data.from.lat, data.from.lon], [data.to.lat, data.to.lon]];
      L.polyline(line, { renderer: selectionRenderer, color: '#ffb81c', weight: 2.5, dashArray: '6 6' }).addTo(selectionLayer);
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

  // The whole route as a strip, stations spaced by how far apart they
  // actually are, with the train's own dot sitting between them.
  function routeStrip(d, entry) {
    const calls = d.calls.filter(c => !c.passing || c.here);
    if (calls.length < 2 || !d.distanceM) return '';
    const total = d.distanceM;
    const H = Math.max(200, Math.min(760, calls.length * 26));
    const y = c => (c.atM / total) * H;

    // Where the train is: the last place it reported, plus however far it has
    // got along the leg from there.
    const hereIdx = calls.findIndex(c => c.here);
    let posM = hereIdx >= 0 ? calls[hereIdx].atM : 0;
    if (hereIdx >= 0 && hereIdx + 1 < calls.length && entry.data.to) {
      posM += progressFor(entry) * (calls[hereIdx + 1].atM - calls[hereIdx].atM);
    }
    const posY = (Math.min(posM, total) / total) * H;

    // Always label the ends, where it is and where it is going next; fill in
    // the rest only where there is room.
    const forced = new Set([0, calls.length - 1, hereIdx, hereIdx + 1].filter(i => i >= 0));
    let lastY = -99;
    const rows = calls.map((c, i) => {
      const cy = y(c);
      const show = forced.has(i) || cy - lastY >= 15;
      if (!show) return `<i class="tick" style="top:${cy.toFixed(1)}px"></i>`;
      lastY = cy;
      const { act, est, sch } = callEvent(c, i === 0);
      const cls = ['stop', c.done ? 'done' : '', c.here ? 'here' : '', c.cancelled ? 'off' : ''].join(' ');
      return `<i class="tick big" style="top:${cy.toFixed(1)}px"></i>
        <span class="${cls}" style="top:${cy.toFixed(1)}px"${
          Number.isFinite(c.lat) ? ` data-lat="${c.lat}" data-lon="${c.lon}"` : ''}>
          <b>${fmtTime(act ?? est ?? sch)}</b> ${esc(c.name)} ${diffChip(act ?? est, sch)}
        </span>`;
    }).join('');

    return `<h3>Route</h3>
      <div class="strip" style="height:${H + 16}px">
        <span class="rail"></span>
        <span class="rail run" id="t-run" style="height:${posY.toFixed(1)}px"></span>
        ${rows}
        <span class="here-dot" id="t-dot" style="top:${posY.toFixed(1)}px"></span>
      </div>`;
  }

  function renderTrain() {
    const entry = trains.get(selectedId);
    if (!entry) return;
    const t = entry.data;
    const d = detail && detail.id === selectedId ? detail : null;
    const moving = !!t.to;
    const f = progressFor(entry);
    const dueIn = moving ? Math.max(0, Math.round((t.dep + t.run - now()) / 60000)) : null;

    // Station names here can be clicked to go to them on the map.
    const stn = p => Number.isFinite(p.lat)
      ? `<span data-lat="${p.lat}" data-lon="${p.lon}">${esc(p.n)}</span>` : esc(p.n);
    const where = moving
      ? `Between ${stn(t.from)} and ${stn(t.to)}`
      : `${t.term ? 'Terminated at' : 'At'} ${stn(t.from)}${t.plat ? `, platform ${esc(t.plat)}` : ''}`;

    const catName = t.cat === 'other' ? 'Empty stock / other' : t.cat[0].toUpperCase() + t.cat.slice(1);

    let html = `
      <div class="d-head">
        <span class="d-hc">${esc(t.hc)}</span>
        <button class="d-toggle follow${followId === selectedId ? ' on' : ''}" id="t-follow"
          title="Keep the map centred on this train">${followId === selectedId ? 'Following' : 'Follow'}</button>
        <button class="d-close" title="Close" aria-label="Close">&times;</button>
      </div>
      <div class="d-toc">${esc(t.tocName || (t.toc ? `Operator ${t.toc}` : 'Unknown operator'))}</div>
      <div class="d-pills">
        <span class="pill" style="--c:${punctualityColour(t)}">${esc(statusText(t))}</span>
        <span class="pill ghost">${esc(catName)}</span>
        ${busyLevel(t.load) ? `<span class="pill busy" style="--c:${busyLevel(t.load).c}">${esc(busyLevel(t.load).name)} · ${t.load}% full</span>`
          : t.loadTyp && t.loadTyp.src === 'numbat' && busyLevel(t.loadTyp.pct) ? `<span class="pill busy" style="--c:${busyLevel(t.loadTyp.pct).c}"
            title="TfL's typical figure for a train between ${esc(t.loadTyp.from)} and ${esc(t.loadTyp.to)} at this hour on ${esc(t.loadTyp.day)}. Not a live figure.">Usually ${esc(busyLevel(t.loadTyp.pct).name.toLowerCase())} · ~${t.loadTyp.people.toLocaleString()} aboard</span>`
          : t.loadTyp && busyLevel(t.loadTyp.pct) ? `<span class="pill busy" style="--c:${busyLevel(t.loadTyp.pct).c}"
            title="The operator's average for this train leaving its last stop on this weekday${t.loadTyp.n ? `, from ${t.loadTyp.n} count${t.loadTyp.n === 1 ? '' : 's'}` : ''}. Not a live figure.">Usually ${esc(busyLevel(t.loadTyp.pct).name.toLowerCase())} · ${t.loadTyp.pct}% of seats</span>` : ''}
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

    if (d) html += routeStrip(d, entry);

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

    // Formation: which units, how long, where it stops on the platform.
    const cs = d && d.consist;
    if (d && (d.length || d.coaches || d.loading || d.order || d.trainCat || cs)) {
      // Units of the same class grouped: "2 × Class 387 Electrostar".
      const groups = [];
      if (cs) for (const u of cs.units) {
        const g = groups.find(x => x.name === u.name);
        if (g) g.units.push(u); else groups.push({ name: u.name, units: [u] });
      }
      html += `<h3>The train</h3>`;
      if (cs) {
        html += `<div class="units">${groups.map(g => `<div class="unit"><b>${g.units.length > 1 ? `${g.units.length} × ` : ''}${esc(g.name)}</b>
          <small>${g.units.map(u => esc(u.unit)).join(', ')} · ${g.units[0].vehicles} coaches each${g.units[0].built ? ` · in service since ${esc(g.units[0].built)}` : ''}${g.units[0].maxMph ? ` · up to ${g.units[0].maxMph} mph` : ''}</small></div>`).join('')}</div>`;
      }
      html += `<div class="d-od">
        ${cs ? `<span class="t">Length</span><span>${cs.coaches} coaches</span><span class="t">Seats</span><span>${cs.seats.toLocaleString()}</span>`
          : d.length || d.coaches ? `<span class="t">Length</span><span>${d.length || d.coaches} coaches</span>` : ''}
        ${d.trainCat ? `<span class="t">Service</span><span>${esc(SERVICE[d.trainCat] || d.trainCat)}</span>` : ''}
        ${d.order ? `<span class="t">Stops</span><span>at the ${
          { first: 'front', second: 'middle', third: 'rear' }[d.order.place] || d.order.place
        } of the platform</span>` : ''}
      </div>`;
    }

    // How busy: live figures where the operator sends them through Darwin,
    // otherwise the operator's typical figure for each stop.
    if (t.cat === 'passenger' && t.loadTyp && t.loadTyp.src === 'numbat') {
      // TfL's NUMBAT counts: typical people on a train on this stretch.
      const n = t.loadTyp;
      const lv = busyLevel(n.pct);
      const seatsNote = n.seats
        ? (n.people > n.seats ? ` That's more than the ${n.seats.toLocaleString()} or so seats, so people are usually standing.`
          : ` There are roughly ${n.seats.toLocaleString()} seats.`) : '';
      html += `<h3>How busy</h3><p class="d-sub">Usually <b>${esc(lv ? lv.name.toLowerCase() : 'unknown')}</b> here:
        about <b>${n.people.toLocaleString()}</b> people on a train between ${esc(n.from)} and ${esc(n.to)} at this time on ${esc(n.day)}.${seatsNote}</p>`;
      const v = d && Array.isArray(d.loadDay) ? d.loadDay : null;
      if (v && n.seats) {
        const hours = Array.from({ length: 24 }, (_, i) => (i + 5) % 24);
        const max = Math.max(1, ...hours.map(h => v[h] || 0));
        html += `<div class="hourbars" role="img" aria-label="People on a train on this stretch through the day">` + hours.map(h => {
          const p = v[h];
          const c = Number.isFinite(p) ? (busyLevel(Math.round((p / n.seats) * 100)) || {}).c : null;
          return `<span class="hb${h === n.hour ? ' now' : ''}" title="${String(h).padStart(2, '0')}:00 · ${Number.isFinite(p) ? `about ${p.toLocaleString()} people` : 'no trains'}"
            style="height:${Number.isFinite(p) ? Math.max(4, Math.round((p / max) * 100)) : 0}%;background:${c || 'transparent'}"></span>`;
        }).join('') + `</div><div class="hourbars-axis">` + [5, 12, 18, 0].map(h => `<span style="left:${(((h - 5 + 24) % 24) / 24) * 100}%">${String(h).padStart(2, '0')}:00</span>`).join('') + '</div>';
      }
      html += `<p class="d-note">TfL's NUMBAT counts for a typical ${esc(n.day.replace(/^an? /, ''))} in autumn 2025. Not live.</p>`;
    } else if (t.cat === 'passenger' && t.src !== 'tube') {
      const live = d && d.loading;
      const typ = d && d.calls ? d.calls.filter(c => c.loadTyp && !c.passing) : [];
      const bar = (label, pct, cls = '', note = '') => {
        const lv = busyLevel(pct);
        return `<div class="bar ${cls}"><span title="${esc(label)}">${esc(label)}</span>
          <span class="track"><span class="fill" style="width:${Math.min(100, pct)}%;background:${lv ? lv.c : '#9aa4b2'}"></span></span>
          <span>${pct}%${note}</span></div>`;
      };
      html += '<h3>How busy</h3>';
      const seats = cs ? cs.seats : null;
      const aboard = pct => (seats ? ` That's roughly ${Math.round((seats * pct) / 100).toLocaleString()} people, with ${seats.toLocaleString()} seats.` : '');
      if (live && live.coaches && live.coaches.length) {
        html += `<p class="d-sub"><b>${esc(busyLevel(live.pct).name)}</b> · about ${live.pct}% full right now.${aboard(live.pct)} Coach by coach:</p><div class="bars">`
          + live.coaches.map(c => bar(`Coach ${c.num || '–'}`, c.pct)).join('') + '</div>';
      } else if (live && Number.isFinite(live.pct)) {
        html += `<p class="d-sub"><b>${esc(busyLevel(live.pct).name)}</b> · about ${live.pct}% full right now.${aboard(live.pct)}</p>
          <div class="bars">${bar('Whole train', live.pct)}</div>`;
      } else if (t.loadTyp && !typ.length) {
        html += `<p class="d-sub">Usually <b>${esc(busyLevel(t.loadTyp.pct).name.toLowerCase())}</b> here: about ${t.loadTyp.pct}% of seats taken (operator averages, not live).</p>`;
      }
      if (typ.length) {
        const day = new Date().toLocaleDateString('en-GB', { weekday: 'long', timeZone: 'Europe/London' });
        html += `<p class="d-sub">${live ? 'Usually' : 'No live figure, but usually'}, leaving each stop on a ${esc(day)} (% of seats taken, from the operator's counts):</p>
          <div class="bars typ">` + typ.map(c => bar(c.name, c.loadTyp.pct, c.here ? 'here' : c.done ? 'done' : '',
          c.loadTyp.n ? '' : '')).join('') + '</div>';
      }
      if (!live && !typ.length && !t.loadTyp) {
        html += `<p class="d-sub">No passenger figures are published for this train. Live figures come
          through Darwin from a few operators (mainly Southern, Thameslink, Great Northern, Southeastern
          and the Elizabeth line); typical figures from operators' own files (South Western Railway so far)
          and, for TfL lines, from TfL's own counts.</p>`;
      }
    }

    // Reason codes. Darwin sends numbers; the words live in a separate
    // reference feed, so show the code rather than invent the text.
    if (d && (d.lateReasonCode || d.cancelReasonCode)) {
      html += `<p class="d-reason">${d.cancelReasonCode ? `<b>${esc(reasonText(d.cancelReasonCode, true))}</b>` : ''}${
        d.lateReasonCode ? `<b>${esc(reasonText(d.lateReasonCode, false))}</b>` : ''}</p>`;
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
        html += `<li class="${cls}"${Number.isFinite(c.lat) ? ` data-lat="${c.lat}" data-lon="${c.lon}"` : ''}>
          <span class="time">${fmtTime(show)}</span>
          <span class="nm">${esc(c.name)} ${diffChip(act ?? est, sch)}</span>
          <span class="pl">${c.plat ? `P${esc(c.plat)}` : ''}</span>
        </li>`;
      }
      html += `</ul>`;
    }

    html += `<div class="d-ids">
      ${t.src === 'darwin' ? 'Service' : 'Train'} ID <code>${esc(t.id)}</code>
      ${d && d.uid ? `<br>Schedule UID <code>${esc(d.uid)}</code>` : ''}
      ${d && d.ssd ? `<br>Running on ${esc(d.ssd)}` : ''}
    </div>`;

    trainPanel.innerHTML = html;
    trainPanel.querySelector('.d-close').onclick = () => select(null);
    $('t-follow').onclick = () => {
      if (followId === selectedId) { follow(null); return; }
      map.setView(position(entry, now()), Math.max(map.getZoom(), 15));
      follow(selectedId);
    };
    // A station in the route or calling pattern: take the map there.
    for (const el of trainPanel.querySelectorAll('[data-lat]')) {
      el.classList.add('goto');
      el.title = 'Show on the map';
      el.onclick = () => {
        follow(null);
        map.flyTo([+el.dataset.lat, +el.dataset.lon], Math.max(map.getZoom(), 14), { duration: 0.8 });
      };
    }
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
    const dot = $('t-dot'), run = $('t-run');
    if (dot && run && detail && detail.id === selectedId && detail.distanceM) {
      const calls = detail.calls.filter(c => !c.passing || c.here);
      const i = calls.findIndex(c => c.here);
      if (i >= 0) {
        const H = Math.max(200, Math.min(760, calls.length * 26));
        let posM = calls[i].atM;
        if (i + 1 < calls.length && t.to) posM += progressFor(entry) * (calls[i + 1].atM - calls[i].atM);
        const posY = (Math.min(posM, detail.distanceM) / detail.distanceM) * H;
        dot.style.top = `${posY.toFixed(1)}px`;
        run.style.height = `${posY.toFixed(1)}px`;
      }
    }
    if (agoEl) agoEl.textContent = ago(t.last);
    if (next && t.to) {
      const dueIn = Math.max(0, Math.round((t.dep + t.run - now()) / 60000));
      next.textContent = `Next: ${t.to.n}${dueIn > 0 ? `, about ${dueIn} min` : ', any moment'}`;
    }
  }

  // ---------- named lines ----------
  // These share the map's own canvas rather than getting a pane of their own.
  // Leaflet hit-tests each canvas separately and the topmost one takes every
  // pointer event, so a lines canvas underneath the trains would never see a
  // mouse at all. In one canvas Leaflet walks the layers from the top down,
  // which also gives the behaviour we want where the two overlap: the train
  // wins, and the line is only picked up in the gaps between trains.
  const lineLayer = L.layerGroup().addTo(map);
  const lineObjs = new Map();   // id -> { def, poly }
  // v2: the default changed to "London's TfL network only", so earlier saved
  // choices are set aside once and everyone starts from the new default.
  const LINES_KEY = 'traintracker.lines.v2';
  const DEFAULT_GROUPS = new Set(['London Underground', 'Elizabeth line & DLR', 'London Overground', 'London Trams']);
  const KNOWN_KEY = 'traintracker.knownlines';

  let shownLines = new Set();
  let busKick = null;   // set by the bus section: refetch which buses to show
  let busCount = 0;     // buses drawn, for the header in bus mode

  // ---- modes: Tube, National Rail, Buses ----
  // Each mode is one network from the line list, with its own ticked lines:
  // switching mode swaps which lines (and so which trains or buses) are on.
  const MODES = {
    tube: { net: 'Transport for London', title: 'Lines', find: 'Find a line or station, e.g. Victoria',
      note: 'Showing only trains on the ticked lines.' },
    rail: { net: 'National Rail', title: 'Lines', find: 'Find a line or station, e.g. Staines',
      note: 'Showing only trains on the ticked lines.' },
    bus: { net: 'Buses', title: 'Routes', find: 'Find a route, e.g. 73',
      note: 'Showing only buses on the ticked routes.' },
  };
  const MODE_KEY = 'traintracker.mode', MODE_LINES_KEY = 'traintracker.modelines';
  let mode = 'tube';
  try { const m = localStorage.getItem(MODE_KEY); if (MODES[m]) mode = m; } catch { /* fine */ }
  let modeLines = null;   // mode -> [line ids ticked in it]
  try { modeLines = JSON.parse(localStorage.getItem(MODE_LINES_KEY) || 'null'); } catch { /* fine */ }
  const modeNet = () => MODES[mode].net;
  let linesSaved = false;
  try {
    const saved = localStorage.getItem(LINES_KEY);
    if (saved !== null) { shownLines = new Set(JSON.parse(saved)); linesSaved = true; }
  } catch { /* fine */ }
  const rememberLines = () => {
    try { localStorage.setItem(LINES_KEY, JSON.stringify([...shownLines])); } catch { /* fine */ }
    if (!modeLines) return;
    modeLines[mode] = [...shownLines];
    try { localStorage.setItem(MODE_LINES_KEY, JSON.stringify(modeLines)); } catch { /* fine */ }
  };

  // Pushed behind every train, both for drawing and for hit testing.
  function showLine(o) {
    if (o.lazy && !o.loaded) { loadLazyLine(o); return; }
    for (const p of o.polys) { lineLayer.addLayer(p); p.bringToBack(); }
    for (const h of o.hits) { lineLayer.addLayer(h); h.bringToBack(); }
    for (const x of o.extra || []) lineLayer.addLayer(x);
  }

  // A bus route's shape and stops, fetched the first time it is shown.
  async function loadLazyLine(o) {
    if (o.loading) return o.loading;
    o.loading = (async () => {
      const d = o.def;
      let r = null;
      try { r = await fetch(`/api/busroute?id=${encodeURIComponent(d.bus)}`).then(x => (x.ok ? x.json() : null)); } catch { /* below */ }
      o.loading = null;
      if (!r || !r.paths) return;
      d.between = r.ends && r.ends.length ? r.ends.slice(0, 2).join(' – ') : '';
      d.route = r;
      for (const pts of r.paths) {
        if (!pts || pts.length < 2) continue;
        const poly = L.polyline(pts, { color: d.colour, weight: 3, opacity: 0.8, interactive: false });
        const hit = L.polyline(pts, { color: d.colour, weight: 14, opacity: 0, interactive: true });
        hit.bindTooltip(`${esc(d.name)}${d.between ? `<br><span class="tip-sub">${esc(d.between)}</span>` : ''}`,
          { sticky: true, className: 'line-tip', direction: 'top', offset: [0, -4] });
        hit.on('mouseover', () => { if (selectedLine !== d.id) styleLine(d.id, false); });
        hit.on('mouseout', () => { if (selectedLine !== d.id) styleLine(d.id, selectedLine ? 'dim' : null); });
        hit.on('click', () => { layerClickAt = performance.now(); selectLine(d.id); });
        o.polys.push(poly); o.hits.push(hit);
      }
      // Its stops, as small rings.
      for (const [name, la, lo] of r.stops || []) {
        const m = L.circleMarker([la, lo], { radius: 2.5, weight: 1.5, color: d.colour, fillColor: STATION_FILL, fillOpacity: 1, interactive: true });
        m.bindTooltip(esc(name), { direction: 'top', className: 'line-tip' });
        o.extra.push(m);
      }
      o.loaded = true;
      if (shownLines.has(d.id) || selectedLine === d.id) showLine(o);
      if (selectedLine) styleLine(d.id, selectedLine === d.id ? true : 'dim');
    })();
    return o.loading;
  }

  // weight/opacity for a line: selected, hovered (false) or plain (null).
  function styleLine(id, selected) {
    const o = lineObjs.get(id);
    if (!o) return;
    const style = selected === true ? { weight: 6, opacity: 1 }
      : selected === false ? { weight: 6, opacity: 1 }
        : selected === 'dim' ? { weight: 3, opacity: 0.2 }
          : { weight: 3, opacity: 0.8 };
    for (const p of o.polys) p.setStyle(style);
  }

  function setLine(id, on) {
    const o = lineObjs.get(id);
    if (!o) return;
    shownIndex = null;
    if (on) { showLine(o); shownLines.add(id); }
    if (o.def.lazy && busKick) busKick();
    if (!on) {
      for (const p of o.polys) lineLayer.removeLayer(p);
      for (const h of o.hits) lineLayer.removeLayer(h);
      for (const x of o.extra || []) lineLayer.removeLayer(x);
      shownLines.delete(id);
      if (selectedLine === id) selectLine(null);
    }
    if (!stationsDirty) { stationsDirty = true; queueMicrotask(refreshStations); }
  }

  // ---- stations on the shown lines, drawn like the tube map ----
  // A station on one line is a short tick off the side of the line, in the
  // line's colour. A station shared by more than one shown line is an
  // interchange: a white ring with a dark edge, and where the lines' stops
  // sit apart they are joined by a short link, as TfL draws them. Drawn
  // above the lines and below the trains, from zoom 11, and rebuilt at each
  // zoom because the tick lengths are in screen pixels.
  const STATION_ZOOM = 11;
  const stationLayer = L.layerGroup().addTo(map);
  let stationsDirty = true;
  const INK = '#d7e1e8';          // station rings: light on the dark map
  const STATION_FILL = '#07121a';

  // Where each of a line's stations meets the line, and which way the line
  // runs there. Worked out once per line.
  function stationSnaps(o) {
    if (o.snaps) return o.snaps;
    const parts = o.def.paths && o.def.paths.length ? o.def.paths : [o.def.path];
    o.snaps = [];
    for (const [name, lat, lon] of o.def.stations || []) {
      const kx = Math.cos(lat * Math.PI / 180);
      let best = Infinity, at = null, dir = null;
      for (const pts of parts) {
        if (!pts) continue;
        for (let i = 1; i < pts.length; i++) {
          const [y1, x1] = pts[i - 1], [y2, x2] = pts[i];
          const ax = (x1 - lon) * kx, ay = y1 - lat, dx = (x2 - x1) * kx, dy = y2 - y1;
          const len = dx * dx + dy * dy;
          const t = len ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len)) : 0;
          const d = Math.hypot(ax + t * dx, ay + t * dy);
          if (d < best) { best = d; at = [y1 + t * (y2 - y1), x1 + t * (x2 - x1)]; dir = [pts[i - 1], pts[i]]; }
        }
      }
      // More than about 400 m off the drawn line: not really on it.
      if (at && best * 111000 < 400) o.snaps.push({ name, lat, lon, at, dir, colour: o.def.colour });
    }
    return o.snaps;
  }

  function refreshStations() {
    stationsDirty = false;
    stationLayer.clearLayers();
    const z = map.getZoom();
    if (z < STATION_ZOOM) return;
    const tickPx = z >= 15 ? 9 : z >= 13 ? 7 : 5;
    const ringR = z >= 15 ? 6 : z >= 13 ? 5 : 4;

    // Every station stop on every shown line, then grouped: stops within
    // 200 m of each other are one station.
    const stops = [];
    for (const id of shownLines) {
      const o = lineObjs.get(id);
      if (o) for (const sn of stationSnaps(o)) stops.push(sn);
    }
    const CELL = 0.002, grid = new Map(), groupOf = new Array(stops.length).fill(-1);
    const groups = [];
    stops.forEach((sn, i) => {
      const ca = Math.floor(sn.lat / CELL), cb = Math.floor(sn.lon / CELL);
      let g = -1;
      for (let da = -1; da <= 1 && g < 0; da++) {
        for (let db = -1; db <= 1 && g < 0; db++) {
          for (const j of grid.get(`${ca + da}:${cb + db}`) || []) {
            const o = stops[j];
            const m = Math.hypot((o.lat - sn.lat) * 111000, (o.lon - sn.lon) * 111000 * Math.cos(sn.lat * Math.PI / 180));
            if (m < 200) { g = groupOf[j]; break; }
          }
        }
      }
      if (g < 0) { g = groups.length; groups.push([]); }
      groupOf[i] = g;
      groups[g].push(sn);
      const k = `${ca}:${cb}`;
      if (!grid.has(k)) grid.set(k, []);
      grid.get(k).push(i);
    });

    const add = layer => { stationLayer.addLayer(layer); layer.bringToBack(); return layer; };
    const label = (layer, name, names) => {
      layer.bindTooltip(esc(name), { direction: 'top', offset: [0, -4], className: 'line-tip' });
      layer.on('click', () => { layerClickAt = performance.now(); openStation(names); });
    };
    for (const g of groups) {
      const colours = new Set(g.map(sn => sn.colour));
      const name = g[0].name;
      const names = [...new Set(g.map(sn => sn.name))];
      if (colours.size === 1) {
        // A tick off the left-hand side of the line, measured in pixels.
        const sn = g[0];
        const p = map.project(sn.at, z);
        const a = map.project(sn.dir[0], z), b = map.project(sn.dir[1], z);
        let nx = a.y - b.y, ny = b.x - a.x;
        const n = Math.hypot(nx, ny) || 1;
        nx /= n; ny /= n;
        const end = map.unproject(L.point(p.x + nx * tickPx, p.y + ny * tickPx), z);
        add(L.polyline([sn.at, end], { color: sn.colour, weight: 3, opacity: 1, lineCap: 'butt', interactive: false }));
        const hit = add(L.circleMarker(sn.at, { radius: 7, stroke: false, fillOpacity: 0 }));
        label(hit, name, names);
        continue;
      }
      // Interchange: a ring where each line stops, joined if they are apart.
      const spots = [];
      for (const sn of g) {
        if (!spots.some(q => map.project(q, z).distanceTo(map.project(sn.at, z)) < ringR)) spots.push(sn.at);
      }
      const rings = [];
      if (spots.length > 1) {
        for (let i = 1; i < spots.length; i++) {
          rings.push(L.polyline([spots[0], spots[i]], { color: INK, weight: ringR * 2 - 1, interactive: false }));
          rings.push(L.polyline([spots[0], spots[i]], { color: STATION_FILL, weight: ringR * 2 - 5, interactive: false }));
        }
      }
      for (const at of spots) {
        const ring = L.circleMarker(at, { radius: ringR, weight: 2, color: INK, fillColor: STATION_FILL, fillOpacity: 1 });
        label(ring, name, names);
        rings.push(ring);
      }
      // Added in reverse so, after each is sent to the back, the rings sit
      // on top of their links.
      for (const l of rings.reverse()) add(l);
    }
    // Lines go back behind the stations.
    for (const id of shownLines) { const o = lineObjs.get(id); if (o) showLine(o); }
  }
  map.on('zoomend', refreshStations);

  // ---- the list as a tree: network > group > line ----
  // Groups start folded so the sidebar shows a dozen headings rather than a
  // hundred and thirty lines; which ones are open is remembered.
  // v2 alongside the new London default: TfL open, National Rail folded.
  const OPEN_KEY = 'traintracker.linegroups.v3';
  // London's lines start unfolded, so each Underground line is listed.
  let openKeys = new Set(['net:Transport for London',
    'grp:Transport for London|London Underground',
    'grp:Transport for London|Elizabeth line & DLR',
    'grp:Transport for London|London Overground',
    'grp:Transport for London|London Trams']);
  try {
    const saved = localStorage.getItem(OPEN_KEY);
    if (saved) openKeys = new Set(JSON.parse(saved));
  } catch { /* fine */ }
  const rememberOpen = () => {
    try { localStorage.setItem(OPEN_KEY, JSON.stringify([...openKeys])); } catch { /* fine */ }
  };
  const netKey = net => `net:${net}`;
  const grpKey = (net, group) => `grp:${net}|${group}`;

  const lineRows = () => [...$('lines').querySelectorAll('li.line')].filter(li => li.dataset.net === modeNet());
  const query = () => $('line-filter').value.trim().toLowerCase();
  const matches = (li, q) => !q || li.dataset.find.includes(q);

  // Which lines a heading's checkbox covers: those in its network or group
  // that match the search box.
  function rowsIn(scope, net, group, q = query()) {
    return lineRows().filter(li => li.dataset.net === net
      && (scope === 'net' || li.dataset.group === group) && matches(li, q));
  }

  // Show and hide rows, and bring every heading's checkbox and count up to
  // date. While something is typed in the search box the folds are ignored,
  // so a match is never hidden inside a closed group.
  // Whether a heading is open. While searching, headings with matches open
  // by themselves, but any can still be folded shut; the search's own folds
  // are forgotten when the search changes, and the usual ones come back.
  let searchShut = new Set(), searchFor = '';
  // The mode's network is always open: its heading isn't shown, only its groups.
  const isOpen = (key, q) => (key.startsWith('net:') ? true : q ? !searchShut.has(key) : openKeys.has(key));
  function applyLineFilter() {
    const q = query();
    if (q !== searchFor) { searchFor = q; searchShut = new Set(); }
    const liveNet = new Set(), liveGrp = new Set();
    for (const li of lineRows()) {
      const m = matches(li, q);
      const open = isOpen(netKey(li.dataset.net), q) && isOpen(grpKey(li.dataset.net, li.dataset.group), q);
      li.classList.toggle('hidden', !m || !open);
      if (m) {
        liveNet.add(li.dataset.net);
        liveGrp.add(grpKey(li.dataset.net, li.dataset.group));
      }
    }
    for (const li of $('lines').querySelectorAll('li[data-net]')) li.classList.toggle('offmode', li.dataset.net !== modeNet());
    for (const li of $('lines').querySelectorAll('li.net, li.grp')) {
      const isNet = li.classList.contains('net');
      const net = li.dataset.net, group = li.dataset.group;
      if (net !== modeNet()) continue;
      const key = isNet ? netKey(net) : grpKey(net, group);
      const show = isNet ? false : liveGrp.has(key);
      li.classList.toggle('hidden', !show);
      const tw = li.querySelector('.tw');
      if (tw) tw.setAttribute('aria-expanded', String(isOpen(key, q)));
      // Ticked when every line under it is on, half-ticked when some are.
      const rows = rowsIn(isNet ? 'net' : 'group', net, group, q);
      const on = rows.filter(r => r.querySelector('input').checked).length;
      const cb = li.querySelector('input');
      cb.checked = rows.length > 0 && on === rows.length;
      cb.indeterminate = on > 0 && on < rows.length;
      li.querySelector('.n').textContent = on ? `${on}/${rows.length}` : String(rows.length);
    }
  }

  function setRows(rows, on) {
    for (const li of rows) {
      const cb = li.querySelector('input');
      cb.checked = on;
      setLine(cb.value, on);
    }
    rememberLines();
    applyLineFilter();
    linesChanged();
  }

  // All / None act on whatever the search box leaves matching, folded or not.
  function setAllLines(on) {
    const q = query();
    setRows(lineRows().filter(li => matches(li, q)), on);
  }

  // ---- which trains are running on a line ----
  // Distance to the nearest path point, so the path is first densified to a
  // point every kilometre: simplification leaves long straight runs as a
  // single segment, and a train halfway along one would otherwise look far
  // from the line.
  const CELL = 0.05;            // degrees of latitude, about 5.5 km
  // How close a National Rail train must be to count as on a line. Trains
  // follow the same track geometry the lines are drawn from, so this only has
  // to allow for legs drawn straight between stations; much wider and, in
  // London, every neighbouring line's trains get counted too.
  const NEAR_KM = 1.0;
  const cellKey = (la, lo) => `${Math.round(la / CELL)}:${Math.round(lo / CELL)}`;

  function lineIndex(o) {
    if (o.index) return o.index;
    const m = new Map();
    const add = p => {
      const k = cellKey(p[0], p[1]);
      let a = m.get(k);
      if (!a) m.set(k, a = []);
      a.push(p);
    };
    // Every stretch of the line: tube lines and branching routes come as
    // several separate paths, not one.
    const parts = o.def.paths && o.def.paths.length ? o.def.paths : [o.def.path];
    for (const path of parts) {
      if (!path) continue;
      for (let i = 0; i < path.length; i++) {
        add(path[i]);
        if (i + 1 >= path.length) continue;
        const [la1, lo1] = path[i], [la2, lo2] = path[i + 1];
        const km = Math.hypot((la2 - la1) * 111.32,
          (lo2 - lo1) * 111.32 * Math.cos(la1 * Math.PI / 180));
        const steps = Math.floor(km);
        for (let k = 1; k <= steps; k++) {
          const t = k / (steps + 1);
          add([la1 + (la2 - la1) * t, lo1 + (lo2 - lo1) * t]);
        }
      }
    }
    o.index = m;
    return m;
  }

  // ---- only trains on the ticked lines ----
  // A train is drawn only if it is on a ticked line: untick a line and its
  // trains go; untick them all and the map is empty of trains. The
  // ticked lines are merged into one grid so each train is a handful of
  // lookups however many lines are on.
  let shownIndex = null;
  function anyLinesShown() {
    for (const id of shownLines) if (lineObjs.has(id)) return true;
    return false;
  }
  function shownLinesIndex() {
    if (shownIndex) return shownIndex;
    const merged = new Map();
    for (const id of shownLines) {
      const o = lineObjs.get(id);
      // Tube lines match by name, TfL rail lines by operator - both below.
      if (!o || isTubeLine(o) || opForLine(o) !== undefined) continue;
      for (const [k, pts] of lineIndex(o)) {
        let a = merged.get(k);
        if (!a) merged.set(k, a = []);
        for (const p of pts) a.push(p);
      }
    }
    shownIndex = merged;
    return merged;
  }
  function onShownLines(entry) {
    // Looking at one line: only its trains.
    const focus = selectedLine && lineObjs.get(selectedLine);
    if (focus) return onLine(focus, entry) >= 0;
    if (!lineObjs.size) return true;          // lines still loading
    if (!anyLinesShown()) return false;
    const own = tubeLineOf(entry.data);
    if (own) return shownLines.has(own);
    // Its real position now: a hidden marker is not moved, so its own
    // latlng would be out of date.
    const [lat, lon] = position(entry);
    // An Elizabeth line or Overground train on one of those lines.
    for (const id of shownLines) {
      const o = lineObjs.get(id);
      if (!o) continue;
      const op = opForLine(o);
      if (op && op.has(entry.data.toc) && distanceToLine(o, lat, lon) <= NEAR_KM) return true;
    }
    // Elizabeth line and Overground trains belong to their own lines only:
    // unticking those hides them even where they share National Rail tracks.
    if (LO.has(entry.data.toc) || XR.has(entry.data.toc)) return false;
    const m = shownLinesIndex();
    const ca = Math.round(lat / CELL), cb = Math.round(lon / CELL);
    const kx = 111.32 * Math.cos(lat * Math.PI / 180), lim = NEAR_KM * NEAR_KM;
    for (let a = ca - 1; a <= ca + 1; a++) {
      for (let b = cb - 1; b <= cb + 1; b++) {
        const arr = m.get(`${a}:${b}`);
        if (!arr) continue;
        for (const p of arr) {
          const dy = (p[0] - lat) * 111.32, dx = (p[1] - lon) * kx;
          if (dx * dx + dy * dy <= lim) return true;
        }
      }
    }
    return false;
  }
  // Trains move on and off lines, so check again every few seconds.
  setInterval(() => { if (lineObjs.size && anyLinesShown()) refreshAll(); }, 4000);

  // Called whenever the ticked set changes.
  function linesChanged() {
    shownIndex = null;
    stationsDirty = true;
    refreshStations();
    miniLines();
    // Always one line of text, so ticking boxes never moves the list.
    const note = $('lines-note');
    if (note) note.textContent = anyLinesShown() ? MODES[mode].note
      : mode === 'bus' ? 'Tick a route to see its buses, or zoom in close to see every bus nearby.' : 'No lines ticked, so no trains are shown.';
    refreshAll();
  }

  function distanceToLine(o, lat, lon) {
    const m = lineIndex(o);
    const ca = Math.round(lat / CELL), cb = Math.round(lon / CELL);
    let best = Infinity;
    for (let a = ca - 1; a <= ca + 1; a++) {
      for (let b = cb - 1; b <= cb + 1; b++) {
        const arr = m.get(`${a}:${b}`);
        if (!arr) continue;
        for (const p of arr) {
          const dy = (p[0] - lat) * 111.32;
          const dx = (p[1] - lon) * 111.32 * Math.cos(lat * Math.PI / 180);
          const d = Math.hypot(dx, dy);
          if (d < best) best = d;
        }
      }
    }
    return best;
  }

  // TfL says which line each Underground train is on, so those match
  // exactly; proximity would pull in every other line sharing the area.
  // Underground lines only ever claim their own trains, and Underground
  // trains are never claimed by a National Rail line.
  const isTubeLine = o => o.def.group === 'London Underground';
  const tubeLineOf = t => (t.src === 'tube' ? `tfl-${t.toc}` : null);
  // The Elizabeth line and the Overground run as National Rail services, so
  // their trains come from Darwin. Those lines claim only their own
  // operator's trains (and only near the line), so a GWR train sharing the
  // Elizabeth line's tracks out to Reading is not counted as one. The DLR
  // has no trains to claim.
  // Darwin gives operators as letters, Train Movements as numbers.
  const LO = new Set(['LO', '30']), XR = new Set(['XR', '33']), NONE = new Set();
  const TFL_RAIL_OP = { 'tfl-elizabeth': XR, 'tfl-dlr': NONE, 'tfl-tram': NONE };
  const opForLine = o => {
    if (o.def.lazy || o.def.network === 'Buses') return NONE;   // bus routes claim no trains
    if (o.def.group === 'London Overground') return LO;
    if (o.def.id in TFL_RAIL_OP) return TFL_RAIL_OP[o.def.id];
    return undefined;   // an ordinary National Rail line: any train near it
  };

  // Whether a train is on a line: its distance from it in km, or -1.
  function onLine(o, entry) {
    const own = tubeLineOf(entry.data);
    if (isTubeLine(o) || own) return own === o.def.id ? 0 : -1;
    const op = opForLine(o);
    if (op !== undefined && !op.has(entry.data.toc)) return -1;
    // Its real position now: a hidden marker is not moved.
    const [lat, lon] = position(entry);
    const d = distanceToLine(o, lat, lon);
    return d <= NEAR_KM ? d : -1;
  }

  function trainsOnLine(o) {
    const out = [];
    for (const entry of trains.values()) {
      if (!visible(entry.data)) continue;
      const d = onLine(o, entry);
      if (d >= 0) out.push({ t: entry.data, d });
    }
    // Worst delay first: that is what someone looking at a line wants to see.
    out.sort((a, b) => (b.t.var - a.t.var) || a.t.hc.localeCompare(b.t.hc));
    return out;
  }

  let lineInfoData = null, lineInfoFor = null, lineInfoTimer = null;

  // Wikipedia background and TfL's live status, via the server, which caches
  // both. Rebuilds the panel when they arrive.
  async function fetchLineInfo(id) {
    clearTimeout(lineInfoTimer);
    try {
      const r = await fetch(`/api/line-info/${encodeURIComponent(id)}`);
      const d = r.ok ? await r.json() : null;
      if (selectedLine !== id) return;
      lineInfoData = d;
    } catch { if (selectedLine === id) lineInfoData = null; }
    if (selectedLine !== id) return;
    lineInfoFor = id;
    lineSig = null;
    clearTimeout(lineTimer);
    renderLine();
    // Status changes through the day; the background does not, and is cached.
    if (id.startsWith('tfl-')) lineInfoTimer = setTimeout(() => fetchLineInfo(id), 60000);
  }

  // ---- disruption (National Rail Knowledgebase incidents) ----
  let INCIDENTS = [];
  const incidentLayer = L.layerGroup().addTo(map);
  const INCIDENT_KEY = 'traintracker.incidents';
  let showIncidents = true;
  try { showIncidents = localStorage.getItem(INCIDENT_KEY) !== 'off'; } catch { /* fine */ }
  // Incidents naming any station on a line.
  function incidentsForLine(def) {
    const names = new Set((def.stations || []).map(x => x[0].toLowerCase()));
    return INCIDENTS.filter(i => i.stations.some(st => names.has(st[0].toLowerCase())));
  }
  function incidentsHtml(list) {
    if (!list.length) return '';
    return `<div class="incs">${list.slice(0, 6).map(i => `<details class="inc ${i.planned ? 'planned' : 'unplanned'}">
      <summary><b>${i.planned ? 'Engineering works' : 'Disruption'}</b> ${esc(i.summary)}</summary>
      ${i.routes ? `<p class="d-sub">${esc(i.routes)}</p>` : ''}
      <p class="d-sub">${esc(i.description.split('\n').slice(0, 6).join(' '))}</p>
      ${i.end ? `<p class="d-foot">Until ${esc(new Date(i.end).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' }))}</p>` : ''}
      ${i.link ? `<p class="d-foot"><a href="${esc(i.link)}" target="_blank" rel="noopener">More on National Rail</a></p>` : ''}
    </details>`).join('')}</div>`;
  }
  // Unplanned disruption on the map: a warning sign at the first station it names.
  function drawIncidents() {
    incidentLayer.clearLayers();
    if (!showIncidents) return;
    for (const i of INCIDENTS) {
      if (i.planned || !i.stations.length) continue;
      const [name, lat, lon] = i.stations[0];
      const m = L.marker([lat, lon], {
        icon: L.divIcon({ className: 'inc-pin', html: '<span>!</span>', iconSize: [22, 22], iconAnchor: [11, 11] }),
        title: i.summary, zIndexOffset: 500,
      });
      m.bindTooltip(`<b>${esc(name)}</b><br>${esc(i.summary)}`, { direction: 'top', className: 'line-tip' });
      m.on('click', () => { layerClickAt = performance.now(); openStation([name]); });
      incidentLayer.addLayer(m);
    }
  }
  async function loadIncidents() {
    const d = await fetch('/api/incidents').then(r => r.json()).catch(() => null);
    if (d && Array.isArray(d.incidents)) { INCIDENTS = d.incidents; drawIncidents(); }
  }
  loadIncidents();
  setInterval(loadIncidents, 5 * 60e3);

  // ---- reason codes to words ----
  let REASONS = { late: {}, cancel: {} };
  fetch('/api/reasons').then(r => r.json()).then(d => { REASONS = d; }).catch(() => {});
  // "This train has been delayed by a broken down train" -> "Delayed by a
  // broken down train": the panel already says which train.
  function reasonText(code, cancelled) {
    const c = String(code || '').trim();
    if (!c) return '';
    const t = (cancelled ? REASONS.cancel : REASONS.late)[c] || REASONS.late[c] || REASONS.cancel[c];
    if (!t) return `${cancelled ? 'Cancelled' : 'Delayed'} (reason code ${c})`;
    return t.replace(/^This (train|service) has been /i, '').replace(/^./, ch => ch.toUpperCase());
  }

  // ---- station departure boards ----
  let stationFor = null, stationTimer = null, stationData = null;
  function closeStation() { stationFor = null; stationData = null; stationCrowd = null; stationInfo = null; clearTimeout(stationTimer); }
  function openStation(names) {
    if (selectedId) select(null);
    if (selectedLine) selectLine(null);
    closeStation();
    stationFor = names;
    trainPanel.hidden = false;
    trainPanel.innerHTML = `<div class="d-head"><span class="d-hc">${esc(names[0])}</span>
      <button class="d-close" title="Close" aria-label="Close">&times;</button></div><p class="d-sub">Loading departures…</p>`;
    trainPanel.querySelector('.d-close').onclick = () => { closeStation(); trainPanel.hidden = true; };
    fetchStation();
  }
  // How busy an Underground station is now, against its usual day.
  let stationCrowd = null;
  async function fetchCrowd(names) {
    for (const n of names) {
      const r = await fetch(`/api/crowding/station?name=${encodeURIComponent(n)}`).catch(() => null);
      if (r && r.ok) return r.json();
    }
    return null;
  }
  function crowdHtml(c) {
    const now = new Date();
    const hm = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' })
      .formatToParts(now).reduce((o, x) => (o[x.type] = +x.value, o), {});
    const slot = Math.min(95, Math.floor((hm.hour * 60 + hm.minute) / 15));
    // 05:00 to midnight: the hours the Underground mostly runs.
    const from = 20, pts = c.curve.slice(from);
    const W = 300, H = 70, max = Math.max(100, ...pts, c.live ? c.live.pct : 0);
    const x = i => (i / (pts.length - 1)) * W, y = v => H - 4 - (v / max) * (H - 10);
    const area = `M0,${H - 4}` + pts.map((v, i) => `L${x(i).toFixed(1)},${y(v).toFixed(1)}`).join('') + `L${W},${H - 4}Z`;
    const nx = slot >= from ? x(slot - from) : null;
    // Stations are quiet or busy, not short of seats.
    const STN = ['Quiet', 'Fairly busy', 'Busy', 'Very busy'];
    const lv0 = c.live ? busyLevel(c.live.pct) : null;
    const lv = lv0 ? { ...lv0, name: STN[BUSY.indexOf(lv0)] } : null;
    let verdict = '';
    if (c.live && c.usualNow != null) {
      const diff = c.live.pct - c.usualNow;
      verdict = Math.abs(diff) < 8 ? 'about as busy as usual for now'
        : diff > 0 ? 'busier than usual for now' : 'quieter than usual for now';
    }
    return `<h3 class="d-h">How busy the station is</h3>
      <p class="d-sub">${c.live
        ? `<b>${esc(lv.name)}</b>: ${c.live.pct}% of its usual busiest${c.usualNow != null ? `, ${verdict} (usually ${c.usualNow}%)` : ''}.`
        : `No live count from this station right now; usually ${c.usualNow ?? '–'}% of its busiest at this time.`}</p>
      <svg class="crowd" viewBox="0 0 ${W} ${H + 14}" width="100%" role="img" aria-label="Usual busyness through the day">
        <path d="${area}" fill="#519ced" fill-opacity=".25" stroke="#2370cd" stroke-width="1.5"/>
        ${nx != null ? `<line x1="${nx}" x2="${nx}" y1="0" y2="${H - 4}" stroke="#1c2430" stroke-dasharray="2 2"/>` : ''}
        ${nx != null && c.live ? `<circle cx="${nx}" cy="${y(c.live.pct)}" r="4.5" fill="${lv.c}" stroke="#fff" stroke-width="2"/>` : ''}
        ${[6, 9, 12, 15, 18, 21].map(h => `<text x="${x(h * 4 - from)}" y="${H + 11}" font-size="9" fill="#6b7280" text-anchor="middle">${String(h).padStart(2, '0')}</text>`).join('')}
      </svg>
      <p class="d-foot">Shaded: a usual ${esc(new Date().toLocaleDateString('en-GB', { weekday: 'long', timeZone: 'Europe/London' }))}. Dot: now. From TfL.</p>`;
  }

  // Facilities, from the Knowledgebase.
  let stationInfo = null;
  function infoHtml(f) {
    const have = Object.entries(f.facilities).filter(([, v]) => v === true).map(([k]) => k);
    const not = Object.entries(f.facilities).filter(([, v]) => v === false).map(([k]) => k);
    return `<h3 class="d-h">At the station</h3>
      <div class="d-od">
        ${f.staffing ? `<span class="t">Staff</span><span>${esc(f.staffing)}</span>` : ''}
        ${f.stepFree ? `<span class="t">Step-free</span><span>${esc(f.stepFree)}</span>` : ''}
        ${f.operator ? `<span class="t">Run by</span><span>${esc(f.operator)}</span>` : ''}
        ${f.bikeSpaces != null ? `<span class="t">Bikes</span><span>${f.bikeSpaces} spaces</span>` : ''}
        ${f.carSpaces != null ? `<span class="t">Car park</span><span>${f.carSpaces} spaces</span>` : ''}
      </div>
      ${f.stepFreeNote ? `<p class="d-sub">${esc(f.stepFreeNote)}</p>` : ''}
      <div class="facs">${have.map(k => `<span class="fac yes">✓ ${esc(k)}</span>`).join('')}${not.map(k => `<span class="fac no">✕ ${esc(k)}</span>`).join('')}</div>
      <p class="d-foot">From National Rail's station information.</p>`;
  }

  async function fetchStation() {
    const names = stationFor;
    if (!names) return;
    if (!stationInfo) {
      fetch('/api/board?' + names.map(n => `name=${encodeURIComponent(n)}`).join('&')).then(r => r.json()).then(b => {
        if (stationFor !== names || !b.crs || !b.crs.length) return null;
        return fetch(`/api/station-info?crs=${b.crs[0]}`).then(r => (r.ok ? r.json() : null));
      }).then(f => { if (f && stationFor === names) { stationInfo = f; if (stationData) renderStation(); } }).catch(() => {});
    }
    fetchCrowd(names).then(c => { if (stationFor === names) { stationCrowd = c; if (stationData) renderStation(); } });
    try {
      const q = names.map(n => `name=${encodeURIComponent(n)}`).join('&');
      const r = await fetch(`/api/board?${q}`);
      if (stationFor !== names) return;
      stationData = await r.json();
      renderStation();
    } catch { /* try again shortly */ }
    clearTimeout(stationTimer);
    if (stationFor === names) stationTimer = setTimeout(fetchStation, 30000);
  }
  function renderStation() {
    const d = stationData, names = stationFor;
    if (!d || !names) return;
    const now = Date.now();
    const mins = ms => { const m = Math.round((ms - now) / 60000); return m <= 0 ? 'Due' : `${m} min`; };
    let html = `<div class="d-head"><span class="d-hc">${esc(names[0])}</span>
      <button class="d-close" title="Close" aria-label="Close">&times;</button></div>
      ${names.length > 1 ? `<p class="d-sub">${esc(names.slice(1).join(' · '))}</p>` : ''}`;
    if (d.rail.length) {
      html += '<h3 class="d-h">National Rail departures</h3><ol class="board">';
      for (const b of d.rail) {
        const late = b.exp && b.sched ? Math.round((b.exp - b.sched) / 60000) : 0;
        const st = b.cancelled ? ['bad', 'Cancelled'] : b.departed ? ['ok', 'Departed']
          : late >= 1 ? [late >= 5 ? 'bad' : 'warn', `Exp ${fmtTime(b.exp)}`] : ['ok', 'On time'];
        const load = Number.isFinite(b.load) ? b.load : b.loadTyp ? b.loadTyp.pct : null;
        const bl = busyLevel(load);
        html += `<li data-id="${esc(b.id)}" class="${trains.has(b.id) ? 'go' : ''}">
          <span class="t">${fmtTime(b.sched)}</span>
          <span class="dst"><b>${esc(b.dest)}</b><small>${esc(b.toc || '')}${b.calls.length ? ` · calling at ${esc(b.calls.slice(0, 6).join(', '))}${b.calls.length > 6 ? '…' : ''}` : ''}</small>
            ${b.reason && (b.cancelled || late >= 5) ? `<small class="why">${esc(reasonText(b.reason, b.cancelled))}</small>` : ''}</span>
          <span class="pl">${b.plat ? `Plat ${esc(b.plat)}` : ''}</span>
          <span class="st ${st[0]}">${esc(st[1])}${bl ? `<i class="bz" style="--c:${bl.c}" title="${esc(bl.name)}${Number.isFinite(b.load) ? '' : ' (typical)'} · ${load}%"></i>` : ''}</span></li>`;
      }
      html += '</ol>';
    }
    if (d.tfl.length) {
      const byLine = new Map();
      for (const b of d.tfl) { if (!byLine.has(b.line)) byLine.set(b.line, []); byLine.get(b.line).push(b); }
      html += '<h3 class="d-h">Next trains</h3>';
      for (const [line, list] of byLine) {
        const o = lineObjs.get(`tfl-${line}`);
        html += `<div class="tflb"><p><i style="--c:${o ? esc(o.def.colour) : '#888'}"></i>${esc(list[0].lineName || line)}</p><ol class="board">`;
        for (const b of list.slice(0, 8)) {
          html += `<li data-id="${esc(b.id || '')}" class="${b.id && trains.has(b.id) ? 'go' : ''}"><span class="t">${mins(b.exp)}</span>
            <span class="dst"><b>${esc(b.dest || '—')}</b></span><span class="pl">${esc(b.plat)}</span><span></span></li>`;
        }
        html += '</ol></div>';
      }
    }
    const here = INCIDENTS.filter(i => i.stations.some(st => names.some(n => n.toLowerCase() === st[0].toLowerCase())));
    if (here.length) html = html.replace('</div>', `</div>${incidentsHtml(here)}`);
    if (stationCrowd && stationCrowd.curve) html += crowdHtml(stationCrowd);
    if (stationInfo) html += infoHtml(stationInfo);
    if (!d.rail.length && !d.tfl.length) html += '<p class="d-sub">No departures known for the next two hours.</p>';
    html += `<p class="d-foot">Updated ${fmtTime(d.at)} · click a train to find it on the map</p>`;
    trainPanel.innerHTML = html;
    trainPanel.querySelector('.d-close').onclick = () => { closeStation(); trainPanel.hidden = true; };
    for (const li of trainPanel.querySelectorAll('li.go')) {
      li.onclick = () => { const id = li.dataset.id; closeStation(); window.trainTracker.focusTrain(id); };
    }
  }

  function selectLine(id) {
    // A bus route that was only showing because it was open: hide it again.
    const was = selectedLine && lineObjs.get(selectedLine);
    if (was && was.def.lazy && selectedLine !== id && !shownLines.has(selectedLine)) {
      for (const x of [...was.polys, ...was.hits, ...(was.extra || [])]) lineLayer.removeLayer(x);
    }
    closeStation();
    if (selectedId) select(null);
    selectedLine = id;
    for (const b of $('lines').querySelectorAll('.lname')) b.classList.toggle('on', b.dataset.line === id);
    // The line being looked at stands out; the rest fade, and only its
    // trains are shown until the panel closes.
    for (const lid of lineObjs.keys()) styleLine(lid, lid === id ? true : id ? 'dim' : null);
    refreshAll();
    clearTimeout(lineTimer);
    clearTimeout(lineInfoTimer);
    lineSig = null;
    if (lineInfoFor !== id) { lineInfoData = null; lineInfoFor = null; }
    if (busKick) busKick();   // an open bus route shows its buses too
    if (!id) { trainPanel.hidden = true; return; }
    trainPanel.hidden = false;
    const lo = lineObjs.get(id);
    if (lo && lo.def.lazy) { openBusRoute(lo); return; }
    renderLine();
    fetchLineInfo(id);
  }

  // ---- a bus route's panel: where it runs, its buses now, its stops ----
  async function openBusRoute(o) {
    const d = o.def;
    if (!o.loaded) {
      trainPanel.innerHTML = `<div class="d-head"><span class="d-line-name" style="--c:${esc(d.colour)}">${esc(d.name)}</span>
        <button class="d-close" title="Close" aria-label="Close">&times;</button></div><p class="d-sub">Loading the route…</p>`;
      trainPanel.querySelector('.d-close').onclick = () => selectLine(null);
      await loadLazyLine(o);
      if (selectedLine !== d.id) return;
      if (!o.loaded) { trainPanel.querySelector('.d-sub').textContent = 'Could not load this route from TfL. Try again in a moment.'; return; }
    }
    // Shown while it is open, even if not ticked.
    showLine(o);
    for (const lid of lineObjs.keys()) styleLine(lid, lid === d.id ? true : 'dim');
    const b = L.latLngBounds(o.polys.flatMap(p => p.getLatLngs()));
    if (b.isValid()) map.fitBounds(b, { padding: [30, 30], maxZoom: 15 });
    renderBusRoute(o);
  }
  async function renderBusRoute(o) {
    clearTimeout(lineTimer);
    const d = o.def, r = d.route;
    if (selectedLine !== d.id || !r) return;
    let live = null;
    try { live = (await fetch(`/api/busroute?id=${encodeURIComponent(d.bus)}&live=1`).then(x => x.json())).live; } catch { /* none */ }
    if (selectedLine !== d.id) return;
    const ago = t => { const s1 = Math.max(0, Math.round((Date.now() - t) / 1000)); return s1 < 90 ? `${s1} s ago` : `${Math.round(s1 / 60)} min ago`; };
    const bl = live && live.buses ? live.buses.slice().sort((a, b) => String(a.dest).localeCompare(String(b.dest))) : [];
    trainPanel.innerHTML = `
      <div class="d-head"><span class="d-line-name" style="--c:${esc(d.colour)}">${esc(d.name)}</span>
        <button class="d-close" title="Close" aria-label="Close">&times;</button></div>
      <div class="d-toc">${esc(r.ends.slice(0, 2).join(' – '))}</div>
      ${d.nightName ? `<p class="d-note">Runs as <b>${esc(d.nightName)}</b> overnight; its night buses are shown too, labelled ${esc(d.nightName)}.</p>` : ''}
      <div class="stats">
        <div><b>${live && live.enabled ? bl.length : '–'}</b><span>buses reporting now</span></div>
        <div><b>${r.stops.length}</b><span>stops, both ways</span></div>
      </div>
      <h3>On the route now</h3>
      ${!live || !live.enabled ? '<p class="d-note">Live buses need the Bus Open Data key on the server.</p>'
        : bl.length ? `<ul class="online">${bl.map(x => `<li data-lat="${x.lat}" data-lon="${x.lon}">
            <span class="dot" style="--c:${esc(d.colour)}"></span><span class="hc">${esc(x.line)}</span>
            <span class="op">to ${esc(x.dest || '?')}</span><span class="st">${esc(ago(x.t))}${x.occ ? ` · ${esc({ seatsAvailable: 'seats', standingAvailable: 'standing', full: 'full' }[x.occ] || x.occ)}` : ''}</span></li>`).join('')}</ul>`
          : `<p class="d-note">${live.at ? 'No buses on this route are reporting their position right now.' : 'Fetching the buses on this route…'}</p>`}
      <h3>Stops</h3>
      <details class="bus-stops"><summary>${r.stops.length} stops</summary><ul>${r.stops.map(s1 => `<li data-lat="${s1[1]}" data-lon="${s1[2]}">${esc(s1[0])}</li>`).join('')}</ul></details>
      <p class="d-foot">Route from TfL; live positions from the Bus Open Data Service.</p>`;
    trainPanel.querySelector('.d-close').onclick = () => selectLine(null);
    for (const li of trainPanel.querySelectorAll('[data-lat]')) {
      li.onclick = () => map.setView([+li.dataset.lat, +li.dataset.lon], Math.max(map.getZoom(), 16));
    }
    // The buses themselves, on the map, while the route is open.
    lineTimer = setTimeout(() => renderBusRoute(o), 30000);
  }

  function renderLine() {
    const o = lineObjs.get(selectedLine);
    if (!o || o.def.lazy) return;
    const d = o.def;
    const list = trainsOnLine(o);
    // Punctuality only over trains that report it: TfL publishes none for the
    // Underground, and counting those as on time would flatter every line.
    const timed = list.filter(x => !x.t.nodelay);
    const late = timed.filter(x => x.t.var > 0);
    const early = timed.filter(x => x.t.var < 0);
    const worst = late.length ? Math.max(...late.map(x => x.t.var)) : 0;
    const avgLate = late.length
      ? Math.round(late.reduce((a, x) => a + x.t.var, 0) / late.length) : 0;
    const avgAll = timed.length
      ? (timed.reduce((a, x) => a + Math.max(0, x.t.var), 0) / timed.length) : 0;
    const onTimePct = timed.length
      ? Math.round(100 * (timed.length - late.length) / timed.length) : null;
    const info = lineInfoFor === selectedLine ? lineInfoData : null;
    const moving = list.filter(x => x.t.to).length;

    // Who is running on it, busiest first.
    const ops = new Map();
    for (const x of list) {
      const k = x.t.tocName || x.t.toc || 'Unknown';
      ops.set(k, (ops.get(k) || 0) + 1);
    }
    const opList = [...ops].sort((a, b) => b[1] - a[1]);
    const kinds = new Map();
    for (const x of list) kinds.set(x.t.cat, (kinds.get(x.t.cat) || 0) + 1);

    // The panel refreshes while it is open. Rebuilding it every few seconds
    // would throw away the scroll position and reorder the rows under the
    // pointer, so the markup is only rebuilt when the set of trains changes;
    // otherwise the existing rows are updated where they stand.
    const sig = list.map(x => x.t.id).sort().join('|');
    if (sig === lineSig) {
      for (const x of list) {
        const li = trainPanel.querySelector(`.online li[data-id="${CSS.escape(x.t.id)}"]`);
        if (!li) continue;
        li.querySelector('.st').textContent = statusText(x.t);
        li.querySelector('.dot').style.setProperty('--c', colourFor(x.t));
      }
      const set = (id, v) => { const el = $(id); if (el) el.textContent = v; };
      set('ln-active', String(list.length));
      set('ln-moving', `${moving} moving, ${list.length - moving} at a station`);
      if (onTimePct !== null) set('ln-ontime', `${onTimePct}%`);
      if (timed.length) set('ln-delay', avgAll < 0.5 ? 'none' : `${avgAll.toFixed(1)} min`);
      for (const x of list) {
        const li = trainPanel.querySelector(`.online li[data-id="${CSS.escape(x.t.id)}"] .bzc`);
        if (li) li.outerHTML = busyCell(x.t);
      }
      const bs = $('ln-busy');
      if (bs) bs.innerHTML = busySummary(list);
    } else {
      lineSig = sig;
      trainPanel.innerHTML = `
      <div class="d-head">
        <span class="d-line-name" style="--c:${esc(d.colour)}">${esc(d.name)}</span>
        <button class="d-close" title="Close" aria-label="Close">&times;</button>
      </div>
      <div class="d-toc">${esc(d.between)}</div>
      ${incidentsHtml(incidentsForLine(d))}
      <div class="d-pills">
        ${d.metres ? `<span class="pill" style="--c:${esc(d.colour)}">${Math.round(d.metres / 1609.344)} miles</span>` : ''}
        ${onTimePct !== null ? `<span class="pill" style="--c:${
          onTimePct >= 90 ? 'var(--ontime)' : onTimePct >= 70 ? 'var(--late1)' : 'var(--late2)'
        }">${onTimePct}% on time</span>` : ''}
        ${d.approx ? '<span class="pill ghost">partly approximate</span>' : ''}
      </div>

      <div class="stats">
        <div><b id="ln-active">${list.length}</b><span>active train${list.length === 1 ? '' : 's'}</span></div>
        <div><b id="ln-ontime">${onTimePct !== null ? `${onTimePct}%` : '–'}</b><span>${
          onTimePct !== null ? 'on time' : 'no delay data'}</span></div>
        <div><b id="ln-delay">${timed.length ? (avgAll < 0.5 ? 'none' : `${avgAll.toFixed(1)} min`) : '–'}</b><span>average delay</span></div>
        <div><b>${d.metres ? Math.round(d.metres / 1609.344) : (d.stops || '–')}</b><span>${
          d.metres ? 'miles long' : 'stations'}</span></div>
      </div>
      <p class="d-sub" id="ln-moving">${moving} moving, ${list.length - moving} at a station</p>

      ${info && info.status && info.status.length ? `<h3>Live status from TfL</h3>${info.status.map(st => `
        <div class="status ${st.severity === 10 ? 'good' : st.severity >= 9 ? 'minor' : 'bad'}">
          <b>${esc(st.text)}</b>${st.reason ? `<p>${esc(st.reason)}</p>` : ''}
        </div>`).join('')}` : ''}

      ${info && info.wiki ? `<h3>About</h3>
        ${info.wiki.description ? `<p class="d-sub">${esc(info.wiki.description)}</p>` : ''}
        <p class="d-note about">${esc(info.wiki.extract)}</p>
        <p class="d-sub"><a href="${esc(info.wiki.url)}" target="_blank" rel="noopener">Read more on Wikipedia</a>
          · text CC BY-SA</p>` : lineInfoFor !== selectedLine ? '<p class="d-sub">Loading background…</p>' : ''}

      <h3>The line</h3>
      <div class="d-od">
        ${d.metres ? `<span class="t">Length</span><span>${Math.round(d.metres / 1609.344)} miles
          (${Math.round(d.metres / 1000)} km) end to end</span>` : ''}
        <span class="t">Via</span><span>${d.stops} ${d.metres ? 'principal ' : ''}station${d.stops === 1 ? '' : 's'}</span>
        ${timed.length ? `<span class="t">Punctual</span><span>${
          timed.length - late.length} of ${timed.length}${early.length ? `, ${early.length} running early` : ''}</span>` : ''}
        ${late.length ? `<span class="t">Delays</span><span>${late.length} late, ${
          avgLate} min on average, worst ${worst} min</span>` : ''}
      </div>

      ${opList.length ? `<h3>Operators</h3><div class="d-od">${opList.map(([n, c]) =>
        `<span class="t">${c}</span><span>${esc(n)}</span>`).join('')}</div>` : ''}

      ${kinds.size > 1 ? `<p class="d-sub">${[...kinds].map(([k, c]) =>
        `${c} ${k === 'other' ? 'empty stock / other' : k}`).join(' · ')}</p>` : ''}

      ${list.length ? `<h3>Running now</h3><p class="d-sub" id="ln-busy">${busySummary(list)}</p><ul class="online">${list.map(x => `
        <li data-id="${esc(x.t.id)}">
          <span class="dot" style="--c:${colourFor(x.t)}"></span>
          <span class="hc">${esc(x.t.hc)}</span>
          <span class="op">${esc(x.t.tocName || x.t.toc || '—')}</span>
          ${busyCell(x.t)}
          <span class="st">${esc(statusText(x.t))}</span>
        </li>`).join('')}</ul>`
        : `<p class="d-note">Nothing on this stretch at the moment. Trains appear
           here as soon as they report, and the filters on the left apply.</p>`}

      <p class="d-sub">A train counts as on the line when it is within
        ${NEAR_KM} km of it, so it may be sharing the tracks rather than
        running the whole route.</p>`;

      trainPanel.querySelector('.d-close').onclick = () => selectLine(null);
      for (const li of trainPanel.querySelectorAll('.online li')) {
        li.onclick = () => {
          const entry = trains.get(li.dataset.id);
          if (!entry) return;
          select(li.dataset.id);
          map.setView(position(entry, now()), Math.max(map.getZoom(), 16));
          follow(li.dataset.id);
        };
      }
    }
    // Trains move, so keep the list fresh while it is open.
    lineTimer = setTimeout(renderLine, 5000);
  }

  // One line about the passenger figures in a line's train list.
  function busySummary(list) {
    const withB = list.map(x => ({ t: x.t, b: busyOf(x.t) })).filter(x => x.b);
    if (!withB.length) return 'No passenger figures for these trains yet.';
    const busiest = withB.reduce((a, x) => (x.b.pct > a.b.pct ? x : a));
    const lv = busyLevel(busiest.b.pct);
    return `Passenger figures for ${withB.length} of ${list.length} trains: a filled dot is a live count, `
      + `a ring is the usual level. Busiest: <b>${esc(busiest.t.hc)}</b>, ${esc(lv.name.toLowerCase())}.`;
  }

  async function loadLines() {
    let defs;
    try {
      const r = await fetch('/api/lines');
      if (!r.ok) throw new Error(r.status);
      defs = await r.json();
    } catch {
      $('lines').innerHTML = '<li class="muted">Line map unavailable.</li>';
      return;
    }
    if (!defs.length) { $('lines').innerHTML = '<li class="muted">No lines defined.</li>'; return; }
    for (const d of defs) d.colour = lift(d.colour);

    // First visit: London's TfL network on, every National Rail line off.
    if (!linesSaved) {
      shownLines = new Set(defs.filter(d => DEFAULT_GROUPS.has(d.group)).map(d => d.id));
      rememberLines();
    }
    // A London line added since the last visit (the trams, say) starts
    // ticked like the rest of London; lines already seen keep their choice.
    let known = null;
    try { known = JSON.parse(localStorage.getItem(KNOWN_KEY) || 'null'); } catch { /* fine */ }
    if (known) {
      const was = new Set(known);
      for (const d of defs) if (!was.has(d.id) && DEFAULT_GROUPS.has(d.group)) shownLines.add(d.id);
      rememberLines();
    }
    try { localStorage.setItem(KNOWN_KEY, JSON.stringify(defs.map(d => d.id))); } catch { /* fine */ }

    // Each mode's ticked lines. The first time, the lines ticked so far are
    // shared out by network, and National Rail starts with every line on.
    const netOf = new Map(defs.map(d => [d.id, d.network || 'National Rail']));
    if (!modeLines) {
      modeLines = {};
      for (const [m, v] of Object.entries(MODES)) modeLines[m] = [...shownLines].filter(id => netOf.get(id) === v.net);
      if (!modeLines.rail.length) modeLines.rail = defs.filter(d => netOf.get(d.id) === MODES.rail.net).map(d => d.id);
    }
    for (const m of Object.keys(MODES)) modeLines[m] = (modeLines[m] || []).filter(id => netOf.get(id) === MODES[m].net);
    shownLines = new Set(modeLines[mode]);
    rememberLines();
    // London's bus routes are listed open the first time.
    try {
      if (!localStorage.getItem('traintracker.busgroup')) {
        openKeys.add('grp:Buses|London buses'); rememberOpen();
        localStorage.setItem('traintracker.busgroup', '1');
      }
    } catch { /* fine */ }

    // Network, then group, in the order they first appear in the data.
    const nets = [];
    const groupsOf = new Map();
    for (const d of defs) {
      const n = d.network || 'National Rail', g = d.group || 'Other';
      if (!groupsOf.has(n)) { groupsOf.set(n, []); nets.push(n); }
      if (!groupsOf.get(n).includes(g)) groupsOf.get(n).push(g);
    }
    // London's network first: it is what the map opens on.
    nets.sort((a, b) => (b === 'Transport for London') - (a === 'Transport for London'));
    const heading = (cls, net, group, label) => `
      <li class="${cls}" data-net="${esc(net)}"${group ? ` data-group="${esc(group)}"` : ''}>
        <button type="button" class="tw" aria-expanded="false" aria-label="Show or hide ${esc(label)}"></button>
        <span class="hd"><input type="checkbox" data-scope="${cls === 'net' ? 'net' : 'group'}" aria-label="Show every line in ${esc(label)}"><button type="button" class="hd-name">${esc(label)}</button></span>
        <span class="n"></span>
      </li>`;
    let html = '';
    for (const n of nets) {
      html += heading('net', n, '', n);
      for (const g of groupsOf.get(n)) {
        html += heading('grp', n, g, g);
        for (const d of defs) {
          if ((d.network || 'National Rail') !== n || (d.group || 'Other') !== g) continue;
          html += `
          <li class="line" data-net="${esc(n)}" data-group="${esc(g)}" data-find="${
            esc([d.name, d.between, g, (d.places || []).join(' ')].join(' ').toLowerCase())}">
            <div class="lrow">
            <input type="checkbox" value="${esc(d.id)}"${shownLines.has(d.id) ? ' checked' : ''}
              aria-label="Show ${esc(d.name)} on the map" title="Show or hide on the map">
            <i style="--c:${esc(d.colour)}"></i>
            <button type="button" class="lname" data-line="${esc(d.id)}"
              title="${esc(d.between ? d.between + ' — ' : '')}Click for line information${d.approx ? ' (route partly approximate)' : ''}">${esc(d.name)}${
                d.nightName ? ` <small class="night-as" title="Runs as ${esc(d.nightName)} overnight">${esc(d.nightName)} at night</small>` : ''}</button>
          </div></li>`;
        }
      }
    }
    $('lines').innerHTML = html;

    // Typing searches every station on a line, so "staines" finds the lines
    // through Staines wherever they are filed.
    $('line-filter').addEventListener('input', applyLineFilter);

    // Clicking a line's name opens its information; only the tick box
    // shows or hides it.
    $('lines').addEventListener('click', e => {
      const nm = e.target.closest('.lname');
      if (!nm) return;
      selectLine(selectedLine === nm.dataset.line ? null : nm.dataset.line);
    });

    // Folding a heading open or shut.
    // The arrow, the heading's name or its count fold it; only the
    // checkbox ticks the lines under it.
    $('lines').addEventListener('click', e => {
      const tw = e.target.closest('.tw, .hd-name, li.net > .n, li.grp > .n');
      if (!tw) return;
      const li = tw.closest('li');
      const key = li.classList.contains('net') ? netKey(li.dataset.net)
        : grpKey(li.dataset.net, li.dataset.group);
      if (query()) {
        if (searchShut.has(key)) searchShut.delete(key); else searchShut.add(key);
      } else {
        if (openKeys.has(key)) openKeys.delete(key); else openKeys.add(key);
        rememberOpen();
      }
      applyLineFilter();
    });

    for (const d of defs) {
      // Bus routes come without a shape: it is fetched when first wanted.
      if (d.lazy) {
        lineObjs.set(d.id, { def: d, polys: [], hits: [], extra: [], lazy: true });
        if (shownLines.has(d.id)) showLine(lineObjs.get(d.id));
        continue;
      }
      // A line can be several separate stretches - branches, or a tube line
      // drawn as a handful of pieces - so each gets its own polyline.
      const parts = d.paths && d.paths.length ? d.paths : [d.path];
      const polys = [], hits = [];
      for (const pts of parts) {
        if (!pts || pts.length < 2) continue;
        const poly = L.polyline(pts, {
          color: d.colour, weight: 3, opacity: 0.8,
          dashArray: d.approx ? '8 6' : null, interactive: false,
        });
        // Leaflet's hit tolerance on a canvas line is half its width, so a
        // 3px line is about 1.5px to aim at. An invisible fat line
        // underneath gives the pointer something to catch.
        const hit = L.polyline(pts, { color: d.colour, weight: 14, opacity: 0, interactive: true });
        hit.bindTooltip(
          `${esc(d.name)}${d.between ? `<br><span class="tip-sub">${esc(d.between)}</span>` : ''}`,
          { sticky: true, className: 'line-tip', direction: 'top', offset: [0, -4] });
        hit.on('mouseover', () => { if (selectedLine !== d.id) styleLine(d.id, false); });
        hit.on('mouseout', () => { if (selectedLine !== d.id) styleLine(d.id, selectedLine ? 'dim' : null); });
        hit.on('click', () => { layerClickAt = performance.now(); selectLine(d.id); });
        polys.push(poly);
        hits.push(hit);
      }
      if (!polys.length) continue;
      lineObjs.set(d.id, { def: d, polys, hits });
      if (shownLines.has(d.id)) showLine(lineObjs.get(d.id));
    }

    $('lines').addEventListener('change', e => {
      const cb = e.target;
      if (!cb.matches('input[type=checkbox]')) return;
      // A heading's box switches everything under it.
      if (cb.dataset.scope) {
        const li = cb.closest('li');
        setRows(rowsIn(cb.dataset.scope, li.dataset.net, li.dataset.group), cb.checked);
        return;
      }
      setLine(cb.value, cb.checked);
      rememberLines();
      applyLineFilter();
      linesChanged();
    });
    $('lines-all').onclick = () => setAllLines(true);
    $('lines-none').onclick = () => setAllLines(false);
    modesReady = true;
    modeUi();
    applyLineFilter();
    linesChanged();
  }
  loadLines();

  // ---- switching mode ----
  let modesReady = false;
  const LONDON = L.latLngBounds([51.28, -0.52], [51.70, 0.30]);
  function modeUi() {
    for (const b of document.querySelectorAll('#modes [data-mode]')) b.setAttribute('aria-checked', String(b.dataset.mode === mode));
    const m = MODES[mode];
    $('lines-title').textContent = m.title;
    $('line-filter').placeholder = m.find;
    document.body.dataset.mode = mode;
    const kd = $('summary') && $('summary').closest('.kpi');
    if (kd) kd.querySelector('dt').textContent = mode === 'bus' ? 'Buses on the map' : 'Trains on the map';
  }
  function setMode(m) {
    if (!MODES[m] || m === mode) return;
    if (!modesReady) { mode = m; modeUi(); return; }
    const sel = selectedLine && lineObjs.get(selectedLine);
    if (sel && (sel.def.network || 'National Rail') !== MODES[m].net) selectLine(null);
    mode = m;
    try { localStorage.setItem(MODE_KEY, m); } catch { /* fine */ }
    const want = new Set(modeLines[m] || []);
    for (const id of [...shownLines]) if (!want.has(id)) setLine(id, false);
    for (const id of want) if (!shownLines.has(id)) setLine(id, true);
    for (const cb of $('lines').querySelectorAll('li.line input')) cb.checked = shownLines.has(cb.value);
    $('line-filter').value = '';
    modeUi();
    applyLineFilter();
    linesChanged();
    if (busKick) busKick();
    $('lines').scrollTop = 0;
    // London's modes go to London, close enough to tell trains or buses apart.
    const z = map.getZoom(), inLondon = LONDON.contains(map.getCenter());
    if (m === 'tube' && (!inLondon || z < 10)) map.setView([51.507, -0.125], 11);
    if (m === 'bus' && (!inLondon || z < 12)) map.setView(inLondon ? map.getCenter() : [51.507, -0.125], 13);
  }
  for (const b of document.querySelectorAll('#modes [data-mode]')) b.addEventListener('click', () => setMode(b.dataset.mode));
  modeUi();

  // ---------- the key, bottom right ----------
  const KEY_OPEN = 'traintracker.key';
  const keyBox = $('key'), keyBtn = $('key-toggle');
  let keyOpen = false;
  try { keyOpen = localStorage.getItem(KEY_OPEN) === 'open'; } catch { /* fine */ }
  function applyKey() {
    keyBox.classList.toggle('collapsed', !keyOpen);
    keyBtn.setAttribute('aria-expanded', String(keyOpen));
  }
  applyKey();
  keyBtn.addEventListener('click', () => {
    keyOpen = !keyOpen;
    applyKey();
    try { localStorage.setItem(KEY_OPEN, keyOpen ? 'open' : 'shut'); } catch { /* fine */ }
  });

  // ---------- how busy the background is ----------
  // The railway overlay draws every railway in the country - sidings, yards,
// lines nobody has ticked - so it is off unless asked for: the lines on the
// map should be the ones ticked in the list. v2 so the new default applies.
  const MAP_KEY = 'traintracker.basemap', RAIL_KEY = 'traintracker.railmap.v2';
  let vectorLayer = null, vectorMode = null, vectorFailed = false, baseRailOn = false;

  // A layer is railway if its name says so, or if it draws the "rail" or
  // "transit" class of OpenMapTiles' transportation data. Station names stay:
  // they are what makes the map readable.
  function isRailLayer(l) {
    if (l.type === 'symbol') return false;
    if (/rail|transit/i.test(l.id)) return true;
    const sl = l['source-layer'];
    return (sl === 'transportation' || sl === 'transportation_name')
      && /"(rail|transit)"/.test(JSON.stringify(l.filter || ''));
  }
  function applyBaseRail() {
    const ml = vectorLayer && vectorLayer.getMaplibreMap && vectorLayer.getMaplibreMap();
    if (!ml || !ml.isStyleLoaded()) return;
    for (const l of ml.getStyle().layers) {
      if (isRailLayer(l)) ml.setLayoutProperty(l.id, 'visibility', baseRailOn ? 'visible' : 'none');
    }
  }

  // The plain background is OpenFreeMap's Positron, repainted at night
  // colours: land and water nearly the same deep slate, roads faint, names
  // dim. The railway lines and trains are the only bright things on it.
  const NIGHT = {
    bg: '#0a1720', water: '#06111a', green: '#0c1c22', built: '#0d1b25', building: '#112230',
    road: '#16283a', major: '#1f3448', boundary: '#2b3f50', text: '#6f8798', halo: '#0a1720',
  };
  function darkenBase(ml) {
    const set = (id, prop, v) => { try { ml.setPaintProperty(id, prop, v); } catch { /* not this layer */ } };
    for (const l of ml.getStyle().layers) {
      const id = l.id;
      if (l.type === 'background') set(id, 'background-color', NIGHT.bg);
      else if (l.type === 'fill') {
        const c = /water|ocean|lake|river/i.test(id) ? NIGHT.water
          : /park|wood|grass|forest|landcover|cemetery|pitch/i.test(id) ? NIGHT.green
            : /building/i.test(id) ? NIGHT.building : NIGHT.built;
        set(id, 'fill-color', c);
        set(id, 'fill-outline-color', c);
      } else if (l.type === 'fill-extrusion') set(id, 'fill-extrusion-color', NIGHT.building);
      else if (l.type === 'line') {
        const c = /water|river|canal|stream/i.test(id) ? NIGHT.water
          : /boundary|admin/i.test(id) ? NIGHT.boundary
            : /motorway|trunk|primary/i.test(id) ? NIGHT.major : NIGHT.road;
        set(id, 'line-color', c);
      } else if (l.type === 'symbol') {
        set(id, 'text-color', NIGHT.text);
        set(id, 'text-halo-color', NIGHT.halo);
        set(id, 'icon-opacity', 0.5);
      }
    }
  }

  function useRaster(mode) {
    if (vectorLayer && map.hasLayer(vectorLayer)) map.removeLayer(vectorLayer);
    if (!map.hasLayer(rasterLayer)) rasterLayer.addTo(map);
    const el = rasterLayer.getContainer();
    if (el) el.classList.toggle('muted', mode === 'muted');
    const box = $('baserail');
    box.disabled = true;
    box.closest('.sw').title = 'This browser cannot draw the vector background, so its railways cannot be hidden';
  }

  function applyBasemap(mode) {
    if (mode === 'none') {
      if (map.hasLayer(rasterLayer)) map.removeLayer(rasterLayer);
      if (vectorLayer && map.hasLayer(vectorLayer)) map.removeLayer(vectorLayer);
      return;
    }
    if (vectorFailed || typeof L.maplibreGL !== 'function') return useRaster(mode);
    if (map.hasLayer(rasterLayer)) map.removeLayer(rasterLayer);
    if (vectorLayer && vectorMode === mode) {
      if (!map.hasLayer(vectorLayer)) vectorLayer.addTo(map);
      return;
    }
    if (vectorLayer && map.hasLayer(vectorLayer)) map.removeLayer(vectorLayer);
    try {
      vectorLayer = L.maplibreGL({ style: VECTOR_STYLE[mode] || VECTOR_STYLE.muted, attribution: VECTOR_ATTR });
      vectorMode = mode;
      vectorLayer.addTo(map);
      const ml = vectorLayer.getMaplibreMap();
      // If the vector map has not come up within ten seconds - no WebGL,
      // OpenFreeMap down, a network that blocks it - fall back to pictures.
      const giveUp = setTimeout(() => { vectorFailed = true; useRaster(mode); }, 10000);
      ml.on('style.load', () => { clearTimeout(giveUp); if (mode === 'muted') darkenBase(ml); applyBaseRail(); });
      ml.on('error', e => {
        if (!ml.isStyleLoaded() && e && e.error && /style/i.test(String(e.error.message || ''))) {
          clearTimeout(giveUp); vectorFailed = true; useRaster(mode);
        }
      });
    } catch {
      vectorFailed = true;
      useRaster(mode);
    }
  }
  function applyRail(on) {
    if (on && !map.hasLayer(railLayer)) railLayer.addTo(map);
    if (!on && map.hasLayer(railLayer)) map.removeLayer(railLayer);
  }
  let basemap = 'muted', railOn = false;
  try {
    basemap = localStorage.getItem(MAP_KEY) || 'muted';
    railOn = localStorage.getItem(RAIL_KEY) === 'on';
  } catch { /* fine */ }
  $('basemap').value = basemap;
  $('railmap').checked = railOn;
  applyBasemap(basemap);
  applyRail(railOn);
  // In "how busy" mode, Underground stations get a soft disc in the same
  // colours: how busy each is now against its own usual busiest.
  const crowdLayer = L.layerGroup().addTo(map);
  let crowdTimer = null;
  async function refreshCrowd() {
    clearTimeout(crowdTimer);
    crowdLayer.clearLayers();
    if (colourBy !== 'busy') return;
    crowdTimer = setTimeout(refreshCrowd, 120000);
    if (map.getZoom() < 11) return;
    const d = await fetch('/api/crowding').then(r => r.json()).catch(() => null);
    if (!d || colourBy !== 'busy') return;
    for (const st of d.stations) {
      const lv = busyLevel(st.pct);
      if (!lv) continue;
      const m = L.circleMarker([st.lat, st.lon], { radius: 13, stroke: false, fillColor: lv.c, fillOpacity: 0.45, interactive: false });
      crowdLayer.addLayer(m);
      m.bringToBack();
    }
  }
  map.on('zoomend', () => { if (colourBy === 'busy') refreshCrowd(); });

  // Colour trains by punctuality or by how busy they are.
  function applyColourBy() {
    refreshCrowd();
    $('colourby').value = colourBy;
    $('legend-punctuality').hidden = colourBy !== 'punctuality';
    $('legend-busy').hidden = colourBy !== 'busy';
    $('busy-note').hidden = colourBy !== 'busy';
    for (const e of trains.values()) e.marker.setStyle({ fillColor: colourFor(e.data), color: ringFor(e.data) });
    let live = 0, typ = 0;
    for (const e of trains.values()) {
      if (Number.isFinite(e.data.load)) live++;
      else if (e.data.loadTyp) typ++;
    }
    $('busy-count').textContent = `Right now ${live.toLocaleString()} trains have a live figure and ${typ.toLocaleString()} a typical one, of ${trains.size.toLocaleString()}.`;
  }
  $('legend-busy').innerHTML = BUSY.map(b => `<li><i style="--c:${b.c}"></i>${b.name}</li>`).join('')
    + `<li><i class="typ" style="--c:${BUSY[2].c}"></i>Grey ring: typical for this train, not live</li>`
    + `<li><i style="--c:${NO_LOAD}"></i>No figure published</li>`
    + `<li><i class="halo" style="--c:${BUSY[1].c}"></i>Soft disc: how busy an Underground station is now</li>`;
  $('colourby').addEventListener('change', e => {
    colourBy = e.target.value;
    try { localStorage.setItem('traintracker.colourby', colourBy); } catch { /* fine */ }
    applyColourBy();
  });
  applyColourBy();
  setInterval(() => { if (colourBy === 'busy' && keyOpen) applyColourBy(); }, 10000);

  $('incidents-on').checked = showIncidents;
  $('incidents-on').addEventListener('change', e => {
    showIncidents = e.target.checked;
    try { localStorage.setItem(INCIDENT_KEY, showIncidents ? 'on' : 'off'); } catch { /* fine */ }
    drawIncidents();
  });

  $('basemap').addEventListener('change', e => {
    applyBasemap(e.target.value);
    try { localStorage.setItem(MAP_KEY, e.target.value); } catch { /* fine */ }
  });
  // Railways drawn into the background map itself: off, so the lines on the
  // map are only ours; back on from the key.
  const BASERAIL_KEY = 'traintracker.baserail';
  try { baseRailOn = localStorage.getItem(BASERAIL_KEY) === 'on'; } catch { /* fine */ }
  $('baserail').checked = baseRailOn;
  $('baserail').addEventListener('change', e => {
    baseRailOn = e.target.checked;
    applyBaseRail();
    try { localStorage.setItem(BASERAIL_KEY, baseRailOn ? 'on' : 'off'); } catch { /* fine */ }
  });
  $('railmap').addEventListener('change', e => {
    applyRail(e.target.checked);
    try { localStorage.setItem(RAIL_KEY, e.target.checked ? 'on' : 'off'); } catch { /* fine */ }
  });

  // ---- replay: the last 24 hours, once a minute ----
  const replayLayer = L.layerGroup();
  const rp = { on: false, hours: [], cache: new Map(), from: 0, to: 0, t: 0, playing: false, last: 0, markers: new Map() };
  const hourKey = ms => new Date(ms).toISOString().slice(0, 13);
  async function loadHour(key) {
    if (rp.cache.has(key)) return rp.cache.get(key);
    const p = fetch(`/api/replay/hour?h=${key}`).then(r => (r.ok ? r.json() : null)).catch(() => null);
    rp.cache.set(key, p);
    const d = await p;
    rp.cache.set(key, d);
    return d;
  }
  async function openReplay() {
    const r = await fetch('/api/replay/hours').then(x => x.json()).catch(() => null);
    if (!r || !r.hours.length) { alert('Nothing recorded yet: the server records a frame every minute, so try again in a few minutes.'); return; }
    rp.hours = r.hours;
    rp.from = Date.parse(`${r.hours[0]}:00:00Z`);
    rp.to = r.now;
    rp.on = true;
    rp.cache.clear();
    if (selectedId) select(null);
    closeStation();
    map.removeLayer(trainLayer);
    replayLayer.addTo(map);
    $('replay').hidden = false;
    document.body.classList.add('replaying');
    await seek(Math.max(rp.from, rp.to - 3 * 3600e3));
  }
  function closeReplay() {
    rp.on = false; rp.playing = false;
    replayLayer.clearLayers(); rp.markers.clear();
    map.removeLayer(replayLayer);
    trainLayer.addTo(map);
    $('replay').hidden = true;
    document.body.classList.remove('replaying');
    $('rp-play').innerHTML = '&#9654;';
  }
  async function seek(t) {
    rp.t = Math.max(rp.from, Math.min(rp.to, t));
    $('rp-slider').value = Math.round(((rp.t - rp.from) / (rp.to - rp.from || 1)) * 1000);
    $('rp-time').textContent = new Date(rp.t).toLocaleString('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' });
    const d = await loadHour(hourKey(rp.t));
    if (!d || !rp.on) { $('rp-note').textContent = d ? '' : ' · nothing recorded for this hour'; return; }
    // The two frames either side, the later one possibly in the next hour.
    let i = d.frames.findIndex(f => f[0] > rp.t);
    let f0, f1, info = d.info;
    if (i === -1) {
      f0 = d.frames[d.frames.length - 1];
      const n = rp.cache.get(hourKey(rp.t + 3600e3));
      f1 = n && n.frames ? n.frames[0] : null;
      if (n && n.info) info = { ...info, ...n.info };
    } else { f0 = d.frames[Math.max(0, i - 1)]; f1 = d.frames[i]; }
    if (!f0) return;
    $('rp-note').textContent = '';
    draw(f0, f1, info);
  }
  function draw(f0, f1, info) {
    const k = f1 && f1[0] > f0[0] ? Math.min(1, Math.max(0, (rp.t - f0[0]) / (f1[0] - f0[0]))) : 0;
    const next = new Map();
    if (f1) for (const r of f1[1]) next.set(r[0], r);
    const seen = new Set();
    const r0 = radius();
    let shown = 0;
    for (const row of f0[1]) {
      const [id, la, lo, late] = row;
      const meta = info[id] || [];
      const n = next.get(id);
      const lat = (n ? la + (n[1] - la) * k : la) / 1e4, lon = (n ? lo + (n[2] - lo) * k : lo) / 1e4;
      const t = { id, cat: meta[0], toc: meta[1], src: meta[2], colour: lift(meta[3]), hc: meta[4], var: late, from: { lat, lon } };
      if (!visible(t) || !onShownLines({ data: t, metrics: null })) continue;
      seen.add(id);
      shown++;
      let m = rp.markers.get(id);
      const fill = punctualityColour(t);
      if (!m) {
        m = L.circleMarker([lat, lon], { radius: r0, weight: 1.5, color: RING, fillOpacity: 0.95, fillColor: fill });
        m.bindTooltip(esc(`${t.hc || id}${late != null ? ` · ${late > 0 ? `+${late}` : 'on time'}` : ''}`), { direction: 'top' });
        rp.markers.set(id, m);
        replayLayer.addLayer(m);
      } else {
        m.setLatLng([lat, lon]);
        m.setStyle({ fillColor: fill });
      }
    }
    for (const [id, m] of rp.markers) if (!seen.has(id)) { replayLayer.removeLayer(m); rp.markers.delete(id); }
    $('rp-note').textContent = ` · ${shown.toLocaleString()} trains`;
  }
  function tickReplay(ts) {
    if (!rp.playing) return;
    const dt = rp.last ? (ts - rp.last) / 1000 : 0;
    rp.last = ts;
    const nextT = rp.t + dt * 1000 * Number($('rp-speed').value);
    if (nextT >= rp.to) { rp.playing = false; $('rp-play').innerHTML = '&#9654;'; seek(rp.to); return; }
    // Fetch ahead so the next hour is ready when the playhead gets there.
    loadHour(hourKey(nextT + 3600e3));
    seek(nextT).then(() => requestAnimationFrame(tickReplay));
  }
  $('replay-open').onclick = openReplay;
  $('rp-close').onclick = closeReplay;
  $('rp-play').onclick = () => {
    rp.playing = !rp.playing;
    $('rp-play').innerHTML = rp.playing ? '&#10074;&#10074;' : '&#9654;';
    if (rp.playing) { if (rp.t >= rp.to - 60e3) rp.t = rp.from; rp.last = 0; requestAnimationFrame(tickReplay); }
  };
  $('rp-slider').oninput = e => seek(rp.from + (e.target.value / 1000) * (rp.to - rp.from));

  // For the stats page: find a train, zoom in on it and follow it.
  window.trainTracker = {
    mode: () => mode,
    setMode: m => setMode(m),
    openStation: names => openStation(names),
    focusTrain(id) {
      const entry = trains.get(id);
      if (!entry) return false;
      select(id);
      map.setView(position(entry, now()), Math.max(map.getZoom(), 15));
      follow(id);
      return true;
    },
    hasTrain: id => trains.has(id),
    // For the journey planner.
    map, lift, busyLevel, BUSY,
    closeDetails() {
      closeStation();
      if (selectedId) select(null);
      if (selectedLine) selectLine(null);
      trainPanel.hidden = true;
    },
  };

  map.on('click', () => {
    if (performance.now() - layerClickAt < 100) return;   // a line or a train took it
    select(null);
    selectLine(null);
  });

  // ---------- websocket ----------
  let lastSummary = null;

  function connect() {
    const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
    ws.onmessage = ev => {
      const msg = JSON.parse(ev.data);
      if (msg.serverTime) clockOffset = msg.serverTime - Date.now();
      if (msg.type === 'hello') {
        const badge = $('mode');
        badge.className = 'badge ' + (msg.mode === 'live' ? 'live' : 'demo');
        badge.textContent = msg.mode === 'live' ? 'Live' : `Demo${msg.speed !== 1 ? ` ${msg.speed}×` : ''}`;
        badge.title = msg.feed === 'both' ? 'Receiving Darwin and Train Movements' : '';
        feed = msg.feed || 'trust';
        // Only the method line changes; the data credit is a licence
        // condition and stays put.
        const method = document.getElementById('method');
        if (method) {
          method.textContent = feed === 'both'
            ? 'Passenger trains from Darwin, with its forecast times; everything else, '
              + 'freight included, from Network Rail Train Movements. Positions are '
              + 'estimated between reports.'
            : feed === 'darwin'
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
    };
    ws.onclose = () => {
      const badge = $('mode');
      badge.className = 'badge down';
      badge.textContent = 'Reconnecting…';
      setTimeout(connect, 3000);
    };
  }
  // ---------- minimap: the whole of Great Britain, top of the right bar ----------
  // The ticked lines, every train as a dot, and a box for what the main map
  // is showing. Click or drag anywhere on it to take the main map there.
  const MINI_BOUNDS = [[49.85, -8.3], [60.9, 2.0]];
  let mini = null, miniView = null, miniDots = null, miniLineLayer = null;
  const miniDotFor = new Map();
  // Only size the minimap when it is on screen (it hides in the Map menu
  // on phones), or Leaflet works with a 0×0 map and gets lost.
  function fitMini() {
    if (!mini) return false;
    mini.invalidateSize();
    const sz = mini.getSize();
    if (!sz.x || !sz.y) return false;
    mini.fitBounds(MINI_BOUNDS, { padding: [4, 4] });
    return true;
  }
  function initMini() {
    const el = $('minimap');
    if (!el || mini) return;
    mini = L.map(el, {
      zoomControl: false, attributionControl: false, dragging: false, scrollWheelZoom: false,
      doubleClickZoom: false, boxZoom: false, keyboard: false, touchZoom: false, zoomSnap: 0,
      preferCanvas: true,
    });
    if (!fitMini()) mini.setView([54.5, -3], 4);
    const r = L.canvas({ padding: 0.1 });
    fetch('/uk-outline.json').then(x => x.json()).then(g => {
      L.geoJSON(g, { renderer: r, interactive: false,
        style: { color: '#2a4456', weight: 1, fillColor: '#0f2230', fillOpacity: 1 } }).addTo(mini).bringToBack();
    }).catch(() => { /* the lines and dots still show where things are */ });
    miniLineLayer = L.layerGroup().addTo(mini);
    miniDots = L.layerGroup().addTo(mini);
    miniView = L.rectangle(map.getBounds(), {
      renderer: r, interactive: false, color: '#ffb81c', weight: 1.5, fillColor: '#ffb81c', fillOpacity: 0.12,
    }).addTo(mini);
    // Zoomed right in, the box is smaller than a dot: a ring marks the spot.
    const miniHere = L.circleMarker(map.getCenter(), {
      renderer: r, interactive: false, radius: 7, color: '#ffb81c', weight: 2, fill: false,
    }).addTo(mini);
    const syncView = () => {
      if (!mini.getSize().x) return;
      miniView.setBounds(map.getBounds());
      miniHere.setLatLng(map.getCenter());
      const sz = mini.latLngToContainerPoint(map.getBounds().getNorthEast())
        .subtract(mini.latLngToContainerPoint(map.getBounds().getSouthWest()));
      miniHere.setStyle({ opacity: Math.abs(sz.x) < 16 ? 1 : 0 });
    };
    syncView();
    // Click or drag on the minimap: the main map follows the pointer.
    let dragging = false;
    const goTo = ev => {
      const ll = mini.mouseEventToLatLng(ev);
      if (followId) follow(null);
      map.panTo(ll, { animate: !dragging, duration: 0.4 });
    };
    el.addEventListener('pointerdown', ev => {
      dragging = true; el.setPointerCapture(ev.pointerId);
      // From far out, a click means "show me round here".
      if (map.getZoom() < 8) map.setView(mini.mouseEventToLatLng(ev), 10);
      else goTo(ev);
    });
    el.addEventListener('pointermove', ev => { if (dragging) goTo(ev); });
    const stop = () => { dragging = false; };
    el.addEventListener('pointerup', stop);
    el.addEventListener('pointercancel', stop);
    map.on('move zoom', syncView);
    new ResizeObserver(() => { if (fitMini()) syncView(); }).observe(el);
    miniLines();
    miniTrains();
    setInterval(miniTrains, 2000);
  }
  function miniLines() {
    if (!miniLineLayer) return;
    miniLineLayer.clearLayers();
    for (const [id, o] of lineObjs) {
      if (!shownLines.has(id)) continue;
      for (const p of o.polys) {
        L.polyline(p.getLatLngs(), { color: o.def.colour, weight: 1, opacity: 0.55, interactive: false }).addTo(miniLineLayer);
      }
    }
  }
  function miniTrains() {
    if (!mini) return;
    const seen = new Set();
    for (const [id, e] of trains) {
      if (!trainLayer.hasLayer(e.marker)) continue;
      seen.add(id);
      const ll = e.shown || e.marker.getLatLng();
      let d = miniDotFor.get(id);
      if (!d) {
        d = L.circleMarker(ll, { radius: 1.6, stroke: false, fillOpacity: 0.95, interactive: false });
        miniDots.addLayer(d);
        miniDotFor.set(id, d);
      } else d.setLatLng(ll);
      d.setStyle({ fillColor: colourFor(e.data) });
    }
    for (const [id, d] of miniDotFor) if (!seen.has(id)) { miniDots.removeLayer(d); miniDotFor.delete(id); }
  }
  // Quick jumps to the places people most often want.
  const JUMPS = {
    london: [[51.40, -0.42], [51.62, 0.12]], birmingham: [[52.38, -2.05], [52.58, -1.7]],
    manchester: [[53.38, -2.4], [53.56, -2.1]], leeds: [[53.72, -1.7], [53.86, -1.42]],
    glasgow: [[55.78, -4.45], [55.92, -4.1]], edinburgh: [[55.88, -3.35], [56.0, -3.05]],
    cardiff: [[51.42, -3.3], [51.55, -3.08]], uk: [[49.9, -6.5], [58.7, 1.8]],
  };
  for (const b of document.querySelectorAll('#jumps [data-jump]')) {
    b.addEventListener('click', () => {
      const box = JUMPS[b.dataset.jump];
      if (!box) return;
      if (followId) follow(null);
      map.flyToBounds(box, { duration: 0.9 });
    });
  }
  initMini();
  // On narrow screens there is no right bar, so the minimap and its quick
  // jumps move into the Map menu, and back again when there is room.
  {
    const narrow = window.matchMedia('(max-width: 860px)');
    const miniBox = document.querySelector('.mini');
    const side = $('side');
    const place = () => {
      if (!miniBox) return;
      if (narrow.matches) $('key-mini').appendChild(miniBox);
      else side.insertBefore(miniBox, side.firstChild);
      setTimeout(fitMini, 0);
    };
    narrow.addEventListener('change', place);
    place();
    // The menu was hidden while the minimap was measured: size it on opening.
    $('key-toggle').addEventListener('click', () => setTimeout(() => {
      if (narrow.matches) fitMini();
    }, 0));
    // A jump from the menu closes it, so the map is in view.
    for (const b of document.querySelectorAll('#jumps [data-jump]')) {
      b.addEventListener('click', () => {
        if (narrow.matches && !$('key').classList.contains('collapsed')) $('key-toggle').click();
      });
    }
  }

  // ---------- buses (Bus Open Data Service) ----------
  // Like trains, buses only show on the routes ticked in the line list (and
  // the route open in the panel). The server only fetches those routes, so a
  // few ticked routes cost little however many buses run in the country.
  // Drawn as red badges with the route number close up, small squares
  // further out; they glide between updates (every 30 seconds or so).
  const BUS_MAX_ROUTES = 40;
  const busLayer = L.layerGroup().addTo(map);
  const busMarks = new Map();
  let busTimer = null, busReq = 0;
  const busNote = t => { const el = $('buses-note'); if (el) el.textContent = t; };
  const OCC_WORDS = { seatsAvailable: 'Seats available', standingAvailable: 'Standing room only', full: 'Full' };
  function busIcon(b, z) {
    const close = z >= 12;
    const lv = Number.isFinite(b.pct) ? busyLevel(b.pct) : null;
    const ring = colourBy === 'busy' && lv ? `box-shadow:0 0 0 2px ${lv.c};` : '';
    return L.divIcon({
      className: 'bus-icon',
      html: close ? `<span class="bus-pill" style="${ring}">${esc(b.line || '?')}</span>` : `<span class="bus-dot" style="${ring}"></span>`,
      iconSize: close ? null : [10, 10],
      iconAnchor: close ? [18, 10] : [5, 5],
    });
  }
  function busTip(b) {
    const ago = Math.max(0, Math.round((Date.now() - b.t) / 1000));
    return `<b>Bus ${esc(b.line || '')}</b>${b.dest ? ` to ${esc(b.dest)}` : ''}<br><span class="tip-sub">${esc(b.op || '')}${
      b.occ ? ` · ${esc(OCC_WORDS[b.occ] || b.occ)}` : ''} · ${ago < 90 ? `${ago} s ago` : `${Math.round(ago / 60)} min ago`}</span>`;
  }
  // The bus routes whose buses are wanted: ticked ones, plus the open one.
  function wantedBusRoutes() {
    const ids = [];
    const open = selectedLine && lineObjs.get(selectedLine);
    if (open && open.def.lazy) ids.push(String(open.def.bus));
    for (const id of shownLines) {
      const o = lineObjs.get(id);
      if (o && o.def.lazy && !ids.includes(String(o.def.bus))) ids.push(String(o.def.bus));
    }
    return ids;
  }
  function clearBuses() { busLayer.clearLayers(); busMarks.clear(); busCount = 0; updateCounts(); }
  // Street level in Bus mode: every bus in view, as well as the ticked routes'.
  const BUS_AREA_ZOOM = 15;
  const wantArea = () => mode === 'bus' && map.getZoom() >= BUS_AREA_ZOOM;
  async function loadBuses() {
    clearTimeout(busTimer);
    const all = wantedBusRoutes();
    const area = wantArea();
    if (!all.length && !area) {
      busReq++; clearBuses();
      busNote(mode === 'bus' ? 'tick a route, or zoom in to street level to see every bus nearby' : 'tick bus routes in Lines to see their buses');
      return;
    }
    busTimer = setTimeout(loadBuses, 15000);
    const ids = all.slice(0, BUS_MAX_ROUTES);
    const mine = ++busReq;
    const b = map.getBounds();
    const get = u => fetch(u).then(r => r.json());
    let d, a;
    try {
      [d, a] = await Promise.all([
        ids.length ? get(`/api/buses?lines=${encodeURIComponent(ids.join(','))}`) : null,
        area ? get(`/api/buses/area?bbox=${[b.getWest(), b.getSouth(), b.getEast(), b.getNorth()].map(x => x.toFixed(4)).join(',')}`) : null,
      ]);
    } catch { busNote('could not reach the server'); return; }
    if (mine !== busReq) return;
    if ((d && !d.enabled) || (a && !a.enabled)) { clearBuses(); busNote('needs a free Bus Open Data key on the server'); return; }
    // Something the server is still fetching: look again shortly rather than in 15 s.
    if ((d && d.pending) || (a && a.pending)) { clearTimeout(busTimer); busTimer = setTimeout(loadBuses, 3000); }
    const list = [];
    const seenIds = new Set();
    let onRoutes = 0;
    if (d) {
      const want = new Set(ids.map(x => x.toLowerCase()));
      for (const id of ids) { const o = lineObjs.get(`bus-${id}`); if (o && o.def.night) want.add(o.def.night); }
      for (const x of d.buses) if (want.has(String(x.line).toLowerCase())) { list.push(x); seenIds.add(x.id); onRoutes++; }
    }
    let nearby = 0;
    if (a && a.buses) for (const x of a.buses) if (!seenIds.has(x.id)) { list.push(x); seenIds.add(x.id); nearby++; }
    const more = all.length > ids.length ? ` (first ${ids.length} of ${all.length} routes)` : '';
    const bits = [];
    if (ids.length) bits.push(onRoutes ? `${onRoutes} on ${ids.length === 1 ? 'the ticked route' : 'ticked routes'}${more}` : d && d.at ? `none on ticked routes${more}` : 'loading…');
    if (area) bits.push(a && a.tooWide ? 'zoom in further for every bus nearby' : `${nearby} ${ids.length ? 'more ' : ''}nearby`);
    else if (mode === 'bus') bits.push('zoom in for every bus nearby');
    busNote(bits.join(', '));
    const z = map.getZoom();
    for (const x of list) {
      let m = busMarks.get(x.id);
      if (!m) {
        m = L.marker([x.lat, x.lon], { icon: busIcon(x, z), keyboard: false, zIndexOffset: 400 });
        m.bindTooltip('', { direction: 'top', offset: [0, -8], className: 'line-tip' });
        m.addTo(busLayer);
        busMarks.set(x.id, m);
      } else {
        m.setLatLng([x.lat, x.lon]);
        if ((z >= 12) !== m._close || m._pct !== x.pct || m._line !== x.line) m.setIcon(busIcon(x, z));
      }
      m._close = z >= 12; m._pct = x.pct; m._line = x.line;
      m.setTooltipContent(busTip(x));
    }
    for (const [id, m] of busMarks) if (!seenIds.has(id)) { busLayer.removeLayer(m); busMarks.delete(id); }
    busCount = busMarks.size; updateCounts();
  }
  // Ticking or unticking several routes at once: one fetch.
  let busSoon = null;
  busKick = () => { clearTimeout(busSoon); busSoon = setTimeout(loadBuses, 150); };
  try { localStorage.removeItem('traintracker.buses'); } catch { /* fine */ }
  // No gliding while the map itself moves; close up, badges with the number.
  map.on('zoomstart movestart', () => map.getContainer().classList.add('bus-still'));
  map.on('zoomend moveend', () => {
    setTimeout(() => map.getContainer().classList.remove('bus-still'), 50);
    const z = map.getZoom();
    for (const m of busMarks.values()) if ((z >= 12) !== m._close) { m._close = z >= 12; m.setIcon(busIcon({ line: m._line, pct: m._pct }, z)); }
    // Moving at street level (or zooming in or out of it): the buses in the new view.
    const areaNow = wantArea();
    if (areaNow || areaWas) { clearTimeout(busSoon); busSoon = setTimeout(loadBuses, 400); }
    areaWas = areaNow;
  });
  let areaWas = false;
  loadBuses();

  // ---------- the console header: clock and network figures ----------
  const clockFmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  function tickClock() {
    const el = $('clock');
    if (!el) return;
    const t = new Date(now());
    el.textContent = clockFmt.format(t);
    el.dateTime = t.toISOString();
  }
  tickClock();
  setInterval(tickClock, 1000);

  const compactN = n => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}m` : n >= 1e4 ? `${Math.round(n / 1e3)}k` : n.toLocaleString('en-GB'));
  async function refreshKpis() {
    const d = await fetch('/api/kpis').then(r => (r.ok ? r.json() : null)).catch(() => null);
    if (!d) return;
    const ppm = d.rtppm && d.rtppm.national;
    const ppmEl = $('kpi-ppm');
    if (ppm && Number.isFinite(ppm.ppm)) {
      ppmEl.textContent = `${ppm.ppm}%`;
      ppmEl.dataset.rag = ppm.rag || '';
      ppmEl.title = `${ppm.onTime.toLocaleString()} of ${ppm.total.toLocaleString()} trains so far today arrived within 5 minutes `
        + '(10 for long distance). Network Rail\'s Public Performance Measure.';
    }
    const inc = Array.isArray(d.incidents) ? d.incidents.filter(i => !i.planned) : null;
    if (inc) {
      $('kpi-alerts').textContent = inc.length.toLocaleString();
      $('kpi-alerts').dataset.level = inc.length ? 'warn' : 'ok';
    }
    // National Rail's count already includes the Overground and Elizabeth
    // line, so only the Underground and DLR are added to it.
    const modes = d.passengers && d.passengers.modes;
    if (modes) {
      const sum = modes.filter(m => ['rail', 'underground', 'dlr'].includes(m.key) && Number.isFinite(m.soFar))
        .reduce((a, m) => a + m.soFar, 0);
      if (sum) {
        $('kpi-pax').textContent = compactN(sum);
        $('kpi-pax').title = 'Estimated journeys so far today on National Rail, the Underground and the DLR, '
          + 'from annual totals spread over a typical day.';
      }
    }
  }
  refreshKpis();
  setInterval(refreshKpis, 60000);
  // The figures open the stats page they come from.
  for (const el of document.querySelectorAll('.kpis [data-open-stats]')) {
    el.addEventListener('click', () => $('stats-open').click());
  }

  connect();
})();
