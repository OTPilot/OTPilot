/**
 * sessionPolicy: filter a Playwright storageState to only the cookies and
 * origins that belong to the hosts the login covers and that were actually
 * visited during the sign-in.
 *
 * Rules (§3.3 of session-security-plan.md):
 *
 * 1. `origins`: only the exact origins (scheme + host + port) of the
 *    covered+visited hosts. Provider origins excluded by def.cookies (same
 *    logic as cookies) unless this is a direct provider login.
 * 2. Cookies: only the ones that domain-match (RFC 6265) one of those hosts.
 *    - Host-only: the cookie's domain must equal the host exactly.
 *    - Domain cookie (Domain=.example.com): the host must be that domain or a
 *      subdomain of it. Chromium already rejects cookies set on public suffixes,
 *      so no PSL check is needed here.
 * 3. Never export cookies or origins of SSO_PROVIDERS[*] (by def.cookies),
 *    unless the starting host belongs to that provider (a direct Google login).
 * 4. If no covered host was actually visited: return { refused: true, ... }.
 * 5. Provider mixed into the login (e.g. accounts.google.com as a saved site
 *    rather than via scope.sso): don't block, but strip those cookies/origins
 *    and warn in the note.
 * 6. The final destination host (finalHost) must be one the login covers;
 *    otherwise export_refused with that host named.
 */

import { SSO_PROVIDERS, type SsoProvider } from './browser.js'
export type { SsoProvider }

/** A minimal Playwright storageState shape (we only need cookies and origins). */
export type StorageState = {
  cookies: Array<{
    name: string
    value: string
    domain: string
    path: string
    expires: number
    httpOnly: boolean
    secure: boolean
    sameSite: string
  }>
  origins: Array<{
    origin: string
    localStorage: Array<{ name: string; value: string }>
  }>
}

export type PolicyResult =
  | { refused: true; why: 'export_refused'; note: string; unvisitedCovered: string[] }
  | { refused: false; state: StorageState; providerWarning?: string }

/**
 * Apply the session export policy.
 *
 * @param state         Full Playwright storageState from context.storageState().
 * @param coveredHosts  Hosts the login covers (from Vault.loginCoversHost; may
 *                      be wildcards like "*.example.com" — handled by covers()).
 * @param visitedHosts  Hosts that received a main-frame navigation that covers()
 *                      returned true for during the sign-in.
 * @param startHost     Hostname the sign-in started from (item.urls[0] after loginUrl()).
 * @param finalHost     The page's hostname when export is called (must be covered).
 * @param covers        The same covers() predicate from attempt() — loginCoversHost
 *                      semantics so "example.com" covers "app.example.com".
 */
export function sessionPolicy(
  state: StorageState,
  coveredHosts: string[],
  visitedHosts: Set<string>,
  startHost: string,
  finalHost: string,
  covers: (host: string) => boolean,
): PolicyResult {
  // 1. Covered hosts that were actually visited.
  const allowedHosts = [...visitedHosts].filter(h => covers(h))

  if (allowedHosts.length === 0) {
    // No covered host was visited — the sign-in ended somewhere the login doesn't cover.
    const finalHosts = [...visitedHosts].filter(h => !covers(h))
    const finishedAt = finalHosts.length ? ` (finished at: ${finalHosts.slice(0, 3).join(', ')})` : ''
    // Don't propose adding hosts that are already covered.
    const toAdd = finalHosts.filter(h => !covers(h)).slice(0, 3)
    const needsAdding = toAdd.length
      ? `\nTo export a session here, add ${toAdd.map(h => `"${h}"`).join(', ')} to this login's saved sites in OTPilot.`
      : ''
    return {
      refused: true,
      why: 'export_refused',
      unvisitedCovered: coveredHosts.filter(h => !allowedHosts.includes(h)),
      note: `The sign-in ended on a host this login does not cover${finishedAt}.${needsAdding}`,
    }
  }

  // 2. Validate the final destination host (must be covered).
  if (!covers(finalHost)) {
    return {
      refused: true,
      why: 'export_refused',
      unvisitedCovered: coveredHosts.filter(h => !allowedHosts.includes(h)),
      note: `The sign-in ended on "${finalHost}", which this login does not cover. Add it to this login's saved sites in OTPilot if it belongs to the same app.`,
    }
  }

  // 3. Provider filtering: which providers are allowed in this export?
  //    A provider is allowed only when the starting host belongs to it.
  const allowedProviders = new Set<SsoProvider>()
  for (const [p, def] of Object.entries(SSO_PROVIDERS) as [SsoProvider, (typeof SSO_PROVIDERS)[SsoProvider]][]) {
    if ((def.hosts as readonly string[]).includes(startHost)) allowedProviders.add(p)
  }

  // 4. Detect if any allowed host belongs to a provider that is NOT in the allowed set
  //    (a "mixed" login: e.g. accounts.google.com added as a site, not via sso scope).
  const mixedProviders: SsoProvider[] = []
  for (const [p, def] of Object.entries(SSO_PROVIDERS) as [SsoProvider, (typeof SSO_PROVIDERS)[SsoProvider]][]) {
    if (!allowedProviders.has(p)) {
      if (allowedHosts.some(h => (def.hosts as readonly string[]).includes(h))) {
        mixedProviders.push(p)
      }
    }
  }

  // 5. Build the set of non-provider allowed hosts.
  const finalAllowed = new Set(allowedHosts.filter(h => {
    for (const [p, def] of Object.entries(SSO_PROVIDERS) as [SsoProvider, (typeof SSO_PROVIDERS)[SsoProvider]][]) {
      if (!allowedProviders.has(p) && (def.hosts as readonly string[]).includes(h)) return false
    }
    return true
  }))

  // Add provider hosts if they are in the allowed set.
  for (const p of allowedProviders) {
    for (const h of SSO_PROVIDERS[p].hosts) {
      if (allowedHosts.includes(h)) finalAllowed.add(h)
    }
  }

  // 6. Build the set of allowed origins (exact: scheme + host + port).
  //    Exclude origins of provider domains (by def.cookies) unless that
  //    provider is in allowedProviders.
  const isProviderOrigin = (origin: string): boolean => {
    try {
      const h = new URL(origin).hostname
      for (const [p, def] of Object.entries(SSO_PROVIDERS) as [SsoProvider, (typeof SSO_PROVIDERS)[SsoProvider]][]) {
        if (!allowedProviders.has(p) && def.cookies.test(h)) return true
      }
    } catch { /* skip malformed */ }
    return false
  }

  const filteredOrigins = state.origins.filter(o => {
    if (isProviderOrigin(o.origin)) return false
    try {
      const h = new URL(o.origin).hostname
      return finalAllowed.has(h)
    } catch { return false }
  })

  // 7. Build allowed cookie set (RFC 6265 domain-match).
  const isProviderCookie = (cookieDomain: string): boolean => {
    const d = cookieDomain.replace(/^\./, '')
    for (const [p, def] of Object.entries(SSO_PROVIDERS) as [SsoProvider, (typeof SSO_PROVIDERS)[SsoProvider]][]) {
      if (!allowedProviders.has(p) && def.cookies.test(d)) return true
    }
    return false
  }

  const domainMatches = (cookieDomain: string, host: string): boolean => {
    const d = cookieDomain.replace(/^\./, '')
    if (!cookieDomain.startsWith('.')) {
      // Host-only: exact match only.
      return d === host
    }
    // Domain cookie: host is d or a subdomain of d.
    return host === d || host.endsWith(`.${d}`)
  }

  const allowedCookies = state.cookies.filter(c => {
    if (isProviderCookie(c.domain)) return false
    return [...finalAllowed].some(h => domainMatches(c.domain, h))
  })

  const providerWarning = mixedProviders.length
    ? `Note: this login includes ${mixedProviders.map(p => SSO_PROVIDERS[p].name).join(', ')} as a saved site. Those provider cookies and storage were not exported. Consider keeping ${mixedProviders.map(p => `"${SSO_PROVIDERS[p].name}"`).join(', ')} in its own separate login and using "Sign in with ${mixedProviders.map(p => SSO_PROVIDERS[p].name).join('/')}".`
    : undefined

  return {
    refused: false,
    state: { cookies: allowedCookies, origins: filteredOrigins },
    providerWarning,
  }
}
