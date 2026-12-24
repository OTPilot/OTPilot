import { createElement } from 'react'
import { renderToString } from 'react-dom/server'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { describe, expect, it, vi } from 'vitest'
import TrialCard from './TrialCard'
import type { UserData } from '../../lib/plan'

vi.mock('../../lib/api', () => ({ apiFetch: vi.fn() }))

const render = (days: number, brief: boolean) => {
  const user = { trial_active: true, trial_ends_at: new Date(Date.now() + days * 864e5 - 60_000).toISOString() } as UserData
  return renderToString(createElement(QueryClientProvider, { client: new QueryClient() },
    createElement(MemoryRouter, null, createElement(TrialCard, { user, brief }))))
}

describe('TrialCard', () => {
  it('is one line with nothing to pay while brief, until the last 3 days', () => {
    expect(render(4, true)).not.toContain('/dashboard/billing')
    expect(render(3, true)).toContain('/dashboard/billing')
    expect(render(4, false)).toContain('/dashboard/billing')
  })
})
