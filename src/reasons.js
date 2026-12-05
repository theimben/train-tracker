// Darwin gives delay and cancellation reasons as numbers. Their wording is
// Darwin's own reference data, as National Rail's GetReasonCodeList returns
// it, kept in data/reasons.json.

const fs = require('fs');
const path = require('path');

class Reasons {
  constructor({ file = path.join(__dirname, '..', 'data', 'reasons.json'), log = console } = {}) {
    this.data = { late: {}, cancel: {} };
    try { this.data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { log.error(`Reason codes: ${e.message}`); }
  }
}

module.exports = { Reasons };
