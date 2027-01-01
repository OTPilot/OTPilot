import { GUIDES } from './pages/guides/guides'

/** The public pages: prerendered for search engines and listed in the
 * sitemap (vite.config.ts), from this one list. public/robots.txt must let
 * crawlers reach every one of them (publicPages.test.ts). */
export const PUBLIC_PAGES: { path: string; priority: number }[] = [
  { path: '/', priority: 1.0 },
  { path: '/ai-agents', priority: 0.9 },
  { path: '/2fa-for-ai-agents', priority: 0.9 },
  ...GUIDES.map(g => ({ path: g.path, priority: g.kind === 'compare' ? 0.8 : 0.6 })),
  { path: '/security', priority: 0.7 },
  ...['/privacy', '/tos', '/gdpr', '/refunds'].map(path => ({ path, priority: 0.3 })),
]

/**
 * Whether robots.txt lets `path` be crawled, the way Google reads it: the
 * longest matching rule wins (Allow on a tie), and a rule is a prefix —
 * `Disallow: /auth` also blocks /authy-alternative. `*` and `$` supported.
 */
export function robotsAllows(robots: string, path: string): boolean {
  let best: { len: number; allow: boolean } | null = null
  let ours = false
  for (const raw of robots.split('\n')) {
    const line = raw.replace(/#.*/, '').trim()
    const m = line.match(/^([A-Za-z-]+)\s*:\s*(.*)$/)
    if (!m) continue
    const [key, value] = [m[1].toLowerCase(), m[2].trim()]
    if (key === 'user-agent') { ours = value === '*'; continue }
    if (!ours || (key !== 'allow' && key !== 'disallow') || !value) continue
    const re = new RegExp('^' + value.replace(/[.+?^{}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*'))
    if (!re.test(path)) continue
    const allow = key === 'allow'
    if (!best || value.length > best.len || (value.length === best.len && allow)) best = { len: value.length, allow }
  }
  return best ? best.allow : true
}

/** The text a visitor reads on a prerendered page (scripts and tags removed):
 * what the sitemap's lastmod follows, so a deploy that changes nothing a
 * page shows (hashed asset names, other pages) keeps its date. The footer's
 * current year doesn't count: every page would change on 1 January. */
export function pageText(html: string): string {
  const root = html.match(/<div id="root"[^>]*>([\s\S]*)<\/div>\s*<\/body>/)?.[1] ?? html
  return root
    .replace(/<script[\s\S]*?<\/script>/g, ' ')
    .replace(/<style[\s\S]*?<\/style>/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/© 20\d\d /g, '© ')
    .trim()
}
