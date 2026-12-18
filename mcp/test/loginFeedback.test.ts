import { describe, expect, it, vi } from 'vitest'
import { loginDiagnostic, loginProgress } from '../src/loginFeedback.js'

describe('local browser_login feedback', () => {
  it('only exposes fixed categories and a suggestion, not page evidence', () => {
    const result = loginDiagnostic('password', 'code_sent', 1234, 'sms', true)
    expect(result).toEqual({ stage: 'password', reason: 'sms', duration_ms: 1234, visible_state: 'sms',
      suggestion: expect.stringMatching(/text-message.*authenticator-app/) })
    expect(Object.keys(result)).toHaveLength(5)
  })

  it('ticks with monotonically increasing progress, immediately signals intervention, and stops', () => {
    vi.useFakeTimers()
    try {
      const send = vi.fn()
      const progress = loginProgress(send, 1000)
      progress.update('password')
      vi.advanceTimersByTime(2000)
      progress.update('intervention', 'email')
      progress.stop()
      vi.advanceTimersByTime(20_000)
      expect(send.mock.calls).toEqual([
        [1, 'Waiting for the password step.'], [2, 'Waiting for the password step.'],
        [3, expect.stringMatching(/visible browser.*inbox/)],
      ])
    } finally { vi.useRealTimers() }
  })
})
