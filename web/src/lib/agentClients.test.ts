import { describe, expect, it } from 'vitest'
import llms from '../../public/llms.txt?raw'
import prompt from '../../public/agent-setup/prompt.md?raw'
import readme from '../../../mcp/README.md?raw'
import { chooseProfile, connectProfile, type Saved } from '../../../mcp/src/profiles'
import extension from '../../../extension/agentsView.js?raw'
import pkg from '../../../mcp/package.json?raw'
import { GUIDES } from '../pages/guides/guides'
import { AGENT_APPS, AGENT_CLIENTS, FULL_NPX, PLUGIN_CHECK, profileRule } from './agentClients'

const docs = { 'mcp/README.md': readme, 'web/public/agent-setup/prompt.md': prompt, 'web/public/llms.txt': llms }
const client = (id: string) => AGENT_CLIENTS.find(c => c.id === id)!
const text = (id: string) => [...client(id).steps.flatMap(s => [s.text, s.code ?? '']), client(id).note ?? ''].join('\n')

describe('agent setup', () => {
  it('has a tab for each app', () => {
    expect(AGENT_CLIENTS.map(c => c.label)).toEqual(['Claude Code', 'Claude Desktop', 'ChatGPT & Codex', 'Cursor', 'Pi', 'Pi Roam', 'Server / VPS', 'Any MCP agent'])
  })

  it('says how to set up Claude Desktop, ChatGPT and Pi Roam', () => {
    expect(text('claude-desktop')).toContain('claude_desktop_config.json')
    expect(text('claude-desktop')).toContain('%APPDATA%\\Claude\\')
    expect(text('codex')).toContain('Plugins → MCPs → Add')
    expect(text('codex')).toContain('web or on your phone can’t use OTPilot')
    expect(text('pi-roam')).toContain('Program on This device')
  })

  it('warns that Pi Roam sessions are shared unless made Private', () => {
    for (const doc of [client('pi-roam').note!, ...Object.values(docs), extension]) {
      expect(doc).toMatch(/shared by default/i)
      expect(doc).toContain('Share → Private')
      expect(doc).toMatch(/Admins from above can still get in/)
      expect(doc).not.toContain('session you don’t share')
    }
  })

  it.each(Object.entries(docs))('%s names the same apps', (_, doc) => {
    for (const app of ['Claude Desktop', 'ChatGPT', 'Pi Roam']) expect(doc).toContain(app)
    expect(doc).toMatch(/web or on (your|the) phone/)
  })

  it('names the supported apps with one list', () => {
    for (const doc of [...Object.values(docs).slice(0, 2), docs['web/public/llms.txt'], extension, pkg]) expect(doc).toContain(AGENT_APPS)
  })

  // Every server definition in a text (JSON, TOML or a command line), as its published args.
  const serverArgs = (doc: string) => [
    ...[...doc.matchAll(/"?args"?\s*[:=]\s*(\[[^\]]*\])/g)].map(m => (JSON.parse(m[1]) as string[]).join(' ')),
    ...[...doc.matchAll(/(?:npx|-- npx) (-y @otpilot\/mcp@latest(?: --profile [a-z0-9-]+)?)(?![\w-]| connect| status| disconnect| --)/g)].map(m => m[1]),
  ]
  const section = (doc: string, from: string, to: RegExp) => {
    const start = doc.indexOf(from)
    expect(start, from).toBeGreaterThan(-1)
    const rest = doc.slice(start + from.length)
    const end = rest.search(to)
    return end < 0 ? rest : rest.slice(0, end)
  }
  const inPrompt = (heading: string) => section(docs['web/public/agent-setup/prompt.md'], `### ${heading}\n`, /\n##/)
  const inReadme = (start: string) => section(docs['mcp/README.md'], start, /\n\*\*|\n### /)
  const row = (app: string) => section(docs['mcp/README.md'], `\n| ${app} |`, /\n/)
  const plain = '-y @otpilot/mcp@latest'
  const withProfile = (id: string) => `${plain} --profile ${id}`
  const published = (doc: string) => [...new Set(serverArgs(doc))]

  // Several agents on a computer: the server is started with a profile.
  it.each([
    ['claude-desktop', 'Claude Desktop', '**Claude Desktop:**'],
    ['codex', 'ChatGPT desktop app and Codex', '**ChatGPT desktop app'],
    ['pi-roam', 'Pi Roam', '**Pi Roam:**'],
    ['cursor', 'Cursor', null],
    ['pi', 'Pi', null],
  ])('%s, several agents: the web, the prompt and the README publish the same server', (id, heading, readmeStart) => {
    expect(published(text(id))).toEqual([withProfile(id)])
    expect(published(inPrompt(heading))).toEqual([withProfile(id)])
    if (readmeStart) expect(published(inReadme(readmeStart))).toEqual([withProfile(id)])
  })

  // The first agent on a computer: the README's table and the extension publish no profile.
  it('the first agent: the README table and the extension publish the plain server', () => {
    for (const app of ['Codex', 'Cursor', '[Pi](https://pi.dev)']) expect(published(row(app))).toEqual([plain])
    expect(published(extension.slice(extension.indexOf('const AGENT_SETUP'), extension.indexOf('const AGENT_DURATIONS')))).toEqual([plain])
  })

  // With the MCP's own rules for where connect saves and what a server opens.
  const fixed = ['claude-desktop', 'codex', 'cursor', 'pi', 'pi-roam', 'server']
  const profileOf = (id: string) => published(text(id))[0].split(' --profile ')[1]
  const nameOf = (id: string) => /connect --name (?:"([^"]+)"|(\S+))/.exec(text(id))!.slice(1).find(Boolean)!

  it.each(fixed)('%s: the published server, with its note, opens the agent just connected', id => {
    const name = nameOf(id)
    const profile = profileOf(id)
    const others: Saved[][] = [
      [], // the first agent on this computer
      [{ profile: 'default', name: 'Someone' }], // a second one
      [{ profile: 'default', name: 'Someone' }, { profile, name: 'Someone else' }], // its profile is taken
    ]
    const got = others.map(saved => {
      const connected = connectProfile(name, saved) // what connect prints
      const now = [...saved, { profile: connected, name }]
      const asPublished = chooseProfile(profile, now)
      if (asPublished === connected) return connected
      // "If connect says another profile than p, use that one here."
      expect(profileRule(profile)).toContain(`(profile ${connected}, for example)`)
      expect(chooseProfile(connected, now)).toBe(connected)
      return 'by the note'
    })
    expect(got).toEqual(['default', profile, 'by the note'])
  })

  it('says next to every server command with a profile to use the one connect printed', () => {
    for (const c of AGENT_CLIENTS) for (const step of c.steps) {
      const id = /--profile[", ]+([a-z-]+)/.exec(step.code ?? '')?.[1]
      if (id) expect(step.text, `${c.id}: ${step.code}`).toContain(profileRule(id))
    }
    for (const [start, id] of [['**Claude Desktop:**', 'claude-desktop'], ['**ChatGPT desktop app', 'codex'], ['**Pi Roam:**', 'pi-roam'], ['### On a server or VPS', 'vps']]) {
      expect(inReadme(start)).toContain(profileRule(id))
    }
  })

  it('has ChatGPT and Codex use the config file first, and the app’s separate fields as the alternative', () => {
    const steps = client('codex').steps
    const [connect, file, restart, fields] = steps
    expect(connect.code).toContain('connect --name Codex')
    expect(file.text).toContain('~/.codex/config.toml')
    expect(file.code).toContain('args = ["-y", "@otpilot/mcp@latest", "--profile", "codex"]')
    expect(restart.text).toMatch(/Quit the ChatGPT app completely.*new chat/)
    expect(fields.text).toContain('Plugins → MCPs → Add')
    expect(fields.text).toContain('+ Add argument')
    // One field each: pasted together they become one argument and the server doesn't start.
    expect(fields.code).toBe('Command to launch: npx\nArguments, one per field:\n-y\n@otpilot/mcp@latest\n--profile\ncodex')
    // The whole command is never offered to paste into the app.
    for (const step of steps) expect(step.code).not.toBe('npx -y @otpilot/mcp@latest --profile codex')
    for (const doc of [inReadme('**ChatGPT desktop app'), inPrompt('ChatGPT desktop app and Codex')]) {
      expect(doc).toContain('Plugins → MCPs → Add')
      expect(doc).toContain('Command to launch')
      expect(doc).toContain('+ Add argument')
      expect(doc).toContain('`-y`, `@otpilot/mcp@latest`, `--profile`, `codex`')
      expect(doc).not.toContain('command `npx -y')
      expect(doc).not.toContain('haven’t tested')
    }
  })

  it('says the same thing in ChatGPT and Claude Desktop when the app can’t find npx', () => {
    const plain = (doc: string) => doc.replace(/`/g, '')
    for (const doc of [text('claude-desktop'), text('codex'), inReadme('**Claude Desktop:**'), inReadme('**ChatGPT desktop app'), inPrompt('Claude Desktop'), inPrompt('ChatGPT desktop app and Codex')]) {
      expect(plain(doc)).toContain(FULL_NPX)
      expect(doc).toContain('PATH')
    }
    expect(text('codex')).toContain('[mcp_servers.otpilot.env]')
  })

  it('says above the README table that its lines are the first agent’s', () => {
    const readme = docs['mcp/README.md']
    const note = 'These lines are for the first agent on this computer. For another one, use the lines `connect` prints, with its `--profile`.'
    expect(readme.indexOf(note)).toBeGreaterThan(-1)
    expect(readme.indexOf(note)).toBeLessThan(readme.indexOf('\n| Agent | |'))
  })

  it('has the Claude guide use the profile connect printed, and check the plugin’s', () => {
    const guide = JSON.stringify(GUIDES.find(g => g.path === '/guides/claude-sign-in-2fa'))
    for (const id of ['claude-code', 'claude-desktop']) expect(guide).toContain(profileRule(id))
    const plain = (doc: string) => doc.replace(/[`\\]/g, '')
    for (const doc of [guide, docs['mcp/README.md'], JSON.stringify(text('claude'))]) {
      expect(plain(doc)).toContain(plain(JSON.stringify(PLUGIN_CHECK).slice(1, -1)))
    }
  })

  it('has the setup prompt check the profile is free before using it', () => {
    const doc = docs['web/public/agent-setup/prompt.md']
    const check = doc.indexOf('status --profile <profile>')
    expect(check).toBeGreaterThan(-1)
    expect(check).toBeLessThan(doc.indexOf('### Claude Code'))
    expect(doc).toContain('an agent with another name')
    expect(doc).toContain('ask whether to replace it')
    expect(doc).toContain('check it the same way, until one is free')
    // What `status` really prints (cli.ts): its accounts, none yet, or revoked.
    expect(doc).toMatch(/lists its accounts or says none are allowed yet, skip step 3/)
    expect(doc).toMatch(/not connected anymore, connect again/)
    expect(doc).not.toContain('carry on')
    expect(doc).toContain('revoke the old one in OTPilot → Agents first')
  })

  it('the README gives ChatGPT and Codex their TOML with the profile', () => {
    expect(inReadme('**ChatGPT desktop app')).toContain('[mcp_servers.otpilot]')
  })

  it('says to add only the entry to a file that already has servers', () => {
    for (const doc of [text('claude-desktop'), text('cursor'), docs['mcp/README.md'], docs['web/public/agent-setup/prompt.md'], extension]) {
      expect(doc).toMatch(/only the "otpilot" entry inside/)
    }
  })
})
