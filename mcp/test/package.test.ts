// The published package carries the MCP SDK and zod (bundleDependencies) at
// the versions of package-lock.json: an npm range can't stop a user's tree from
// keeping a vulnerable transitive, and npm 12 ignores npm-shrinkwrap.json.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const root = new URL('..', import.meta.url)
const json = (path: string) => JSON.parse(readFileSync(new URL(path, root), 'utf8'))
type Locked = { version: string; inBundle?: boolean; hasInstallScript?: boolean; os?: string[]; cpu?: string[] }
const locked = Object.entries(json('package-lock.json').packages as Record<string, Locked>)
const bundled = locked.filter(([, p]) => p.inBundle)
const nameOf = (path: string) => path.split('node_modules/').pop()!

function packedFiles(): Set<string> {
  const win = process.platform === 'win32'
  const out = JSON.parse(execFileSync(win ? 'npm.cmd' : 'npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: root, shell: win, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }))
  // An array up to npm 11; keyed by package name later.
  const pack = Array.isArray(out) ? out[0] : Object.values(out)[0]
  return new Set((pack as { files: { path: string }[] }).files.map(f => f.path))
}

// First patched releases (Dependabot, npm audit).
const FLOORS: Record<string, string> = { '@hono/node-server': '2.1.6', 'body-parser': '2.4.0', 'cross-spawn': '7.1.1', 'fast-uri': '3.1.9', hono: '4.13.26', zod: '4.6.6' }
const older = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true }) < 0

describe('the published package', () => {
  it('bundles the whole SDK tree as locked, and nothing built for one platform', () => {
    expect(json('package.json').bundleDependencies).toEqual(['@modelcontextprotocol/sdk', 'zod'])
    expect(bundled.length).toBeGreaterThan(50)
    const files = packedFiles()
    for (const [path, p] of bundled) {
      expect(files, `${path} is missing from the package (run npm ci)`).toContain(`${path}/package.json`)
      expect(json(`${path}/package.json`).version, `${path} differs from package-lock.json (run npm ci)`).toBe(p.version)
      expect([p.os, p.cpu, p.hasInstallScript], `${path} can't be bundled for every platform`).toEqual([undefined, undefined, undefined])
    }
    expect([...files].filter(f => /\.node$|^node_modules\/(@napi-rs|playwright)/.test(f))).toEqual([])
  }, 120_000)

  it('bundles no release older than the patched ones', () => {
    for (const [name, floor] of Object.entries(FLOORS)) {
      const copies = bundled.filter(([path]) => nameOf(path) === name)
      expect(copies.length, name).toBeGreaterThan(0)
      for (const [path, p] of copies) expect(older(p.version, floor), `${path}@${p.version}`).toBe(false)
    }
  })
})
