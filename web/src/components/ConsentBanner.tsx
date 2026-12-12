/**
 * ConsentBanner — GDPR/ePrivacy cookie consent for EU/EEA/UK/CH visitors.
 *
 * Shown only when:
 *   1. The visitor is in the EEA/UK/CH (detected via GET /api/geo, with a
 *      timezone fallback if the endpoint fails), AND
 *   2. No prior choice is stored in localStorage.
 *
 * Choices: Accept (analytics_storage granted) or Reject (denied).
 * Both have the same visual weight (secondary buttons).
 *
 * "Cookie settings" in the footer calls window.__otpilotOpenConsent() to
 * re-open this banner.
 */
import { useEffect, useState, useCallback } from 'react'
import {
  applyConsent,
  isConsentRequired,
  isConsentRequiredByTimezone,
  readConsentChoice,
} from '../lib/analytics'

type BannerState = 'hidden' | 'loading' | 'visible'

// Determine the initial state synchronously (before first render) so we
// never flash the banner for users who already chose, and avoid calling
// setState() synchronously inside a useEffect.
function getInitialState(): BannerState {
  if (typeof window === 'undefined') return 'hidden'
  return readConsentChoice() !== null ? 'hidden' : 'loading'
}

export default function ConsentBanner() {
  const [state, setState] = useState<BannerState>(getInitialState)

  const hide = useCallback(() => setState('hidden'), [])

  const accept = useCallback(() => {
    applyConsent('granted')
    hide()
  }, [hide])

  const reject = useCallback(() => {
    applyConsent('denied')
    hide()
  }, [hide])

  useEffect(() => {
    if (state === 'hidden') return

    // Expose a re-open hook for the footer's "Cookie settings" link.
    const w = window as unknown as Record<string, unknown>
    w['__otpilotOpenConsent'] = () => setState('visible')

    // Ask the edge function for the visitor's country.
    let cancelled = false
    fetch('/api/geo')
      .then((r) => r.json())
      .then(({ country }: { country: string | null }) => {
        if (cancelled) return
        // Re-read in case the user chose while the request was in flight.
        if (readConsentChoice() !== null) { setState('hidden'); return }
        setState(isConsentRequired(country) ? 'visible' : 'hidden')
      })
      .catch(() => {
        if (cancelled) return
        if (readConsentChoice() !== null) { setState('hidden'); return }
        // Fallback to timezone.
        setState(isConsentRequiredByTimezone() ? 'visible' : 'hidden')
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
