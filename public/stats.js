// The stats page: a full-screen dashboard over the map. Five tabs:
//   Today      how today compares with a usual day at this hour
//   Over time  the network over a week, a month, a quarter or a year
//   Operators  each train company over the same period, and its own page
//   London     how reliable each line has been, and its own page
//   Daily journeys  trains counted by line
// The server keeps a record of every day (src/trends.js); this draws it.
// Charts are plain SVG drawn here, so there is nothing extra to download.
(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const NS = 'http://www.w3.org/2000/svg';

  // Categorical slots, dark steps, validated against the card surface.
  const C = { blue: '#338ced', orange: '#e76624', aqua: '#00a888', yellow: '#d28e05' };
  // Status colours: kept for service state only, always with an icon and words.
  const S = { good: '#0aac23', warning: '#fbb315', serious: '#f18a59', critical: '#dc3c3d', night: '#4a6072' };

  // How busy, as on the map: one blue, dim to bright.
  const BUSY = [
    { name: 'Plenty of seats', c: '#2f6fb8' }, { name: 'Some seats free', c: '#4f98e6' },
    { name: 'Busy', c: '#8cc0f5' }, { name: 'Very busy', c: '#dcecff' },
  ];
  const band = pct => (pct <= 29 ? 0 : pct <= 59 ? 1 : pct <= 84 ? 2 : 3);
  // A bar split by how many trains are at each busy level.
  function busyBar(bands) {
    const n = bands.reduce((a, b) => a + b, 0);
    if (!n) return '<div class="xp-bar empty"></div>';
    return `<div class="xp-bar" role="img" aria-label="${bands.map((c, i) => `${c} ${BUSY[i].name.toLowerCase()}`).join(', ')}">${
      bands.map((c, i) => (c ? `<span style="flex:${c};background:${BUSY[i].c}" title="${c} ${esc(BUSY[i].name.toLowerCase())}"></span>` : '')).join('')}</div>`;
  }
  function openOnMap(id) {
    if (!id || !window.trainTracker) return;
    close();
    window.trainTracker.focusTrain(id);
  }

  let data = null, tab = 'today', timer = null, stations = null, allPlaces = null;
  const overlay = $('stats');

  // ---------- small helpers ----------
  const hhmm = t => new Date(t).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' });
  const day = t => new Date(t).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'Europe/London' });
  const num = n => (n == null ? '–' : Number(n).toLocaleString('en-GB'));
  function londonMidnight(now = Date.now()) {
    const p = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle: 'h23' })
      .formatToParts(new Date(now)).reduce((o, x) => (o[x.type] = +x.value, o), {});
    return now - ((p.hour * 60 + p.minute) * 60 + p.second) * 1000 - (now % 1000);
  }
  const svg = (tag, attrs = {}) => {
    const e = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    return e;
  };
  const niceMax = v => {
    if (v <= 0) return 1;
    const p = Math.pow(10, Math.floor(Math.log10(v)));
    for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;
    return 10 * p;
  };
  const compact = n => (Math.abs(n) >= 1e6 ? `${(n / 1e6).toFixed(1)}m`
    : Math.abs(n) >= 10000 ? `${Math.round(n / 1000)}k` : num(Math.round(n)));

  // One tooltip, shared.
  const tip = document.createElement('div');
  tip.className = 'st-tip';
  tip.hidden = true;
  document.body.appendChild(tip);
  function showTip(html, x, y) {
    tip.innerHTML = html;
    tip.hidden = false;
    const r = tip.getBoundingClientRect();
    let left = x + 14, top = y + 14;
    if (left + r.width > innerWidth - 8) left = x - r.width - 14;
    if (top + r.height > innerHeight - 8) top = y - r.height - 14;
    tip.style.left = `${left}px`;
    tip.style.top = `${top}px`;
  }
  const hideTip = () => { tip.hidden = true; };

  // A card: title, subtitle, the chart, and a table of the same numbers
  // behind a toggle so no value is only reachable by hovering.
  function card(title, sub, body, table, cls = '') {
    const c = document.createElement('section');
    c.className = `st-card ${cls}`;
    c.innerHTML = `<header><div><h3>${esc(title)}</h3>${sub ? `<p>${esc(sub)}</p>` : ''}</div>
      ${table ? '<button type="button" class="st-tbtn" aria-pressed="false">Table</button>' : ''}</header>`;
    const holder = document.createElement('div');
    holder.className = 'st-body';
    if (typeof body === 'function') requestAnimationFrame(() => body(holder));
    else if (body) holder.appendChild(body);
    c.appendChild(holder);
    if (table) {
      const t = document.createElement('div');
      t.className = 'st-table';
      t.hidden = true;
      t.innerHTML = `<table><thead><tr>${table.head.map(h => `<th>${esc(h)}</th>`).join('')}</tr></thead>
        <tbody>${table.rows.map(r => `<tr>${r.map(v => `<td>${esc(v)}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
      c.appendChild(t);
      const b = c.querySelector('.st-tbtn');
      b.onclick = () => {
        const on = t.hidden;
        t.hidden = !on; holder.hidden = on;
        b.setAttribute('aria-pressed', String(on));
        b.textContent = on ? 'Chart' : 'Table';
      };
    }
    return c;
  }
  const empty = text => {
    const d = document.createElement('p');
    d.className = 'st-empty';
    d.textContent = text;
    return d;
  };

  // ---------- charts ----------

  // A time-series line chart, with a crosshair that reads every series.
  function lineChart(host, { series, from, to, yMin = 0, yMax, yFmt = v => v, height = 220, wash = false }) {
    const W = Math.max(280, host.clientWidth), H = height;
    const m = { l: 40, r: series.length > 1 ? 70 : 16, t: 10, b: 26 };
    const pw = W - m.l - m.r, ph = H - m.t - m.b;
    const all = series.flatMap(s => s.points.map(p => p[1])).filter(Number.isFinite);
    // Four gridlines on round numbers: the step is nice, not just the top.
    const top = yMax ?? niceMax(Math.max(...all, 1) / 4) * 4;
    const x = t => m.l + ((t - from) / (to - from)) * pw;
    const y = v => m.t + ph - ((v - yMin) / (top - yMin)) * ph;
    const root = svg('svg', { width: W, height: H, viewBox: `0 0 ${W} ${H}`, class: 'st-svg', role: 'img' });

    // Recessive grid on round steps.
    const stepY = niceMax((top - yMin) / 4);
    for (let v = yMin, i = 0; v <= top + 1e-9; v += stepY, i++) {
      root.append(svg('line', { x1: m.l, x2: W - m.r, y1: y(v), y2: y(v), class: i ? 'grid' : 'axis' }));
      const lab = svg('text', { x: m.l - 6, y: y(v) + 4, class: 'tick', 'text-anchor': 'end' });
      lab.textContent = yFmt(v);
      root.append(lab);
    }
    // Hours along the bottom.
    const span = to - from, step = span > 18 * 3600e3 ? 3 * 3600e3 : span > 6 * 3600e3 ? 2 * 3600e3 : 3600e3;
    for (let t = Math.ceil(from / step) * step; t <= to; t += step) {
      const lab = svg('text', { x: x(t), y: H - 6, class: 'tick', 'text-anchor': 'middle' });
      lab.textContent = hhmm(t);
      root.append(lab);
    }

    for (const s of series) {
      const pts = s.points.filter(p => Number.isFinite(p[1]));
      if (!pts.length) continue;
      const d = pts.map((p, i) => `${i ? 'L' : 'M'}${x(p[0]).toFixed(1)},${y(p[1]).toFixed(1)}`).join('');
      if (wash) {
        root.append(svg('path', {
          d: `${d}L${x(pts[pts.length - 1][0]).toFixed(1)},${y(yMin)}L${x(pts[0][0]).toFixed(1)},${y(yMin)}Z`,
          fill: s.color, 'fill-opacity': 0.12, stroke: 'none',
        }));
      }
      root.append(svg('path', { d, fill: 'none', stroke: s.color, 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }));
      const last = pts[pts.length - 1];
      root.append(svg('circle', { cx: x(last[0]), cy: y(last[1]), r: 4, fill: s.color, stroke: 'var(--st-card)', 'stroke-width': 2 }));
      if (series.length > 1) {
        const lab = svg('text', { x: x(last[0]) + 8, y: y(last[1]) + 4, class: 'end' });
        lab.textContent = s.name;
        root.append(lab);
      }
    }
    // Direct labels can collide when lines meet: nudge them apart.
    if (series.length > 1) {
      const labs = [...root.querySelectorAll('text.end')].sort((a, b) => a.getAttribute('y') - b.getAttribute('y'));
      for (let i = 1; i < labs.length; i++) {
        const prev = +labs[i - 1].getAttribute('y'), cur = +labs[i].getAttribute('y');
        if (cur - prev < 13) labs[i].setAttribute('y', prev + 13);
      }
    }

    // Crosshair.
    const cross = svg('line', { y1: m.t, y2: m.t + ph, class: 'cross', visibility: 'hidden' });
    root.append(cross);
    const dots = series.map(s => {
      const c = svg('circle', { r: 4, fill: s.color, stroke: 'var(--st-card)', 'stroke-width': 2, visibility: 'hidden' });
      root.append(c);
      return c;
    });
    const hit = svg('rect', { x: m.l, y: m.t, width: pw, height: ph, fill: 'transparent' });
    root.append(hit);
    const times = [...new Set(series.flatMap(s => s.points.map(p => p[0])))].sort((a, b) => a - b);
    hit.addEventListener('pointermove', e => {
      if (!times.length) return;
      const r = root.getBoundingClientRect();
      const t = from + ((e.clientX - r.left - m.l) / pw) * (to - from);
      let best = times[0];
      for (const tt of times) if (Math.abs(tt - t) < Math.abs(best - t)) best = tt;
      cross.setAttribute('x1', x(best)); cross.setAttribute('x2', x(best));
      cross.setAttribute('visibility', 'visible');
      let rows = '';
      series.forEach((s, i) => {
        const p = s.points.find(q => q[0] === best);
        if (!p || !Number.isFinite(p[1])) { dots[i].setAttribute('visibility', 'hidden'); return; }
        dots[i].setAttribute('cx', x(best)); dots[i].setAttribute('cy', y(p[1]));
        dots[i].setAttribute('visibility', 'visible');
        rows += `<div class="row"><i style="background:${s.color}"></i><b>${esc(yFmt(p[1]))}</b><span>${esc(s.name)}</span></div>`;
      });
      showTip(`<div class="when">${hhmm(best)}</div>${rows}`, e.clientX, e.clientY);
    });
    hit.addEventListener('pointerleave', () => {
      cross.setAttribute('visibility', 'hidden');
      dots.forEach(d => d.setAttribute('visibility', 'hidden'));
      hideTip();
    });
    host.appendChild(root);
    if (series.length > 1) {
      const lg = document.createElement('div');
      lg.className = 'st-legend';
      lg.innerHTML = series.map(s => `<span><i class="ln" style="background:${s.color}"></i>${esc(s.name)}</span>`).join('');
      host.appendChild(lg);
    }
  }

  // Horizontal bars, value at the tip. `parts` stacks segments with a
  // surface gap between them.
  function barChart(host, { rows, max, fmt = v => v, colors, names, onClick }) {
    const W = Math.max(280, host.clientWidth);
    const labelW = Math.min(190, Math.round(W * (W < 460 ? 0.46 : 0.36))), valW = 54, rowH = 26, barH = 14;
    const H = rows.length * rowH + 6;
    const top = max ?? niceMax(Math.max(...rows.map(r => r.parts.reduce((a, b) => a + b, 0)), 1));
    const pw = W - labelW - valW - 8;
    const root = svg('svg', { width: W, height: H, viewBox: `0 0 ${W} ${H}`, class: 'st-svg' });
    root.append(svg('line', { x1: labelW, x2: labelW, y1: 0, y2: H, class: 'axis' }));
    rows.forEach((r, i) => {
      const cy = i * rowH + rowH / 2 + 3;
      const lab = svg('text', { x: labelW - 8, y: cy + 4, class: 'lab', 'text-anchor': 'end' });
      lab.textContent = r.label.length > 26 ? `${r.label.slice(0, 25)}…` : r.label;
      root.append(lab);
      let x0 = labelW;
      const g = svg('g', { class: 'bar' });
      r.parts.forEach((v, k) => {
        if (!(v > 0)) return;
        const w = Math.max(2, (v / top) * pw - (k < r.parts.length - 1 ? 2 : 0));
        const last = r.parts.slice(k + 1).every(q => !(q > 0));
        // Square at the baseline, 4px round at the data end.
        const rad = last ? Math.min(4, w / 2) : 0;
        const yy = cy - barH / 2;
        const d = `M${x0},${yy}h${w - rad}${rad ? `a${rad},${rad} 0 0 1 ${rad},${rad}v${barH - 2 * rad}a${rad},${rad} 0 0 1 -${rad},${rad}` : `v${barH}`}h-${w - rad}Z`;
        g.append(svg('path', { d, fill: (k === 0 && r.color) || colors[k] }));
        x0 += w + 2;
      });
      // Bigger than the bar, so it is easy to land on.
      const hit = svg('rect', { x: 0, y: i * rowH, width: W, height: rowH, fill: 'transparent' });
      g.append(hit);
      hit.addEventListener('pointermove', e => {
        g.classList.add('hot');
        showTip(r.tip || `<b>${esc(fmt(r.value))}</b> ${esc(r.label)}`, e.clientX, e.clientY);
      });
      hit.addEventListener('pointerleave', () => { g.classList.remove('hot'); hideTip(); });
      if (onClick) { hit.style.cursor = 'pointer'; hit.addEventListener('click', () => onClick(r)); }
      root.append(g);
      const val = svg('text', { x: x0 + 6, y: cy + 4, class: 'val' });
      val.textContent = fmt(r.value);
      root.append(val);
    });
    host.appendChild(root);
    if (names && names.length > 1) {
      const lg = document.createElement('div');
      lg.className = 'st-legend';
      lg.innerHTML = names.map((n, k) => `<span><i style="background:${colors[k]}"></i>${esc(n)}</span>`).join('');
      host.appendChild(lg);
    }
  }

  // Columns by hour of the day.
  function columnChart(host, { values, fmt, color, label, ticks, minTop = 1 }) {
    const W = Math.max(280, host.clientWidth), H = 170;
    const m = { l: 34, r: 8, t: 14, b: 22 };
    const pw = W - m.l - m.r, ph = H - m.t - m.b;
    const top = niceMax(Math.max(...values.map(v => v ?? 0), minTop));
    const root = svg('svg', { width: W, height: H, viewBox: `0 0 ${W} ${H}`, class: 'st-svg' });
    for (let i = 0; i <= 2; i++) {
      const v = (top * i) / 2, yy = m.t + ph - (v / top) * ph;
      root.append(svg('line', { x1: m.l, x2: W - m.r, y1: yy, y2: yy, class: i ? 'grid' : 'axis' }));
      const t = svg('text', { x: m.l - 6, y: yy + 4, class: 'tick', 'text-anchor': 'end' });
      t.textContent = fmt(v);
      root.append(t);
    }
    const band = pw / values.length, bw = Math.min(24, band - 3);
    values.forEach((v, h) => {
      const xx = m.l + h * band + (band - bw) / 2;
      const tk = ticks ? ticks(h) : (h % 3 === 0 ? String(h).padStart(2, '0') : null);
      if (tk) {
        const t = svg('text', { x: xx + bw / 2, y: H - 6, class: 'tick', 'text-anchor': 'middle' });
        t.textContent = tk;
        root.append(t);
      }
      if (v == null) return;
      const hgt = Math.max(2, (Math.max(0, v) / top) * ph), yy = m.t + ph - hgt, rad = Math.min(4, bw / 2, hgt);
      const g = svg('g', { class: 'bar' });
      g.append(svg('path', {
        d: `M${xx},${m.t + ph}v-${hgt - rad}a${rad},${rad} 0 0 1 ${rad},-${rad}h${bw - 2 * rad}a${rad},${rad} 0 0 1 ${rad},${rad}v${hgt - rad}Z`,
        fill: color,
      }));
      const hit = svg('rect', { x: m.l + h * band, y: m.t, width: band, height: ph, fill: 'transparent' });
      g.append(hit);
      hit.addEventListener('pointermove', e => { g.classList.add('hot'); showTip(`<b>${esc(fmt(v))}</b> ${esc(label(h))}`, e.clientX, e.clientY); });
      hit.addEventListener('pointerleave', () => { g.classList.remove('hot'); hideTip(); });
      root.append(g);
    });
    host.appendChild(root);
  }

  // Each journey as a dot: when it was due, how late it arrived.
  function journeyDots(host, recs, onTimeMin) {
    const W = Math.max(280, host.clientWidth), H = 200;
    const m = { l: 40, r: 12, t: 12, b: 26 };
    const pw = W - m.l - m.r, ph = H - m.t - m.b;
    const pts = recs.filter(r => r.arr && (r.arrLate != null || r.cancelled));
    const from = Math.min(...pts.map(r => r.arr)), to = Math.max(...pts.map(r => r.arr), from + 3600e3);
    const lates = pts.filter(r => !r.cancelled).map(r => r.arrLate);
    const lo = Math.min(0, ...lates), hi = niceMax(Math.max(onTimeMin * 2, ...lates));
    const x = t => m.l + ((t - from) / (to - from)) * pw;
    const y = v => m.t + ph - ((v - lo) / (hi - lo)) * ph;
    const root = svg('svg', { width: W, height: H, viewBox: `0 0 ${W} ${H}`, class: 'st-svg' });
    // The on-time band, as a quiet wash.
    root.append(svg('rect', { x: m.l, y: y(onTimeMin), width: pw, height: y(Math.max(lo, -5)) - y(onTimeMin), class: 'band' }));
    for (const v of [lo, 0, onTimeMin, hi].filter((v, i, a) => a.indexOf(v) === i)) {
      root.append(svg('line', { x1: m.l, x2: W - m.r, y1: y(v), y2: y(v), class: v === 0 ? 'axis' : 'grid' }));
      const t = svg('text', { x: m.l - 6, y: y(v) + 4, class: 'tick', 'text-anchor': 'end' });
      t.textContent = v > 0 ? `+${v}` : String(v);
      root.append(t);
    }
    const multiDay = to - from > 30 * 3600e3;
    for (let i = 0; i <= 4; i++) {
      const t = from + ((to - from) * i) / 4;
      const lab = svg('text', { x: x(t), y: H - 6, class: 'tick', 'text-anchor': i === 0 ? 'start' : i === 4 ? 'end' : 'middle' });
      lab.textContent = multiDay ? day(t) : hhmm(t);
      root.append(lab);
    }
    for (const r of pts) {
      const g = svg('g', { class: 'dot' });
      const cy = r.cancelled ? m.t + 4 : y(r.arrLate);
      if (r.cancelled) {
        // A cross along the top: cancelled, not a delay value.
        const cx = x(r.arr);
        g.append(svg('path', { d: `M${cx - 4},${cy - 4}l8,8m0,-8l-8,8`, stroke: S.critical, 'stroke-width': 2, 'stroke-linecap': 'round' }));
      } else {
        g.append(svg('circle', { cx: x(r.arr), cy, r: 4, fill: r.arrLate > onTimeMin ? C.orange : C.blue, stroke: 'var(--st-card)', 'stroke-width': 2 }));
      }
      const hit = svg('circle', { cx: x(r.arr), cy, r: 12, fill: 'transparent' });
      g.append(hit);
      hit.addEventListener('pointermove', e => showTip(`<div class="when">${esc(day(r.dep || r.arr))} · ${hhmm(r.dep || r.arr)} → ${hhmm(r.arr)}</div>
        <b>${r.cancelled ? 'Cancelled' : r.arrLate <= 0 ? 'On time' : `${r.arrLate} min late`}</b> <span>${esc(r.toc || '')}</span>`, e.clientX, e.clientY));
      hit.addEventListener('pointerleave', hideTip);
      root.append(g);
    }
    host.appendChild(root);
    const lg = document.createElement('div');
    lg.className = 'st-legend';
    lg.innerHTML = `<span><i class="dt" style="background:${C.blue}"></i>Within ${onTimeMin} min</span>
      <span><i class="dt" style="background:${C.orange}"></i>Later than that</span>
      <span><b style="color:${S.critical}">✕</b> Cancelled</span>`;
    host.appendChild(lg);
  }

  // ---------- tabs ----------

  function tiles(list) {
    const d = document.createElement('div');
    d.className = 'st-tiles';
    d.innerHTML = list.map(t => `<div class="st-tile">
      <span class="lab">${esc(t.label)}</span>
      <span class="big">${esc(t.value)}${t.unit ? `<small>${esc(t.unit)}</small>` : ''}</span>
      ${t.html || ''}
      ${t.note ? `<span class="note">${esc(t.note)}</span>` : ''}
</div>`).join('');
    return d;
  }

  // ---------- the record over time ----------

  // Fetched once and kept for a minute; drawn from what is held while a
  // fresher copy is fetched.
  const held = new Map();
  function get(url) {
    const h = held.get(url) || {};
    if (!h.busy && (!h.at || Date.now() - h.at > (h.data ? 60000 : 10000))) {
      h.busy = true;
      held.set(url, h);
      fetch(url).then(r => (r.ok ? r.json() : null)).catch(() => null).then(d => {
        const changed = !h.data || (d && JSON.stringify(d) !== JSON.stringify(h.data));
        h.busy = false; h.at = Date.now();
        if (d) h.data = d; else h.failed = true;
        if (changed && !overlay.hidden && h.wanted === view()) redraw();
      });
    }
    h.wanted = view();
    return h.data || null;
  }
  const waiting = url => empty((held.get(url) || {}).failed ? 'Could not load this. It will try again shortly.' : 'Loading…');

  let range = 30, metric = 'on', todayMetric = 'on', opView = null, opSort = { k: 'on', dir: -1 };
  try { const r = +localStorage.getItem('traintracker.statsRange'); if ([7, 30, 90, 365].includes(r)) range = r; } catch { /* fine */ }
  const RANGES = { 7: '7 days', 30: '30 days', 90: '90 days', 365: 'Year' };
  const RANGE_WORDS = { 7: 'last 7 days', 30: 'last 30 days', 90: 'last 90 days', 365: 'last year' };

  const pct = v => (v == null ? '–' : `${v}%`);
  // What can be charted. `good` is which way is better.
  const METRICS = {
    on: { name: 'Running on time', color: C.blue, fmt: v => `${Math.round(v * 10) / 10}%`, good: 1, unit: 'points', top: 100,
      note: 'Passenger trains within 5 minutes of the timetable, checked every five minutes from 05:00 to midnight' },
    late: { name: 'Average delay', color: C.orange, fmt: v => `${Math.round(v * 10) / 10} min`, good: -1, unit: 'min',
      note: 'Average minutes late across every passenger train running' },
    ppm: { name: 'Official punctuality', color: C.aqua, fmt: v => `${Math.round(v * 10) / 10}%`, good: 1, unit: 'points', top: 100,
      note: "Network Rail's measure: trains that reached their destination within 5 minutes, or 10 for long distance. Cancelled trains count against it" },
    cvl: { name: 'Cancelled or very late', color: C.yellow, fmt: v => `${Math.round(v * 10) / 10}%`, good: -1, unit: 'points',
      note: "Share of the day's trains cancelled or very late, from Network Rail" },
    trains: { name: 'Trains running', color: '#7f9bb3', fmt: v => num(Math.round(v)), good: 0, unit: '',
      note: 'Average number of trains on the map at once, of every kind' },
  };
  const dayDate = d => new Date(`${d}T12:00:00Z`);
  const dayShort = d => dayDate(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
  const dayLong = d => dayDate(d).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
  const isWeekend = d => [0, 6].includes(dayDate(d).getUTCDay());

  // "1.2 points better", with an arrow for which way the number moved.
  function delta(now, before, m) {
    if (now == null || before == null) return '';
    const d = Math.round((now - before) * 10) / 10;
    if (Math.abs(d) < (m.unit === 'min' ? 0.1 : 0.3)) return '<span class="dl">No real change</span>';
    const better = d * m.good > 0;
    const size = `${Math.abs(d)}${m.unit ? ` ${m.unit === 'points' && Math.abs(d) === 1 ? 'point' : m.unit}` : ''}`;
    return `<span class="dl ${m.good ? (better ? 'better' : 'worse') : ''}">${d > 0 ? '▲' : '▼'} ${size}${m.good ? (better ? ' better' : ' worse') : d > 0 ? ' more' : ' fewer'}</span>`;
  }

  function pills(options, value, onPick, label) {
    const d = document.createElement('div');
    d.className = 'st-pills';
    d.setAttribute('role', 'group');
    d.setAttribute('aria-label', label);
    d.innerHTML = Object.entries(options).map(([k, name]) => `<button type="button" data-k="${esc(k)}" aria-pressed="${String(k) === String(value)}">${esc(name)}</button>`).join('');
    for (const b of d.querySelectorAll('button')) b.onclick = () => onPick(b.dataset.k);
    return d;
  }
  // The period, above everything it applies to.
  function rangeBar(d, since = d && d.first) {
    const bar = document.createElement('div');
    bar.className = 'st-rangebar';
    bar.appendChild(pills(RANGES, range, k => {
      range = +k;
      try { localStorage.setItem('traintracker.statsRange', k); } catch { /* fine */ }
      redraw();
    }, 'Period'));
    const n = d && since ? Math.round((dayDate(d.today) - dayDate(since)) / 86400e3) : 0;
    if (n && n < d.range) {
      bar.insertAdjacentHTML('beforeend', `<span>${n} full day${n === 1 ? '' : 's'} recorded so far, since ${esc(dayShort(since))}</span>`);
    }
    return bar;
  }

  // One measure by day (or by week), with the period's average and, for an
  // operator, the whole network behind it.
  function dayChart(host, { rows, m, avg, other, otherName, name }) {
    const W = Math.max(280, host.clientWidth), H = 250;
    const p = { l: 44, r: 16, t: 14, b: 26 };
    const pw = W - p.l - p.r, ph = H - p.t - p.b;
    const vals = rows.map(r => r.v).concat(other ? rows.map(r => r.o) : [], avg ?? []).filter(Number.isFinite);
    let lo = 0, hi = niceMax(Math.max(...vals, 0.1));
    if (m.top) {
      // A percentage near the top: start just under the lowest point.
      hi = 100;
      const min = Math.min(...vals), step = 100 - min < 9 ? 2 : 100 - min < 18 ? 5 : 10;
      lo = Math.max(0, Math.floor((min - 0.5) / step) * step);
    } else if (!m.good) lo = 0;
    const n = rows.length, slot = pw / n;
    const x = i => p.l + slot * (i + 0.5), y = v => p.t + ph - ((v - lo) / (hi - lo)) * ph;
    const root = svg('svg', { width: W, height: H, viewBox: `0 0 ${W} ${H}`, class: 'st-svg', role: 'img', 'aria-label': `${m.name} by ${rows[0].week ? 'week' : 'day'}` });
    if (!rows[0].week && n <= 45) rows.forEach((r, i) => { if (isWeekend(r.d)) root.append(svg('rect', { x: x(i) - slot / 2, y: p.t, width: slot, height: ph, class: 'band' })); });
    const ticks = m.top ? (hi - lo <= 12 ? 2 : hi - lo <= 30 ? 5 : hi - lo <= 60 ? 10 : 25) : (hi - lo) / 4;
    for (let v = lo, i = 0; v <= hi + 1e-9; v += ticks, i++) {
      root.append(svg('line', { x1: p.l, x2: W - p.r, y1: y(v), y2: y(v), class: i ? 'grid' : 'axis' }));
      const t = svg('text', { x: p.l - 6, y: y(v) + 4, class: 'tick', 'text-anchor': 'end' });
      t.textContent = m.top ? `${v}%` : m.unit === 'min' ? `${Math.round(v * 10) / 10}` : m.fmt(v);
      root.append(t);
    }
    const every = Math.ceil(n / Math.max(2, Math.floor(pw / (n <= 8 ? 44 : 62))));
    rows.forEach((r, i) => {
      if ((n - 1 - i) % every) return;
      const t = svg('text', { x: Math.min(x(i), W - 18), y: H - 6, class: 'tick', 'text-anchor': 'middle' });
      t.textContent = n <= 8 && !r.week ? dayDate(r.d).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', timeZone: 'UTC' }) : dayShort(r.d);
      root.append(t);
    });
    const path = f => { let d = '', pen = false; rows.forEach((r, i) => { const v = f(r); if (!Number.isFinite(v)) { pen = false; return; } d += `${pen ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`; pen = true; }); return d; };
    if (other) root.append(svg('path', { d: path(r => r.o), fill: 'none', stroke: '#6f8798', 'stroke-width': 2, 'stroke-linejoin': 'round' }));
    if (Number.isFinite(avg)) root.append(svg('line', { x1: p.l, x2: W - p.r, y1: y(avg), y2: y(avg), class: 'avg' }));
    // Today isn't finished, so its stretch is dashed and its point hollow.
    root.append(svg('path', { d: path(r => (r.partial && r === rows[n - 1] ? null : r.v)), fill: 'none', stroke: m.color, 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }));
    const last = rows[n - 1], before = rows[n - 2];
    if (last.partial && before && Number.isFinite(last.v) && Number.isFinite(before.v)) {
      root.append(svg('path', { d: `M${x(n - 2)},${y(before.v)}L${x(n - 1)},${y(last.v)}`, stroke: m.color, 'stroke-width': 2, 'stroke-dasharray': '3 4', fill: 'none' }));
    }
    rows.forEach((r, i) => {
      if (!Number.isFinite(r.v) || (n > 45 && i !== n - 1)) return;
      root.append(svg('circle', { cx: x(i), cy: y(r.v), r: 4, fill: r.partial ? 'var(--st-card)' : m.color, stroke: r.partial ? m.color : 'var(--st-card)', 'stroke-width': 2 }));
    });
    const cross = svg('line', { y1: p.t, y2: p.t + ph, class: 'cross', visibility: 'hidden' });
    const hit = svg('rect', { x: p.l, y: p.t, width: pw, height: ph, fill: 'transparent' });
    root.append(cross, hit);
    hit.addEventListener('pointermove', e => {
      const i = Math.min(n - 1, Math.max(0, Math.floor((e.clientX - root.getBoundingClientRect().left - p.l) / slot)));
      const r = rows[i];
      cross.setAttribute('x1', x(i)); cross.setAttribute('x2', x(i)); cross.setAttribute('visibility', 'visible');
      showTip(`<div class="when">${r.week ? `Week of ${esc(dayShort(r.d))}` : esc(dayLong(r.d))}${r.partial && i === n - 1 ? ' (so far)' : r.partial ? ' (part of the day recorded)' : ''}</div>
        <div class="row"><i style="background:${m.color}"></i><b>${Number.isFinite(r.v) ? esc(m.fmt(r.v)) : 'Not recorded'}</b><span>${esc(name || m.name)}</span></div>
        ${other && Number.isFinite(r.o) ? `<div class="row"><i style="background:#6f8798"></i><b>${esc(m.fmt(r.o))}</b><span>${esc(otherName)}</span></div>` : ''}`, e.clientX, e.clientY);
    });
    hit.addEventListener('pointerleave', () => { cross.setAttribute('visibility', 'hidden'); hideTip(); });
    host.appendChild(root);
    host.insertAdjacentHTML('beforeend', `<div class="st-legend"><span><i class="ln" style="background:${m.color}"></i>${esc(name || m.name)}</span>
      ${other ? `<span><i class="ln" style="background:#6f8798"></i>${esc(otherName)}</span>` : ''}
      ${Number.isFinite(avg) ? `<span><i class="ln dash"></i>Average, ${esc(m.fmt(avg))}</span>` : ''}
      ${last.partial ? '<span><i class="dt hollow"></i>Today so far</span>' : ''}</div>`);
  }

  // Hours along the bottom: today (or an operator's week) against a band.
  function hourChart(host, { m, lines, bandOf, nowHour }) {
    const W = Math.max(280, host.clientWidth), H = 250, h0 = 5, h1 = 24;
    const p = { l: 44, r: 16, t: 14, b: 26 };
    const pw = W - p.l - p.r, ph = H - p.t - p.b;
    const vals = lines.flatMap(s => s.points.map(q => q[1])).concat((bandOf || []).flatMap(b => [b[1], b[2]])).filter(Number.isFinite);
    let lo = 0, hi = niceMax(Math.max(...vals, 0.1));
    if (m.top) {
      hi = 100;
      const min = Math.min(...vals), step = 100 - min < 9 ? 2 : 100 - min < 18 ? 5 : 10;
      lo = Math.max(0, Math.floor((min - 0.5) / step) * step);
    }
    const x = h => p.l + ((h - h0) / (h1 - h0)) * pw, y = v => p.t + ph - ((v - lo) / (hi - lo)) * ph;
    const root = svg('svg', { width: W, height: H, viewBox: `0 0 ${W} ${H}`, class: 'st-svg', role: 'img', 'aria-label': `${m.name} by time of day` });
    const ticks = m.top ? (hi - lo <= 12 ? 2 : hi - lo <= 30 ? 5 : hi - lo <= 60 ? 10 : 25) : (hi - lo) / 4;
    for (let v = lo, i = 0; v <= hi + 1e-9; v += ticks, i++) {
      root.append(svg('line', { x1: p.l, x2: W - p.r, y1: y(v), y2: y(v), class: i ? 'grid' : 'axis' }));
      const t = svg('text', { x: p.l - 6, y: y(v) + 4, class: 'tick', 'text-anchor': 'end' });
      t.textContent = m.top ? `${v}%` : m.unit === 'min' ? `${Math.round(v * 10) / 10}` : m.fmt(v);
      root.append(t);
    }
    for (let h = 6; h < 24; h += W < 460 ? 6 : 3) {
      const t = svg('text', { x: x(h), y: H - 6, class: 'tick', 'text-anchor': 'middle' });
      t.textContent = `${String(h).padStart(2, '0')}:00`;
      root.append(t);
    }
    if (bandOf && bandOf.length > 1) {
      const up = bandOf.map(b => `${x(b[0]).toFixed(1)},${y(Math.min(hi, b[2])).toFixed(1)}`), dn = bandOf.map(b => `${x(b[0]).toFixed(1)},${y(Math.max(lo, b[1])).toFixed(1)}`).reverse();
      root.append(svg('path', { d: `M${up.join('L')}L${dn.join('L')}Z`, class: 'usual' }));
    }
    for (const s of lines) {
      const pts = s.points.filter(q => Number.isFinite(q[1]));
      if (!pts.length) continue;
      root.append(svg('path', { d: pts.map((q, i) => `${i ? 'L' : 'M'}${x(q[0]).toFixed(1)},${y(q[1]).toFixed(1)}`).join(''), fill: 'none', stroke: s.color, 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }));
      if (s.dot) { const q = pts[pts.length - 1]; root.append(svg('circle', { cx: x(q[0]), cy: y(q[1]), r: 4, fill: s.color, stroke: 'var(--st-card)', 'stroke-width': 2 })); }
    }
    if (nowHour != null) root.append(svg('line', { x1: x(nowHour), x2: x(nowHour), y1: p.t, y2: p.t + ph, class: 'grid' }));
    const cross = svg('line', { y1: p.t, y2: p.t + ph, class: 'cross', visibility: 'hidden' });
    const hit = svg('rect', { x: p.l, y: p.t, width: pw, height: ph, fill: 'transparent' });
    root.append(cross, hit);
    hit.addEventListener('pointermove', e => {
      const h = h0 + ((e.clientX - root.getBoundingClientRect().left - p.l) / pw) * (h1 - h0);
      cross.setAttribute('x1', x(h)); cross.setAttribute('x2', x(h)); cross.setAttribute('visibility', 'visible');
      const near = pts => { let b = null; for (const q of pts) if (Number.isFinite(q[1]) && (!b || Math.abs(q[0] - h) < Math.abs(b[0] - h))) b = q; return b && Math.abs(b[0] - h) < 0.8 ? b : null; };
      const mins = Math.max(0, Math.round(h * 12) * 5);
      const b = bandOf && near(bandOf.map(q => [q[0], q[1], q[2]]));
      showTip(`<div class="when">${String(Math.floor(mins / 60) % 24).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}</div>${lines.map(s => { const q = near(s.points);
        return q ? `<div class="row"><i style="background:${s.color}"></i><b>${esc(m.fmt(q[1]))}</b><span>${esc(s.name)}</span></div>` : ''; }).join('')}${
        b ? `<span>Usually between ${esc(m.fmt(b[1]))} and ${esc(m.fmt(b[2]))}</span>` : ''}`, e.clientX, e.clientY);
    });
    hit.addEventListener('pointerleave', () => { cross.setAttribute('visibility', 'hidden'); hideTip(); });
    host.appendChild(root);
    host.insertAdjacentHTML('beforeend', `<div class="st-legend">${lines.map(s => `<span><i class="ln" style="background:${s.color}"></i>${esc(s.name)}</span>`).join('')}
      ${bandOf && bandOf.length > 1 ? '<span><i class="rng"></i>Usual range</span>' : ''}</div>`);
  }

  // ---------- Today ----------

  function renderToday(el) {
    const n = data.now, url = '/api/trends/today', d = get(url);
    if (!d) { el.appendChild(waiting(url)); return; }
    const lines = (data.tfl.lines || []), badLines = lines.filter(l => isBad(level(l.severity)));
    const kinds = d.days ? `the last ${d.days === 1 ? d.kind : `${d.days} ${d.kind}s`}` : null;
    const diff = d.soFar.on != null && d.usual.on != null ? Math.round((d.soFar.on - d.usual.on) * 10) / 10 : null;

    // The answer first, in a sentence.
    const say = document.createElement('div');
    say.className = 'st-say';
    const word = diff == null ? null : diff >= 1 ? ['better', 'Trains are running better than usual today'] : diff <= -1 ? ['worse', 'Trains are running worse than usual today'] : ['', 'Trains are running about as usual today'];
    const rough = d.ops.length && d.ops[0].diff <= -3 ? d.ops[0] : null;
    say.innerHTML = `<h3 class="${word ? word[0] : ''}">${word ? word[1] : d.hour < 5 ? 'The day’s trains are just getting going' : 'Today so far'}</h3>
      <p>${d.soFar.on != null ? `${d.soFar.on}% have been within 5 minutes of the timetable${kinds && d.usual.on != null ? `, against ${d.usual.on}% by this time on ${kinds}` : ''}.` : 'The figures start at 05:00.'}
      ${rough ? ` ${esc(rough.name)} is furthest below its usual, ${Math.abs(rough.diff)} points down.` : ''}
      ${lines.length ? badLines.length ? ` In London, ${badLines.length} of ${lines.length} lines ${badLines.length === 1 ? 'has' : 'have'} problems right now.` : ' Every London line is running normally.' : ''}</p>`;
    el.appendChild(say);

    const u = d.usualNow || {}, hh = `${String(d.hour).padStart(2, '0')}:00`;
    el.appendChild(tiles([
      { label: 'On time right now', value: n.onTimePct == null ? '–' : n.onTimePct.toFixed(1), unit: n.onTimePct == null ? '' : '%', html: delta(n.onTimePct, u.on, METRICS.on),
        note: u.on != null ? `usually ${u.on}% around ${hh}` : `${num(n.timed)} trains measured` },
      { label: 'Average delay right now', value: n.avgLate == null ? '–' : n.avgLate.toFixed(1), unit: n.avgLate == null ? '' : ' min', html: delta(n.avgLate, u.late, METRICS.late),
        note: `${u.late != null ? `usually ${u.late} min · ` : ''}${num(n.late15)} trains 15+ min late` },
      { label: 'Cancelled or very late today', value: d.cvl ? ((100 * d.cvl.n) / d.cvl.tot).toFixed(1) : '–', unit: d.cvl ? '%' : '', html: d.cvl && d.cvl.usual != null ? delta((100 * d.cvl.n) / d.cvl.tot, d.cvl.usual, METRICS.cvl) : '',
        note: d.cvl ? `${num(d.cvl.n)} of ${num(d.cvl.tot)} trains so far` : 'Waiting for Network Rail’s figures' },
      { label: 'London lines running normally', value: lines.length ? String(lines.length - badLines.length) : '–', unit: lines.length ? ` of ${lines.length}` : '',
        note: badLines.length ? badLines.map(l => l.name).join(', ') : lines.length ? 'No problems reported' : '' },
    ]));

    const grid = document.createElement('div');
    grid.className = 'st-grid';
    el.appendChild(grid);

    const m = METRICS[todayMetric], ix = { on: 1, late: 2, ppm: 3, trains: 4 }[todayMetric];
    const hourOf = t => { const q = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(t)).split(':'); return +q[0] + q[1] / 60; };
    const pts = d.points.map(q => [hourOf(q[0]), q[ix]]);
    const usual = d.hours.filter(h => h[todayMetric]);
    const c = card(`Today against a usual ${d.kind}`, `${m.note}${d.days ? `. Usual is ${kinds}.` : ''}`,
      pts.length > 1 ? host => hourChart(host, { m, nowHour: null,
        lines: [...(usual.length ? [{ name: 'Usual', color: '#6f8798', points: usual.map(h => [h.h + 0.5, h[todayMetric][0]]) }] : []), { name: 'Today', color: m.color, points: pts, dot: true }],
        bandOf: d.days >= 3 ? usual.map(h => [h.h + 0.5, h[todayMetric][1], h[todayMetric][2]]) : null })
        : empty('The day’s chart starts at 05:00.'),
      { head: ['Hour', 'Today', 'Usual'], rows: d.hours.map(h => { const a = pts.filter(q => Math.floor(q[0]) === h.h && Number.isFinite(q[1])); return [`${String(h.h).padStart(2, '0')}:00`, a.length ? m.fmt(a.reduce((x, q) => x + q[1], 0) / a.length) : '–', h[todayMetric] ? m.fmt(h[todayMetric][0]) : '–']; }) }, 'wide');
    c.querySelector('header').after(pills(Object.fromEntries(['on', 'late', 'ppm', 'trains'].map(k => [k, METRICS[k].name])), todayMetric, k => { todayMetric = k; redraw(); }, 'Measure'));
    grid.appendChild(c);

    // Who is having a bad day, against their own usual rather than each other.
    const worse = d.ops.filter(o => o.diff <= -1).slice(0, 7);
    const box = document.createElement('div');
    box.className = 'st-ops-today';
    box.innerHTML = worse.length ? worse.map(o => `<button type="button" data-op="${esc(o.name)}"><span class="nm">${esc(o.name)}</span>
        <span class="v"><b>${o.on}%</b> usually ${o.usual}%</span><span class="dl worse">▼ ${Math.abs(o.diff)}</span></button>`).join('')
      : `<p class="st-empty">${d.ops.length ? 'No operator is running noticeably below its usual.' : 'Needs a few days of records to know what is usual.'}</p>`;
    for (const b of box.querySelectorAll('[data-op]')) b.onclick = () => openOperator(b.dataset.op);
    grid.appendChild(card('Operators having a bad day', 'On time so far today, against each operator’s own usual at these hours, in percentage points', box,
      d.ops.length ? { head: ['Operator', 'Today', 'Usual', 'Difference'], rows: d.ops.map(o => [o.name, pct(o.on), pct(o.usual), o.diff > 0 ? `+${o.diff}` : o.diff]) } : null));

    grid.appendChild(causesCard(d.causes, 'What’s holding trains up today', 'Trains with a reason given by their operator for running late or being cancelled'));

    const list = document.createElement('div');
    list.className = 'st-worst';
    if (!n.worst.length) list.appendChild(empty('No passenger train is five or more minutes late right now.'));
    else {
      list.innerHTML = n.worst.slice(0, 9).map(w => `<button type="button" data-id="${esc(w.id)}">
        <span class="late">+${w.var}<small> min</small></span>
        <span class="who"><b>${esc(w.hc)}</b> ${esc(w.toc || '')}</span>
        <span class="where">${esc(w.at)}</span></button>`).join('');
      for (const b of list.querySelectorAll('button')) b.onclick = () => openOnMap(b.dataset.id);
    }
    grid.appendChild(card('Most delayed right now', 'Choose one to find it on the map', list, null, 'wide'));

    // Disruption now, from National Rail.
    const inc = (data.incidents || []).filter(i => !i.planned), eng = (data.incidents || []).filter(i => i.planned);
    const ib = document.createElement('div');
    ib.className = 'st-incs';
    ib.innerHTML = inc.length ? inc.map(i => `<div class="st-inc"><b>${esc(i.summary)}</b>
        <span>${esc(i.operators.map(o => o.name).join(', '))}${i.routes ? ` · ${esc(i.routes)}` : ''}</span></div>`).join('')
      : '<p class="st-empty">No unplanned disruption reported right now.</p>';
    grid.appendChild(card('Disruption now', `${inc.length} unplanned problem${inc.length === 1 ? '' : 's'} and ${eng.length} engineering works or planned changes in force, from National Rail`,
      ib, eng.length ? { head: ['Engineering works and planned changes', 'Operators', 'Until'], rows: eng.map(i => [i.summary, i.operators.map(o => o.name).join(', '), i.end ? day(i.end) : '–']) } : null));

    const busy = (n.busiest || []).slice(0, 10);
    grid.appendChild(card('Busiest trains right now', busy.length ? `From the ${num(n.withLoad)} trains whose operators publish how full they are. Choose one to find it.` : 'Only some operators publish how full their trains are',
      busy.length ? host => barChart(host, {
        rows: busy.map(b => ({ id: b.id, label: `${b.hc} · ${b.toc || ''}`, value: b.load, parts: [b.load], color: BUSY[band(b.load)].c,
          tip: `<b>${b.load}% full</b> · ${esc(BUSY[band(b.load)].name)}<br><span>${esc(b.hc)} ${esc(b.toc || '')} · ${esc(b.at)}</span>` })),
        max: 100, fmt: v => `${v}%`, colors: [C.blue], onClick: r => openOnMap(r.id),
      }) : empty('No train on the map has a loading figure at the moment.'),
      busy.length ? { head: ['Train', 'Operator', 'Full', 'Where'], rows: busy.map(b => [b.hc, b.toc || '', `${b.load}%`, b.at]) } : null));
  }

  function causesCard(list, title, sub, cls = '') {
    const total = list.reduce((a, c) => a + c.n, 0);
    // What isn't known goes last, whatever its size.
    const tail = c => (c.name === 'Other' || c.name === 'Not yet known' ? 1 : 0);
    const rows = list.slice().sort((a, b) => tail(a) - tail(b) || b.n - a.n);
    return card(title, sub, total ? host => barChart(host, {
      rows: rows.map(c => ({ label: c.name, value: c.n, parts: [c.n], color: tail(c) ? '#6f8798' : null, tip: `<b>${num(c.n)} trains</b> (${Math.round((100 * c.n) / total)}%)<br><span>${esc(c.name)}</span>` })),
      fmt: v => num(v), colors: [C.orange],
    }) : empty('No reasons recorded yet. They build up as operators give them through the day.'),
    total ? { head: ['Reason', 'Trains', 'Share'], rows: rows.map(c => [c.name, num(c.n), `${Math.round((100 * c.n) / total)}%`]) } : null, cls);
  }

  // ---------- Over time ----------

  function renderTrends(el) {
    const url = `/api/trends?days=${range}`, d = get(url);
    el.appendChild(rangeBar(d, d && d.firstOf.on));
    if (!d) { el.appendChild(waiting(url)); return; }
    const per = RANGE_WORDS[range];

    // Each measure over the period; choosing one charts it.
    const tl = document.createElement('div');
    tl.className = 'st-tiles pick';
    tl.innerHTML = Object.entries(METRICS).map(([k, m]) => {
      const v = d.now[k], whole = d.series.filter(r => !r.partial && Number.isFinite(r[k])).length;
      return `<button type="button" class="st-tile" data-k="${k}" aria-pressed="${k === metric}">
        <span class="lab">${esc(m.name)}</span><span class="big">${v == null ? '–' : esc(m.fmt(v))}</span>
        ${d.before && d.before[k] != null && v != null ? delta(v, d.before[k], m) : ''}
        <span class="note">${v == null ? (d.series[d.series.length - 1][k] != null ? 'First full day tomorrow' : 'Nothing recorded yet') : d.before && d.before[k] != null ? `was ${esc(m.fmt(d.before[k]))} in the ${range === 365 ? 'year' : `${range} days`} before` : d.series[0].week || whole >= d.range ? `average, ${per}` : `average of ${whole} full day${whole === 1 ? '' : 's'}`}</span></button>`;
    }).join('');
    for (const b of tl.querySelectorAll('button')) b.onclick = () => { metric = b.dataset.k; redraw(); };
    el.appendChild(tl);

    const grid = document.createElement('div');
    grid.className = 'st-grid';
    el.appendChild(grid);
    const m = METRICS[metric];
    const rows = d.series.map(r => ({ ...r, v: r[metric] }));
    while (rows.length > 1 && !Number.isFinite(rows[0].v)) rows.shift();
    const whole = rows.filter(r => Number.isFinite(r.v) && !r.partial);
    grid.appendChild(card(`${m.name}, ${rows[0].week ? 'week by week' : 'day by day'}`, `${m.note}.`,
      rows.filter(r => Number.isFinite(r.v)).length ? host => dayChart(host, { rows, m, avg: whole.length > 1 ? d.now[metric] : null })
        : empty('This starts being recorded today.'),
      { head: [rows[0].week ? 'Week of' : 'Day', m.name], rows: rows.slice().reverse().map(r => [`${r.week ? dayShort(r.d) : dayLong(r.d)}${r.partial ? ' (part)' : ''}`, Number.isFinite(r.v) ? m.fmt(r.v) : '–']) }, 'wide'));

    if (m.good && whole.length >= 3) {
      const s = whole.slice().sort((a, b) => (b.v - a.v) * m.good), unit = rows[0].week ? 'week' : 'day';
      const nm = r => (r.week ? `Week of ${dayShort(r.d)}` : dayLong(r.d));
      const bw = document.createElement('div');
      bw.className = 'st-bw';
      bw.innerHTML = `<p><b>Best ${unit}</b> ${esc(nm(s[0]))}, ${esc(m.fmt(s[0].v))}</p><p><b>Worst ${unit}</b> ${esc(nm(s[s.length - 1]))}, ${esc(m.fmt(s[s.length - 1].v))}</p>`;
      grid.lastChild.appendChild(bw);
    }

    grid.appendChild(heatCard(d));
    grid.appendChild(causesCard(d.causes, 'Why trains are late', `Trains with a reason given by their operator, ${per}${d.firstOf.causes && d.causeDays < d.days ? `. Recorded since ${dayShort(d.firstOf.causes)}` : ''}`, 'wide'));
  }

  // Which hours of the week run latest.
  function heatCard(d) {
    const HOURS = Array.from({ length: 19 }, (_, i) => i + 5), DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    const LONG = ['Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays', 'Sundays'];
    const all = DAYS.flatMap((_, i) => HOURS.map(h => d.week[i][h] && { i, h, on: d.week[i][h][0], late: d.week[i][h][1] })).filter(Boolean);
    if (all.length < 10) return card('When trains run latest', 'Average delay by day of the week and time of day', empty('Needs a few days of records first.'), null, 'wide');
    const RAMP = ['#17303f', '#4b3a2f', '#7d4a2a', '#b05a26', '#e76624', '#ffa66e'];
    const sorted = all.map(c => c.late).sort((a, b) => a - b);
    const lo = sorted[0], hi = sorted[Math.floor((sorted.length - 1) * 0.98)];
    const col = v => RAMP[Math.max(0, Math.min(5, Math.floor(((v - lo) / (hi - lo || 1)) * 6)))];
    const worst = all.slice().sort((a, b) => b.late - a.late)[0], best = all.filter(c => c.h >= 7 && c.h < 20).sort((a, b) => a.late - b.late)[0];
    const box = document.createElement('div');
    box.innerHTML = `<p class="xp-say">Latest on <b>${LONG[worst.i]} around ${String(worst.h).padStart(2, '0')}:00</b>, ${worst.late.toFixed(1)} min late on average.${
      best ? ` Best daytime hour: <b>${LONG[best.i]} around ${String(best.h).padStart(2, '0')}:00</b>, ${best.late.toFixed(1)} min.` : ''}</p>
      <div class="st-heat"><span></span>${HOURS.map(h => `<em>${h % 3 === 0 ? String(h).padStart(2, '0') : ''}</em>`).join('')}
      ${DAYS.map((nm, i) => `<b>${nm}</b>${HOURS.map(h => { const c = d.week[i][h]; return `<i ${c ? `style="background:${col(c[1])}" data-i="${i}" data-h="${h}"` : 'class="none"'}></i>`; }).join('')}`).join('')}</div>
      <div class="st-legend scale"><span>${lo.toFixed(1)} min late</span><span class="ramp">${RAMP.map(c => `<i style="background:${c}"></i>`).join('')}</span><span>${hi.toFixed(1)} or more</span></div>`;
    for (const c of box.querySelectorAll('[data-i]')) {
      c.addEventListener('pointermove', e => { const v = d.week[+c.dataset.i][+c.dataset.h]; showTip(`<div class="when">${LONG[+c.dataset.i]}, ${c.dataset.h.padStart(2, '0')}:00</div><b>${v[1].toFixed(1)} min</b> late on average<br><span>${v[0]}% on time</span>`, e.clientX, e.clientY); });
      c.addEventListener('pointerleave', hideTip);
    }
    return card('When trains run latest', `Average delay by day of the week and time of day, ${RANGE_WORDS[range]}`, box,
      { head: ['Hour', ...DAYS], rows: HOURS.map(h => [`${String(h).padStart(2, '0')}:00`, ...DAYS.map((_, i) => (d.week[i][h] ? d.week[i][h][1].toFixed(1) : '–'))]) }, 'wide');
  }

  // ---------- Operators ----------

  function openOperator(name) {
    opView = name; tab = 'operators';
    render();
    $('st-content').scrollTop = 0;
  }
  const mini = (v, w = 92, h = 24) => {
    const ok = v.map((x, i) => [i, x]).filter(q => Number.isFinite(q[1]));
    if (ok.length < 2) return '';
    const lo = Math.min(...ok.map(q => q[1])), hi = Math.max(...ok.map(q => q[1]));
    const x = i => 3 + (i / (v.length - 1)) * (w - 6), y = q => h - 4 - ((q - lo) / (hi - lo || 1)) * (h - 8);
    const l = ok[ok.length - 1];
    return `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true"><path d="${ok.map((q, i) => `${i ? 'L' : 'M'}${x(q[0]).toFixed(1)},${y(q[1]).toFixed(1)}`).join('')}" fill="none" stroke="#6f8798" stroke-width="1.5" stroke-linejoin="round"/><circle cx="${x(l[0])}" cy="${y(l[1])}" r="3" fill="${C.blue}"/></svg>`;
  };

  function renderOperators(el) {
    if (opView) { renderOperator(el, opView); return; }
    const url = `/api/trends?days=${range}`, d = get(url);
    el.appendChild(rangeBar(d, d && d.firstOf.on));
    if (!d) { el.appendChild(waiting(url)); return; }
    const val = { name: o => o.name, today: o => o.today.on, on: o => o.on, change: o => (o.before && o.on != null && o.before.on != null ? o.on - o.before.on : null), late: o => o.late, cvl: o => o.cvl ?? o.today.cvl, ppm: o => o.ppm ?? o.today.ppm };
    const ops = d.ops.slice().sort((a, b) => { const x = val[opSort.k](a), y = val[opSort.k](b);
      if (x == null || y == null) return (x == null) - (y == null);
      return (typeof x === 'string' ? x.localeCompare(y) : x - y) * opSort.dir; });
    const official = d.ops.some(o => o.ppm != null);
    const cols = [['name', 'Operator', 1], ['on', 'On time', -1], ...(d.before ? [['change', 'Change', -1]] : []), ['today', 'Today', -1], ['late', 'Average delay', 1], ['ppm', official ? 'Official' : 'Official today', -1], ['cvl', official ? 'Cancelled or very late' : 'Cancelled or very late today', 1]];
    const wrap = document.createElement('div');
    wrap.className = 'st-optable';
    wrap.innerHTML = `<table><thead><tr>${cols.map(([k, nm]) => `<th class="c-${k}" aria-sort="${opSort.k === k ? (opSort.dir > 0 ? 'ascending' : 'descending') : 'none'}"><button type="button" data-k="${k}">${nm}</button></th>`).join('')}<th class="c-spark">Trend</th></tr></thead>
      <tbody>${ops.map(o => { const c = val.change(o); return `<tr data-op="${esc(o.name)}"><td class="c-name"><button type="button">${esc(o.name)}</button></td>
        <td class="c-on"><span class="meter"><i style="width:${o.on ?? 0}%"></i></span><b>${pct(o.on)}</b></td>
        ${d.before ? `<td class="c-change">${c == null ? '–' : `<span class="dl ${Math.abs(c) < 0.3 ? '' : c > 0 ? 'better' : 'worse'}">${c > 0 ? '▲' : '▼'} ${Math.abs(c).toFixed(1)}</span>`}</td>` : ''}
        <td class="c-today">${pct(o.today.on)}</td><td class="c-late">${o.late == null ? '–' : `${o.late.toFixed(1)} min`}</td>
        <td class="c-ppm">${pct(official ? o.ppm : o.today.ppm)}</td><td class="c-cvl">${pct(official ? o.cvl : o.today.cvl)}</td><td class="c-spark">${mini(o.spark)}</td></tr>`; }).join('')}</tbody></table>`;
    for (const b of wrap.querySelectorAll('th [data-k]')) b.onclick = () => { const k = b.dataset.k; opSort = { k, dir: opSort.k === k ? -opSort.dir : cols.find(c => c[0] === k)[2] }; redraw(); };
    for (const r of wrap.querySelectorAll('tr[data-op]')) r.onclick = () => openOperator(r.dataset.op);
    el.appendChild(card('How each operator has run', `On time means within 5 minutes of the timetable, averaged over the ${RANGE_WORDS[range]}. Official is Network Rail's punctuality measure, which counts cancelled trains too. Small operators' figures swing more, as they have few trains. Choose an operator to see its record.`, wrap, null, 'wide'));
  }

  function renderOperator(el, name) {
    const back = document.createElement('button');
    back.type = 'button'; back.className = 'st-back'; back.textContent = '← All operators';
    back.onclick = () => { opView = null; render(); };
    el.appendChild(back);
    const url = `/api/trends/operator?name=${encodeURIComponent(name)}&days=${range}`, d = get(url);
    const head = document.createElement('div');
    head.className = 'st-linehead';
    head.innerHTML = `<h2>${esc(name)}</h2>${name === 'Govia Thameslink Railway' ? '<p>Thameslink, Southern, Great Northern and Gatwick Express</p>' : ''}`;
    el.appendChild(head);
    el.appendChild(rangeBar(null));
    if (!d) { el.appendChild(waiting(url)); return; }
    const mk = metric === 'trains' || !METRICS[metric] ? 'on' : metric, m = METRICS[mk];
    const vs = d.now.on != null && d.nation.on != null ? Math.round((d.now.on - d.nation.on) * 10) / 10 : null;
    const t = document.createElement('div');
    t.className = 'st-tiles pick';
    t.innerHTML = ['on', 'late', 'ppm', 'cvl'].map(k => { const v = d.now[k], td = d.todaySoFar[k], q = METRICS[k];
      return `<button type="button" class="st-tile" data-k="${k}" aria-pressed="${k === mk}"><span class="lab">${esc(q.name)}</span><span class="big">${v != null ? esc(q.fmt(v)) : td != null ? esc(q.fmt(td)) : '–'}</span>
        ${d.before && d.before[k] != null && v != null ? delta(v, d.before[k], q) : ''}
        <span class="note">${v != null ? `${RANGE_WORDS[range]}${td != null ? ` · today ${esc(q.fmt(td))}` : ''}` : td != null ? 'today so far' : 'not measured'}</span></button>`; }).join('');
    for (const b of t.querySelectorAll('button')) b.onclick = () => { metric = b.dataset.k; redraw(); };
    el.appendChild(t);
    if (vs != null) el.insertAdjacentHTML('beforeend', `<p class="xp-say">${Math.abs(vs) < 0.5 ? 'About the same as the network as a whole' : `${Math.abs(vs)} points ${vs > 0 ? 'better' : 'worse'} than the network as a whole`} for running on time.</p>`);
    const grid = document.createElement('div');
    grid.className = 'st-grid';
    el.appendChild(grid);
    const rows = d.series.map(r => ({ ...r, v: r[mk], o: r.nat }));
    while (rows.length > 1 && !Number.isFinite(rows[0].v)) rows.shift();
    grid.appendChild(card(`${m.name}, ${rows[0].week ? 'week by week' : 'day by day'}`, `${m.note}.`,
      rows.some(r => Number.isFinite(r.v)) ? host => dayChart(host, { rows, m, name, avg: mk === 'on' ? null : d.now[mk], other: mk === 'on', otherName: 'All operators' }) : empty('Nothing recorded for this measure yet.'),
      { head: ['Day', m.name], rows: rows.slice().reverse().map(r => [r.week ? dayShort(r.d) : dayLong(r.d), Number.isFinite(r.v) ? m.fmt(r.v) : '–']) }, 'wide'));
    const H = METRICS.on, pt = w => d.hours[w].map((v, h) => [h + 0.5, h >= 5 && v ? v[0] : null]);
    const has = w => pt(w).filter(q => q[1] != null).length > 3;
    grid.appendChild(card('Through the day', 'Usually on time at each hour, on weekdays and at weekends',
      has(0) || has(1) ? host => hourChart(host, { m: H, lines: [...(has(0) ? [{ name: 'Weekdays', color: C.blue, points: pt(0) }] : []), ...(has(1) ? [{ name: 'Weekends', color: C.yellow, points: pt(1) }] : [])] }) : empty('Needs a few days of records first.'),
      { head: ['Hour', 'Weekdays', 'Weekends'], rows: Array.from({ length: 19 }, (_, i) => i + 5).map(h => [`${String(h).padStart(2, '0')}:00`, ...[0, 1].map(w => (d.hours[w][h] ? `${d.hours[w][h][0]}%` : '–'))]) }, 'wide'));
  }

  // TfL severity numbers to the four status levels.
  // 10 Good Service, 18 No Issues, 19 Information; 6 Severe Delays, 5 Part
  // Closure, 11 Part Closed, 3 Part Suspended; 1 Closed, 2 Suspended, 4
  // Planned Closure, 16 Not Running; 20 Service Closed is the ordinary
  // overnight shutdown; the rest minor.
  const isBad = lv => lv !== 'good' && lv !== 'night';
  const level = sev => (sev === 20 ? 'night' : [10, 18, 19].includes(sev) ? 'good'
    : [6, 5, 11, 3].includes(sev) ? 'serious'
      : [1, 2, 4, 16].includes(sev) ? 'critical' : 'warning');
  const ICON = { good: '✓', warning: '!', serious: '!!', critical: '✕', night: '–' };
  const LEVEL_NAME = { good: 'Good service', warning: 'Minor delays', serious: 'Severe delays or part closed', critical: 'Suspended or closed', night: 'Closed for the night' };
  const TFL_COLOUR = {
    bakerloo: '#B36305', central: '#E32017', circle: '#FFD300', district: '#00782A', 'hammersmith-city': '#F3A9BB',
    jubilee: '#A0A5A9', metropolitan: '#9B0056', northern: '#000000', piccadilly: '#003688', victoria: '#0098D4',
    'waterloo-city': '#95CDBA', dlr: '#00A4A7', elizabeth: '#6950A1', liberty: '#5D6061', lioness: '#FAA61A',
    mildmay: '#0077AD', suffragette: '#5BBD72', weaver: '#823A62', windrush: '#ED1B00', tram: '#5FB526',
  };

  // ---- one London line ----
  let lineView = null;   // line id when a line is open
  async function renderLine(el, id) {
    const back = document.createElement('button');
    back.type = 'button'; back.className = 'st-back'; back.textContent = '← All London lines';
    back.onclick = () => { lineView = null; render(); };
    el.appendChild(back);
    const holder = document.createElement('div');
    holder.appendChild(empty('Loading…'));
    el.appendChild(holder);
    const d = await fetch(`/api/stats/line?id=${encodeURIComponent(id)}`).then(r => r.json()).catch(() => null);
    if (lineView !== id) return;
    holder.innerHTML = '';
    if (!d) { holder.appendChild(empty('Could not load this line.')); return; }
    const key = d.key, colour = TFL_COLOUR[key] || '#888';
    const st = d.status;
    const lv = st ? level(st.severity) : null;
    const name = st ? st.name : key;
    const head = document.createElement('div');
    head.className = 'st-linehead';
    head.innerHTML = `<i style="background:${colour}"></i><h2>${esc(name)}</h2>
      ${st ? `<span class="stt"><b style="background:${S[lv]}">${ICON[lv]}</b>${esc(st.status)}</span>` : ''}
      ${st && st.reason && isBad(lv) ? `<p>${esc(st.reason)}</p>` : ''}`;
    holder.appendChild(head);

    const mid = londonMidnight(), now = Date.now();
    const hist = d.history.filter(h => h[0] >= mid);
    const latest = d.history.length ? d.history[d.history.length - 1][1] : null;
    const todayRow = d.days.find(x => x.day === d.today);
    const P = data.passengers && data.passengers.modes.find(m => m.key === (key === 'elizabeth' ? 'elizabeth' : key === 'dlr' ? 'dlr' : ['liberty', 'lioness', 'mildmay', 'suffragette', 'weaver', 'windrush'].includes(key) ? 'overground' : '__'));
    holder.appendChild(tiles([
      { label: 'Trains running now', value: d.live ? num(d.live.trains) : latest == null ? '–' : num(latest), note: todayRow && todayRow.peak ? `most today: ${todayRow.peak}` : '' },
      { label: 'Below good service today', value: todayRow && todayRow.badMin != null ? num(todayRow.badMin) : '0', unit: ' min' },
      d.boarders ? { label: 'Boardings today (estimate)', value: `~${compact(d.boarders.today)}`,
        note: `${compact(d.boarders.values[d.boarders.values.length - 1])} a year (${d.boarders.latestYear}/${String(d.boarders.latestYear + 1).slice(2)})${d.boarders.shared ? ', shared with the Circle and H&C' : ''}` }
        : P ? { label: `Journeys today (estimate${key !== 'elizabeth' && key !== 'dlr' ? ', whole Overground' : ''})`, value: `~${compact(P.today)}`, note: `${(P.n / 1e6).toLocaleString('en-GB', { maximumFractionDigits: 1 })}m a year (${P.period})` }
          : { label: 'Journeys a day', value: '–', note: 'No published figure for this line' },
      { label: 'Stations reporting live', value: num(d.stations.length), note: d.stations.length ? `busiest now: ${d.stations[0].name}` : 'none right now' },
    ]));

    const grid = document.createElement('div');
    grid.className = 'st-grid';
    holder.appendChild(grid);
    const lineCol = colour === '#000000' ? '#c9ced2' : colour;

    // ---- right now: the trains on it and how full they are ----
    const L = d.live;
    if (L && L.trains) {
      const lvAvg = L.avgPct != null ? BUSY[band(L.avgPct)].name.toLowerCase() : null;
      const box = document.createElement('div');
      box.innerHTML = `<p class="xp-say">${num(L.trains)} train${L.trains === 1 ? '' : 's'} running, ${num(L.moving)} on the move.
          ${L.withLoad ? `Passenger figures for ${L.withLoad}${L.live ? ` (${L.live} live from the train)` : ''}: on average <b>${esc(lvAvg)}</b>${
            L.people ? `, and about <b>${num(L.people)}</b> people aboard the ${L.peopleN === L.withLoad ? 'ones counted' : `${num(L.peopleN)} with TfL's usual figures`}` : ''}.` : 'No passenger figures for its trains right now.'}</p>
        ${busyBar(L.bands)}
        <div class="st-legend">${BUSY.map((b, i) => `<span><i style="background:${b.c}"></i>${b.name} <b>${L.bands[i]}</b></span>`).join('')}</div>`;
      const withB = L.list.filter(t => t.pct != null).slice(0, 12);
      if (withB.length) {
        const sub = document.createElement('div');
        sub.className = 'xp-sub';
        box.appendChild(sub);
        requestAnimationFrame(() => barChart(sub, {
          rows: withB.map(t => ({
            id: t.id, value: t.pct, parts: [t.pct], color: BUSY[band(t.pct)].c,
            label: `${t.hc}  ${t.to ? `${t.from} → ${t.to}` : `at ${t.from || '?'}`}`,
            tip: `<b>${esc(t.hc)}</b> ${t.people != null ? `about ${num(t.people)} people, ` : ''}${t.pct}% of seats${t.live ? ' (live)' : ' (usual)'}<br><span>${
              esc(t.to ? `${t.from} → ${t.to}` : `At ${t.from}`)}${t.dest ? ` · to ${esc(t.dest)}` : ''}. Click to see it on the map.</span>`,
          })),
          fmt: v => `${v}%`, colors: [C.blue], onClick: r => openOnMap(r.id),
        }));
      }
      grid.appendChild(card('Right now', 'Its trains by how busy they are, busiest first. Click a train to see it on the map.', box,
        { head: ['Train', 'Where', '% of seats', 'People', 'Figure'], rows: L.list.map(t => [t.hc, t.to ? `${t.from} → ${t.to}` : `At ${t.from || '?'}`, t.pct ?? '–', t.people ?? '–', t.pct == null ? '–' : t.live ? 'live' : 'usual']) }, 'wide'));
    }

    if (d.stretches && d.stretches.length) {
      const prof = d.profile;
      grid.appendChild(card('Busiest stretches at this hour', `People on each train, usually, at ${String(prof ? prof.hour : '').padStart(2, '0')}:00 on ${esc(prof ? prof.day : 'this day')} (TfL NUMBAT counts)${prof && prof.seats ? `. Trains have roughly ${prof.seats} seats.` : ''}`,
        host => barChart(host, {
          rows: d.stretches.map(x => ({ label: `${x.from} → ${x.to}`, value: x.people, parts: [x.people],
            tip: `<b>about ${num(x.people)} people</b> per train<br><span>${esc(x.from)} → ${esc(x.to)}</span>` })),
          fmt: v => num(v), colors: [lineCol],
        }),
        { head: ['From', 'To', 'Direction', 'People per train'], rows: d.stretches.map(x => [x.from, x.to, x.dir, x.people]) }));
    }
    if (d.profile && d.profile.values.some(v => v != null)) {
      const prof = d.profile;
      grid.appendChild(card('How full its trains usually are', `Average people per train across the line, hour by hour on ${esc(prof.day)}. Now: ${String(prof.hour).padStart(2, '0')}:00.`,
        host => columnChart(host, { values: prof.values, minTop: 10, color: lineCol, fmt: v => num(Math.round(v)),
          ticks: i => (i % 4 === 0 ? `${String(prof.hours[i]).padStart(2, '0')}` : null),
          label: i => `people per train at ${String(prof.hours[i]).padStart(2, '0')}:00${prof.hours[i] === prof.hour ? ' (now)' : ''}` }),
        { head: ['Hour', 'People per train'], rows: prof.hours.map((h, i) => [`${String(h).padStart(2, '0')}:00`, prof.values[i] ?? '–']) }));
    }

    grid.appendChild(card('Trains running through the day', 'Counted every five minutes',
      hist.length >= 2 ? host => lineChart(host, { series: [{ name: 'Trains', color: colour === '#000000' ? '#9c9c9c' : colour, points: hist.map(h => [h[0], h[1]]) }], from: mid, to: now, yFmt: v => num(Math.round(v)), wash: true })
        : empty('Building up through the day.'),
      hist.length >= 2 ? { head: ['Time', 'Trains'], rows: hist.map(h => [hhmm(h[0]), h[1]]) } : null, 'wide'));

    const perf = hist.filter(h => h[2]);
    if (perf.length >= 2) {
      grid.appendChild(card('On time through the day', `Within ${data.onTimeMinutes} minutes, from the National Rail feeds`,
        host => lineChart(host, { series: [{ name: 'On time', color: C.blue, points: perf.map(h => [h[0], h[2][0]]) }], from: mid, to: now, yMax: 100, yMin: 0, yFmt: v => `${Math.round(v)}%`, wash: true }), null));
    }

    if (d.curve) {
      // The line's stations' usual day, 05:00 to midnight, with now marked.
      const base = mid;
      const pts = d.curve.map((v, i) => [base + i * 15 * 60e3, v]).slice(20);
      grid.appendChild(card('How busy its stations usually are', `Average of its Underground stations on a usual ${new Date().toLocaleDateString('en-GB', { weekday: 'long', timeZone: 'Europe/London' })}, as a share of each station's busiest (TfL)`,
        host => lineChart(host, { series: [{ name: 'Usual', color: C.aqua, points: pts }], from: pts[0][0], to: base + 24 * 3600e3, yMin: 0, yFmt: v => `${Math.round(v)}%`, wash: true }), null));
    }
    if (d.stations.length) {
      grid.appendChild(card('Stations busiest right now', "Live, as a share of each station's usual busiest",
        host => barChart(host, { rows: d.stations.slice(0, 15).map(x => ({ label: x.name, value: x.live, parts: [x.live] })), fmt: v => `${v}%`, colors: [C.aqua] }),
        { head: ['Station', 'Now'], rows: d.stations.map(x => [x.name, `${x.live}%`]) }));
    }

    if (d.boarders) {
      const b = d.boarders;
      grid.appendChild(card('Passengers by year', `Times someone boarded the line each financial year, from TfL's NUMBAT counts${b.shared ? ' (Circle and Hammersmith & City counted together)' : ''}. The dip is the pandemic.`,
        host => columnChart(host, { values: b.values, minTop: 1, color: colour === '#000000' ? '#9c9c9c' : colour, fmt: v => compact(v),
          ticks: i => `${String(b.years[i]).slice(2)}/${String(b.years[i] + 1).slice(2)}`, label: i => `boardings in ${b.years[i]}/${String(b.years[i] + 1).slice(2)}` }),
        { head: ['Year', 'Boardings'], rows: b.years.map((y, i) => [`${y}/${String(y + 1).slice(2)}`, b.values[i] == null ? '–' : b.values[i].toLocaleString('en-GB')]) }));
    }

    const days = d.days.slice(-30);
    if (days.length) {
      const lab = i => { const dt = new Date(`${days[i].day}T12:00:00Z`); return days.length <= 7 || i % (days.length <= 15 ? 2 : 4) === 0 ? dt.toLocaleDateString('en-GB', { weekday: 'short' }).slice(0, 2) + dt.getUTCDate() : null; };
      grid.appendChild(card('Disruption by day', `Minutes below good service each day, not counting overnight closing${days.some(x => x.est) ? '. Days before 22 December are worked out from older records' : ''}`,
        host => columnChart(host, { values: days.map(x => x.badMin), minTop: 60, fmt: v => `${Math.round(v)}`, color: C.orange, ticks: lab, label: i => `min below good service on ${days[i].day}` }),
        { head: ['Day', 'Minutes'], rows: days.map(x => [x.day, x.badMin ?? 'Not recorded']) }));
      if (days.filter(x => x.busy != null).length > 1) {
        grid.appendChild(card('How full by day', 'Average share of seats taken across its trains',
          host => columnChart(host, { values: days.map(x => x.busy), minTop: 50, fmt: v => `${Math.round(v)}%`, color: C.aqua, ticks: lab, label: i => `of seats on ${days[i].day}` }),
          { head: ['Day', 'Seats taken'], rows: days.map(x => [x.day, x.busy != null ? `${x.busy}%` : '–']) }));
      }
      grid.appendChild(card('Trains by day', 'Average number running',
        host => columnChart(host, { values: days.map(x => x.trains), fmt: v => `${Math.round(v)}`, color: colour === '#000000' ? '#9c9c9c' : colour, ticks: lab, label: i => `trains on average on ${days[i].day} (peak ${days[i].peak ?? '–'})` }),
        { head: ['Day', 'Average', 'Most at once'], rows: days.map(x => [x.day, x.trains ?? '–', x.peak ?? '–']) }));
      if (days.some(x => x.onTime != null)) {
        grid.appendChild(card('Punctuality by day', `Average share within ${data.onTimeMinutes} minutes`,
          host => columnChart(host, { values: days.map(x => x.onTime), minTop: 100, fmt: v => `${Math.round(v)}%`, color: C.blue, ticks: lab, label: i => `on time on ${days[i].day} (average ${days[i].late ?? '–'} min late)` }),
          { head: ['Day', 'On time', 'Average late'], rows: days.map(x => [x.day, x.onTime ?? '–', x.late ?? '–']) }));
      }
    }
    if (days.length < 2) grid.appendChild(empty('The by-day charts fill in as days go by: today is the first day being recorded for each line.'));
  }

  // How reliable each line has been: a square a day, brighter for more
  // disruption, and the share of service time with good service.
  function reliability(host) {
    const url = `/api/trends?days=${range}`, d = get(url);
    host.appendChild(rangeBar(d));
    if (!d) { host.appendChild(waiting(url)); return; }
    const name = id => { const l = (data.tfl.lines || []).find(x => x.id === id); return l ? l.name : id; };
    const rows = d.lines.filter(l => l.good != null || l.today.good != null).sort((a, b) => (b.good ?? b.today.good) - (a.good ?? a.today.good));
    if (!rows.length) { host.appendChild(card('Reliability', '', empty('Recording starts today.'), null)); return; }
    const RAMP = ['#17303f', '#5a412d', '#94502a', '#d06125', '#ff9a5c'], cut = [0.5, 10, 30, 60];   // % of the day disrupted
    const col = g => { const b = 100 - g; let i = 0; while (i < 4 && b > cut[i]) i++; return RAMP[i]; };
    const box = document.createElement('div');
    box.className = 'st-rel';
    box.innerHTML = rows.map(l => `<div class="r" role="button" tabindex="0" data-line="${esc(l.id)}"><span class="nm"><i style="background:${TFL_COLOUR[l.id] || '#888'}"></i>${esc(name(l.id))}</span>
      <span class="cells">${l.days.map((x, i) => `<i ${x.good == null ? 'class="none"' : `style="background:${col(x.good)}"`} data-i="${i}"></i>`).join('')}</span>
      <span class="v"><b>${pct(l.good ?? l.today.good)}</b>${l.before && l.before.good != null && l.good != null ? delta(l.good, l.before.good, METRICS.on) : `<small>${l.bad != null ? `${num(l.bad)} min a day` : 'today'}</small>`}</span></div>`).join('')
      + `<div class="r axis"><span></span><span class="cells-ax"><em>${esc(dayShort(d.series[0].d))}</em><em>Today</em></span><span></span></div>
      <div class="st-legend scale"><span>No disruption</span><span class="ramp">${RAMP.map(c => `<i style="background:${c}"></i>`).join('')}</span><span>Most of the day</span><span><i class="nr"></i>Not recorded</span></div>`;
    for (const r of box.querySelectorAll('[data-line]')) {
      const l = rows.find(x => x.id === r.dataset.line);
      const open = () => { lineView = `tfl-${l.id}`; render(); $('st-content').scrollTop = 0; };
      r.onclick = open;
      r.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } };
      for (const c of r.querySelectorAll('[data-i]')) {
        c.addEventListener('pointermove', e => { const x = l.days[+c.dataset.i];
          const split = [['minor delays', x.minor], ['severe delays or part closed', x.severe], ['suspended or closed', x.closed]].filter(q => q[1] >= 1);
          showTip(`<div class="when">${d.series[+c.dataset.i].week ? `Week of ${esc(dayShort(x.d))}` : esc(dayLong(x.d))}</div>${x.good == null ? '<span>Not recorded</span>' : `<b>${x.good}%</b> good service<br><span>${x.est ? `about ${num(x.bad)} min disrupted` : split.length ? split.map(q => `${num(q[1])} min ${q[0]}`).join(', ') : 'No disruption'}</span>`}`, e.clientX, e.clientY); });
        c.addEventListener('pointerleave', hideTip);
      }
    }
    const est = rows.some(l => l.days.some(x => x.est));
    host.appendChild(card('How reliable each line has been', `Share of its running hours with good service over the ${RANGE_WORDS[range]}, most reliable first. Overnight closing isn't counted.${est ? ' Days before 22 December are worked out from older records, and some weekends are missing.' : ''}`, box,
      { head: ['Line', 'Good service', 'Disrupted minutes a day', 'Today'], rows: rows.map(l => [name(l.id), pct(l.good), l.bad ?? '–', pct(l.today.good)]) }));
  }

  function renderLondon(el) {
    if (lineView) { renderLine(el, lineView); return; }
    const ORDER = { critical: 0, serious: 1, warning: 2, good: 3, night: 4 };
    const lines = (data.tfl.lines || []).slice()
      .sort((a, b) => ORDER[level(a.severity)] - ORDER[level(b.severity)] || a.name.localeCompare(b.name));
    if (!lines.length) { el.appendChild(empty('Waiting for TfL’s line status.')); return; }
    const badLines = lines.filter(l => isBad(level(l.severity)));
    const bad = badLines.length;
    el.appendChild(tiles([
      { label: 'Lines with good service', value: `${lines.length - bad}`, unit: ` of ${lines.length}`, note: `checked at ${hhmm(data.tfl.at)}` },
      { label: 'Lines with problems', value: `${bad}`, note: bad ? badLines.map(l => l.name).join(', ') : 'None right now' },
    ]));

    const grid = document.createElement('div');
    grid.className = 'st-grid';
    el.appendChild(grid);

    const first = document.createElement('div');
    grid.appendChild(first);
    first.className = 'wide';
    reliability(first);

    // The explorer: one tile per line with its service, trains running now
    // and how busy they are. Each opens the line's own page.
    const live = data.londonLive || {};
    const board = document.createElement('div');
    board.className = 'st-xplore';
    board.innerHTML = lines.map(l => {
      const lv = level(l.severity);
      const L = live[l.id];
      const avg = L && L.avgPct != null ? BUSY[band(L.avgPct)] : null;
      return `<div class="st-xp ${lv}" data-line="${esc(l.id)}" role="button" tabindex="0" title="Open ${esc(l.name)}" style="--c:${TFL_COLOUR[l.id] || '#888'}">
        <div class="xp-top"><span class="nm">${esc(l.name)}</span>
          <span class="stt"><b style="background:${S[lv]}" aria-hidden="true">${ICON[lv]}</b>${esc(l.status)}</span></div>
        <div class="xp-nums">
          <div><b>${L ? num(L.trains) : '–'}</b><span>trains now</span></div>
          <div>${avg ? `<b class="lv"><i style="background:${avg.c}"></i>${esc(avg.name)}</b><span>${
            L.people && L.peopleN === L.withLoad ? `~${num(L.people)} aboard` : `${L.avgPct}% of seats`}, ${L.withLoad} counted</span>` : '<b class="lv none">–</b><span>no passenger figures</span>'}</div>
        </div>
        ${busyBar(L ? L.bands : [0, 0, 0, 0])}
        ${l.reason && isBad(lv) ? `<p class="why">${esc(l.reason)}</p>` : ''}
      </div>`;
    }).join('');
    for (const b of board.querySelectorAll('[data-line]')) {
      const open = () => { lineView = `tfl-${b.dataset.line}`; render(); $('st-content').scrollTop = 0; };
      b.onclick = open;
      b.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } };
    }
    grid.appendChild(card('Right now', 'Service from TfL, trains running and how busy they are. Open a line to dig in.', board, {
      head: ['Line', 'Status', 'Trains now', 'Average busy', 'People aboard (counted)'],
      rows: lines.map(l => { const L = live[l.id]; return [l.name, l.status, L ? L.trains : '–', L && L.avgPct != null ? BUSY[band(L.avgPct)].name : '–', L && L.people ? L.people : '–']; }),
    }, 'wide'));


    // Today's record: one strip per line, coloured by status, with how long
    // each spent at less than good service.
    const dayRec = data.tfl.day || {};
    const mid = londonMidnight(), now = Date.now();
    const from0 = Math.min(now, ...Object.values(dayRec).filter(Array.isArray).map(a => (a[0] ? a[0][0] : now)));
    const strips = document.createElement('div');
    strips.className = 'st-strips';
    const tableRows = [];
    for (const l of lines) {
      const segs = (dayRec[l.id] || []).filter(Array.isArray);
      if (!segs.length) continue;
      let html = '', badMin = 0;
      segs.forEach((s, i) => {
        const a = Math.max(s[0], from0), b = i + 1 < segs.length ? segs[i + 1][0] : now;
        const lv = level(s[1]);
        const left = ((a - from0) / (now - from0 || 1)) * 100, w = ((b - a) / (now - from0 || 1)) * 100;
        if (isBad(lv)) badMin += (b - a) / 60000;
        html += `<span class="seg ${lv}" style="left:${left}%;width:${Math.max(w, 0.4)}%;background:${S[lv]}"
          data-tip="${esc(`${s[2]} · ${hhmm(a)}–${hhmm(b)}`)}"></span>`;
        tableRows.push([l.name, s[2], hhmm(a), hhmm(b)]);
      });
      strips.insertAdjacentHTML('beforeend', `<div class="st-strip"><span class="nm"><i style="background:${TFL_COLOUR[l.id] || '#888'}"></i>${esc(l.name)}</span>
        <span class="track">${html}</span><span class="mins">${badMin >= 1 ? `${Math.round(badMin)} min` : ''}</span></div>`);
    }
    strips.insertAdjacentHTML('beforeend', `<div class="st-strip axis"><span></span><span class="track">
      <em style="left:0">${hhmm(from0)}</em><em style="right:0">${hhmm(now)}</em></span><span></span></div>
      <div class="st-legend">${Object.keys(S).map(k => `<span><b class="ic" style="background:${S[k]}">${ICON[k]}</b>${LEVEL_NAME[k]}</span>`).join('')}</div>`);
    for (const seg of strips.querySelectorAll('.seg')) {
      seg.addEventListener('pointermove', e => showTip(`<b>${esc(seg.dataset.tip)}</b>`, e.clientX, e.clientY));
      seg.addEventListener('pointerleave', hideTip);
    }
    grid.appendChild(card('Today, line by line', from0 > mid + 3600e3 ? `Recorded since ${hhmm(from0)}; minutes are time spent below good service` : 'Minutes are time spent below good service',
      strips, { head: ['Line', 'Status', 'From', 'To'], rows: tableRows }, 'wide'));

  }

  function renderRoutes(el) {
    const form = document.createElement('form');
    form.className = 'st-form';
    form.innerHTML = `<div class="st-form-row">
        <label>From<input name="from" list="st-stations" placeholder="e.g. Staines" autocomplete="off" required></label>
        <span class="arrow" aria-hidden="true">→</span>
        <label>To<input name="to" list="st-stations" placeholder="e.g. London Waterloo" autocomplete="off" required></label>
        <button type="submit">Track this route</button>
      </div>
      <p class="st-msg" role="status"></p>
      <div class="st-tflhelp" hidden></div>
      <datalist id="st-stations"></datalist>`;
    el.appendChild(form);
    const dl = form.querySelector('datalist');
    // Every station is suggested, the Underground's too: a route with one is
    // split into the National Rail parts that can be recorded.
    const fill = () => { dl.innerHTML = (allPlaces || stations || []).map(s => `<option value="${esc(s)}">`).join(''); };
    if (stations && allPlaces) fill();
    else {
      Promise.all([
        stations ? stations : fetch('/api/stations').then(r => r.json()),
        allPlaces ? allPlaces : fetch('/api/plan/places').then(r => r.json()),
      ]).then(([a, b]) => { stations = a; allPlaces = b; fill(); }).catch(() => {});
    }
    const isRail = n => (stations || []).some(s => s.toLowerCase() === String(n).trim().toLowerCase());
    const help = form.querySelector('.st-tflhelp');
    form.onsubmit = async e => {
      e.preventDefault();
      const msg = form.querySelector('.st-msg');
      help.hidden = true;
      const from = form.from.value.trim(), to = form.to.value.trim();
      if (stations && (!isRail(from) || !isRail(to))) {
        msg.textContent = 'Finding the National Rail part of that journey…';
        const pl = await fetch(`/api/plan?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`).then(r => r.json()).catch(() => null);
        msg.textContent = '';
        const legs = [];
        for (const l of ((pl && pl.journeys && pl.journeys[0]) || { legs: [] }).legs) {
          if (l.mode === 'national-rail' && isRail(l.from) && isRail(l.to) && !legs.some(x => x.from === l.from && x.to === l.to)) legs.push({ from: l.from, to: l.to });
        }
        const tflEnd = !isRail(from) ? from : to;
        help.hidden = false;
        help.innerHTML = `<p><b>Track the whole journey</b>, National Rail and TfL together: each day it's checked before you
            leave for cancellations, delays, line closures, strikes and engineering works, with a better route if there is one,
            and a heads-up the evening before planned disruption.</p>
          <div class="st-tflbtns st-whole"><label>Usually leaving at <input type="time" value="08:00" data-time></label>
            <button type="button" class="st-go" data-whole>Track ${esc(from)} → ${esc(to)}</button>
            <button type="button" class="st-mini" data-plan>Plan it now</button></div>
          ${legs.length ? `<p class="st-fine">The punctuality record below is for National Rail trains only (the Underground has no timetable to
            measure against). You can also record the National Rail part${legs.length > 1 ? 's' : ''}:</p>
            <div class="st-tflbtns">${legs.map((l, i) => `<button type="button" class="st-mini" data-leg="${i}">Record ${esc(l.from)} → ${esc(l.to)}</button>`).join('')}</div>` : ''}`;
        help.querySelector('[data-whole]').onclick = async e => {
          const b = e.currentTarget;
          if (!window.trainPlanner) return;
          b.disabled = true; b.textContent = 'Adding…';
          await window.trainPlanner.add(from, to, help.querySelector('[data-time]').value || '08:00');
          close();
          window.trainPlanner.show('mine');
        };
        for (const b of help.querySelectorAll('[data-leg]')) {
          b.onclick = async () => {
            const l = legs[+b.dataset.leg];
            const r = await fetch('/api/stats/routes', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(l) });
            const out = await r.json().catch(() => ({}));
            if (!r.ok) { b.textContent = out.error || 'Could not add that route'; b.disabled = true; return; }
            b.textContent = `Recording ${l.from} → ${l.to}`; b.disabled = true;
            load();
          };
        }
        help.querySelector('[data-plan]').onclick = () => {
          close();
          if (window.trainPlanner) window.trainPlanner.plan(from, to);
        };
        return;
      }
      msg.textContent = 'Adding…';
      try {
        const r = await fetch('/api/stats/routes', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ from: form.from.value, to: form.to.value }),
        });
        const out = await r.json();
        if (!r.ok) { msg.textContent = out.error || 'Could not add that route.'; return; }
        msg.textContent = '';
        await load();
      } catch { msg.textContent = 'Could not reach the server.'; }
    };

    // Phone alerts, through the free ntfy app.
    const al = document.createElement('section');
    al.className = 'st-card st-alerts';
    if (!data.alerts) {
      al.innerHTML = `<header><div><h3>Phone alerts</h3><p>Get a notification when a train on one of your routes is cancelled, running late or very busy.</p></div></header>
        <button type="button" class="st-go">Set up phone alerts</button>`;
      al.querySelector('button').onclick = async () => { await fetch('/api/stats/alerts/setup', { method: 'POST' }); load(); };
    } else {
      al.innerHTML = `<header><div><h3>Phone alerts</h3><p>Sent through <b>ntfy</b>, a free notification app.</p></div></header>
        <ol class="st-steps">
          <li>Install <b>ntfy</b> on your phone (App Store or Google Play).</li>
          <li>In the app, tap <b>+</b> and subscribe to this topic, leaving the server as ntfy.sh:
            <code class="st-topic">${esc(data.alerts.topic)}</code> <button type="button" class="st-mini" data-copy>Copy</button></li>
          <li>Switch alerts on for a route below, then <button type="button" class="st-mini" data-test>Send a test</button></li>
        </ol>
        <p class="st-msg" role="status"></p>
        <p class="st-fine">Anyone who knows the topic name can see these alerts, so keep it to yourself.</p>`;
      al.querySelector('[data-copy]').onclick = () => navigator.clipboard && navigator.clipboard.writeText(data.alerts.topic);
      al.querySelector('[data-test]').onclick = async () => {
        const m = al.querySelector('.st-msg');
        m.textContent = 'Sending…';
        const r = await fetch('/api/stats/alerts/test', { method: 'POST' }).catch(() => null);
        m.textContent = r && r.ok ? 'Sent. It should arrive on your phone in a few seconds.' : 'Could not send. Try again in a minute.';
      };
    }
    el.appendChild(al);

    if (!data.routes.length) {
      el.appendChild(empty('Pick two stations above to start recording how the trains between them actually run: every journey’s delay, cancellations, and which times of day are worst. The record starts now and builds up day by day (kept for 60 days).'));
      return;
    }
    const on = data.onTimeMinutes;
    for (const r of data.routes) {
      const recs = r.records;
      const arrived = recs.filter(x => !x.cancelled && x.arrLate != null);
      const onTime = arrived.filter(x => x.arrLate <= on).length;
      const cancelled = recs.filter(x => x.cancelled).length;
      const avg = arrived.length ? arrived.reduce((s, x) => s + Math.max(0, x.arrLate), 0) / arrived.length : null;
      const worst = arrived.length ? Math.max(...arrived.map(x => x.arrLate)) : null;
      const todayRecs = recs.filter(x => (x.dep || x.arr) >= londonMidnight());

      const box = document.createElement('section');
      box.className = 'st-route';
      box.innerHTML = `<header><h3>${esc(r.from)} <span>→</span> ${esc(r.to)}</h3>
        <button type="button" class="st-del" title="Stop tracking this route">Remove</button></header>`;
      // This route's alert settings.
      const a = r.alert || { on: false, from: '', to: '', weekdays: true, busy: true };
      const ar = document.createElement('form');
      ar.className = 'st-alert-row';
      ar.innerHTML = `<label class="sw"><input type="checkbox" name="on" ${a.on ? 'checked' : ''}> Alert me about this route</label>
        <label>Leaving between <input type="time" name="from" value="${esc(a.from || '')}"></label>
        <label>and <input type="time" name="to" value="${esc(a.to || '')}"></label>
        <label class="sw"><input type="checkbox" name="weekdays" ${a.weekdays ? 'checked' : ''}> Weekdays only</label>
        <label class="sw"><input type="checkbox" name="busy" ${a.busy !== false ? 'checked' : ''}> Include very busy trains</label>
        <span class="st-saved" aria-live="polite"></span>`;
      ar.onchange = async () => {
        const f = ar.elements;
        const body = { on: f.on.checked, from: f.from.value, to: f.to.value, weekdays: f.weekdays.checked, busy: f.busy.checked };
        const out = await fetch(`/api/stats/routes/${encodeURIComponent(r.id)}/alert`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(x => x.json()).catch(() => ({}));
        ar.querySelector('.st-saved').textContent = out.ok ? 'Saved' : 'Not saved';
        if (out.ok && body.on && !data.alerts) load();
      };
      box.appendChild(ar);

      box.querySelector('.st-del').onclick = async () => {
        if (!confirm(`Stop tracking ${r.from} → ${r.to}? Its record will be deleted.`)) return;
        await fetch(`/api/stats/routes/${encodeURIComponent(r.id)}`, { method: 'DELETE' });
        load();
      };
      box.appendChild(tiles([
        { label: 'Journeys recorded', value: num(recs.length), note: `${num(todayRecs.length)} today` },
        { label: 'Arrived on time', value: arrived.length ? ((100 * onTime) / arrived.length).toFixed(0) : '–', unit: arrived.length ? '%' : '', note: `within ${on} min` },
        { label: 'Average delay', value: avg == null ? '–' : avg.toFixed(1), unit: avg == null ? '' : ' min', note: worst != null ? `worst +${worst} min` : '' },
        { label: 'Cancelled', value: num(cancelled), note: recs.length ? `${((100 * cancelled) / recs.length).toFixed(1)}% of journeys` : '' },
      ]));
      const grid = document.createElement('div');
      grid.className = 'st-grid';
      box.appendChild(grid);

      const plotted = recs.filter(x => x.arr && (x.arrLate != null || x.cancelled));
      grid.appendChild(card('Every journey', 'How late each train reached its destination',
        plotted.length ? host => journeyDots(host, plotted, on) : empty('No journeys finished yet. Each train is recorded when it arrives.'),
        plotted.length ? { head: ['Date', 'Due', 'Operator', 'Arrival'], rows: plotted.slice(-200).reverse().map(x => [day(x.arr), hhmm(x.arr), x.toc || '', x.cancelled ? 'Cancelled' : x.arrLate <= 0 ? 'On time' : `+${x.arrLate} min`]) } : null, 'wide'));

      const byHour = Array.from({ length: 24 }, () => []);
      for (const x of arrived) {
        const h = +new Date(x.dep || x.arr).toLocaleString('en-GB', { hour: '2-digit', hourCycle: 'h23', timeZone: 'Europe/London' });
        byHour[h].push(Math.max(0, x.arrLate));
      }
      const avgByHour = byHour.map(a => (a.length ? Math.round((a.reduce((s, v) => s + v, 0) / a.length) * 10) / 10 : null));
      grid.appendChild(card('Average delay by time of day', 'By hour of departure',
        arrived.length >= 3 ? host => columnChart(host, { values: avgByHour, fmt: v => `${Math.round(v * 10) / 10}`, color: C.orange,
          label: h => `min average, ${String(h).padStart(2, '0')}:00–${String(h).padStart(2, '0')}:59 (${byHour[h].length} journeys)` })
          : empty('Needs a few journeys first.'),
        arrived.length >= 3 ? { head: ['Hour', 'Journeys', 'Average delay'], rows: avgByHour.map((v, h) => [`${String(h).padStart(2, '0')}:00`, byHour[h].length, v == null ? '–' : `${v} min`]) } : null));

      const up = document.createElement('div');
      up.className = 'st-next';
      const next = r.upcoming.filter(x => x.dep >= Date.now() - 20 * 60000).slice(0, 8);
      up.innerHTML = next.length ? next.map(x => {
        const late = x.arrEst && x.arr ? Math.round((x.arrEst - x.arr) / 60000) : null;
        const st = x.cancelled ? ['critical', 'Cancelled'] : x.depAct ? ['good', late > on ? `Running, +${late} min` : 'On its way']
          : late > on ? ['serious', `Expected +${late} min`] : late > 0 ? ['warning', `Expected +${late} min`] : ['good', 'On time'];
        return `<div class="row"><span class="t">${hhmm(x.dep)}</span><span class="op">${esc(x.toc || '')}<small>arrives ${hhmm(x.arr)}</small></span>
          <span class="stt"><b style="background:${S[st[0]]}">${ICON[st[0]]}</b>${esc(st[1])}</span></div>`;
      }).join('') : '';
      if (!next.length) up.appendChild(empty('No trains due in the next few hours that Darwin knows about.'));
      grid.appendChild(card('Next trains', 'Live from Darwin', up, null));
      el.appendChild(box);
    }
  }

  // ---------- frame ----------

  // ---- journeys by day, for a line or the whole network ----
  let jLine = 'all';
  try { jLine = localStorage.getItem('traintracker.journeysLine') || 'all'; } catch { /* fine */ }
  let jData = null;
  async function renderJourneys(el) {
    const holder = document.createElement('div');
    el.appendChild(holder);
    const draw = d => {
      holder.innerHTML = '';
      // The line picker, grouped as in the map's line list.
      const bar = document.createElement('div');
      bar.className = 'st-jbar';
      const groups = new Map();
      for (const l of d.lines) { if (!groups.has(l.group)) groups.set(l.group, []); groups.get(l.group).push(l); }
      bar.innerHTML = `<label>Line <select id="st-jline">
          <option value="all" ${d.line === 'all' ? 'selected' : ''}>All lines</option>
          ${[...groups].map(([g, ls]) => `<optgroup label="${esc(g)}">${ls.map(l => `<option value="${esc(l.id)}" ${l.id === d.line ? 'selected' : ''}>${esc(l.name)}</option>`).join('')}</optgroup>`).join('')}
        </select></label>
        <span>Counted since ${esc(day(Date.parse(`${d.since}T12:00:00Z`)))}</span>`;
      holder.appendChild(bar);
      bar.querySelector('select').onchange = e => {
        jLine = e.target.value;
        try { localStorage.setItem('traintracker.journeysLine', jLine); } catch { /* fine */ }
        jData = null;
        holder.innerHTML = '';
        holder.appendChild(empty('Loading…'));
        load2();
      };

      const past = d.days.filter(x => x.day !== d.today.day);
      const last7 = past.slice(-7);
      const avg7 = last7.length ? Math.round(last7.reduce((a, x) => a + x.trains, 0) / last7.length) : null;
      const yest = past[past.length - 1];
      holder.appendChild(tiles([
        { label: 'Train journeys today so far', value: num(d.today.trains), note: `${d.name}, counted from the live feeds` },
        { label: 'Yesterday', value: yest ? num(yest.trains) : '–', note: yest ? day(Date.parse(`${yest.day}T12:00:00Z`)) : 'Counting started today' },
        { label: 'Average day, last 7', value: avg7 != null ? num(avg7) : '–', note: last7.length ? `${last7.length} full day${last7.length === 1 ? '' : 's'} recorded` : 'Needs a full day first' },
        d.today.pax != null ? { label: 'Passenger journeys today (estimate)', value: `~${compact(d.today.pax)}`,
          note: d.line === 'all' ? 'National Rail, Underground and DLR' : d.shared ? "TfL's yearly boardings, shared with the Circle and H&C" : "From TfL's yearly boardings" }
          : { label: 'Passenger journeys', value: '–', note: 'No yearly total is published for this line' },
      ]));

      const grid = document.createElement('div');
      grid.className = 'st-grid';
      holder.appendChild(grid);
      const all = d.days.slice(-30);
      const lab = i => { const dt = new Date(`${all[i].day}T12:00:00Z`); return all.length <= 10 || i % 3 === 0 ? dt.toLocaleDateString('en-GB', { weekday: 'short' }).slice(0, 2) + dt.getUTCDate() : null; };
      grid.appendChild(card('Train journeys by day', `Each train counted once a day${d.line === 'all' ? '' : ' if it ran along this line'}. Today is so far.`,
        all.length > 1 || past.length ? host => columnChart(host, { values: all.map(x => x.trains), minTop: 10, fmt: v => num(Math.round(v)), color: C.blue, ticks: lab,
          label: i => `train journeys on ${all[i].day}${all[i].day === d.today.day ? ' so far' : ''}` }) : empty('Recording starts now: the first full day appears tomorrow.'),
        { head: ['Day', 'Train journeys', 'Passenger journeys (estimate)'], rows: all.map(x => [x.day, x.trains, x.pax ?? '–']) }, 'wide'));

      const hrs = d.today.hours;
      grid.appendChild(card('Today, hour by hour', 'Train journeys starting each hour (the hour each was first seen running)',
        host => columnChart(host, { values: hrs, minTop: 10, fmt: v => num(Math.round(v)), color: C.aqua,
          ticks: i => (i % 3 === 0 ? String(i).padStart(2, '0') : null), label: i => `train journeys first seen at ${String(i).padStart(2, '0')}:00${i === d.today.hour ? ' (now)' : ''}` }),
        { head: ['Hour', 'Train journeys'], rows: hrs.map((v, i) => [`${String(i).padStart(2, '0')}:00`, v]) }));

      if (all.some(x => x.pax != null)) {
        grid.appendChild(card('Passenger journeys by day (estimate)', d.line === 'all'
          ? 'Published yearly totals for National Rail, the Underground and the DLR, spread over the week: weekdays busier, Sundays quietest'
          : "TfL's yearly boardings for the line, spread over the week. An estimate, not a count.",
          host => columnChart(host, { values: all.map(x => x.pax), minTop: 10, fmt: v => compact(v), color: C.yellow, ticks: lab,
            label: i => `estimated passenger journeys on ${all[i].day}` }),
          { head: ['Day', 'Passenger journeys (estimate)'], rows: all.map(x => [x.day, x.pax ?? '–']) }));
      }
    };
    const load2 = async () => {
      const d = await fetch(`/api/stats/journeys?line=${encodeURIComponent(jLine)}`).then(r => r.json()).catch(() => null);
      if (tab !== 'journeys') return;
      if (!d) { holder.innerHTML = ''; holder.appendChild(empty('Could not load the journey counts.')); return; }
      jData = d;
      draw(d);
    };
    if (jData && jData.line === jLine) draw(jData);
    else { holder.appendChild(empty('Loading…')); }
    load2();
  }

  const TABS = { today: ['Today', renderToday], trends: ['Over time', renderTrends], operators: ['Operators', renderOperators], london: ['London', renderLondon], journeys: ['Daily journeys', renderJourneys] };
  // "My routes" is its own view, opened from the header.
  let routesOnly = false;

  // What is on screen, so an answer that arrives late isn't drawn over it.
  const view = () => `${routesOnly}|${tab}|${range}|${opView}|${lineView}`;
  function redraw() {
    const sc = $('st-content').scrollTop;
    render();
    $('st-content').scrollTop = sc;
  }

  function render() {
    const body = $('st-content');
    body.innerHTML = '';
    hideTip();
    for (const b of overlay.querySelectorAll('.st-tabs button')) b.setAttribute('aria-selected', String(b.dataset.tab === tab));
    overlay.querySelector('.st-tabs').hidden = routesOnly;
    $('st-title').textContent = routesOnly ? 'Punctuality records' : 'Stats';
    if (!data) { body.appendChild(empty('Loading…')); return; }
    $('st-updated').textContent = `Updated ${hhmm(data.now.at)}`;
    if (routesOnly) renderRoutes(body);
    else TABS[tab][1](body);
  }

  async function load() {
    try {
      const r = await fetch('/api/stats');
      data = await r.json();
    } catch {
      if (!data) { $('st-content').innerHTML = ''; $('st-content').appendChild(empty('Could not reach the server.')); }
      return;
    }
    // Keep the scroll position across the refresh.
    // The tabs drawn from the daily record look after themselves.
    if (!routesOnly && drawn && (tab === 'trends' || tab === 'operators')) {
      $('st-updated').textContent = `Updated ${hhmm(data.now.at)}`;
      get(tab === 'operators' && opView ? `/api/trends/operator?name=${encodeURIComponent(opView)}&days=${range}` : `/api/trends?days=${range}`);
      return;
    }
    redraw();
    drawn = true;
  }
  let drawn = false;

  // Stats follow the map's mode: London's tab in Tube mode, the national
  // overview otherwise (until someone picks a tab themselves).
  let statsMode = null;
  function open(routes = false) {
    routesOnly = routes === true;
    const m = window.trainTracker && window.trainTracker.mode && window.trainTracker.mode();
    if (m && m !== statsMode) {
      if (m === 'tube' && TABS.london) tab = 'london';
      else if (tab === 'london') tab = 'today';
      statsMode = m;
    }
    overlay.hidden = false;
    drawn = false;
    document.body.classList.add('stats-open');
    render();
    load();
    clearInterval(timer);
    // Refresh while open, but not while someone is typing a route.
    timer = setInterval(() => { if (!overlay.contains(document.activeElement) || document.activeElement.tagName !== 'INPUT') load(); }, 30000);
  }
  function close() {
    overlay.hidden = true;
    document.body.classList.remove('stats-open');
    clearInterval(timer);
    hideTip();
  }

  overlay.querySelector('.st-tabs').innerHTML = Object.entries(TABS)
    .map(([k, [name]]) => `<button type="button" role="tab" data-tab="${k}">${name}</button>`).join('');
  overlay.querySelector('.st-tabs').addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b) return;
    tab = b.dataset.tab;
    lineView = null; opView = null;
    $('st-content').scrollTop = 0;
    try { localStorage.setItem('traintracker.statsTab', tab); } catch { /* fine */ }
    render();
  });
  try { const t = localStorage.getItem('traintracker.statsTab'); if (TABS[t]) tab = t; } catch { /* fine */ }
  $('stats-open').onclick = () => open(false);
  if ($('routes-open')) $('routes-open').onclick = () => open(true);
  window.trainStats = { openRecords: () => open(true), open: () => open() };
  $('st-close').onclick = close;
  addEventListener('keydown', e => { if (e.key === 'Escape' && !overlay.hidden) close(); });
  let rz = null;
  addEventListener('resize', () => { if (overlay.hidden) return; clearTimeout(rz); rz = setTimeout(render, 150); });
})();
