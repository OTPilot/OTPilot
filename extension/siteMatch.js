'use strict';

// Whether a saved website covers a page for 2FA codes: the same host, or one
// a subdomain of the other, at a dot boundary ("*.base": the base and any of
// its subdomains). Looser than a password's (Vault.loginCoversHost): a code
// is only filled into a code field. Used by content.js, popup.js and the
// background.
function matchesPattern(pattern, hostname) {
  // Strip protocol and path, just match hostname portion
  const host = pattern.trim().replace(/^https?:\/\//, '').split('/')[0].replace(/:\d+$/, '').toLowerCase();
  if (!host) return false;
  if (host.startsWith('*.')) {
    const base = host.slice(2);
    return hostname === base || hostname.endsWith('.' + base);
  }
  // A bare domain also matches its subdomains — and vice-versa. 2FA/login pages
  // frequently live on a deeper host than where the account was saved (e.g. the
  // account is saved as namecheap.com or www.namecheap.com but the OTP page is
  // ap.www.namecheap.com). Both directions of the subdomain relation match. This
  // is safe because auto-fill still requires an actual OTP input on the page.
  return hostname === host
    || hostname.endsWith('.' + host)
    || host.endsWith('.' + hostname);
}

function accountMatchesHostname(acc, hostname) {
  const patterns = (acc.urls || '').split('\n').map(s => s.trim()).filter(Boolean);
  return patterns.some(p => matchesPattern(p, hostname));
}
