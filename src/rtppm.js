// Network Rail's Real Time Public Performance Measure: the official share of
// trains reaching their destination on time today (within 5 minutes, or 10
// for long distance), nationally and for each operator. One message a minute.

const n = v => (v == null || v === '' ? null : Number(v));
const ppm = o => ({
  ppm: o && o.PPM ? n(o.PPM.text) : null,
  rag: o && o.PPM ? o.PPM.rag : null,
  rolling: o && o.RollingPPM && n(o.RollingPPM.text) >= 0 ? n(o.RollingPPM.text) : null,
  trend: o && o.RollingPPM ? o.RollingPPM.trendInd || null : null,
  total: n(o && o.Total), onTime: n(o && o.OnTime), late: n(o && o.Late), cancelVeryLate: n(o && o.CancelVeryLate),
});
const arr = v => (Array.isArray(v) ? v : v ? [v] : []);

class Rtppm {
  constructor() { this.latest = null; }

  ingest(text) {
    const d = JSON.parse(text);
    const r = d && d.RTPPMDataMsgV1 && d.RTPPMDataMsgV1.RTPPMData;
    if (!r) return;
    const nat = r.NationalPage || {};
    this.latest = {
      at: Date.now(),
      national: ppm(nat.NationalPPM),
      sectors: arr(nat.Sector).map(s => ({ code: s.sectorCode, name: s.sectorDesc, ...ppm(s.SectorPPM) })),
      operators: arr(r.OperatorPage).map(p => ({
        code: p.Operator && p.Operator.code, name: p.Operator && String(p.Operator.name || '').trim(),
        longDistance: !!(p.OprToleranceTotal && p.OprToleranceTotal.timeband === '10'),
        ...ppm(p.Operator),
        groups: arr(p.OprServiceGrp).map(g => ({ name: String(g.name || '').trim(), ...ppm(g) })),
      })).filter(o => o.name && o.total),
    };
  }
}

module.exports = { Rtppm };
