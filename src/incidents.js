// Disruption and engineering works from National Rail's Knowledgebase
// incidents feed (XML, polled every five minutes). Each incident is matched
// to the stations it names, so the map and line pages can place it.

const fs = require('fs');
const path = require('path');

const pick = (s, tag) => { const m = s.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`)); return m ? m[1] : null; };
const cdata = s => String(s || '').replace(/^<!\[CDATA\[/, '').replace(/\]\]>$/, '');
const text = html => cdata(html).replace(/<br\s*\/?>|<\/p>|<\/h4>|<\/li>/gi, '\n').replace(/<[^>]+>/g, '')
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#39;|&rsquo;/g, "'").replace(/&quot;/g, '"')
  .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();

class Incidents {
  constructor({ stationsFile = path.join(__dirname, '..', 'data', 'stations.json') } = {}) {
    this.list = [];
    this.at = 0;
    let st = [];
    try { st = JSON.parse(fs.readFileSync(stationsFile, 'utf8')); } catch { /* none */ }
    // Names to look for in the text, longest first so "London Bridge" wins
    // over "Bridge"-something. "London X" is also looked for as "X".
    const names = [];
    for (const s of st) {
      names.push([s[0], s]);
      const short = s[0].replace(/^London /, '');
      if (short !== s[0] && short.length >= 5) names.push([short, s]);
    }
    this.names = names.filter(([n]) => n.length >= 4).sort((a, b) => b[0].length - a[0].length)
      .map(([n, st]) => [new RegExp(`(?<![A-Za-z])${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z])`), st]);
  }

  stationsIn(str) {
    const found = new Map();
    let rest = ` ${str} `;
    for (const [re, s] of this.names) {
      if (re.test(rest)) {
        if (!found.has(s[0])) found.set(s[0], [s[0], s[1], s[2]]);
        rest = rest.replace(re, ' ');      // so a shorter name inside it is not found again
      }
      if (found.size >= 12) break;
    }
    return [...found.values()];
  }

  ingest(xml) {
    const now = Date.now();
    const out = [];
    for (const m of xml.matchAll(/<PtIncident>([\s\S]*?)<\/PtIncident>/g)) {
      const b = m[1];
      const start = Date.parse(pick(b, 'com:StartTime') || '') || null;
      const end = Date.parse(pick(b, 'com:EndTime') || '') || null;
      const summary = text(pick(b, 'Summary'));
      const routes = text(pick(b, 'RoutesAffected'));
      const ops = [...b.matchAll(/<AffectedOperator>([\s\S]*?)<\/AffectedOperator>/g)].map(x => ({
        ref: (pick(x[1], 'OperatorRef') || '').trim(), name: text(pick(x[1], 'OperatorName')),
      }));
      const cleared = /<ClearedIncident>\s*true/i.test(b);
      out.push({
        id: (pick(b, 'IncidentNumber') || '').trim(),
        summary, routes,
        description: text(pick(b, 'Description')).slice(0, 3000),
        planned: /<Planned>\s*true/i.test(b),
        start, end, cleared,
        active: !cleared && (!start || start <= now) && (!end || end >= now),
        priority: Number(pick(b, 'IncidentPriority')) || null,
        operators: ops,
        link: (pick(b, 'Uri') || '').trim() || null,
        stations: this.stationsIn(`${summary} ${routes}`),
      });
    }
    // Unplanned first, then by priority.
    this.list = out.sort((a, b) => (a.planned - b.planned) || ((a.priority || 9) - (b.priority || 9)));
    this.at = now;
  }

  current() { return this.list.filter(i => i.active); }
}

module.exports = { Incidents };
