/**
 * sessionPolicy: filter a Playwright storageState to only the cookies and
 * origins that belong to the hosts the login covers and that were actually
 * visited during the sign-in.
 *
 * Rules:
 *
 * 1. `origins`: only entries whose exact URL.origin (scheme+host+port) was
 *    recorded in visitedOrigins (main-frame navigations admitted by covers()).
 *    Provider origins excluded by def.cookies unless this is a direct provider login.
 * 2. Cookies: only the ones that domain-match (RFC 6265) one of the visited
 *    hostnames. Provider cookies excluded by def.cookies.
 * 3. Never export cookies or origins of SSO_PROVIDERS[*] unless the starting
 *    host belongs to that provider (a direct Google login).
 * 4. If no covered host was actually visited: return { refused: true, ... }.
 * 5. Provider mixed into the login: strip those cookies/origins and warn.
 * 6. The final destination host (finalHost) must be one the login covers.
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
 * @param state           Full Playwright storageState.
 * @param coveredHosts    Hosts the login covers (from Vault.loginCoversHost patterns).
 * @param visitedHosts    Hostnames of main-frame navigations covers() approved.
 * @param visitedOrigins  Exact URL.origin strings of those same navigations.
 * @param startHost       Hostname the sign-in started from.
 * @param finalHost       The page's hostname when export is called.
 * @param covers          Hostname-based covers() predicate (loginCoversHost semantics).
 */
export function sessionPolicy(
  state: StorageState,
  coveredHosts: string[],
  visitedHosts: Set<string>,
  visitedOrigins: Set<string>,
  startHost: string,
  finalHost: string,
  covers: (host: string) => boolean,
): PolicyResult {
  // 1. Covered hosts that were actually visited.
  const allowedHosts = [...visitedHosts].filter(h => covers(h))

  if (allowedHosts.length === 0) {
    const finalHosts = [...visitedHosts].filter(h => !covers(h))
    const finishedAt = finalHosts.length ? ` (finished at: ${finalHosts.slice(0, 3).join(', ')})` : ''
    const toAdd = finalHosts.filter(h => !covers(h)).slice(0, 3)
    const needsAdding = toAdd.length
      ? `\nTo export a session here, add ${toAdd.map(h => `"${h}"`).join(', ')} to this login's saved sites in OTPilot.`
      : ''
    return {
      refused: true,
      why: 'export_refused',
      unvisitedCovered: coveredHosts.filter(h => !allowedHosts.includes(h)),
      note: `The sign-in ended on "${finalHost}", which this login does not cover${finishedAt}.${needsAdding}`,
    }
  }

  // 2. Validate the final destination host.
  if (!covers(finalHost)) {
    return {
      refused: true,
      why: 'export_refused',
      unvisitedCovered: coveredHosts.filter(h => !allowedHosts.includes(h)),
      note: `The sign-in ended on "${finalHost}", which this login does not cover. Add it to this login's saved sites in OTPilot if it belongs to the same app.`,
    }
  }

  // 3. Provider filtering.
  const allowedProviders = new Set<SsoProvider>()
  for (const [p, def] of Object.entries(SSO_PROVIDERS) as [SsoProvider, (typeof SSO_PROVIDERS)[SsoProvider]][]) {
    if ((def.hosts as readonly string[]).includes(startHost)) allowedProviders.add(p)
  }

  // 4. Mixed providers: provider host added as a saved site, not via sso scope.
  const mixedProviders: SsoProvider[] = []
  for (const [p, def] of Object.entries(SSO_PROVIDERS) as [SsoProvider, (typeof SSO_PROVIDERS)[SsoProvider]][]) {
    if (!allowedProviders.has(p)) {
      if (allowedHosts.some(h => (def.hosts as readonly string[]).includes(h))) {
        mixedProviders.push(p)
      }
    }
  }

  // 5. Build the set of non-provider allowed hosts.
  const finalAllowedHosts = new Set(allowedHosts.filter(h => {
    for (const [p, def] of Object.entries(SSO_PROVIDERS) as [SsoProvider, (typeof SSO_PROVIDERS)[SsoProvider]][]) {
      if (!allowedProviders.has(p) && (def.hosts as readonly string[]).includes(h)) return false
    }
    return true
  }))
  for (const p of allowedProviders) {
    for (const h of SSO_PROVIDERS[p].hosts) {
      if (allowedHosts.includes(h)) finalAllowedHosts.add(h)
    }
  }

  // 6. Build the set of allowed origins (exact URL.origin match).
  //    An origin is allowed only if it was recorded in visitedOrigins AND
  //    its hostname is in finalAllowedHosts AND it's not a blocked provider.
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
    if (!visitedOrigins.has(o.origin)) return false
    if (isProviderOrigin(o.origin)) return false
    try {
      const h = new URL(o.origin).hostname
      return finalAllowedHosts.has(h)
    } catch { return false }
  })

  // 7. Build allowed cookie set (RFC 6265 domain-match, by hostname).
  const isProviderCookie = (cookieDomain: string): boolean => {
    const d = cookieDomain.replace(/^\./, '')
    for (const [p, def] of Object.entries(SSO_PROVIDERS) as [SsoProvider, (typeof SSO_PROVIDERS)[SsoProvider]][]) {
      if (!allowedProviders.has(p) && def.cookies.test(d)) return true
    }
    return false
  }

  const domainMatches = (cookieDomain: string, host: string): boolean => {
    const d = cookieDomain.replace(/^\./, '')
    if (!cookieDomain.startsWith('.')) return d === host
    return host === d || host.endsWith(`.${d}`)
  }

  const allowedCookies = state.cookies.filter(c => {
    if (isProviderCookie(c.domain)) return false
    return [...finalAllowedHosts].some(h => domainMatches(c.domain, h))
  })

  const providerWarning = mixedProviders.length
    ? `Note: this login includes ${mixedProviders.map(p => SSO_PROVIDERS[p].name).join(', ')} as a saved site. Those provider cookies and storage were not exported. Consider keeping ${mixedProviders.map(p => `"${SSO_PROVIDERS[p].name}"`).join(', ')} in its own separate login and using "Sign in with ${mixedProviders.map(p => SSO_PROVIDERS[p].name).join('/')}": in OTPilot, open this login in Vault and choose Separate….`
    : undefined

  return {
    refused: false,
    state: { cookies: allowedCookies, origins: filteredOrigins },
    providerWarning,
  }
}
