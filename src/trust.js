// Parsing helpers for Network Rail Train Movements (TRUST) messages.
//
// The feed sends JSON. On the old STOMP feed each frame was an array of up to
// 32 messages; on the Rail Data Marketplace Kafka topic a record may hold an
// array or a single message, so we accept both.
//
// Each message looks like: { header: { msg_type, msg_queue_timestamp, ... }, body: { ... } }
//   0001 = activation  (a schedule has been tied to a running train)
//   0002 = cancellation
//   0003 = movement    (arrival / departure / pass at a reporting point)
//   0005 = reinstatement, 0006 = change of origin, 0007 = change of identity

function parseRecord(raw) {
  if (raw == null) return [];
  let data = raw;
  if (Buffer.isBuffer(raw)) data = raw.toString('utf8');
  if (typeof data === 'string') {
    data = data.trim();
    if (!data) return [];
    try {
      data = JSON.parse(data);
    } catch {
      return [];
    }
  }
  if (Array.isArray(data)) return data.filter(isMessage);
  if (isMessage(data)) return [data];
  // Some wrappers put the messages under a key – look one level down.
  if (data && typeof data === 'object') {
    for (const v of Object.values(data)) {
      if (Array.isArray(v) && v.some(isMessage)) return v.filter(isMessage);
    }
  }
  return [];
}

function isMessage(m) {
  return m && typeof m === 'object' && m.header && m.body && m.header.msg_type;
}

// TRUST timestamps are UK local wall-clock time written as if it were UTC, so
// during British Summer Time they are an hour ahead of real UTC.
// (msg_queue_timestamp in the header is real UTC.) Convert to real epoch ms.
const londonFmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London',
  hourCycle: 'h23',
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit',
});

function londonOffsetMs(utcMs) {
  const parts = Object.fromEntries(londonFmt.formatToParts(new Date(utcMs)).map(p => [p.type, p.value]));
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

// hintUtcMs (the header's msg_queue_timestamp) settles the one ambiguous hour
// each October when UK clocks go back and the same local time happens twice.
function trustTimeToEpoch(value, hintUtcMs) {
  const n = Number(value);
  if (!n) return null;
  const candidates = [n - 3600e3, n].filter(c => c + londonOffsetMs(c) === n);
  if (candidates.length === 0) return n - londonOffsetMs(n); // spring-forward gap: best effort
  if (candidates.length === 1 || !hintUtcMs) return candidates[0];
  const hint = Number(hintUtcMs);
  return candidates.reduce((a, b) => (Math.abs(b - hint) < Math.abs(a - hint) ? b : a));
}

function epochToTrustTime(utcMs) {
  return utcMs + londonOffsetMs(utcMs);
}

// train_id is 10 characters: 2-digit origin STANOX area, 4-char headcode,
// 1 char TSPEED/call code, 1 char, 2-digit day of month.
function headcodeFromTrainId(trainId) {
  return trainId && trainId.length >= 6 ? trainId.slice(2, 6) : trainId || '';
}

// Train category from the headcode's first character.
function categoryFromHeadcode(hc) {
  const c = (hc || '')[0];
  if ('129'.includes(c)) return 'passenger';
  if ('4678'.includes(c)) return 'freight';
  return 'other'; // 0 light engine, 3 priority/RHTT, 5 empty stock
}

const bool = v => v === true || v === 'true';

module.exports = {
  londonOffsetMs,
  parseRecord,
  trustTimeToEpoch,
  epochToTrustTime,
  headcodeFromTrainId,
  categoryFromHeadcode,
  bool,
};
