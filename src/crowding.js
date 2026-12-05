// How busy London's stations are, from TfL's crowding API: a live figure
// (where the station reports one) and the typical day in 15-minute slots.
// Both are a share of the station's own baseline (roughly its busiest
// normal level), so 0.9 is near its usual peak whatever its size.
//
// Live figures for every Underground station are refreshed in a slow loop
// (one request every few seconds, so TfL's limits are never near), typical
// days are fetched once a week per station.

const BASE = 'https://api.tfl.gov.uk/crowding';
const LIVE_EVERY_MS = 10 * 60e3;
const TYPICAL_MAX_AGE = 7 * 86400e3;

const DAYS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
const fmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', weekday: 'short', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' });
function londonNow(ms = Date.now()) {
  const p = fmt.formatToParts(new Date(ms)).reduce((o, x) => (o[x.type] = x.value, o), {});
  return { day: p.weekday.slice(0, 3).toUpperCase(), min: +p.hour * 60 + +p.minute };
}

class Crowding {
  constructor({ stations, log = console }) {
    // naptan -> { name, lat, lon }
    this.stations = stations;
    this.live = new Map();      // naptan -> { pct, at }
    this.typical = new Map();   // naptan -> { at, days: { MON: [96 slots] } }
    this.byName = new Map();
    for (const [id, s] of Object.entries(stations)) this.byName.set(norm(s.name), id);
    this.log = log;
    this.queue = [];
  }

  async fetchJson(url) {
    const r = await fetch(url, { signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  }

  async refreshLive(id) {
    try {
      const d = await this.fetchJson(`${BASE}/${id}/Live`);
      if (d && d.dataAvailable) this.live.set(id, { pct: Math.round(d.percentageOfBaseline * 100), at: Date.parse(d.timeUtc) || Date.now() });
      else this.live.delete(id);
    } catch { /* try again next round */ }
  }

  async getTypical(id) {
    const have = this.typical.get(id);
    if (have && Date.now() - have.at < TYPICAL_MAX_AGE) return have;
    try {
      const d = await this.fetchJson(`${BASE}/${id}`);
      const days = {};
      for (const day of d.daysOfWeek || []) {
        days[day.dayOfWeek] = (day.timeBands || []).map(b => Math.round((b.percentageOfBaseLine || 0) * 100));
      }
      const t = { at: Date.now(), days, am: (d.daysOfWeek || [])[1]?.amPeakTimeBand, pm: (d.daysOfWeek || [])[1]?.pmPeakTimeBand };
      this.typical.set(id, t);
      return t;
    } catch { return have || null; }
  }

  // Every Underground station's live figure, a few seconds apart, round
  // and round.
  start() {
    const ids = Object.keys(this.stations);
    if (!ids.length) return;
    const gap = Math.max(1500, LIVE_EVERY_MS / ids.length);
    let i = 0;
    setInterval(() => { this.refreshLive(ids[i++ % ids.length]); }, gap);
  }

  idFor(name) { return this.byName.get(norm(name)) || null; }

  // For a station panel: now, the usual for now, and today's usual curve.
  async station(name) {
    const id = this.idFor(name);
    if (!id) return null;
    if (!this.live.has(id) || Date.now() - this.live.get(id).at > 15 * 60e3) await this.refreshLive(id);
    const t = await this.getTypical(id);
    const { day, min } = londonNow();
    const curve = t && t.days[day] ? t.days[day] : null;
    return {
      id, name: this.stations[id].name.replace(/\s+(Underground|DLR|Rail|Overground)\s+Station$/i, ''),
      live: this.live.get(id) || null,
      usualNow: curve ? curve[Math.min(95, Math.floor(min / 15))] : null,
      curve, day,
    };
  }

  // Live figures for the map.
  all() {
    const out = [];
    for (const [id, v] of this.live) {
      const s = this.stations[id];
      if (s) out.push({ id, lat: s.lat, lon: s.lon, pct: v.pct, at: v.at });
    }
    return out;
  }

  // The typical curves of a set of stations averaged, for a line's day.
  async lineCurve(ids) {
    const { day } = londonNow();
    const curves = [];
    for (const id of ids) {
      const t = this.typical.get(id) || await this.getTypical(id);
      if (t && t.days[day]) curves.push(t.days[day]);
    }
    if (!curves.length) return null;
    return curves[0].map((_, i) => Math.round(curves.reduce((s, c) => s + (c[i] || 0), 0) / curves.length));
  }
}

const norm = s => String(s || '').toLowerCase().replace(/['’.]/g, '')
  .replace(/\bst\b/g, 'st').replace(/\s+(underground|dlr|rail|overground|tram)\s+(station|stop)$/i, '')
  .replace(/\s*\(.*?\)/g, ' ').replace(/&/g, 'and').replace(/[^a-z0-9]+/g, ' ').trim();

module.exports = { Crowding, DAYS };
