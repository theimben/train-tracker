'use strict';

// What could stop a journey: TfL's line status (live, and planned for any
// future date: closures, part closures, strikes) and National Rail's
// Knowledgebase incidents (disruption and planned engineering works), each
// matched to the legs of a journey by line or operator, stations and time.

const ALL_LINES = ['bakerloo', 'central', 'circle', 'district', 'hammersmith-city', 'jubilee', 'metropolitan', 'northern',
  'piccadilly', 'victoria', 'waterloo-city', 'dlr', 'elizabeth', 'liberty', 'lioness', 'mildmay', 'suffragette', 'weaver', 'windrush', 'tram'];
const LINE_STATUS = 'https://api.tfl.gov.uk/Line';
const UA = 'uk-train-tracker (github.com/theimben/train-tracker)';
// TfL severities: 10 good, 18 no issues, 19 information, 20 service closed (night).
const FINE = new Set([10, 18, 19, 20]);
// A whole line (or the network) not running: affects any journey on it.
const WHOLE = new Set([1, 2, 4, 16]);   // closed, suspended, planned closure, not running

const plain = s => String(s || '').toLowerCase()
  .replace(/\s*\((?:[a-z]+ line|[a-z]+)\)/g, ' ')
  .replace(/\b(?:london|underground|station|rail)\b/g, ' ')
  .replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();

// TfL's validity dates are UTC, sometimes without the Z.
const utc = v => Date.parse(/Z$|[+-]\d\d:\d\d$/.test(String(v)) ? v : `${v}Z`);
const londonDay = ms => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));

class Disruptions {
  constructor({ incidents, stats, log = console }) {
    this.incidents = incidents;     // Knowledgebase incidents store
    this.stats = stats;             // has TfL's live line status
    this.log = { ...log, warn: (log.warn || log.error || console.warn).bind(log) };
    this.byDay = new Map();         // day -> { at, lines: [...] }
  }

  // TfL's status for every line on one day, planned and live, cached.
  async tflDay(day, lineIds) {
    const hit = this.byDay.get(day);
    const fresh = day === londonDay(Date.now()) ? 10 * 60e3 : 3 * 3600e3;
    if (hit && Date.now() - hit.at < fresh) return hit.lines;
    // Always every line, so one cached answer per day serves any question.
    const ids = ALL_LINES;
    let lines = [];
    try {
      const url = `${LINE_STATUS}/${ids.map(encodeURIComponent).join(',')}/Status/${day}T00:00:00/to/${day}T23:59:59`;
      let r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
      // TfL limits requests without a key: wait a moment and try once more.
      if (r.status === 429) {
        await new Promise(res => setTimeout(res, 3000));
        r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
      }
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      for (const l of await r.json()) {
        for (const s of l.lineStatuses || []) {
          if (FINE.has(s.statusSeverity)) continue;
          lines.push({
            line: l.id, name: l.name, severity: s.statusSeverity, what: s.statusSeverityDescription,
            reason: (s.reason || '').replace(/\s+/g, ' ').trim(),
            periods: (s.validityPeriods || []).map(v => [utc(v.fromDate), utc(v.toDate)]).filter(p => p.every(Number.isFinite)),
          });
        }
      }
    } catch (e) {
      this.log.warn(`[disruption] TfL ${day}: ${e.message}`);
      // Keep what was known; with nothing, try again in a minute rather
      // than trusting an empty answer for hours.
      if (hit) { hit.at = Date.now() - fresh + 60e3; return hit.lines; }
      this.byDay.set(day, { at: Date.now() - fresh + 60e3, lines: [] });
      return [];
    }
    // Keep the set of lines asked about growing, so one request covers them.
    this.byDay.set(day, { at: Date.now(), lines });
    if (this.byDay.size > 20) this.byDay.delete(this.byDay.keys().next().value);
    return lines;
  }

  // Fetch what a set of journeys needs before checking them one by one.
  async prepare(journeys) {
    const byDay = new Map();
    for (const j of journeys) {
      for (const l of j.legs || []) {
        if (!l.line || l.mode === 'national-rail' || l.mode === 'walking') continue;
        const d = londonDay(l.dep);
        if (!byDay.has(d)) byDay.set(d, new Set());
        byDay.get(d).add(l.line);
      }
    }
    await Promise.all([...byDay.keys()].map(d => this.tflDay(d)));
  }

  // Whether a leg runs through a closed section described in words:
  // "no service between White City and Ealing Broadway / Northolt", "no
  // westbound service from Upney to East Ham". Both ends must be on the leg
  // (its stations in order, ends included). With no section to read, any
  // of the leg's stations named outside another line's name counts.
  crosses(reason, l) {
    // "Kensington (Olympia)" is "Kensington Olympia" in the words.
    const raw = [l.from, ...(l.stops || []), l.to];
    const seq = raw.map(plain), seq2 = raw.map(x => plain(String(x || '').replace(/\(([^)]*)\)/g, ' $1 ')));
    const idx = n => { const i = seq.indexOf(n); return i >= 0 ? i : seq2.indexOf(n); };
    const re = /\b(?:between|from)\s+([A-Z][^.,;]*?)\s+(?:and|to)\s+([A-Z][^.,;]*?)(?=\.|,|;|\s+and\s+(?:no|from|between)\b|$)/g;
    const ends = x => x.split('/').map(plain).filter(Boolean);
    let m, found = false;
    while ((m = re.exec(reason || ''))) {
      found = true;
      for (const a of ends(m[1])) for (const b of ends(m[2])) if (idx(a) >= 0 && idx(b) >= 0 && a !== b) return true;
    }
    if (found) return false;
    const text = plain(String(reason || '').replace(/\b[A-Z][A-Z &]+ LINE\b/g, ' '));
    return seq.concat(seq2).some(n => n.length > 2 && text.includes(n));
  }

  // Warnings for one leg: [{ kind, line, title, text, planned, whole, link }].
  forLeg(l) {
    const out = [];
    if (!l || l.mode === 'walking') return out;
    const names = new Set([l.from, l.to, ...(l.stops || [])].map(plain).filter(Boolean));
    const at = l.dep;
    if (l.mode !== 'national-rail' && l.line) {
      const hit = this.byDay.get(londonDay(at));
      for (const s of (hit && hit.lines) || []) {
        if (s.line !== l.line) continue;
        // In force while this leg runs (or no dates given).
        if (s.periods.length && !s.periods.some(([a, b]) => at >= a - 30 * 60e3 && at <= b)) continue;
        const whole = WHOLE.has(s.severity) || /\bno service (?:on any line|throughout)/i.test(s.reason);
        // A part closure counts only if this leg runs through the closed
        // section; delays and strikes affect the whole line.
        if (s.severity === 5 && !whole && !this.crosses(s.reason, l)) continue;
        out.push({
          kind: 'tfl', line: l.line, planned: /planned|part closure/i.test(s.what) || s.severity === 4,
          whole, title: `${s.name}: ${s.what}`, text: s.reason, severity: s.severity,
        });
      }
      // Live status from the stats poll (for trips in the next few hours).
      if (at - Date.now() < 3 * 3600e3 && this.stats && this.stats.tfl) {
        const live = (this.stats.tfl.lines || []).find(x => x.id === l.line);
        if (live && !FINE.has(live.severity) && !out.some(o => o.severity === live.severity)) {
          if (live.severity !== 5 || this.crosses(live.reason, l)) {
            out.push({ kind: 'tfl', line: l.line, planned: false, whole: WHOLE.has(live.severity),
              title: `${live.name}: ${live.status}`, text: live.reason, severity: live.severity });
          }
        }
      }
    }
    // National Rail incidents and works on this operator, at stations on the
    // leg, in force at the time. One London terminus alone is not enough:
    // "between London Waterloo and Exeter" is not about Weybridge.
    const op = plain(l.mode === 'national-rail' ? l.lineName : '');
    // Every incident the feed has sent, including works still to come.
    const incs = this.incidents && Array.isArray(this.incidents.list) ? this.incidents.list : [];
    for (const inc of incs) {
      if (inc.cleared) continue;
      if (Number.isFinite(inc.start) && at < inc.start) continue;
      if (Number.isFinite(inc.end) && at > inc.end) continue;
      const ops = (inc.operators || []).map(o => plain(o.name));
      // TfL's network-wide notices (strikes) come under "National Rail".
      const tflWide = l.mode !== 'national-rail' && /london underground/i.test(`${inc.summary} ${inc.routes}`)
        && (l.mode === 'tube') && !/suspended|will now operate as planned/i.test(inc.summary);
      if (l.mode === 'national-rail' && op && !ops.includes(op)) continue;
      if (l.mode !== 'national-rail' && !tflWide) continue;
      if (tflWide) {
        // Only a notice that names this day.
        const dayWords = new Date(at).toLocaleDateString('en-GB', { timeZone: 'Europe/London', weekday: 'long', day: 'numeric', month: 'long' });
        const [, dnum, mon] = /^\w+ (\d+) (\w+)/.exec(dayWords) || [];
        if (!dnum || !new RegExp(`\\b${dnum}\\b[^.\\n]{0,20}${mon}|${mon}[^.\\n]{0,20}\\b${dnum}\\b`, 'i').test(inc.description || '')) continue;
      }
      if (!tflWide) {
        const theirs = new Set((inc.stations || []).map(s => plain(s[0])));
        const routes = plain(inc.routes);
        const hits = [...names].filter(n => n.length > 2 && (theirs.has(n) || routes.includes(n)));
        const strong = hits.filter(n => !/^(waterloo|victoria|paddington|kings cross|st pancras( international)?|euston|liverpool street|charing cross|cannon street|fenchurch street|marylebone|bridge)$/.test(n));
        if (!(hits.length >= 2 || strong.length >= 1)) continue;
      }
      out.push(tflWide
        // A strike on the Underground: a problem with this line.
        ? { kind: 'tfl', line: l.line, strike: true, planned: true, whole: true, severity: 99,
          title: inc.summary, text: (inc.description || '').split('\n').slice(0, 3).join(' '), link: inc.link || null }
        : { kind: 'nr', planned: !!inc.planned, whole: false, title: inc.summary, text: inc.routes || '',
          link: inc.link || null, operators: inc.operators || [] });
    }
    return out;
  }
}

module.exports = { Disruptions, londonDay };
