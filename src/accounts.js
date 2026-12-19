'use strict';

// User accounts: email and password, sessions in a cookie, and each user's
// choice of what they are told about and how.
//
// Passwords are stored as scrypt hashes with their own salt; sessions as the
// SHA-256 of a random token (the cookie holds the token), so neither file
// gives away a way in. Attempts are limited per address and per IP.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SESSION_DAYS = 30;
const MAX_USERS = 5000;
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };
const WINDOW_MS = 15 * 60e3;
const MAX_TRIES_IP = 20;       // sign-ins and registrations per IP per window
const MAX_FAILS_EMAIL = 8;     // wrong passwords for one address per window

// What a new account is told about, and how.
const DEFAULT_PREFS = {
  ntfy: true,                  // phone alerts through the ntfy app
  email: false,                // and/or by email
  cancelled: true,
  late: true,
  lateMin: 5,                  // only when at least this late
  connection: true,
  disruption: true,            // line closures, strikes, engineering works, incidents
  busy: true,                  // very busy, when there is a quieter option
  ahead: true,                 // the evening before planned disruption
  allClear: false,             // everything fine too
};
const BOOL_PREFS = Object.keys(DEFAULT_PREFS).filter(k => typeof DEFAULT_PREFS[k] === 'boolean');

const EMAIL_RE = /^[^\s@<>()",;:]{1,64}@[^\s@<>()",;:]+\.[a-z]{2,}$/i;
const sha = s => crypto.createHash('sha256').update(s).digest('hex');

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const h = crypto.scryptSync(String(password), salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p }).toString('hex');
  return { salt, hash: h };
}
function samePassword(password, user) {
  const { hash } = hashPassword(password, user.salt);
  const a = Buffer.from(hash, 'hex'), b = Buffer.from(user.hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

class Accounts {
  constructor({ file, log = console }) {
    this.file = file;
    this.log = log;
    this.users = new Map();      // id -> user
    this.byEmail = new Map();    // email -> id
    this.sessions = new Map();   // sha(token) -> { user, expires }
    this.tries = new Map();      // "ip:x" | "email:x" -> [times]
    this.load();
    // A dummy hash, so an unknown address takes as long as a wrong password.
    this.dummy = { ...hashPassword('not a real password') };
  }

  load() {
    try {
      const d = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      for (const u of d.users || []) { this.users.set(u.id, u); this.byEmail.set(u.email, u.id); }
      const now = Date.now();
      for (const s of d.sessions || []) if (s.expires > now && this.users.has(s.user)) this.sessions.set(s.id, s);
    } catch { /* first run */ }
  }
  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ users: [...this.users.values()], sessions: [...this.sessions.values()] }), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch (e) { this.log.error(`[accounts] save: ${e.message}`); }
  }

  // ---- limits ----
  limited(key, max, now = Date.now()) {
    const a = (this.tries.get(key) || []).filter(t => now - t < WINDOW_MS);
    this.tries.set(key, a);
    return a.length >= max;
  }
  note(key, now = Date.now()) {
    const a = this.tries.get(key) || [];
    a.push(now);
    this.tries.set(key, a);
    if (this.tries.size > 20000) for (const [k, v] of this.tries) if (!v.length || now - v[v.length - 1] > WINDOW_MS) this.tries.delete(k);
  }

  // ---- what the app sees of a user ----
  view(u) {
    return { id: u.id, email: u.email, created: u.created, topic: u.topic, prefs: { ...DEFAULT_PREFS, ...(u.prefs || {}) } };
  }
  prefsOf(id) {
    const u = this.users.get(id);
    return u ? { ...DEFAULT_PREFS, ...(u.prefs || {}) } : null;
  }
  get(id) { return this.users.get(id) || null; }

  // ---- registering and signing in ----
  register(email, password, ip) {
    email = String(email || '').trim().toLowerCase();
    password = String(password || '');
    if (this.limited(`ip:${ip}`, MAX_TRIES_IP)) return { error: 'Too many attempts. Try again in a few minutes.', status: 429 };
    this.note(`ip:${ip}`);
    if (!EMAIL_RE.test(email) || email.length > 120) return { error: 'Enter a valid email address.', status: 400 };
    if (password.length < 8) return { error: 'Use a password of at least 8 characters.', status: 400 };
    if (password.length > 200) return { error: 'That password is too long.', status: 400 };
    if (this.byEmail.has(email)) return { error: 'There is already an account for that email. Sign in instead.', status: 409 };
    if (this.users.size >= MAX_USERS) return { error: 'No new accounts can be made right now.', status: 503 };
    const id = crypto.randomBytes(9).toString('hex');
    const u = { id, email, ...hashPassword(password), created: Date.now(),
      topic: `uk-alerts-${crypto.randomBytes(12).toString('hex')}`, prefs: { ...DEFAULT_PREFS } };
    this.users.set(id, u);
    this.byEmail.set(email, id);
    return { user: this.view(u), token: this.startSession(id) };
  }

  login(email, password, ip) {
    email = String(email || '').trim().toLowerCase();
    if (this.limited(`ip:${ip}`, MAX_TRIES_IP) || this.limited(`email:${email}`, MAX_FAILS_EMAIL)) {
      return { error: 'Too many attempts. Try again in a few minutes.', status: 429 };
    }
    this.note(`ip:${ip}`);
    const u = this.users.get(this.byEmail.get(email));
    const ok = u ? samePassword(password, u) : (samePassword(password, this.dummy), false);
    if (!ok) { this.note(`email:${email}`); return { error: 'That email and password don\u2019t match an account.', status: 401 }; }
    return { user: this.view(u), token: this.startSession(u.id) };
  }

  startSession(userId) {
    const token = crypto.randomBytes(32).toString('base64url');
    const s = { id: sha(token), user: userId, created: Date.now(), expires: Date.now() + SESSION_DAYS * 86400e3 };
    this.sessions.set(s.id, s);
    this.save();
    return token;
  }
  // The user a session cookie belongs to, or null.
  userFor(token) {
    if (!token || token.length > 100) return null;
    const s = this.sessions.get(sha(token));
    if (!s) return null;
    if (s.expires < Date.now()) { this.sessions.delete(s.id); this.save(); return null; }
    return this.users.get(s.user) || null;
  }
  logout(token) {
    if (token && this.sessions.delete(sha(token))) this.save();
  }

  // ---- settings ----
  setPrefs(id, patch) {
    const u = this.users.get(id);
    if (!u) return { error: 'No such account', status: 404 };
    const p = { ...DEFAULT_PREFS, ...(u.prefs || {}) };
    for (const k of BOOL_PREFS) if (patch && patch[k] != null) p[k] = !!patch[k];
    if (patch && patch.lateMin != null) p.lateMin = [1, 5, 10, 15, 30].includes(Number(patch.lateMin)) ? Number(patch.lateMin) : p.lateMin;
    u.prefs = p;
    this.save();
    return { user: this.view(u) };
  }

  changePassword(id, current, next) {
    const u = this.users.get(id);
    if (!u) return { error: 'No such account', status: 404 };
    if (!samePassword(current, u)) return { error: 'Your current password isn\u2019t right.', status: 401 };
    if (String(next || '').length < 8) return { error: 'Use a new password of at least 8 characters.', status: 400 };
    Object.assign(u, hashPassword(next));
    // Signed out everywhere else.
    for (const [k, s] of this.sessions) if (s.user === id) this.sessions.delete(k);
    this.save();
    return { ok: true, token: this.startSession(id) };
  }

  remove(id, password) {
    const u = this.users.get(id);
    if (!u) return { error: 'No such account', status: 404 };
    if (!samePassword(password, u)) return { error: 'That password isn\u2019t right.', status: 401 };
    this.users.delete(id);
    this.byEmail.delete(u.email);
    for (const [k, s] of this.sessions) if (s.user === id) this.sessions.delete(k);
    this.save();
    return { ok: true };
  }

  summary() { return { users: this.users.size, sessions: this.sessions.size }; }
}

module.exports = { Accounts, DEFAULT_PREFS };
