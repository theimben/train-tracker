// Darwin gives delay and cancellation reasons as numbers. The wording for
// each is published in Darwin's reference data and mirrored on the Open Rail
// Data wiki; the server fetches the wiki's two tables once a month and keeps
// them in data/state/reasons.json.

const fs = require('fs');
const path = require('path');

const PAGES = {
  late: 'https://wiki.openraildata.com/index.php/Darwin:Late_Running_reason_codes_and_text',
  cancel: 'https://wiki.openraildata.com/index.php/Darwin:Cancellation_reason_codes_and_text',
};
const MAX_AGE = 30 * 86400e3;

const decode = s => s.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&#39;|&apos;/g, "'")
  .replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')
  .replace(/\s+/g, ' ').trim();

// Table rows whose first cell is the code and second the text.
function parse(html) {
  const out = {};
  const re = /<tr[^>]*>\s*<td[^>]*>\s*(\d{2,4})\s*\*?\s*<\/td>\s*<td[^>]*>([\s\S]*?)<\/td>/g;
  let m;
  while ((m = re.exec(html))) {
    const text = decode(m[2]);
    if (text) out[m[1]] = text;
  }
  return out;
}

class Reasons {
  constructor({ file, log = console }) {
    this.file = file;
    this.log = log;
    this.data = { at: 0, late: {}, cancel: {} };
    try { this.data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* fetched below */ }
  }

  async refresh() {
    if (Date.now() - (this.data.at || 0) < MAX_AGE && Object.keys(this.data.late).length) return;
    try {
      const next = { at: Date.now() };
      for (const [k, url] of Object.entries(PAGES)) {
        const r = await fetch(url, { signal: AbortSignal.timeout(30000), headers: { 'User-Agent': 'uk-train-tracker (personal project)' } });
        if (!r.ok) throw new Error(`${k}: HTTP ${r.status}`);
        next[k] = parse(await r.text());
        if (Object.keys(next[k]).length < 20) throw new Error(`${k}: only ${Object.keys(next[k]).length} codes found`);
      }
      this.data = next;
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify(next));
      this.log.info(`Reason codes: ${Object.keys(next.late).length} delay, ${Object.keys(next.cancel).length} cancellation`);
    } catch (e) {
      this.log.error(`Reason codes: ${e.message}`);
    }
  }
}

module.exports = { Reasons, parse };
