// The table the extension's "Ready: ask the agent to try again" is checked
// against too (extension/tests/agentHelp.spec.js), so neither side drifts.
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { allows, type Grant } from '../src/grants.js'

const cases: { scope: Grant['scope']; signsIn: boolean }[] = JSON.parse(readFileSync(join(__dirname, 'signinScopes.json'), 'utf8'))

describe('which access signs in', () => {
  it.each(cases)('$scope.kind $scope.parts → $signsIn', ({ scope, signsIn }) => {
    expect(allows({ scope } as Grant, { kind: 'signin' })).toBe(signsIn)
  })
})
