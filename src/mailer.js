'use strict';

// Email alerts through Brevo's transactional email API (free for up to 300
// emails a day). Needs BREVO_API_KEY and EMAIL_FROM, the sender address,
// which must be verified in Brevo (Senders, domains & IPs > Senders); a
// plain Gmail address works, no domain needed.

const API = 'https://api.brevo.com/v3/smtp/email';
const PER_USER_DAY = 40;       // a ceiling, so a fault can't flood anyone

class Mailer {
  constructor({ apiKey = process.env.BREVO_API_KEY || '', from = process.env.EMAIL_FROM || '', log = console } = {}) {
    this.key = apiKey;
    this.from = from;
    this.log = log;
    this.count = new Map();    // "to|date" -> sent today
    this.lastError = null;
  }
  setKey(key) { this.key = key || ''; }
  setFrom(from) { this.from = from || ''; }
  get ready() { return !!(this.key && this.from); }

  async send(to, subject, text, link = null) {
    if (!this.ready) return { error: 'Email is not set up on this server.' };
    const day = new Date().toISOString().slice(0, 10);
    const k = `${to}|${day}`;
    const n = this.count.get(k) || 0;
    if (n >= PER_USER_DAY) return { error: 'Daily email limit reached.' };
    this.count.set(k, n + 1);
    if (this.count.size > 10000) for (const key of this.count.keys()) if (!key.endsWith(day)) this.count.delete(key);
    const body = link ? `${text}\n\nOpen in the app: ${link}` : text;
    try {
      const r = await fetch(API, {
        method: 'POST',
        headers: { 'api-key': this.key, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          sender: { email: this.from, name: 'UK Train Tracker' },
          to: [{ email: to }],
          subject,
          textContent: `${body}\n\nYou get these because you saved this journey in UK Train Tracker. Change what you're told about under Account in the app.`,
        }),
        signal: AbortSignal.timeout(15000),
      });
      if (!r.ok) throw new Error(`Brevo answered ${r.status}`);
      this.lastError = null;
      return { ok: true };
    } catch (e) {
      this.lastError = e.message;
      this.log.error(`[mail] ${e.message}`);
      return { error: e.message };
    }
  }
}

module.exports = { Mailer };
