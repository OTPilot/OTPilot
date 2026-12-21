'use strict';

// How a site an agent's sign-in ended on relates to the saved site it was
// redirected from, for "add this site to the login" (pure; needs
// emailCodes.js, and publicSuffix.js + publicSuffixList.js for the Public
// Suffix List — EmailCodes.registrableDomain keeps SHARED_HOSTING as a floor).
// The MCP loads this same file (mcp/vendor) to decide whether to ask; the
// extension decides again before showing the request.
//   'same'   — same registrable domain (acme.slack.com → app.slack.com).
//   'other'  — another domain (shown with a warning).
//   'tenant' — another tenant of the same shared host: two sites under one
//              public suffix from the list's private section, or one of
//              SHARED_HOSTING (a.github.io → b.github.io, x.vercel.app →
//              y.vercel.app, a.com.de → b.com.de; not a.co.uk → b.co.uk, an
//              ICANN suffix: 'other').
//              Never offered: anyone can get a site there.
//   null     — not two web hosts (an IP, a dotless name, the same host).
const SiteRelation = (() => {
  const clean = h => String(h || '').trim().toLowerCase().replace(/\.+$/, '');
  const isIp = h => /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes(':') || h.startsWith('[');
  const valid = h => h.length <= 253 && h.includes('.') && h.split('.').every(l => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l));
  const usable = h => !!PublicSuffix.registrableLabel(h) && EmailCodes.registrableDomain('tenant.' + h) === EmailCodes.registrableDomain(h);

  function relation(fromHost, toHost) {
    const from = clean(fromHost), to = clean(toHost);
    if (!valid(from) || !valid(to) || from === to || isIp(from) || isIp(to)) return null;
    const a = EmailCodes.registrableDomain(from), b = EmailCodes.registrableDomain(to);
    // Password fill ignores a leading www.; never widen a grant to an entire public or shared suffix.
    if (!a || !b || !usable(from) || !usable(to.replace(/^www\./, ''))) return null;
    if (a === b) return 'same';
    // The public suffix (what's left of the registrable domain without its
    // own label): two hosts under one that has more than one label belong
    // to different customers of the same registry or host.
    const suffix = d => d.split('.').slice(1).join('.');
    const shared = suffix(a);
    if (shared && shared === suffix(b) && (PublicSuffix.isPrivate(shared) || EmailCodes.isSharedHosting(shared))) return 'tenant';
    return 'other';
  }

  // The registrable domain, for the UI ("Same service: slack.com").
  const site = host => EmailCodes.registrableDomain(clean(host));

  return { relation, site };
})();
