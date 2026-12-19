// The stats page: a full-screen dashboard over the map, opened from the
// sidebar. Four tabs - the network now and through the day, operators,
// London's lines, and routes the person has chosen to track. Charts are
// plain SVG drawn here, so there is nothing extra to download.
(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const NS = 'http://www.w3.org/2000/svg';

  // Categorical slots, dark steps, validated against the card surface.
  const C = { blue: '#338ced', orange: '#e76624', aqua: '#00a888', yellow: '#d28e05' };
  // Status colours: kept for service state only, always with an icon and words.
  const S = { good: '#0aac23', warning: '#fbb315', serious: '#f18a59', critical: '#dc3c3d' };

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

  let data = null, tab = 'overview', timer = null, stations = null, allPlaces = null;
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
    const labelW = Math.min(190, Math.round(W * 0.36)), valW = 54, rowH = 26, barH = 14;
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

  function spark(points, color) {
    const W = 120, H = 30;
    const vs = points.map(p => p[1]).filter(Number.isFinite);
    if (vs.length < 2) return '';
    const lo = Math.min(...vs), hi = Math.max(...vs), t0 = points[0][0], t1 = points[points.length - 1][0];
    const x = t => ((t - t0) / (t1 - t0 || 1)) * (W - 6) + 3;
    const y = v => H - 4 - ((v - lo) / (hi - lo || 1)) * (H - 8);
    const d = points.filter(p => Number.isFinite(p[1])).map((p, i) => `${i ? 'L' : 'M'}${x(p[0]).toFixed(1)},${y(p[1]).toFixed(1)}`).join('');
    const l = points[points.length - 1];
    return `<svg class="spark" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" aria-hidden="true">
      <path d="${d}" fill="none" stroke="#6b7280" stroke-width="1.5" stroke-linejoin="round"/>
      ${Number.isFinite(l[1]) ? `<circle cx="${x(l[0])}" cy="${y(l[1])}" r="3.5" fill="${color}"/>` : ''}</svg>`;
  }

  // ---------- tabs ----------

  function tiles(list) {
    const d = document.createElement('div');
    d.className = 'st-tiles';
    d.innerHTML = list.map(t => `<div class="st-tile">
      <span class="lab">${esc(t.label)}</span>
      <span class="big">${esc(t.value)}${t.unit ? `<small>${esc(t.unit)}</small>` : ''}</span>
      ${t.note ? `<span class="note">${esc(t.note)}</span>` : ''}
      ${t.spark || ''}</div>`).join('');
    return d;
  }

  function today(h) {
    const mid = londonMidnight();
    return h.filter(x => x.t >= mid);
  }

  function renderOverview(el) {
    const n = data.now, hist = today(data.history), mid = londonMidnight(), now = Date.now();
    const series = (fn) => hist.map(h => [h.t, fn(h)]);
    el.appendChild(tiles([
      { label: 'On time right now', value: n.onTimePct == null ? '–' : n.onTimePct.toFixed(1), unit: n.onTimePct == null ? '' : '%',
        note: `${num(n.timed)} passenger trains with a delay figure`, spark: spark(series(h => h.onTime), C.blue) },
      { label: 'Average delay', value: n.avgLate == null ? '–' : n.avgLate.toFixed(1), unit: n.avgLate == null ? '' : ' min',
        note: `${num(n.late15)} trains 15+ min late`, spark: spark(series(h => h.avgLate), C.orange) },
      { label: 'Trains on the map', value: num(n.onMap),
        note: `${num(n.types.passenger)} passenger · ${num(n.types.freight)} freight · ${num(n.types.tfl)} TfL`, spark: spark(series(h => h.onMap), C.aqua) },
      ...(data.rtppm && data.rtppm.national && data.rtppm.national.ppm != null ? [{
        label: 'Official punctuality today (PPM)', value: String(data.rtppm.national.ppm), unit: '%',
        note: `${num(data.rtppm.national.onTime)} of ${num(data.rtppm.national.total)} trains on time · last hour ${data.rtppm.national.rolling ?? '–'}%`,
        spark: spark(series(h => h.ppm), C.blue) }] : []),
      { label: 'Cancelled today', value: num(n.cancellations.cancelled),
        note: n.cancellations.trains ? `of ${num(n.cancellations.trains)} timetabled · ${num(n.cancellations.part)} part-cancelled` : 'Waiting for the timetable',
        spark: spark(series(h => h.cancelled), C.yellow) },
    ]));

    const grid = document.createElement('div');
    grid.className = 'st-grid';
    el.appendChild(grid);
    const enough = hist.length >= 2;
    grid.appendChild(card('On time through the day', `Passenger trains within ${data.onTimeMinutes} minutes of the timetable, sampled every 5 minutes`,
      enough ? host => lineChart(host, {
        series: [{ name: 'On time', color: C.blue, points: series(h => h.onTime) }],
        // Start the scale just below the day's lowest point, on a round ten,
        // so a dip is visible rather than flattened against 0-100.
        from: mid, to: now, yMax: 100, yFmt: v => `${Math.round(v)}%`, wash: true,
        yMin: Math.max(0, Math.floor((Math.min(...hist.map(h => h.onTime).filter(Number.isFinite), 100) - 5) / 10) * 10),
      }) : empty('Building up: the first points are recorded five minutes after the server starts, then every five minutes.'),
      enough ? { head: ['Time', 'On time', 'Average delay'], rows: hist.map(h => [hhmm(h.t), h.onTime == null ? '–' : `${h.onTime}%`, h.avgLate == null ? '–' : `${h.avgLate} min`]) } : null, 'wide'));

    grid.appendChild(card('Trains on the map', 'By type, through the day',
      enough ? host => lineChart(host, {
        series: [
          { name: 'Passenger', color: C.blue, points: series(h => h.types.passenger) },
          { name: 'TfL', color: C.yellow, points: series(h => h.types.tfl) },
          { name: 'Freight', color: C.orange, points: series(h => h.types.freight) },
          { name: 'Empty & other', color: C.aqua, points: series(h => h.types.other) },
        ],
        from: mid, to: now, yFmt: compact,
      }) : empty('Building up through the day.'),
      enough ? { head: ['Time', 'Passenger', 'TfL', 'Freight', 'Other'], rows: hist.map(h => [hhmm(h.t), h.types.passenger, h.types.tfl, h.types.freight, h.types.other]) } : null));

    grid.appendChild(card('Average delay through the day', 'Minutes late, across every passenger train with a delay figure',
      enough ? host => lineChart(host, {
        series: [{ name: 'Average delay', color: C.orange, points: series(h => h.avgLate) }],
        from: mid, to: now, yFmt: v => `${Math.round(v * 10) / 10}`, wash: true,
      }) : empty('Building up through the day.'), null));

    // Most delayed, as a list you can click to find the train.
    const list = document.createElement('div');
    list.className = 'st-worst';
    if (!n.worst.length) list.appendChild(empty('No passenger train is five or more minutes late right now.'));
    else {
      list.innerHTML = n.worst.map(w => `<button type="button" data-id="${esc(w.id)}">
        <span class="late">+${w.var}<small> min</small></span>
        <span class="who"><b>${esc(w.hc)}</b> ${esc(w.toc || '')}</span>
        <span class="where">${esc(w.at)}</span></button>`).join('');
      for (const b of list.querySelectorAll('button')) {
        b.onclick = () => { close(); window.trainTracker && window.trainTracker.focusTrain(b.dataset.id); };
      }
    }
    grid.appendChild(card('Most delayed right now', 'Click one to find it on the map', list, null, 'wide'));

    // Disruption now, from National Rail.
    const inc = (data.incidents || []).filter(i => !i.planned);
    const eng = (data.incidents || []).filter(i => i.planned);
    const box = document.createElement('div');
    box.className = 'st-incs';
    box.innerHTML = inc.length ? inc.map(i => `<div class="st-inc"><b>${esc(i.summary)}</b>
        <span>${esc(i.operators.map(o => o.name).join(', '))}${i.routes ? ` · ${esc(i.routes)}` : ''}</span></div>`).join('')
      : '<p class="st-empty">No unplanned disruption reported right now.</p>';
    grid.appendChild(card('Disruption now', `${inc.length} unplanned problem${inc.length === 1 ? '' : 's'} and ${eng.length} engineering works or planned changes in force, from National Rail`,
      box, eng.length ? { head: ['Engineering works and planned changes', 'Operators', 'Until'], rows: eng.map(i => [i.summary, i.operators.map(o => o.name).join(', '), i.end ? day(i.end) : '–']) } : null, 'wide'));

    // Passengers: an estimate from the published yearly totals.
    const P = data.passengers;
    if (P) {
      const modes = P.modes;
      const share = P.shareSoFar;
      grid.appendChild(card('Passenger journeys today (estimate)',
        `Yearly totals spread over the year and weighted for a ${new Date().toLocaleDateString('en-GB', { weekday: 'long', timeZone: 'Europe/London' })}${share != null ? `; about ${Math.round(share * 100)}% of a usual day's travel has happened by now` : ''}`,
        host => barChart(host, {
          rows: modes.map(m => ({ label: m.name, value: m.today, parts: share != null ? [m.soFar, m.today - m.soFar] : [m.today],
            tip: `<b>About ${compact(m.today)}</b> journeys today${m.soFar != null ? `, ${compact(m.soFar)} so far` : ''}<br><span>${esc(m.name)}: ${(m.n / 1e6).toLocaleString('en-GB', { maximumFractionDigits: 1 })} million a year (${esc(m.period)}, ${esc(m.source)}) · ${compact(m.perDay)} on an average day</span>` })),
          fmt: v => `~${compact(v)}`, colors: [C.blue, '#2b4a6e'], names: share != null ? ['So far today', 'Still to come'] : null,
        }),
        { head: ['Network', 'Today (est.)', 'So far (est.)', 'Average day', 'A year', 'Period', 'Source'],
          rows: modes.map(m => [m.name, `~${m.today.toLocaleString('en-GB')}`, m.soFar != null ? `~${m.soFar.toLocaleString('en-GB')}` : '–', m.perDay.toLocaleString('en-GB'), `${(m.n / 1e6).toLocaleString('en-GB', { maximumFractionDigits: 1 })}m`, m.period, m.source]) },
        'wide'));
    }

    // How full: one blue, light to dark, by level.
    const BUSY = [[29, 'Plenty of seats', '#9dc8f7'], [59, 'Some seats free', '#519ced'], [84, 'Busy', '#2370cd'], [Infinity, 'Very busy', '#0e3d7e']];
    const lvl = p => BUSY.find(b => p <= b[0]);
    const busy = n.busiest || [];
    grid.appendChild(card('Busiest trains right now', busy.length
      ? `How full, from the ${num(n.withLoad)} trains whose operators publish it · click one to find it`
      : 'Only some operators publish how full their trains are',
      busy.length ? host => barChart(host, {
        rows: busy.map(b => ({ id: b.id, label: `${b.hc} · ${b.toc || ''}`, value: b.load, parts: [b.load], color: lvl(b.load)[2],
          tip: `<b>${b.load}% full</b> · ${esc(lvl(b.load)[1])}<br><span>${esc(b.hc)} ${esc(b.toc || '')} · ${esc(b.at)}</span>` })),
        max: 100, fmt: v => `${v}%`, colors: [C.blue],
        onClick: r => { close(); window.trainTracker && window.trainTracker.focusTrain(r.id); },
      }) : empty('No train on the map has a loading figure at the moment. Darwin carries them only for the operators that send them, and usually only once a train is close to or has left a station.'),
      busy.length ? { head: ['Train', 'Operator', 'Full', 'Where'], rows: busy.map(b => [b.hc, b.toc || '', `${b.load}%`, b.at]) } : null, 'wide'));
  }

  function renderOperators(el) {
    const n = data.now;
    const grid = document.createElement('div');
    grid.className = 'st-grid';
    el.appendChild(grid);
    const ops = n.operators;
    grid.appendChild(card('On time by operator', `Share of each operator's trains on the map within ${data.onTimeMinutes} minutes right now (3 or more trains)`,
      ops.length ? host => barChart(host, {
        rows: ops.map(o => ({ label: o.name, value: o.onTimePct, parts: [o.onTimePct],
          tip: `<b>${o.onTimePct}%</b> on time<br><span>${esc(o.name)} · ${o.trains} trains · average ${o.avgLate} min late · worst +${o.worst}</span>` })),
        max: 100, fmt: v => `${v}%`, colors: [C.blue],
      }) : empty('No operator has three or more trains with delay figures on the map yet.'),
      ops.length ? { head: ['Operator', 'Trains', 'On time', 'Average delay', 'Worst'], rows: ops.map(o => [o.name, o.trains, `${o.onTimePct}%`, `${o.avgLate} min`, `+${o.worst}`]) } : null, 'wide'));

    const R = data.rtppm;
    if (R && R.operators && R.operators.length) {
      const list = R.operators.filter(o => o.ppm != null && o.total >= 5).sort((a, b) => b.ppm - a.ppm);
      grid.appendChild(card('Official punctuality today (PPM)', `Network Rail's Public Performance Measure: trains reaching their destination within 5 minutes (10 for long distance), today so far. Nationally ${R.national.ppm}%.`,
        host => barChart(host, {
          rows: list.map(o => ({ label: o.name, value: o.ppm, parts: [o.ppm],
            tip: `<b>${o.ppm}%</b> PPM today${o.rolling != null ? ` · ${o.rolling}% in the last hour` : ''}<br><span>${esc(o.name)} · ${num(o.onTime)} of ${num(o.total)} on time, ${num(o.cancelVeryLate)} cancelled or very late</span>` })),
          max: 100, fmt: v => `${v}%`, colors: [C.blue],
        }),
        { head: ['Operator', 'PPM today', 'Last hour', 'Trains', 'On time', 'Late', 'Cancelled / very late'],
          rows: list.map(o => [o.name, `${o.ppm}%`, o.rolling != null ? `${o.rolling}%` : '–', o.total, o.onTime, o.late, o.cancelVeryLate]) }, 'wide'));
    }

    const byLate = ops.slice().sort((a, b) => b.avgLate - a.avgLate).slice(0, 15);
    grid.appendChild(card('Average delay by operator', 'Minutes late on average, worst first',
      byLate.length ? host => barChart(host, {
        rows: byLate.map(o => ({ label: o.name, value: o.avgLate, parts: [o.avgLate],
          tip: `<b>${o.avgLate} min</b> average<br><span>${esc(o.name)} · ${o.trains} trains</span>` })),
        fmt: v => `${v} min`, colors: [C.orange],
      }) : empty('Nothing to show yet.'), null));

    const c = n.cancellations;
    const cops = c.operators.slice(0, 15);
    grid.appendChild(card('Cancellations today', c.trains ? `${num(c.cancelled)} cancelled and ${num(c.part)} part-cancelled, of ${num(c.trains)} trains in today's timetable` : "From Darwin's timetable for today",
      cops.length ? host => barChart(host, {
        rows: cops.map(o => ({ label: o.name, value: o.cancelled + o.part, parts: [o.cancelled, o.part],
          tip: `<b>${o.cancelled}</b> cancelled, <b>${o.part}</b> part-cancelled<br><span>${esc(o.name)} · of ${o.trains} trains today (${((100 * (o.cancelled + o.part)) / o.trains).toFixed(1)}%)</span>` })),
        fmt: v => num(v), colors: [S.critical, S.serious], names: ['Cancelled', 'Part-cancelled'],
      }) : empty('No cancellations recorded yet today.'),
      cops.length ? { head: ['Operator', 'Timetabled', 'Cancelled', 'Part-cancelled'], rows: cops.map(o => [o.name, o.trains, o.cancelled, o.part]) } : null));
  }

  // TfL severity numbers to the four status levels.
  // 10 Good Service, 18 No Issues, 19 Information; 6 Severe Delays, 5 Part
  // Closure, 11 Part Closed, 3 Part Suspended; 1 Closed, 2 Suspended, 4
  // Planned Closure, 16 Not Running, 20 Service Closed; the rest minor.
  const level = sev => ([10, 18, 19].includes(sev) ? 'good'
    : [6, 5, 11, 3].includes(sev) ? 'serious'
      : [1, 2, 4, 16, 20].includes(sev) ? 'critical' : 'warning');
  const ICON = { good: '✓', warning: '!', serious: '!!', critical: '✕' };
  const LEVEL_NAME = { good: 'Good service', warning: 'Minor delays', serious: 'Severe delays or part closed', critical: 'Suspended or closed' };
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
      ${st && st.reason && lv !== 'good' ? `<p>${esc(st.reason)}</p>` : ''}`;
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

    const days = d.days.slice(-14);
    if (days.length) {
      const lab = i => { const dt = new Date(`${days[i].day}T12:00:00Z`); return days.length <= 7 || i % 2 === 0 ? dt.toLocaleDateString('en-GB', { weekday: 'short' }).slice(0, 2) + dt.getUTCDate() : null; };
      grid.appendChild(card('Disruption by day', 'Minutes below good service each day',
        host => columnChart(host, { values: days.map(x => x.badMin ?? 0), minTop: 60, fmt: v => `${Math.round(v)}`, color: C.orange, ticks: lab, label: i => `min below good service on ${days[i].day}` }),
        { head: ['Day', 'Minutes'], rows: days.map(x => [x.day, x.badMin ?? 0]) }));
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

  function renderLondon(el) {
    if (lineView) { renderLine(el, lineView); return; }
    const ORDER = { critical: 0, serious: 1, warning: 2, good: 3 };
    const lines = (data.tfl.lines || []).slice()
      .sort((a, b) => ORDER[level(a.severity)] - ORDER[level(b.severity)] || a.name.localeCompare(b.name));
    if (!lines.length) { el.appendChild(empty('Waiting for TfL’s line status.')); return; }
    const badLines = lines.filter(l => level(l.severity) !== 'good');
    const bad = badLines.length;
    el.appendChild(tiles([
      { label: 'Lines with good service', value: `${lines.length - bad}`, unit: ` of ${lines.length}` },
      { label: 'Lines with problems', value: `${bad}`, note: bad ? badLines.map(l => l.name).join(', ') : 'None right now' },
      { label: 'Status checked', value: hhmm(data.tfl.at), note: 'Every five minutes' },
    ]));

    const grid = document.createElement('div');
    grid.className = 'st-grid';
    el.appendChild(grid);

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
        ${l.reason && lv !== 'good' ? `<p class="why">${esc(l.reason)}</p>` : ''}
      </div>`;
    }).join('');
    for (const b of board.querySelectorAll('[data-line]')) {
      const open = () => { lineView = `tfl-${b.dataset.line}`; render(); $('st-content').scrollTop = 0; };
      b.onclick = open;
      b.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } };
    }
    grid.appendChild(card('Line explorer', 'Service from TfL, trains and how busy they are right now. Open a line to dig in.', board, {
      head: ['Line', 'Status', 'Trains now', 'Average busy', 'People aboard (counted)'],
      rows: lines.map(l => { const L = live[l.id]; return [l.name, l.status, L ? L.trains : '–', L && L.avgPct != null ? BUSY[band(L.avgPct)].name : '–', L && L.people ? L.people : '–']; }),
    }, 'wide'));


    // Today's record: one strip per line, coloured by status, with how long
    // each spent at less than good service.
    const dayRec = data.tfl.day || {};
    const mid = londonMidnight(), now = Date.now();
    const first = Math.min(now, ...Object.values(dayRec).filter(Array.isArray).map(a => (a[0] ? a[0][0] : now)));
    const strips = document.createElement('div');
    strips.className = 'st-strips';
    const tableRows = [];
    const disrupted = [];
    for (const l of lines) {
      const segs = (dayRec[l.id] || []).filter(Array.isArray);
      if (!segs.length) continue;
      let html = '', badMin = 0;
      segs.forEach((s, i) => {
        const a = Math.max(s[0], first), b = i + 1 < segs.length ? segs[i + 1][0] : now;
        const lv = level(s[1]);
        const left = ((a - first) / (now - first || 1)) * 100, w = ((b - a) / (now - first || 1)) * 100;
        if (lv !== 'good') badMin += (b - a) / 60000;
        html += `<span class="seg ${lv}" style="left:${left}%;width:${Math.max(w, 0.4)}%;background:${S[lv]}"
          data-tip="${esc(`${s[2]} · ${hhmm(a)}–${hhmm(b)}`)}"></span>`;
        tableRows.push([l.name, s[2], hhmm(a), hhmm(b)]);
      });
      disrupted.push({ name: l.name, id: l.id, min: Math.round(badMin) });
      strips.insertAdjacentHTML('beforeend', `<div class="st-strip"><span class="nm"><i style="background:${TFL_COLOUR[l.id] || '#888'}"></i>${esc(l.name)}</span>
        <span class="track">${html}</span><span class="mins">${badMin >= 1 ? `${Math.round(badMin)} min` : ''}</span></div>`);
    }
    strips.insertAdjacentHTML('beforeend', `<div class="st-strip axis"><span></span><span class="track">
      <em style="left:0">${hhmm(first)}</em><em style="right:0">${hhmm(now)}</em></span><span></span></div>
      <div class="st-legend">${Object.keys(S).map(k => `<span><b class="ic" style="background:${S[k]}">${ICON[k]}</b>${LEVEL_NAME[k]}</span>`).join('')}</div>`);
    for (const seg of strips.querySelectorAll('.seg')) {
      seg.addEventListener('pointermove', e => showTip(`<b>${esc(seg.dataset.tip)}</b>`, e.clientX, e.clientY));
      seg.addEventListener('pointerleave', hideTip);
    }
    grid.appendChild(card('Today, line by line', first > mid + 3600e3 ? `Recorded since ${hhmm(first)}; minutes are time spent below good service` : 'Minutes are time spent below good service',
      strips, { head: ['Line', 'Status', 'From', 'To'], rows: tableRows }, 'wide'));

    const ranked = disrupted.filter(d => d.min > 0).sort((a, b) => b.min - a.min);
    grid.appendChild(card('Disruption today', 'Minutes below good service, most first',
      ranked.length ? host => barChart(host, {
        rows: ranked.map(d => ({ label: d.name, value: d.min, parts: [d.min], tip: `<b>${d.min} min</b> below good service<br><span>${esc(d.name)}</span>` })),
        fmt: v => `${v} min`, colors: [C.orange],
      }) : empty('Every line has had good service since recording began today.'), null));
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
          help.hidden = true;
          form.reset();
          render();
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

    // Whole journeys (National Rail and TfL), watched by the journey planner.
    const TP = window.trainPlanner;
    if (TP && TP.list().length) {
      const wj = document.createElement('section');
      wj.className = 'st-card st-whole-list';
      const draw = () => {
        wj.innerHTML = `<header><div><h3>Whole journeys</h3><p>Checked before you leave for delays, cancellations, line closures, strikes and
            engineering works. Alerts go to each journey's ntfy topic (set it up in the planner).</p></div></header>
          ${TP.list().map(c => `<div class="st-wj">
            <div class="st-wj-head"><b>${esc(c.from)} → ${esc(c.to)}</b>
              <span>${c.trips && c.trips.out ? esc(c.trips.out.label || c.trips.out.time) : ''}${c.trips && c.trips.back ? `, back ${esc(c.trips.back.label || c.trips.back.time)}` : ''}, ${esc(TP.daysWords(c.days))}</span>
              <span class="st-wj-btns"><button type="button" class="st-mini" data-open="${esc(c.id)}">Open in planner</button>
              <button type="button" class="st-mini" data-del="${esc(c.id)}">Stop tracking</button></span></div>
            <div class="st-wj-status">${TP.statusHtml(c)}</div>
          </div>`).join('')}`;
        for (const b of wj.querySelectorAll('[data-open]')) b.onclick = () => { close(); TP.openTrip(b.dataset.open, 'out'); };
        for (const b of wj.querySelectorAll('[data-del]')) b.onclick = async () => { await TP.remove(b.dataset.del); render(); };
        for (const b of wj.querySelectorAll('[data-alt]')) {
          b.onclick = () => { const [id, dir] = b.dataset.alt.split('|'); close(); TP.showAlt(id, dir); };
        }
      };
      draw();
      el.appendChild(wj);
      TP.refresh().then(() => { if (wj.isConnected) draw(); });
    }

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

  const TABS = { overview: ['Network', renderOverview], operators: ['Operators', renderOperators], london: ['London lines', renderLondon], journeys: ['Journeys', renderJourneys] };
  // "My routes" is its own view, opened from the header.
  let routesOnly = false;

  function render() {
    const body = $('st-content');
    body.innerHTML = '';
    hideTip();
    for (const b of overlay.querySelectorAll('.st-tabs button')) b.setAttribute('aria-selected', String(b.dataset.tab === tab));
    overlay.querySelector('.st-tabs').hidden = routesOnly;
    $('st-title').textContent = routesOnly ? 'My routes' : 'Network stats';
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
    const sc = $('st-content').scrollTop;
    render();
    $('st-content').scrollTop = sc;
  }

  function open(routes = false) {
    routesOnly = routes === true;
    overlay.hidden = false;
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
    lineView = null;
    try { localStorage.setItem('traintracker.statsTab', tab); } catch { /* fine */ }
    render();
  });
  try { const t = localStorage.getItem('traintracker.statsTab'); if (TABS[t]) tab = t; } catch { /* fine */ }
  $('stats-open').onclick = () => open(false);
  if ($('routes-open')) $('routes-open').onclick = () => open(true);
  $('st-close').onclick = close;
  addEventListener('keydown', e => { if (e.key === 'Escape' && !overlay.hidden) close(); });
  let rz = null;
  addEventListener('resize', () => { if (overlay.hidden) return; clearTimeout(rz); rz = setTimeout(render, 150); });
})();
