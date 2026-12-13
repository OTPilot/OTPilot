#!/usr/bin/env node
/**
 * Generate OG images for otpilot.app
 * Usage: node web/scripts/gen-og.mjs
 *
 * Outputs:
 *   web/public/og-2025.png         — general (landing / default)
 *   web/public/og-agents-2025.png  — AI agents pages
 *
 * Run from the repo root or the web/ directory.
 * Requires playwright in node_modules (npm install playwright in web/).
 */

import { createRequire } from 'module'
import { existsSync, readFileSync, writeFileSync, readdirSync } from 'fs'
import { resolve, dirname } from 'path'
import { fileURLToPath } from 'url'

const __dir = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(__dir, '..')

// --- Resolve playwright (walk up from script directory) ---
const _require = createRequire(import.meta.url)
function resolvePlaywright() {
  let dir = __dir
  for (let i = 0; i < 8; i++) {
    const candidate = resolve(dir, 'node_modules', 'playwright', 'index.js')
    if (existsSync(candidate)) return _require(candidate)
    const parent = resolve(dir, '..')
    if (parent === dir) break
    dir = parent
  }
  throw new Error(
    'playwright not found — run: npm install playwright  (inside web/ or the repo root)'
  )
}
const { chromium } = resolvePlaywright()

// --- Find an installed Chromium executable in the Playwright cache ---
function findChromiumExec() {
  const home = process.env.HOME || `/Users/${process.env.USER}`
  const cacheDir = resolve(home, 'Library/Caches/ms-playwright')
  if (!existsSync(cacheDir)) return undefined
  const dirs = readdirSync(cacheDir)
    .filter(d => d.startsWith('chromium-') || d.startsWith('chromium_headless_shell-'))
    .sort()
    .reverse()
  for (const d of dirs) {
    const candidates = [
      resolve(cacheDir, d, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
      resolve(cacheDir, d, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
      resolve(cacheDir, d, 'chrome-headless-shell-mac-arm64', 'chrome-headless-shell'),
      resolve(cacheDir, d, 'chrome-headless-shell-mac', 'chrome-headless-shell'),
    ]
    for (const c of candidates) {
      if (existsSync(c)) return c
    }
  }
  return undefined
}

// --- Config ---
const outDirArg = process.argv.indexOf('--out-dir')
const outDir = outDirArg !== -1 ? resolve(process.argv[outDirArg + 1]) : resolve(webDir, 'public')

const templates = [
  {
    input: resolve(__dir, 'og-template-general.html'),
    output: resolve(outDir, 'og-2025.png'),
  },
  {
    input: resolve(__dir, 'og-template-agents.html'),
    output: resolve(outDir, 'og-agents-2025.png'),
  },
]

// Encode logo as base64 data URL so the HTML is fully self-contained
const logoPath = resolve(webDir, 'public', 'logo.png')
const logoDataUrl = `data:image/png;base64,${readFileSync(logoPath).toString('base64')}`

async function main() {
  const executablePath = findChromiumExec()
  if (executablePath) console.log(`Using Chromium: ${executablePath}`)

  const browser = await chromium.launch({ executablePath })
  const context = await browser.newContext({
    viewport: { width: 1200, height: 630 },
    deviceScaleFactor: 1,
  })

  for (const { input, output } of templates) {
    const html = readFileSync(input, 'utf8').replaceAll('LOGO_DATA_URL', logoDataUrl)
    const page = await context.newPage()
    await page.setContent(html, { waitUntil: 'networkidle' })
    const screenshot = await page.screenshot({
      type: 'png',
      clip: { x: 0, y: 0, width: 1200, height: 630 },
    })
    writeFileSync(output, screenshot)
    console.log(`✓ ${output}`)
    await page.close()
  }

  await browser.close()
  console.log('Done.')
}

main().catch(err => { console.error(err); process.exit(1) })
