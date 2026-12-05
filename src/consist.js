// Which trains (units, coaches, seats) make up each passenger service, from
// Network Rail's Passenger Train Allocation and Consist feed (TAF/TSI XML,
// built from the operators' Gemini diagrams).
//
// A message names the service by headcode, start date and origin (TIPLOC
// and time), and lists the units allocated to it, each with its vehicles.
// Darwin trains are matched on the same four things.

const CLASS = {
  43: 'HST power car', 68: 'Class 68 loco', 91: 'Class 91 InterCity 225', 150: 'Sprinter', 153: 'Super Sprinter',
  155: 'Super Sprinter', 156: 'Super Sprinter', 158: 'Express Sprinter', 159: 'South Western Turbo', 165: 'Networker Turbo',
  166: 'Networker Turbo Express', 168: 'Clubman', 170: 'Turbostar', 171: 'Turbostar', 172: 'Turbostar', 175: 'Coradia',
  180: 'Adelante', 185: 'Desiro', 195: 'Civity', 196: 'Civity', 197: 'Civity', 220: 'Voyager', 221: 'Super Voyager',
  222: 'Meridian', 230: 'D-Train', 231: 'FLIRT bi-mode', 313: 'Class 313', 318: 'Class 318', 319: 'Class 319', 320: 'Class 320',
  321: 'Class 321', 323: 'Class 323', 331: 'Civity', 333: 'Class 333', 334: 'Juniper', 345: 'Aventra (Elizabeth line)',
  350: 'Desiro', 357: 'Electrostar', 360: 'Desiro', 365: 'Networker Express', 375: 'Electrostar', 376: 'Electrostar',
  377: 'Electrostar', 378: 'Capitalstar', 379: 'Electrostar', 380: 'Desiro', 385: 'AT200', 387: 'Electrostar',
  390: 'Pendolino', 397: 'Civity', 398: 'Citylink tram-train', 444: 'Desiro', 450: 'Desiro', 455: 'Class 455',
  456: 'Class 456', 458: 'Juniper', 465: 'Networker', 466: 'Networker', 484: 'D-Train (Isle of Wight)',
  700: 'Desiro City', 701: 'Arterio', 707: 'Desiro City', 710: 'Aventra (Overground)', 717: 'Desiro City',
  720: 'Aventra', 730: 'Aventra', 745: 'FLIRT', 755: 'FLIRT', 756: 'FLIRT', 768: 'Class 768', 769: 'Flex',
  777: 'Stadler (Merseyrail)', 800: 'Azuma / IET', 801: 'Azuma', 802: 'Azuma / IET', 803: 'Class 803', 805: 'Evero',
  807: 'Evero', 810: 'Aurora', 811: 'Class 811',
};

const pick = (s, tag) => { const m = s.match(new RegExp(`<${tag}[^>]*>([^<]*)</${tag}>`)); return m ? m[1].trim() : null; };
const block = (s, tag) => { const m = s.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`)); return m ? m[1] : ''; };
const all = (s, tag) => [...s.matchAll(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'g'))].map(m => m[1]);

function className(fleet) {
  const n = parseInt(String(fleet || ''), 10);
  if (!Number.isFinite(n)) return fleet || 'Unknown';
  return CLASS[n] ? `Class ${n} ${CLASS[n].startsWith('Class') ? '' : CLASS[n]}`.trim() : `Class ${n}`;
}

class ConsistStore {
  constructor({ log = console } = {}) {
    this.log = log;
    this.byKey = new Map();   // "HC|date|TIPLOC|HH:MM" -> consist
    this.count = 0;
  }

  static key(hc, date, tpl, hhmm) { return `${hc}|${date}|${tpl}|${hhmm}`; }

  ingest(xml) {
    const hc = pick(xml, 'OperationalTrainNumber');
    const status = pick(xml, 'MessageStatus');
    const allocs = all(xml, 'Allocation');
    if (!hc || !allocs.length) return;
    const first = allocs[0];
    const origin = block(first, 'TrainOriginLocation');
    const tpl = pick(origin, 'LocationSubsidiaryCode');
    const when = pick(first, 'TrainOriginDateTime') || '';
    if (!tpl || when.length < 16) return;
    const key = ConsistStore.key(hc, when.slice(0, 10), tpl, when.slice(11, 16));
    if (status === '3') { this.byKey.delete(key); return; }   // withdrawn

    // Each unit once, even if allocated over several parts of the journey;
    // ordered as they run.
    const units = new Map();
    for (const a of allocs) {
      const pos = Number(pick(a, 'ResourceGroupPosition')) || 0;
      for (const g of all(a, 'ResourceGroup')) {
        const id = pick(g, 'ResourceGroupId');
        if (!id || units.has(id)) continue;
        const vehicles = all(g, 'Vehicle');
        const seats = vehicles.reduce((n, v) => n + (Number(pick(v, 'NumberOfSeats')) || 0), 0);
        const fleet = pick(g, 'FleetId');
        units.set(id, {
          unit: id, fleet, name: className(fleet), pos,
          vehicles: vehicles.length, seats,
          maxMph: Number(pick(vehicles[0] || '', 'MaximumSpeed')) || null,
          built: (pick(vehicles[0] || '', 'DateEnteredService') || '').slice(0, 4) || null,
          type: pick(g, 'TypeOfResource'),
        });
      }
    }
    if (!units.size) return;
    const list = [...units.values()].sort((a, b) => a.pos - b.pos);
    this.byKey.set(key, {
      at: Date.now(), units: list,
      coaches: list.reduce((n, u) => n + u.vehicles, 0),
      seats: list.reduce((n, u) => n + u.seats, 0),
      diagram: pick(first, 'DiagramNo'),
    });
    this.count++;
    // Yesterday's services are no use; drop them once in a while.
    if (this.count % 500 === 0) {
      const cutoff = new Date(Date.now() - 36 * 3600e3).toISOString().slice(0, 10);
      for (const k of this.byKey.keys()) if (k.split('|')[1] < cutoff) this.byKey.delete(k);
    }
  }

  // Kept on disk so an update or restart does not lose what has been sent
  // (allocations mostly arrive once, the day before).
  save(file) {
    try {
      require('fs').writeFileSync(`${file}.tmp`, JSON.stringify([...this.byKey]));
      require('fs').renameSync(`${file}.tmp`, file);
    } catch (e) { this.log.error(`consist save: ${e.message}`); }
  }
  load(file) {
    try {
      const cutoff = new Date(Date.now() - 36 * 3600e3).toISOString().slice(0, 10);
      for (const [k, v] of JSON.parse(require('fs').readFileSync(file, 'utf8'))) if (k.split('|')[1] >= cutoff) this.byKey.set(k, v);
    } catch { /* first run */ }
  }

  get(hc, date, tpl, hhmm) { return this.byKey.get(ConsistStore.key(hc, date, tpl, hhmm)) || null; }

  summary() { return { services: this.byKey.size, messages: this.count }; }
}

module.exports = { ConsistStore, className };
