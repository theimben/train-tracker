// Accounts, in the right-hand bar: register or sign in, and once signed in,
// how alerts arrive (the ntfy app, email) and what they're about. Journeys
// themselves are saved from the Journeys panel (plan.js), which asks this
// file who is signed in.
(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const panel = $('account');
  const btn = $('account-open');
  if (!panel || !btn) return;

  let me = null, emailReady = false, known = false;
  let view = 'signin';            // signin | register, while signed out
  let note = '';                  // a line above the form ("Sign in to save…")
  let busy = false, error = '', saved = '';
  const listeners = [];

  const post = (url, body, method = 'POST') => fetch(url, {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}), credentials: 'same-origin',
  }).then(async r => ({ ok: r.ok, status: r.status, ...(await r.json().catch(() => ({}))) }));

  function changed() {
    btn.querySelector('span').textContent = me ? 'Account' : 'Sign in';
    btn.classList.toggle('signed-in', !!me);
    btn.title = me ? `Signed in as ${me.email}` : 'Register or sign in';
    for (const f of listeners) { try { f(me); } catch { /* fine */ } }
  }
  async function refresh() {
    try {
      const r = await fetch('/api/auth/me', { credentials: 'same-origin' }).then(x => x.json());
      me = r.user || null; emailReady = !!r.emailReady;
    } catch { /* offline: keep what we had */ }
    known = true;
    changed();
    if (!panel.hidden) render();
  }

  // ---- opening and closing ----
  function open(opts = {}) {
    if (window.trainTracker) window.trainTracker.closeDetails();
    const plan = $('plan');
    if (plan && !plan.hidden && window.trainPlanner) window.trainPlanner.close();
    if (opts.view) view = opts.view;
    note = opts.note || '';
    error = ''; saved = '';
    panel.hidden = false;
    btn.setAttribute('aria-expanded', 'true');
    render();
    if (!me) setTimeout(() => { const el = $('ac-email'); if (el) el.focus(); }, 0);
  }
  function close() {
    panel.hidden = true;
    btn.setAttribute('aria-expanded', 'false');
  }
  btn.addEventListener('click', () => (panel.hidden ? open() : close()));
  // A train, station, line or the planner opening takes the bar back.
  for (const id of ['train', 'plan']) {
    const el = $(id);
    if (el) new MutationObserver(() => { if (!el.hidden && !panel.hidden) close(); }).observe(el, { attributes: true, attributeFilter: ['hidden'] });
  }

  // ---- signed out: sign in or register ----
  function formHtml() {
    const reg = view === 'register';
    return `
      <div class="pl-tabs" role="tablist" aria-label="Account">
        <button type="button" role="tab" data-view="signin" aria-selected="${!reg}">Sign in</button>
        <button type="button" role="tab" data-view="register" aria-selected="${reg}">Register</button>
      </div>
      ${note ? `<p class="ac-note">${esc(note)}</p>` : ''}
      <form id="ac-form" class="ac-form" autocomplete="on" novalidate>
        <label>Email<input id="ac-email" type="email" name="email" autocomplete="email" required maxlength="120"></label>
        <label>Password<input id="ac-pass" type="password" name="password" autocomplete="${reg ? 'new-password' : 'current-password'}" required minlength="8" maxlength="200"></label>
        ${reg ? '<label>Password again<input id="ac-pass2" type="password" autocomplete="new-password" required minlength="8" maxlength="200"></label>' : ''}
        ${error ? `<p class="pl-error" role="alert">${esc(error)}</p>` : ''}
        <button type="submit" class="pl-go" ${busy ? 'disabled' : ''}>${busy ? (reg ? 'Registering…' : 'Signing in…') : reg ? 'Register' : 'Sign in'}</button>
      </form>
      <p class="d-sub ac-why">${reg
        ? 'With an account, your journeys are kept with you on any device, and you choose what you\u2019re alerted about: delays, cancellations, closures, strikes, engineering works and busy trains.'
        : 'Sign in to see your journeys and alerts on this device.'}</p>
      <p class="ac-warn">This early version of the site isn\u2019t encrypted yet (no https), so use a password you don\u2019t use anywhere else.</p>`;
  }

  // ---- signed in: alerts and the account ----
  const p = () => (me && me.prefs) || {};
  const tick = (k, label, sub = '') => `<label class="sw"><input type="checkbox" data-pref="${k}" ${p()[k] !== false ? 'checked' : ''}> <span>${label}${sub ? `<small>${sub}</small>` : ''}</span></label>`;
  function accountHtml() {
    const n = window.trainPlanner ? window.trainPlanner.list().length : 0;
    return `
      <p class="ac-who"><span>Signed in as <b>${esc(me.email)}</b></span> <button type="button" class="d-toggle" data-signout>Sign out</button></p>
      ${note ? `<p class="ac-note">${esc(note)}</p>` : ''}
      <button type="button" class="ac-journeys" data-journeys><b>Your journeys</b><span>${n ? `${n} saved` : 'None saved yet'}</span></button>

      <section class="ac-sec">
        <h3>How you're alerted</h3>
        ${tick('ntfy', 'Phone alerts through the ntfy app', 'Free for Android and iPhone.')}
        ${p().ntfy !== false ? `<div class="pl-ntfy">
          <p>Install <b>ntfy</b>, tap <b>+</b> and subscribe to this topic (server ntfy.sh). It covers all your journeys:</p>
          <p><code>${esc(me.topic)}</code> <button type="button" class="d-toggle" data-copy>Copy</button></p>
          <p><a href="https://ntfy.sh/${esc(me.topic)}" target="_blank" rel="noopener">Or see the alerts in a browser</a></p>
          <p class="d-foot">Anyone who knows the topic can read the alerts, so keep it to yourself.</p>
        </div>` : ''}
        ${tick('email', `Email to ${esc(me.email)}`, emailReady ? '' : 'Email sending isn\u2019t switched on for this server yet; alerts will start once it is.')}
        <p class="ac-test"><button type="button" class="d-toggle" data-test>Send a test alert</button> <span class="ac-test-out" aria-live="polite"></span></p>
      </section>

      <section class="ac-sec">
        <h3>What to tell you about</h3>
        ${tick('cancelled', 'Cancellations')}
        <div class="ac-late">${tick('late', 'Delays')}
          <select data-pref="lateMin" aria-label="Only delays of at least">${[1, 5, 10, 15, 30].map(m =>
            `<option value="${m}" ${(p().lateMin || 5) === m ? 'selected' : ''}>${m === 1 ? 'any delay' : `${m} min or more`}</option>`).join('')}</select></div>
        ${tick('connection', 'Connections at risk')}
        ${tick('disruption', 'Line closures, strikes and engineering works')}
        ${tick('busy', 'Very busy trains', 'When there\u2019s a quieter one to take instead.')}
        ${tick('ahead', 'The evening before', 'When tomorrow\u2019s journey has planned disruption.')}
        ${tick('allClear', 'When everything looks fine too')}
        <p class="d-foot">These apply to all your journeys. When each journey is checked, and on which days, is set on the journey itself.</p>
        <p class="ac-saved" aria-live="polite">${esc(saved)}</p>
      </section>

      <details class="ac-more"><summary>Change password</summary>
        <form id="ac-pw" class="ac-form">
          <label>Current password<input type="password" name="current" autocomplete="current-password" required></label>
          <label>New password<input type="password" name="next" autocomplete="new-password" required minlength="8"></label>
          <button type="submit" class="d-toggle">Change password</button> <span class="ac-out" aria-live="polite"></span>
        </form>
      </details>
      <details class="ac-more"><summary>Delete account</summary>
        <form id="ac-del" class="ac-form">
          <p class="d-sub">This deletes your account and stops alerts for all your journeys. It can't be undone.</p>
          <label>Password<input type="password" name="password" autocomplete="current-password" required></label>
          <button type="submit" class="d-toggle pl-remove">Delete my account</button> <span class="ac-out" aria-live="polite"></span>
        </form>
      </details>`;
  }

  function render() {
    panel.innerHTML = `<div class="d-head"><h2 class="pl-title">${me ? 'Account' : 'Your account'}</h2>
      <button type="button" class="d-close" aria-label="Close">×</button></div>
      ${!known ? '<p class="d-sub">Loading…</p>' : me ? accountHtml() : formHtml()}`;
    panel.querySelector('.d-close').onclick = close;
    if (!known) return;
    if (me) wireAccount(); else wireForm();
  }

  function wireForm() {
    for (const b of panel.querySelectorAll('[data-view]')) b.onclick = () => { view = b.dataset.view; error = ''; render(); $('ac-email').focus(); };
    const f = $('ac-form');
    f.onsubmit = async e => {
      e.preventDefault();
      const email = $('ac-email').value.trim(), password = $('ac-pass').value;
      error = '';
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) error = 'Enter a valid email address.';
      else if (password.length < 8) error = 'Use a password of at least 8 characters.';
      else if (view === 'register' && $('ac-pass2').value !== password) error = 'The two passwords don\u2019t match.';
      if (error) { render(); $('ac-email').value = email; return; }
      busy = true; render();
      const claim = window.trainPlanner ? window.trainPlanner.deviceIds() : [];
      const r = await post(view === 'register' ? '/api/auth/register' : '/api/auth/login', { email, password, claim }).catch(() => ({ error: 'Could not reach the server.' }));
      busy = false;
      if (!r.user) {
        error = r.error || 'That didn\u2019t work. Try again.';
        render();
        $('ac-email').value = email;
        return;
      }
      me = r.user; emailReady = !!r.user.emailReady;
      saved = '';
      note = view === 'register' ? 'Account made. Choose how you\u2019re alerted and what about below.' : '';
      changed();
      render();
    };
  }

  function wireAccount() {
    panel.querySelector('[data-signout]').onclick = async () => {
      await post('/api/auth/logout').catch(() => {});
      me = null; view = 'signin'; note = '';
      changed();
      render();
    };
    panel.querySelector('[data-journeys]').onclick = () => { close(); if (window.trainPlanner) window.trainPlanner.show('mine'); };
    const cp = panel.querySelector('[data-copy]');
    if (cp) cp.onclick = () => { if (navigator.clipboard) navigator.clipboard.writeText(me.topic); cp.textContent = 'Copied'; };
    panel.querySelector('[data-test]').onclick = async () => {
      const out = panel.querySelector('.ac-test-out');
      out.textContent = 'Sending…';
      const r = await post('/api/auth/test').catch(() => ({}));
      const bits = [];
      if (r.none) bits.push('Turn on a way to be alerted first.');
      if (r.ntfy) bits.push(r.ntfy.ok ? 'Sent to ntfy.' : 'ntfy didn\u2019t take it.');
      if (r.email) bits.push(r.email.ok ? 'Email sent.' : `No email: ${r.email.error}`);
      out.textContent = bits.join(' ') || 'Could not send.';
    };
    for (const el of panel.querySelectorAll('[data-pref]')) {
      el.onchange = async () => {
        const k = el.dataset.pref;
        const v = el.type === 'checkbox' ? el.checked : Number(el.value);
        const r = await post('/api/auth/prefs', { [k]: v }).catch(() => ({}));
        if (r.user) { me = r.user; saved = 'Saved'; note = ''; } else saved = r.error || 'Not saved: try again.';
        const keepScroll = panel.scrollTop;
        render();
        panel.scrollTop = keepScroll;
      };
    }
    const pw = $('ac-pw');
    pw.onsubmit = async e => {
      e.preventDefault();
      const out = pw.querySelector('.ac-out');
      const r = await post('/api/auth/password', { current: pw.current.value, next: pw.next.value }).catch(() => ({}));
      out.textContent = r.ok ? 'Changed. Other devices are signed out.' : r.error || 'Not changed.';
      if (r.ok) pw.reset();
    };
    const del = $('ac-del');
    del.onsubmit = async e => {
      e.preventDefault();
      const out = del.querySelector('.ac-out');
      const r = await post('/api/auth/account', { password: del.password.value }, 'DELETE').catch(() => ({}));
      if (!r.ok) { out.textContent = r.error || 'Not deleted.'; return; }
      me = null; view = 'register'; note = 'Your account has been deleted.';
      changed();
      render();
    };
  }

  window.trainAccount = {
    me: () => me,
    known: () => known,
    open,
    close,
    onChange(f) { listeners.push(f); if (known) f(me); },
    refresh,
  };
  refresh();
})();
