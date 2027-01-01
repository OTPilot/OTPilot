import { describe, expect, it } from 'vitest'
import llms from '../../public/llms.txt?raw'
import prompt from '../../public/agent-setup/prompt.md?raw'
import readme from '../../../mcp/README.md?raw'
import extension from '../../../extension/agentsView.js?raw'
import pkg from '../../../mcp/package.json?raw'
import { AGENT_APPS, AGENT_CLIENTS } from './agentClients'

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
    expect(text('codex')).toContain('Settings → MCP servers → Add server')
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

  // Every server definition in a text (JSON, TOML or a command line), as its args.
  const serverArgs = (doc: string) => [
    ...[...doc.matchAll(/"?args"?\s*[:=]\s*(\[[^\]]*\])/g)].map(m => (JSON.parse(m[1]) as string[]).join(' ')),
    ...[...doc.matchAll(/(?<!connect )(?:npx|-- npx) (-y @otpilot\/mcp@latest --profile [a-z-]+)/g)].map(m => m[1]),
  ]
  const section = (doc: string, from: string, to: RegExp) => {
    const start = doc.indexOf(from)
    expect(start, from).toBeGreaterThan(-1)
    const rest = doc.slice(start + from.length)
    const end = rest.search(to)
    return end < 0 ? rest : rest.slice(0, end)
  }
  const inPrompt = (heading: string) => section(docs['web/public/agent-setup/prompt.md'], `### ${heading}\n`, /\n##/)
  const inReadme = (start: string) => section(docs['mcp/README.md'], start, /\n\*\*/)
  const row = (app: string) => section(docs['mcp/README.md'], `\n| ${app} |`, /\n/)

  it.each([
    ['claude-desktop', 'Claude Desktop', '**Claude Desktop:**'],
    ['codex', 'ChatGPT desktop app and Codex', '**ChatGPT desktop app'],
    ['pi-roam', 'Pi Roam', '**Pi Roam:**'],
    ['cursor', 'Cursor', null],
    ['pi', 'Pi', null],
  ])('%s: the web, the README and the prompt start the same server', (id, heading, readmeStart) => {
    const args = `-y @otpilot/mcp@latest --profile ${id}`
    const web = serverArgs(text(id))
    const prompt = serverArgs(inPrompt(heading))
    // The README's table is for the first agent on a computer: no profile.
    const readme = readmeStart ? serverArgs(inReadme(readmeStart))
      : id === 'pi' ? [/npx (.*)`/.exec(row('[Pi](https://pi.dev)'))![1] + ' --profile pi'] : serverArgs(row('Cursor')).map(a => `${a} --profile ${id}`)
    for (const found of [web, prompt, readme]) {
      expect(found.length).toBeGreaterThan(0)
      expect([...new Set(found)]).toEqual([args])
    }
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
