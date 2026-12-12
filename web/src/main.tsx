import { ViteReactSSG } from 'vite-react-ssg'
import type { RouteRecord } from 'vite-react-ssg'
import { createRouter } from './lib/router'
import * as Sentry from '@sentry/react'
import Root from './Root'
import Landing from './pages/Landing'
import Callback from './pages/auth/Callback'
import Login from './pages/auth/Login'
import DashboardLayout from './pages/dashboard/Layout'
import Overview from './pages/dashboard/Overview'
import Billing from './pages/dashboard/Billing'
import Team from './pages/dashboard/Team'
import Settings from './pages/dashboard/Settings'
import Devices from './pages/dashboard/Devices'
import Tos from './pages/legal/Tos'
import Privacy from './pages/legal/Privacy'
import Refunds from './pages/legal/Refunds'
import Gdpr from './pages/legal/Gdpr'
import Support from './pages/Support'
import AcceptInvite from './pages/AcceptInvite'
import AgentConnect from './pages/agents/AgentConnect'
import Goodbye from './pages/Goodbye'
import Security from './pages/legal/Security'
import AiAgents from './pages/AiAgents'
import AgentAutomation from './pages/AgentAutomation'
import GuidePage from './pages/guides/GuidePage'
import { GUIDES } from './pages/guides/guides'
import './index.css'
import {
  readConsentChoice,
  enableMeasurement,
  isConsentRequired,
  isConsentRequiredByTimezone,
} from './lib/analytics'

export const routes: RouteRecord[] = [
  {
    path: '/',
    element: <Root />,
    children: [
      { index: true, element: <Landing /> },
      { path: 'auth/callback', element: <Callback /> },
      { path: 'auth/login', element: <Login /> },
      {
        path: 'dashboard',
        element: <DashboardLayout />,
        children: [
          { index: true, element: <Overview /> },
          { path: 'billing', element: <Billing /> },
          { path: 'team', element: <Team /> },
          { path: 'devices', element: <Devices /> },
          { path: 'settings', element: <Settings /> },
        ],
      },
      { path: 'teams/accept/:token', element: <AcceptInvite /> },
      { path: 'ai-agents', element: <AiAgents /> },
      { path: '2fa-for-ai-agents', element: <AgentAutomation /> },
      { path: 'agents/connect', element: <AgentConnect /> },
      { path: 'security', element: <Security /> },
      { path: 'support', element: <Support /> },
      { path: 'goodbye', element: <Goodbye /> },
      { path: 'tos', element: <Tos /> },
      { path: 'privacy', element: <Privacy /> },
      { path: 'refunds', element: <Refunds /> },
      { path: 'gdpr', element: <Gdpr /> },
      ...GUIDES.map(g => ({ path: g.path.slice(1), element: <GuidePage guide={g} /> })),
    ],
  },
]

export const createRoot = ViteReactSSG({ routes, customCreateRouter: createRouter }, ({ isClient }) => {
  // Browser-only side effects (skipped during static build render).
  if (!isClient) return

  // Decide whether to enable GA based on the saved choice and the visitor's
  // country (from /api/geo, with a 1.5 s timeout, falling back to timezone).
  // ConsentBanner handles the case where consent is pending.
  ;(async () => {
    const gaId = (window as unknown as Record<string, unknown>)['__otpilotGaId'] as string | undefined
    if (!gaId) return
    const choice = readConsentChoice()
    if (choice === 'granted') {
      // Saved choice: enable immediately.
      enableMeasurement(gaId)
      return
    }
    if (choice === 'denied') return // never load
    // No prior choice: ask /api/geo (1.5 s timeout; fallback to timezone).
    let country: string | null = null
    try {
      const ctrl = new AbortController()
      const tid = setTimeout(() => ctrl.abort(), 1500)
      const r = await fetch('/api/geo', { signal: ctrl.signal })
      clearTimeout(tid)
      if (r.ok) { const j = await r.json(); country = j.country ?? null }
    } catch { /* timeout or network error */ }
    const needsConsent = country
      ? isConsentRequired(country)
      : isConsentRequiredByTimezone()
    if (!needsConsent) {
      // Outside EEA/UK/CH: enable without a banner.
      enableMeasurement(gaId)
    }
    // Inside EEA/UK/CH: ConsentBanner will call enableMeasurement on Accept.
  })()

  // A stale tab can still hold a previous deploy's asset hashes; once Vercel
  // ships a new build those chunks 404 on dynamic import. Reload to pick up
  // the current build instead of surfacing a broken page/error. Guarded by
  // a cooldown rather than a one-shot flag: a permanent flag would silently
  // stop reloading on a later, unrelated deploy within the same tab session.
  window.addEventListener('vite:preloadError', () => {
    const key = 'otpilot:preload-error-reload-at'
    const last = Number(sessionStorage.getItem(key) || 0)
    if (Date.now() - last < 10_000) return
    sessionStorage.setItem(key, String(Date.now()))
    window.location.reload()
  })

  if (import.meta.env.VITE_SENTRY_DSN) {
    Sentry.init({
      dsn: import.meta.env.VITE_SENTRY_DSN,
      environment: import.meta.env.MODE,
      tracesSampleRate: 1.0,
    })
  }
})
