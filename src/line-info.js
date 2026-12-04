// Background and live status for a line, for the panel that opens when a line
// is clicked. Fetched by the server and cached, so the browser makes one call
// and the sources are not asked twice in a row.
//
//  - Wikipedia's summary of the line's article, for every line. Text under
//    CC BY-SA, shown with a link back to the article.
//  - TfL's live status (Good Service, Minor Delays and so on, with the reason)
//    for the Underground, DLR, Elizabeth line and Overground. National Rail
//    has no equivalent free per-line feed.

const fs = require('fs');
const path = require('path');

const WIKI_TTL = 24 * 60 * 60 * 1000;
const STATUS_TTL = 60 * 1000;
// Wikimedia asks every client to say who it is.
const UA = 'UK-Train-Tracker/1.0 (personal project; https://github.com/theimben/train-tracker)';

let titles = {};
try {
  titles = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'line-wiki.json'), 'utf8'));
} catch { /* no background text, then */ }

const wikiCache = new Map();     // title -> { at, value }
const statusCache = new Map();   // tfl id -> { at, value }
const misses = new Set();        // titles Wikipedia did not know, for diagnostics

async function getJson(url, ms = 8000) {
  const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' },
    signal: AbortSignal.timeout(ms) });
  if (!r.ok) { const e = new Error(`HTTP ${r.status}`); e.status = r.status; throw e; }
  return r.json();
}

async function wiki(lineId) {
  const title = titles[lineId];
  if (!title) return null;
  const hit = wikiCache.get(title);
  if (hit && Date.now() - hit.at < WIKI_TTL) return hit.value;
  let value = null;
  try {
    const d = await getJson(`https://en.wikipedia.org/api/rest_v1/page/summary/${
      encodeURIComponent(title.replace(/ /g, '_'))}`);
    if (d && d.extract && d.type !== 'disambiguation') {
      value = {
        title: d.title,
        description: d.description || '',
        extract: d.extract,
        url: (d.content_urls && d.content_urls.desktop && d.content_urls.desktop.page)
          || `https://en.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, '_'))}`,
      };
    }
  } catch (e) {
    if (e.status === 404) misses.add(title);
    // Anything else - a timeout, Wikipedia down - is not cached, so the next
    // click tries again.
    else return null;
  }
  wikiCache.set(title, { at: Date.now(), value });
  return value;
}

async function tflStatus(lineId) {
  if (!lineId.startsWith('tfl-')) return null;
  const id = lineId.slice(4);
  const hit = statusCache.get(id);
  if (hit && Date.now() - hit.at < STATUS_TTL) return hit.value;
  let value = null;
  try {
    const d = await getJson(`https://api.tfl.gov.uk/Line/${encodeURIComponent(id)}/Status`);
    const line = Array.isArray(d) ? d[0] : null;
    if (line) {
      value = (line.lineStatuses || []).map(s => ({
        severity: s.statusSeverity,                     // 10 is good service
        text: s.statusSeverityDescription || '',
        reason: s.reason || (s.disruption && s.disruption.description) || '',
      }));
    }
  } catch { return null; }
  statusCache.set(id, { at: Date.now(), value });
  return value;
}

async function lineInfo(lineId) {
  const [w, status] = await Promise.all([wiki(lineId), tflStatus(lineId)]);
  return { id: lineId, wiki: w, status };
}

module.exports = { lineInfo, wikiMisses: () => [...misses] };
