import { describe, expect, it, vi } from 'vitest'
import { diagnosticLine, loginDiagnostic, loginProgress, netFailure } from '../src/loginFeedback.js'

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
        [3, expect.stringMatching(/visible browser.*asks for a device verification: a code or link the site sent by email.*inbox/)],
      ])
    } finally { vi.useRealTimers() }
  })

  it('puts the diagnostic in one line of fixed words, whatever the fields hold', () => {
    expect(diagnosticLine(loginDiagnostic('password', 'still_asking', 1, undefined, false, 'password_form')))
      .toBe('[stage=password reason=still_asking visible_state=password_form] Next: Ask the user to check the saved password in OTPilot, or to sign in themselves. Do not retry automatically.')
    expect(diagnosticLine({ stage: 'foreignword', reason: 'foreignword', visible_state: 'foreignword', suggestion: 'secret\nsecond line' }))
      .toBe('[stage=unknown reason=unknown visible_state=unknown] Next: Ask the user to check the sign-in.')
    expect(diagnosticLine({ stage: 'a b]', reason: 'https://x', visible_state: 3 })).toMatch(/^\[stage=unknown reason=unknown visible_state=unknown\] Next: /)
  })

  it('classifies a navigation error by its net:: code only', () => {
    const err = (m: string, name = 'Error') => Object.assign(new Error(m), { name })
    expect(netFailure(err('page.goto: net::ERR_CONNECTION_REFUSED at http://localhost:8000/\nCall log:\n  - navigating'))).toBe('connection_refused')
    expect(netFailure(err('page.goto: net::ERR_NAME_NOT_RESOLVED at https://x.invalid/'))).toBe('name_not_resolved')
    expect(netFailure(err('page.goto: net::ERR_CONNECTION_TIMED_OUT at https://x/'))).toBe('timed_out')
    expect(netFailure(err('page.goto: Timeout 30000ms exceeded.', 'TimeoutError'))).toBe('timed_out')
    expect(netFailure(err('page.goto: net::ERR_SSL_PROTOCOL_ERROR at https://x/'))).toBe('tls_error')
    expect(netFailure(err('page.goto: net::ERR_CERT_AUTHORITY_INVALID at https://x/'))).toBe('tls_error')
    expect(netFailure(err('page.goto: net::ERR_CONNECTION_RESET at https://x/'))).toBe('connection_reset')
    expect(netFailure(err('page.goto: net::ERR_SOMETHING_NEW at https://x/'))).toBe('network_error')
    // An error status is the site answering (handled apart); anything else isn't a network failure.
    expect(netFailure(err('page.goto: net::ERR_HTTP_RESPONSE_CODE_FAILURE at https://x/'))).toBeNull()
    expect(netFailure(err('page.goto: net::ERR_BLOCKED_BY_RESPONSE at https://x/'))).toBeNull()
    expect(netFailure(err('locator.fill: Target closed'))).toBeNull()
    // Only the message before the call log is read.
    expect(netFailure(err('page.goto: boom\nCall log:\n  - net::ERR_CONNECTION_REFUSED'))).toBeNull()
  })
})
