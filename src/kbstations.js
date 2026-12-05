// Station facilities from National Rail's Knowledgebase (one station at a
// time, on demand, kept for a day).

const BASE = 'https://api1.raildata.org.uk/1010-knowlegebase-stations-xml-feed1_1/4.0';
const pick = (s, tag) => { const m = s.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`)); return m ? m[1] : null; };
const text = h => String(h || '').replace(/<!\[CDATA\[|\]\]>/g, '').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
const yes = b => (b ? /<(?:com:)?(?:Available|Exists)>\s*true/i.test(b) : null);

function parse(xml) {
  const sf = pick(xml, 'StepFreeAccess') || '';
  const staff = (pick(xml, 'StaffingLevel') || '').trim();
  const num = tag => { const b = pick(xml, tag); const n = b && Number(pick(b, 'Spaces')); return Number.isFinite(n) ? n : null; };
  return {
    name: text(pick(xml, 'Name')),
    crs: text(pick(xml, 'CrsCode')),
    operator: text(pick(pick(xml, 'StationOperator') || '', 'Name')) || null,
    staffing: { fullTime: 'Staffed all day', partTime: 'Staffed part of the day', unstaffed: 'Unstaffed' }[staff] || staff || null,
    stepFree: {
      wholeStation: 'Step-free to all platforms', allPlatforms: 'Step-free to all platforms', partialStation: 'Step-free to some platforms',
      noPartOfStation: 'No step-free access',
    }[(pick(sf, 'Coverage') || '').trim()] || null,
    stepFreeNote: text(pick(sf, 'com:Annotation') || pick(sf, 'Annotation')).slice(0, 400) || null,
    facilities: {
      'Ticket office': yes(pick(xml, 'TicketOffice')),
      'Ticket machines': yes(pick(xml, 'TicketMachine')),
      'Ticket gates': yes(pick(xml, 'TicketGates')),
      Toilets: yes(pick(xml, 'Toilets')),
      'Baby changing': yes(pick(xml, 'BabyChange')),
      'Waiting room': yes(pick(xml, 'WaitingRoom')),
      'Café or shop': yes(pick(xml, 'StationBuffet')),
      'Wi-Fi': yes(pick(xml, 'WiFi')),
      'Help points': yes(pick(xml, 'CustomerHelpPoints')),
      'Ramp for trains': yes(pick(xml, 'RampForTrainAccess')),
      'Induction loop': yes(pick(xml, 'InductionLoop')),
      'Oyster / contactless': /<UseOystercard>\s*true/i.test(xml) || null,
    },
    bikeSpaces: num('CycleStorage'),
    carSpaces: num('CarPark'),
  };
}

class KbStations {
  constructor({ extras }) { this.extras = extras; this.cache = new Map(); }

  async get(crs) {
    crs = String(crs || '').toUpperCase();
    if (!/^[A-Z]{3}$/.test(crs)) throw new Error('Bad station code');
    const c = this.cache.get(crs);
    if (c && Date.now() - c.at < 86400e3) return c.data;
    const xml = await this.extras.get('kbstations', `${BASE}/station-${crs}.xml`);
    const data = parse(xml);
    this.cache.set(crs, { at: Date.now(), data });
    return data;
  }
}

module.exports = { KbStations, parse };
