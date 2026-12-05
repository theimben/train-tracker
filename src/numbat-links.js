'use strict';

// Typical people on board a TfL train between two stations, by line, day type
// and hour. Built from TfL's NUMBAT 2025 link loads divided by link
// frequencies (scripts/build_numbat_links.py). Not live: these are averages
// for a typical autumn 2025 day of that kind.

const fs = require('fs');
const path = require('path');

// Seats per train, roughly, for the stock each line runs today. Used only to
// turn people on board into the same "% of seats" scale as the operators'
// figures elsewhere in the app, so over 100% means people standing.
const SEATS = {
  bakerloo: 268, central: 272, victoria: 252, jubilee: 234, northern: 200,
  piccadilly: 228, 'waterloo-city': 136,
  district: 306, circle: 256, 'hammersmith-city': 256, metropolitan: 306,
  dlr: 210, elizabeth: 450,
  liberty: 190, lioness: 190, mildmay: 190, suffragette: 190, weaver: 190, windrush: 190,
};

// Day type in the NUMBAT files: Monday, Tuesday-Thursday, Friday, Saturday, Sunday.
const DAY_INDEX = { Mon: 0, Tue: 1, Wed: 1, Thu: 1, Fri: 2, Sat: 3, Sun: 4 };
const DAY_NAME = ['a Monday', 'a Tuesday to Thursday', 'a Friday', 'a Saturday', 'a Sunday'];

// Both sides spell stations their own way ("Heathrow Terminals 123 LU" against
// "Heathrow Terminals 2 & 3", "Bank and Monument" against "Bank"), so reduce
// each to a plain key.
const key = s => String(s || '')
  .replace(/Kensington \(Olympia\)/i, 'Kensington Olympia')
  .replace(/\s*\([^)]*\)/g, '')
  .replace(/\s+(?:LU|DLR|LO|EL|NR|Trams|TfL)$/i, '')
  .replace(/\s+(?:Underground|DLR|Rail|Overground|Elizabeth line|Tram)\s+(?:Station|Stop)$/i, '')
  .replace(/\s+(?:Tram Stop|Station)$/i, '')
  .replace(/Heathrow Airport/i, 'Heathrow')
  .replace(/Terminals 123/i, 'Terminals 2 3')
  .replace(/^(?:Bank and Monument|Monument)$/i, 'Bank')   // one station in NUMBAT
  .replace(/\s+(?:Crossrail|DC)$/i, '')   // Darwin's "Farringdon Crossrail", "Bushey Dc"
  .replace(/\s+St$/i, ' Street')          // "Liverpool St"

  .replace(/^London\s+/i, '')          // Darwin's "London Liverpool Street"

  .replace(/\s+International$/i, '')
  .replace(/\band\b|&/gi, '')
  .replace(/[^a-z0-9]/gi, '')
  .toLowerCase();

const fmtParts = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London', weekday: 'short', hour: '2-digit', hourCycle: 'h23',
});

class NumbatLinks {
  constructor(file = path.join(__dirname, '..', 'data', 'numbat-links.json')) {
    this.map = new Map();        // "line|from|to" -> [5 day types][24 hours]
    this.byLine = new Map();
    this.source = null;
    try {
      const d = JSON.parse(fs.readFileSync(file, 'utf8'));
      this.source = d.source;
      this.byLine = new Map();   // line id -> [{ from, to, dir, v }] in running order
      for (const [line, from, to, dir, v] of d.links) {
        for (const id of d.lines[line] || []) {
          this.map.set(`${id}|${key(from)}|${key(to)}`, v);
          if (!this.byLine.has(id)) this.byLine.set(id, []);
          this.byLine.get(id).push({ from: from.replace(/\s+(?:LU|DLR|LO|EL|NR|TfL)$/, ''), to: to.replace(/\s+(?:LU|DLR|LO|EL|NR|TfL)$/, ''), dir, v });
        }
      }
    } catch (e) {
      console.warn('[numbat-links] not loaded:', e.message);
    }
  }

  get size() { return this.map.size; }

  when(at = Date.now()) {
    const parts = t => Object.fromEntries(fmtParts.formatToParts(new Date(t)).map(x => [x.type, x.value]));
    const hour = Number(parts(at).hour) % 24;
    // NUMBAT days run 05:00 to 05:00, so the small hours belong to the day
    // before: take the weekday from five hours earlier.
    const day = DAY_INDEX[parts(at - 5 * 3600e3).weekday];
    return { day, hour };
  }

  // People typically on a train of this line going from one station to the
  // next at this time, or null if there is no figure for that link.
  at(line, from, to, at = Date.now()) {
    if (!line || !from || !to) return null;
    const v = this.map.get(`${line}|${key(from)}|${key(to)}`);
    if (!v) return null;
    const { day, hour } = this.when(at);
    const people = v[day] && v[day][hour];
    if (!Number.isFinite(people)) return null;
    const seats = SEATS[line] || null;
    return {
      src: 'numbat',
      people,
      seats,
      pct: seats ? Math.round((people / seats) * 100) : null,
      day: DAY_NAME[day],
      hour,
      from, to,
    };
  }

  // For trains from the National Rail feeds, which carry no TfL line: try
  // each of the given lines.
  atAny(lines, from, to, at = Date.now()) {
    for (const l of lines) {
      const r = this.at(l, from, to, at);
      if (r) return r;
    }
    return null;
  }

  // Every stretch of a line with its usual people per train at this hour,
  // busiest first.
  stretches(line, at = Date.now()) {
    const links = this.byLine.get(line);
    if (!links) return null;
    const { day, hour } = this.when(at);
    return links.map(l => ({ from: l.from, to: l.to, dir: l.dir, people: l.v[day] && l.v[day][hour] }))
      .filter(l => Number.isFinite(l.people)).sort((a, b) => b.people - a.people);
  }

  // How full the line's trains usually are hour by hour today: the average
  // over its stretches of people per train, 05:00 to 04:00, plus the seats.
  profile(line, at = Date.now()) {
    const links = this.byLine.get(line);
    if (!links) return null;
    const { day, hour } = this.when(at);
    const hours = Array.from({ length: 24 }, (_, i) => (i + 5) % 24);
    const values = hours.map(h => {
      const xs = links.map(l => l.v[day] && l.v[day][h]).filter(Number.isFinite);
      return xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : null;
    });
    return { hours, values, hour, seats: SEATS[line] || null, day: DAY_NAME[day] };
  }

  // The same link across the whole day, for a small chart.
  day(line, from, to, at = Date.now()) {
    const v = this.map.get(`${line}|${key(from)}|${key(to)}`);
    if (!v) return null;
    const { day } = this.when(at);
    return v[day] || null;
  }
}

module.exports = { NumbatLinks, key, SEATS };
