'use strict';

// Whether a master password is strong enough for a copy of the vault key to
// leave the device (recoveryCopy.js): whoever gets the copy can try passwords
// against it offline. zxcvbn.js (vendored: zxcvbn 4.4.2, unmodified,
// zxcvbn.LICENSE.txt) is loaded the first time a password needs checking,
// popup only. Local; nothing is sent anywhere.
const PasswordStrength = (() => {
  const MIN_LENGTH = 12;
  const MIN_SCORE = 4;
  const MAX_CHECKED = 100; // zxcvbn slows down sharply on very long input

  let loading = null;
  function load() {
    if (typeof zxcvbn === 'function') return Promise.resolve();
    loading ||= new Promise(done => {
      const script = document.createElement('script');
      script.src = 'zxcvbn.js';
      script.onload = done;
      script.onerror = () => { loading = null; done(); };
      document.head.appendChild(script);
    });
    return loading;
  }

  // { ok } or { ok: false, reason }, the reason as the user reads it. Without
  // zxcvbn nothing is strong enough.
  async function check(password, email = '') {
    const value = String(password ?? '');
    const no = reason => ({ ok: false, reason });
    if (value.length < MIN_LENGTH) return no(`Use at least ${MIN_LENGTH} characters.`);
    await load();
    if (typeof zxcvbn !== 'function') return no("Couldn't check this password.");
    const known = ['otpilot', email, email.split('@')[0]].filter(Boolean);
    const result = zxcvbn(value.slice(0, MAX_CHECKED), known);
    if (result.score < MIN_SCORE) {
      return no(`Too easy to guess. ${result.feedback.warning ? `${result.feedback.warning}. ` : ''}A few unrelated words work well.`.replace('..', '.'));
    }
    return { ok: true };
  }

  return { MIN_LENGTH, check };
})();
