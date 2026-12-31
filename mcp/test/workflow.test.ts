import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = join(__dirname, '..', '..')
const read = (path: string) => readFileSync(join(root, path), 'utf8')

// CI runs the MCP's jobs only for the paths listed in its workflow: a file the
// package or its tests use from outside mcp/ has to be there.
describe('the MCP workflow', () => {
  const workflow = read('.github/workflows/mcp.yml')
  const lists = [...workflow.matchAll(/ {4}paths:\n((?: {6}.*\n)+)/g)]
    .map(m => [...m[1].matchAll(/- '([^']+)'/g)].map(x => x[1]))

  it('runs for the same paths on pull requests and on main', () => {
    expect(lists).toHaveLength(2)
    expect(lists[0]).toEqual(lists[1])
    expect(lists[0]).toContain('mcp/**')
  })

  it('runs for every extension file the package copies or its tests read', () => {
    const vendored = read('mcp/scripts/vendor.mjs').match(/for \(const f of \[(.*?)\]/)![1].match(/[\w.]+\.js/g)!
    const tests = readdirSync(__dirname).filter(f => f.endsWith('.ts')).map(f => read(`mcp/test/${f}`)).join('\n')
    const used = [...tests.matchAll(/'extension', '([\w.]+\.js)'/g)].map(m => m[1])
    expect(vendored.length).toBeGreaterThan(0)
    expect(used).toContain('keys.js')
    expect(lists[0]).toEqual(expect.arrayContaining([...vendored, ...used].map(f => `extension/${f}`)))
    expect(lists[0]).toContain('api/migrations/**') // loginWhy.test.ts
  })
})
