#!/usr/bin/env node
/**
 * Generate OG images for otpilot.app
 * Usage: node web/scripts/gen-og.mjs
 *
 * Outputs:
 *   web/public/og-v2.png         — general (landing / default)
 *   web/public/og-agents-v2.png  — AI agents pages
 *
 * Run from the repo root or the web/ directory.
 *
 * Requires playwright (not in web/package.json — not needed for the build).
 * Install once where convenient, e.g.:
 *   npm install -g playwright   OR   npm install playwright   (in a temp dir)
 * Then set PLAYWRIGHT_PATH to the absolute path of playwright's index.js, or
 * let the script find it by walking up node_modules from this file's location.
 *
 * Also requires a Chromium binary. The script looks for one in the
 * Playwright cache (~/.cache/ms-playwright, ~/Library/Caches/ms-playwright).
 * If none is found, run: npx playwright install chromium
 */

import { createRequire } from 'module'
import { existsSync, readFileSync, writeFileSync, readdirSync } from 'fs'
import { resolve, dirname } from 'path'
import { fileURLToPath } from 'url'

const __dir = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(__dir, '..')

// --- Resolve playwright (not in web/package.json) ---
// Looks for playwright in PLAYWRIGHT_PATH env var, then walks up node_modules.
const _require = createRequire(import.meta.url)
function resolvePlaywright() {
  if (process.env.PLAYWRIGHT_PATH) {
    const p = process.env.PLAYWRIGHT_PATH
    if (existsSync(p)) return _require(p)
    throw new Error(`PLAYWRIGHT_PATH set but not found: ${p}`)
  }
  let dir = __dir
  for (let i = 0; i < 10; i++) {
    const candidate = resolve(dir, 'node_modules', 'playwright', 'index.js')
    if (existsSync(candidate)) return _require(candidate)
    const parent = resolve(dir, '..')
    if (parent === dir) break
    dir = parent
  }
  throw new Error(
    'playwright not found.\n' +
    'Install it outside of web/ (not needed for the build), for example:\n' +
    '  npm install -g playwright\n' +
    'or set PLAYWRIGHT_PATH to the absolute path of playwright/index.js.'
  )
}
const { chromium } = resolvePlaywright()

// --- Find an installed Chromium executable in the Playwright cache ---
function findChromiumExec() {
  const home = process.env.HOME || `/Users/${process.env.USER}`
  const cacheDirs = [
    resolve(home, 'Library/Caches/ms-playwright'),  // macOS
    resolve(home, '.cache/ms-playwright'),           // Linux
  ]
  for (const cacheDir of cacheDirs) {
    if (!existsSync(cacheDir)) continue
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
        resolve(cacheDir, d, 'chrome-headless-shell-linux-x64', 'chrome-headless-shell'),
        resolve(cacheDir, d, 'chrome-linux', 'chrome'),
      ]
      for (const c of candidates) {
        if (existsSync(c)) return c
      }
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
    output: resolve(outDir, 'og-v2.png'),
  },
  {
    input: resolve(__dir, 'og-template-agents.html'),
    output: resolve(outDir, 'og-agents-v2.png'),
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
    const bytes = screenshot.length
    console.log(`✓ ${output} (${bytes.toLocaleString()} bytes)`)
    if (bytes >= 300_000) {
      console.warn(`⚠ WARNING: ${output} exceeds 300,000 bytes (${bytes.toLocaleString()})`)
    }
    await page.close()
  }

  await browser.close()
  console.log('Done.')
}

main().catch(err => { console.error(err); process.exit(1) })
