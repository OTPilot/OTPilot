import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { LOGIN_WHY } from '../src/server.js'
import { loginDiagnostic } from '../src/loginFeedback.js'

// The API counts a sign-in that didn't finish under a fixed code, mapped from
// LOGIN_WHY's sentence by agent_use_reason (latest migration defining it).
const migrations = join(__dirname, '..', '..', 'api', 'migrations')
const latest = readdirSync(migrations).filter(f => f.endsWith('.sql')).sort()
  .map(f => readFileSync(join(migrations, f), 'utf8'))
  .filter(sql => /FUNCTION agent_use_reason\b/.test(sql)).pop()!

const sqlString = (s: string) => s.replace(/''/g, '\'')
const mapped = new Map([...latest.matchAll(/WHEN '((?:[^']|'')*)' THEN '([a-z0-9_]+)'/g)]
  .map(([, sentence, code]) => [sqlString(sentence), code]))
const allowed = new Set([...(latest.match(/reason IN \(([^)]*)\)/)?.[1] ?? '').matchAll(/'([a-z0-9_]+)'/g)].map(m => m[1]))

describe('LOGIN_WHY and the API migration', () => {
  it('maps every sentence to the code named like its key, and the CHECK accepts it', () => {
    expect(latest).toBeTruthy()
    for (const [why, sentence] of Object.entries(LOGIN_WHY)) {
      expect(mapped.get(sentence), `"${sentence}" needs a migration mapping it to ${why}`).toBe(why)
      expect(allowed.has(why), `agent_usage_daily's CHECK must allow ${why}`).toBe(true)
      expect(sentence.includes(' · '), 'the detail is split on " · "').toBe(false)
      expect(sentence.length).toBeLessThanOrEqual(60)
    }
  })

  it('has no mapping the MCP no longer sends', () => {
    const sentences = new Set(Object.values(LOGIN_WHY))
    for (const sentence of mapped.keys()) if (sentence) expect(sentences.has(sentence), sentence).toBe(true)
  })

  it('gives every new reason a local suggestion', () => {
    for (const why of ['export_refused', 'cancelled', 'expired', 'grant_changed', 'recovery_code_required'] as const) {
      expect(loginDiagnostic('save_session', why, 1).suggestion).toMatch(/\w/)
    }
  })
})
