/**
 * ConsentBanner — cookie consent for EEA/UK/CH visitors.
 *
 * Basic consent: the GA script is not loaded until Accept.
 *
 * Opening the banner ("Cookie settings") shows it without changing any saved
 * choice. The choice is updated only when the user clicks Accept or Reject.
 *
 * Uses the shared resolveConsent() promise so geo is fetched exactly once
 * per page load (shared with main.tsx).
 *
 * Accept:
 *   - Saves 'granted', calls enableMeasurement(gaId).
 *   - If GA was already running (prior Accept in this session), enableMeasurement
 *     is idempotent: it only issues a consent update.
 *
 * Reject:
 *   - Saves 'denied', calls disableMeasurement(), deletes _ga* cookies.
 *   - Reloads if GA is currently running (stops the script).
 *   - Otherwise just hides.
 */
import { useEffect, useState, useCallback } from 'react'
import {
  enableMeasurement,
  disableMeasurement,
  applyConsent,
  isMeasurementEnabled,
  resolveConsent,
  readConsentChoice,
  saveConsentChoice,
} from '../lib/analytics'

const w = globalThis as unknown as Record<string, unknown>

/** Delete _ga and _ga_* cookies (all paths / subdomains). */
function deleteGaCookies() {
  if (typeof document === 'undefined') return
  const cookies = document.cookie.split(';')
  for (const c of cookies) {
    const name = c.split('=')[0].trim()
    if (name === '_ga' || name.startsWith('_ga_')) {
      const hostname = window.location.hostname
      const parts = hostname.split('.')
      for (let i = 0; i < parts.length - 1; i++) {
        const domain = parts.slice(i).join('.')
        document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/; domain=${domain}`
        document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/; domain=.${domain}`
      }
      document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`
    }
  }
}

type BannerState = 'hidden' | 'loading' | 'visible'

function getInitialState(): BannerState {
  if (typeof window === 'undefined') return 'hidden'
  // If there's already a saved choice, the banner starts hidden.
  // The footer's "Cookie settings" can re-open it via __otpilotOpenConsent().
  return readConsentChoice() !== null ? 'hidden' : 'loading'
}

export default function ConsentBanner() {
  const [state, setState] = useState<BannerState>(getInitialState)

  const hide = useCallback(() => setState('hidden'), [])

  const accept = useCallback(() => {
    saveConsentChoice('granted')
    const gaId = w['__otpilotGaId'] as string | undefined
    if (gaId) {
      // enableMeasurement is idempotent: safe to call even if already enabled.
      enableMeasurement(gaId)
    } else {
      applyConsent('granted')
    }
    hide()
  }, [hide])

  const reject = useCallback(() => {
    const wasEnabled = isMeasurementEnabled()
    saveConsentChoice('denied')
    disableMeasurement()
    applyConsent('denied')
    deleteGaCookies()
    // If GA was already running this session, reload to stop the script.
    if (wasEnabled) {
      window.location.reload()
    } else {
      hide()
    }
  }, [hide])

  // Register __otpilotOpenConsent once.
  // Opening the banner does NOT clear the saved choice — it shows the banner
  // so the user can change their mind.
  useEffect(() => {
    w['__otpilotOpenConsent'] = () => setState('visible')
  }, [])

  useEffect(() => {
    if (state !== 'loading') return

    let cancelled = false

    // Use the shared geo promise (fetched once, shared with main.tsx).
    resolveConsent().then((result) => {
      if (cancelled) return
      // Recheck in case the user accepted via a banner opened programmatically.
      if (readConsentChoice() !== null) { setState('hidden'); return }
      setState(result === 'required' ? 'visible' : 'hidden')
    })

    return () => { cancelled = true }
  }, [state])

  if (state !== 'visible') return null

  return (
    <div
      role="dialog"
      aria-modal="false"
      aria-label="Cookie consent"
      className="fixed bottom-4 left-4 right-4 sm:left-auto sm:right-6 sm:bottom-6 sm:max-w-sm z-[9999] rounded-2xl border border-white/10 bg-zinc-900/95 backdrop-blur-md shadow-2xl shadow-black/60 p-5 flex flex-col gap-4"
    >
      <div>
        <p className="text-sm font-semibold text-zinc-100 mb-1">Cookies &amp; analytics</p>
        <p className="text-xs text-zinc-400 leading-relaxed">
          We use Google Analytics to understand how visitors use the site — pages visited, clicks, conversions.
          If you reject, Google Analytics is not loaded and no cookies are set.
          No passwords, 2FA secrets or account content are ever included.{' '}
          <a href="/privacy#analytics" className="underline hover:text-zinc-200 transition-colors">
            Privacy policy
          </a>
        </p>
      </div>
      <div className="flex gap-2">
        <button
          onClick={reject}
          className="flex-1 py-2 rounded-xl border border-white/10 bg-white/5 text-zinc-300 text-xs font-semibold hover:bg-white/10 transition-colors"
        >
          Reject
        </button>
        <button
          onClick={accept}
          className="flex-1 py-2 rounded-xl border border-white/10 bg-white/5 text-zinc-300 text-xs font-semibold hover:bg-white/10 transition-colors"
        >
          Accept
        </button>
      </div>
    </div>
  )
}
