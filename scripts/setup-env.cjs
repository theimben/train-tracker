// Asks for the five Rail Data Marketplace values and writes them to .env,
// so you never have to create a dot-file by hand in Notepad.

const fs = require('fs');
const path = require('path');
const readline = require('readline');

const ENV = path.join(__dirname, '..', '.env');

const FIELDS = [
  { key: 'KAFKA_BROKERS', label: 'Bootstrap server', hint: 'e.g. pkc-xxxxx.europe-west2.gcp.confluent.cloud:9092' },
  { key: 'KAFKA_TOPIC', label: 'Topic name', hint: 'the topic listed on the product page' },
  { key: 'KAFKA_USERNAME', label: 'Consumer key (username)', hint: 'long string of letters and numbers' },
  { key: 'KAFKA_PASSWORD', label: 'Consumer secret (password)', hint: 'long string of letters and numbers' },
  { key: 'KAFKA_GROUP_ID', label: 'Consumer group', hint: 'long string of letters and numbers' },
  { key: 'KAFKA_SASL_MECHANISM', label: 'SASL mechanism', hint: 'press Enter for "plain" unless the page says otherwise', default: 'plain' },
];

function readExisting() {
  const out = {};
  if (!fs.existsSync(ENV)) return out;
  for (const line of fs.readFileSync(ENV, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
    if (m) out[m[1]] = m[2].trim();
  }
  return out;
}

(async () => {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = q => new Promise(res => rl.question(q, a => res(a.trim())));
  const existing = readExisting();

  console.log('\nRail Data Marketplace setup');
  console.log('---------------------------');
  console.log('Open your "Network Rail Train Movements" subscription on raildata.org.uk');
  console.log('and copy each value across. Paste with right-click or Ctrl+V.\n');
  if (Object.keys(existing).length) console.log('A .env already exists. Press Enter to keep the current value.\n');

  const values = {};
  for (const f of FIELDS) {
    const current = existing[f.key];
    const shown = current ? ` [keep: ${current.length > 18 ? current.slice(0, 8) + '...' + current.slice(-4) : current}]` : '';
    let answer = '';
    while (true) {
      answer = await ask(`${f.label} (${f.hint})${shown}\n  > `);
      if (!answer && current) { answer = current; break; }
      if (!answer && f.default) { answer = f.default; break; }
      if (answer) break;
      console.log('  That one is needed. Please paste a value.\n');
    }
    // Strip quotes people sometimes copy along with the value.
    values[f.key] = answer.replace(/^["']|["']$/g, '').trim();
    console.log('');
  }

  const body = [
    '# Written by setup-credentials. Keep this file private.',
    ...FIELDS.map(f => `${f.key}=${values[f.key]}`),
    '',
    '# true = replay the last hour or two on startup so the map fills immediately.',
    `KAFKA_FROM_BEGINNING=${existing.KAFKA_FROM_BEGINNING || 'true'}`,
    `PORT=${existing.PORT || '3000'}`,
    '',
  ].join('\n');

  fs.writeFileSync(ENV, body);
  rl.close();

  console.log('Saved to .env\n');
  const haveLocations = fs.existsSync(path.join(__dirname, '..', 'data', 'locations.json'));
  if (haveLocations) {
    console.log('Next: double-click start-live.cmd to run with real trains.');
  } else {
    console.log('Still needed: data\\locations.json, which turns Network Rail location');
    console.log('codes into map coordinates. See step 3 in README.md.');
  }
})();
