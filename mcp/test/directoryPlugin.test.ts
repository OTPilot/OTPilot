// directory-plugin/: the skills-only plugin for Claude's and OpenAI's
// directories. Its commands are pinned to this MCP version and its skill
// shares its body with plugin/'s.
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
// @ts-expect-error a plain script, no types
import { pluginFiles, validate, zip } from '../scripts/directoryZip.mjs'

const root = resolve(__dirname, '..')
const dir = join(root, 'directory-plugin')
const read = (p: string) => readFileSync(join(root, p), 'utf8')
const json = (p: string) => JSON.parse(read(p))
const version: string = json('package.json').version
const claude = json('directory-plugin/.claude-plugin/plugin.json')
const openai = json('directory-plugin/plugin.json')
const entries = readdirSync(dir, { recursive: true }).map(String)

describe('the directory plugin', () => {
  it('has only a skill: no server, hook, executable or link', () => {
    for (const e of entries) {
      const st = lstatSync(join(dir, e))
      expect(st.isSymbolicLink(), e).toBe(false)
      if (st.isFile()) expect(st.mode & 0o111, e).toBe(0)
      expect(e).not.toMatch(/mcp\.json|hooks|(^|[/\\])(bin|scripts|commands|agents)([/\\]|$)/)
    }
    for (const m of [claude, openai]) expect(m.mcpServers ?? m.hooks).toBeUndefined()
  })

  it('both manifests describe the same release', () => {
    for (const k of ['name', 'version', 'description', 'keywords', 'license', 'homepage', 'repository']) expect(openai[k], k).toEqual(claude[k])
    expect(claude.name).toBe('otpilot')
    expect(claude.version).toBe(version)
  })

  it('every command runs this exact version', () => {
    // Every fenced block and inline code with the package, but for its name alone.
    const code = (text: string) => text.match(/```[\s\S]*?```|`[^`\n]+`/g) ?? []
    const unpinned = new RegExp(`@otpilot/mcp(?!@${version.replaceAll('.', '\\.')}(?![\\w.-]))`)
    for (const f of ['directory-plugin/README.md', 'directory-plugin/skills/otpilot/SKILL.md']) {
      const commands = code(read(f)).filter(c => c.includes('@otpilot/mcp') && c.replaceAll('`', '').trim() !== '@otpilot/mcp')
      expect(commands.length, f).toBeGreaterThan(0)
      expect(commands.filter(c => unpinned.test(c)), f).toEqual([])
      expect(read(f), f).not.toContain('@latest')
    }
  })

  it("the skill matches plugin/'s from “Find what you can use” on, but for the plan limit", () => {
    const body = (p: string) => {
      const text = read(p)
      const start = text.indexOf('## Find what you can use')
      expect(start, p).toBeGreaterThan(0)
      return text.slice(start).split('\n')
        .filter(l => !/^(On the Free plan|Some accounts' plans limit)/.test(l)).join('\n')
    }
    expect(body('directory-plugin/skills/otpilot/SKILL.md')).toBe(body('plugin/skills/otpilot/SKILL.md'))
  })

  it('has the license, and a README long enough for the directory', () => {
    expect(read('directory-plugin/LICENSE')).toBe(read('plugin/LICENSE'))
    expect(read('directory-plugin/README.md').replace(/```[\s\S]*?```/g, '').split(/\s+/).length).toBeGreaterThan(40)
  })

  it('packs a valid ZIP, the same bytes each time', () => {
    const files = pluginFiles()
    expect(validate(files)).toEqual([])
    expect(files.map((f: { name: string }) => f.name)).toEqual(['LICENSE', 'README.md', 'assets/icon.png', 'plugin.json', 'skills/otpilot/SKILL.md'])
    expect(zip(files).equals(zip(pluginFiles()))).toBe(true)
  })

  it('refuses a package with a server in it', () => {
    expect(validate([...pluginFiles(), { name: 'mcp.json', data: Buffer.from('{}') }])).not.toEqual([])
  })
})
