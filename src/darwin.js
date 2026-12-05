// Parsing for the Darwin Push Port feed as delivered on the Rail Data Marketplace.
//
// Each Kafka record is a JMS-style envelope. The payload sits in its `bytes`
// field, which is either:
//   * a JSON string  - the "...-JSON" topic, and what this app expects, or
//   * base64 text    - the XML topic, which this app does not read.
//
// A payload looks like:
//   { "ts": "...", "version": "18.0", "uR": { "schedule": {...}, "TS": {...} } }
// where uR may hold schedule, TS, deactivated, association or OW (station
// messages), each either a single object or an array of them.

const { londonOffsetMs } = require('./trust');

const asArray = v => (v == null ? [] : Array.isArray(v) ? v : [v]);

// In this JSON rendering an XML element's text content lands under the "" key,
// and its attributes sit alongside. <plat conf="true">12</plat> becomes
// { "": "12", "conf": "true" }.
function textOf(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'object' && typeof v[''] === 'string') return v[''].trim();
  return '';
}

function decodeBytes(bytes) {
  if (typeof bytes !== 'string' || !bytes) return null;
  const head = bytes.trimStart();
  if (head.startsWith('{')) return { kind: 'json', text: head };
  // Not JSON, so it should be base64. It may wrap either JSON or XML.
  let decoded;
  try {
    decoded = Buffer.from(bytes, 'base64').toString('utf8');
  } catch {
    return null;
  }
  const d = decoded.trimStart();
  if (d.startsWith('{')) return { kind: 'json', text: d };
  if (d.startsWith('<')) return { kind: 'xml', text: d };
  return null;
}

// Returns { payloads, sawXml } - sawXml flags the wrong topic being used.
function parseRecord(raw) {
  let data = raw;
  if (Buffer.isBuffer(data)) data = data.toString('utf8');
  if (typeof data !== 'string') return { payloads: [], sawXml: false };
  data = data.trim();
  if (!data) return { payloads: [], sawXml: false };

  let env;
  try {
    env = JSON.parse(data);
  } catch {
    return { payloads: [], sawXml: data.startsWith('<') };
  }
  if (!env || typeof env !== 'object') return { payloads: [], sawXml: false };

  // Already the Push Port payload, with no envelope around it.
  if (env.uR || env.sR || env.FailureResp) return { payloads: [env], sawXml: false };

  const body = decodeBytes(env.bytes) || decodeBytes(env.text);
  if (!body) return { payloads: [], sawXml: false };
  if (body.kind === 'xml') return { payloads: [], sawXml: true };
  try {
    const p = JSON.parse(body.text);
    return { payloads: p && typeof p === 'object' ? [p] : [], sawXml: false };
  } catch {
    return { payloads: [], sawXml: false };
  }
}

// --------------------------------------------------------------- times

// Darwin gives times of day as "HH:MM" or "HH:MM:SS", relative to the
// schedule start date (ssd). Returns seconds after midnight, or null.
function timeOfDay(s) {
  if (typeof s !== 'string') return null;
  const m = s.trim().match(/^(\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return null;
  const [h, mi, se] = [+m[1], +m[2], +(m[3] || 0)];
  if (h > 23 || mi > 59 || se > 59) return null;
  return h * 3600 + mi * 60 + se;
}

// ssd ("YYYY-MM-DD") plus seconds after midnight, as UK local time, to epoch ms.
// Trains running through a clock change can be an hour out for that hour.
function ssdToEpoch(ssd, secondsOfDay) {
  const m = typeof ssd === 'string' && ssd.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m || secondsOfDay == null) return null;
  const midnightUtc = Date.UTC(+m[1], +m[2] - 1, +m[3]);
  const offset = londonOffsetMs(midnightUtc + 12 * 3600e3); // midday avoids the DST edge
  return midnightUtc + secondsOfDay * 1000 - offset;
}

// A journey runs well under 24 hours, so every time sits within one day of the
// train's origin. Push each time forward past the anchor to undo midnight wrap.
// Puts a time of day on the same run as `anchor` (the first timetabled
// time). Anything up to six hours before it counts as before, not as the
// next day: a train can leave its origin a minute early, and a forecast a
// minute before the anchor once became the same minute tomorrow.
function unwrap(secondsOfDay, anchor) {
  if (secondsOfDay == null) return null;
  const EARLY = 6 * 3600;
  let v = secondsOfDay;
  while (v < anchor - EARLY) v += 86400;
  while (v - anchor >= 86400 - EARLY) v -= 86400;
  return v;
}

module.exports = { parseRecord, asArray, textOf, timeOfDay, ssdToEpoch, unwrap };
