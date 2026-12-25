import { createElement } from 'react'
import { renderToString } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import OnboardingCard from './OnboardingCard'
import { onboardingSteps } from '../../lib/onboarding'

const render = (devices_count: number, account?: 'same' | 'other') => renderToString(createElement(OnboardingCard, {
  email: 'ana@acme.example',
  steps: onboardingSteps({ devices_count, accounts_count: 0 }, account ? { id: 'x', account } : null),
  onHide: () => {},
}))

describe('OnboardingCard', () => {
  it('offers the install only while that is the step to do', () => {
    expect(render(0)).toContain('chromewebstore.google.com')
    expect(render(1)).not.toContain('chromewebstore.google.com')
  })

  it('says the extension has another account, without naming it', () => {
    const html = render(0, 'other')
    expect(html).toContain('signed in to a different account')
    expect(html.match(/@/g)).toHaveLength(1)
  })

  it('says step 3 counts only what syncs', () => {
    expect(render(1)).toContain('Only logins synced to your account tick this step.')
    expect(render(0)).toContain('Only logins synced to your account tick this step.')
  })
})
