// What the MCP sends the user to in the extension is named as its screens name it.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { providerNote } from '../src/browser.js'
import { allowPath, UI } from '../src/loginOptions.js'

const read = (p: string) => readFileSync(join(__dirname, '..', '..', p), 'utf8')
const view = read('extension/agentsView.js')

describe('the extension\'s names', () => {
  it('are the ones on its screens', () => {
    expect(view).toContain(`>${UI.sso}</div>`)
    // The button itself (its "+" is an icon), not a comment that names it.
    expect(view).toContain(`data-act="add"\${a.pinned ? '' : ' disabled'}>\${AG_I.plus}${UI.add.slice(2)}</button>`)
    expect(view).toContain(`choose ${UI.separate}`)
    expect(view).toContain(`'${UI.everything}'`)
    expect(view).toContain(`'${UI.fields}'`)
    expect(read('extension/vaultShares.js')).toContain(`key: 'totp', label: '${UI.code}'`)
  })

  it('the Vault opens a login in its editor: no text asks for an Edit there', () => {
    for (const f of ['mcp/src/browser.ts', 'mcp/src/server.ts', 'mcp/src/loginOptions.ts']) expect(read(f), f).not.toMatch(/→ (this|that) login → Edit|OTPilot \(Edit\)|Vault → Edit/)
  })

  it('are used wherever a text sends the user to allow a provider', () => {
    expect(providerNote('google', false)).toContain(allowPath('Google'))
    for (const f of ['mcp/src/browser.ts', 'mcp/src/server.ts', 'mcp/src/loginOptions.ts', 'mcp/README.md', 'mcp/plugin/skills/otpilot/SKILL.md', 'mcp/directory-plugin/skills/otpilot/SKILL.md', 'AGENTS.md']) {
      expect(read(f), f).not.toMatch(/→ More options|sheet, More options|\(More options\)|More options, allow/)
    }
  })
})
