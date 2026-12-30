// The "skills only" ZIP of directory-plugin/ for OpenAI's plugin portal:
// `npm run plugin:zip` → releases/otpilot-plugin-<version>.zip (gitignored).
// Stored entries, fixed dates and order: the same files give the same bytes.
import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, posix, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const PLUGIN_DIR = join(root, 'directory-plugin')

/** What goes in: the portable layout. `.claude-plugin/` is Claude's and stays out. */
const INCLUDE = ['LICENSE', 'README.md', 'assets', 'plugin.json', 'skills']

export function pluginFiles(dir = PLUGIN_DIR) {
  const files = []
  const walk = rel => {
    const full = join(dir, rel)
    const st = lstatSync(full)
    if (st.isSymbolicLink()) throw new Error(`symbolic link: ${rel}`)
    if (st.isDirectory()) for (const n of readdirSync(full).sort()) walk(posix.join(rel, n))
    else if (!rel.endsWith('.DS_Store')) files.push({ name: rel, data: readFileSync(full) })
  }
  INCLUDE.forEach(walk)
  return files.sort((a, b) => (a.name < b.name ? -1 : 1))
}

/** Problems that would make the portal refuse the package or its listing (submission docs' limits). */
export function validate(files) {
  const errors = []
  const need = (ok, msg) => { if (!ok) errors.push(msg) }
  const byName = new Map(files.map(f => [f.name, f.data]))
  for (const n of ['plugin.json', 'README.md', 'LICENSE', 'skills/otpilot/SKILL.md']) need(byName.has(n), `missing ${n}`)
  for (const { name } of files) {
    need(!/(^|\/)(\.mcp\.json|mcp\.json|\.app\.json|hooks|bin|scripts)(\/|$)/.test(name), `not allowed in a skills-only package: ${name}`)
    need(/^(plugin\.json|LICENSE|README\.md|skills\/[^/]+\/SKILL\.md|assets\/[^/]+\.png)$/.test(name), `unexpected file: ${name}`)
  }
  if (!byName.has('plugin.json')) return errors
  const m = JSON.parse(byName.get('plugin.json').toString('utf8'))
  const openai = m.extensions?.['com.openai'] ?? {}
  const ui = openai.interface ?? {}
  need(/^[a-z0-9]+(-[a-z0-9]+)*$/.test(m.name ?? '') && m.name.length <= 64, 'name')
  need(/^\d+\.\d+\.\d+$/.test(m.version ?? ''), 'version')
  need(typeof m.description === 'string' && m.description.length <= 4000, 'description')
  need(Array.isArray(m.keywords) && m.keywords.length <= 25, 'at most 25 keywords')
  need(openai.requires_local_executor === true, 'requires_local_executor')
  for (const [k, max] of [['displayName', 30], ['shortDescription', 30], ['longDescription', 4000], ['developerName', 80], ['category', 80]]) {
    need(typeof ui[k] === 'string' && ui[k].length > 0 && ui[k].length <= max, `interface.${k} (1-${max} characters)`)
  }
  for (const k of ['websiteURL', 'supportURL', 'privacyPolicyURL', 'termsOfServiceURL']) need(/^https:\/\//.test(ui[k] ?? ''), `interface.${k}`)
  const prompts = ui.defaultPrompt ?? []
  need(prompts.length === 3 && prompts.every(p => p.length <= 128) && new Set(prompts).size === 3, 'interface.defaultPrompt: 3 unique, at most 128 characters')
  for (const k of ['logo', 'composerIcon']) {
    const png = byName.get(String(ui[k] ?? '').replace(/^\.\//, ''))
    const w = png?.subarray(1, 4).toString() === 'PNG' ? png.readUInt32BE(16) : 0
    need(w >= 48 && w <= 4096 && png.readUInt32BE(20) === w && png.length <= 5 * 1024 * 1024, `interface.${k}: a square PNG, 48-4096 px`)
  }
  need(byName.has(String(openai.onboardingSkill ?? '').replace(/^\.\//, '')), 'onboardingSkill')
  return errors
}

const CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})
const crc32 = buf => {
  let c = 0xffffffff
  for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

export function zip(files) {
  const le = (...pairs) => Buffer.concat(pairs.map(([size, v]) => { const b = Buffer.alloc(size); b.writeUIntLE(v, 0, size); return b }))
  const local = []
  const central = []
  let offset = 0
  for (const { name, data } of files) {
    const n = Buffer.from(name)
    // version 2.0, UTF-8 names, stored, 1980-01-01 00:00
    const common = le([2, 20], [2, 0x800], [2, 0], [2, 0], [2, 0x21], [4, crc32(data)], [4, data.length], [4, data.length], [2, n.length], [2, 0])
    local.push(le([4, 0x04034b50]), common, n, data)
    // made by Unix, a regular 0644 file
    central.push(le([4, 0x02014b50], [2, 0x0314]), common, le([2, 0], [2, 0], [2, 0], [4, 0o100644 * 0x10000], [4, offset]), n)
    offset += 30 + n.length + data.length
  }
  const dir = Buffer.concat(central)
  return Buffer.concat([...local, dir, le([4, 0x06054b50], [2, 0], [2, 0], [2, files.length], [2, files.length], [4, dir.length], [4, offset], [2, 0])])
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const files = pluginFiles()
  const errors = validate(files)
  if (errors.length) { console.error(errors.join('\n')); process.exit(1) }
  const { version } = JSON.parse(files.find(f => f.name === 'plugin.json').data.toString('utf8'))
  const out = join(root, 'releases', `otpilot-plugin-${version}.zip`)
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, zip(files))
  console.log(`${out} (${files.length} files)`)
}
