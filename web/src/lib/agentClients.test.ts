import { describe, expect, it } from 'vitest'
import llms from '../../public/llms.txt?raw'
import prompt from '../../public/agent-setup/prompt.md?raw'
import readme from '../../../mcp/README.md?raw'
import { AGENT_CLIENTS } from './agentClients'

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
    expect(client('pi-roam').note).toContain('not in Global')
    expect(client('pi-roam').note).toContain('~/.config/pi/mcp.json')
  })

  it.each(Object.entries(docs))('%s names the same apps', (_, doc) => {
    for (const app of ['Claude Desktop', 'ChatGPT', 'Pi Roam']) expect(doc).toContain(app)
    expect(doc).toMatch(/web or on (your|the) phone/)
  })

  it('the setup prompt and the README use the same server commands', () => {
    for (const profile of ['claude-desktop', 'codex', 'pi-roam']) {
      expect(docs['web/public/agent-setup/prompt.md']).toContain(profile)
      expect(docs['mcp/README.md']).toContain(profile)
    }
  })
})
