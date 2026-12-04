/// <reference types="vite-react-ssg" />
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { createHash } from 'node:crypto'
import { pageText, PUBLIC_PAGES } from './src/publicPages'

/**
 * Each page's lastmod is the day its text last changed, not the build's: a
 * search engine stops trusting lastmod when every deploy bumps every page.
 * sitemap-dates.json (committed) holds each page's text hash and date. A page
 * whose text changed gets today; `npm run sitemap-dates` writes the new ones,
 * and CI fails until they're committed.
 */
const DATES_FILE = resolve(process.cwd(), 'sitemap-dates.json')

function writeSitemap() {
  const today = new Date().toISOString().slice(0, 10)
  const known: Record<string, { hash: string; date: string }> = existsSync(DATES_FILE) ? JSON.parse(readFileSync(DATES_FILE, 'utf-8')) : {}
  const dates: typeof known = {}
  const stale: string[] = []
  for (const p of PUBLIC_PAGES) {
    const file = resolve(process.cwd(), 'dist', p.path === '/' ? 'index.html' : `${p.path.slice(1)}/index.html`)
    const hash = createHash('sha256').update(pageText(readFileSync(file, 'utf-8'))).digest('hex').slice(0, 16)
    if (known[p.path]?.hash === hash) dates[p.path] = known[p.path]
    else { dates[p.path] = { hash, date: today }; stale.push(p.path) }
  }
  if (process.env.UPDATE_SITEMAP_DATES) writeFileSync(DATES_FILE, JSON.stringify(dates, null, 2) + '\n')
  else if (stale.length && process.env.GITHUB_ACTIONS) {
    throw new Error(`These pages changed: ${stale.join(', ')}. Run \`npm run sitemap-dates\` in web/ and commit sitemap-dates.json.`)
  }
  const urls = PUBLIC_PAGES.map(p => `  <url>
    <loc>https://otpilot.app${p.path}</loc>
    <lastmod>${dates[p.path].date}</lastmod>
    <priority>${p.priority.toFixed(1)}</priority>
  </url>`).join('\n')
  writeFileSync(resolve(process.cwd(), 'dist/sitemap.xml'),
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`)
}

/** Neutral SPA fallback shell for every route besides "/" (dashboard, auth,
 * legal, support — none of that needs to be crawlable, see vercel.json's
 * catch-all rewrite). Reusing the root `index.html` is wrong: it's the fully
 * prerendered Landing page, baked with Landing's own markup *and*
 * `window.__staticRouterHydrationData` for the "/" route — hydrating that on
 * `/dashboard` mismatches the current URL against data for a different route,
 * so the client gets stuck showing the landing page instead of rendering the
 * actual route. This strips the baked root content and hydration data
 * (keeping the correct, content-hashed script/link tags from this build) so
 * the client does a fresh render from `window.location` instead. */
function writeAppShell() {
  const indexPath = resolve(process.cwd(), 'dist/index.html')
  let html = readFileSync(indexPath, 'utf-8')
  html = html.replace(/<title data-rh="true">[\s\S]*?(?=<meta charset)/, '<title>OTPilot</title>')
  html = html.replace(
    /<div id="root"[^>]*>[\s\S]*?<script>window\.__staticRouterHydrationData[\s\S]*?<\/script><\/div>/,
    '<div id="root"></div>',
  )
  writeFileSync(resolve(process.cwd(), 'dist/app-shell.html'), html)
}

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: { port: 5175 },
  ssgOptions: {
    // Clean URLs: "/" only, output stays dist/index.html regardless.
    dirStyle: 'nested',
    // Prerender the public pages (indexed by search engines); dashboard,
    // auth and support stay a client-only SPA, served through the
    // app-shell fallback below.
    includedRoutes: () => PUBLIC_PAGES.map(p => p.path),
    onFinished: () => {
      writeAppShell()
      writeSitemap()
    },
  },
})
