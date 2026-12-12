/**
 * ConsentBanner — GDPR/ePrivacy cookie consent for EU/EEA/UK/CH visitors.
 *
 * Basic consent implementation: the gtag script is not loaded until Accept.
 * On Accept: calls window.__otpilotLoadGtag('granted') and saves the choice.
 * On Reject: saves the choice, deletes any _ga* cookies.
 * "Cookie settings" in the footer calls window.__otpilotOpenConsent() to
 * re-open this banner at any time — including to change Accept → Reject.
 *
 * The banner is shown when:
 *   1. The visitor is in the EEA/UK/CH (detected via GET /api/geo, with a
 *      timezone fallback if the endpoint fails), AND
 *   2. No prior choice is stored in localStorage.
 *   OR the user opens "Cookie settings" explicitly.
 */
import { useEffect, useState, useCallback } from 'react'
import {
  applyConsent,
  isConsentRequired,
  isConsentRequiredByTimezone,
  readConsentChoice,
  saveConsentChoice,
  clearConsentChoice,
} from '../lib/analytics'

const w = globalThis as unknown as Record<string, unknown>

/** Delete _ga and _ga_* cookies (all paths / subdomains). */
function deleteGaCookies() {
  if (typeof document === 'undefined') return
  const cookies = document.cookie.split(';')
  for (const c of cookies) {
    const name = c.split('=')[0].trim()
    if (name === '_ga' || name.startsWith('_ga_')) {
      // Delete for the current domain and its parent domains.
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
  // If there's already a saved choice, the banner is hidden by default.
  // "Cookie settings" can re-open it via __otpilotOpenConsent().
  return readConsentChoice() !== null ? 'hidden' : 'loading'
}

export default function ConsentBanner() {
  const [state, setState] = useState<BannerState>(getInitialState)

  const hide = useCallback(() => setState('hidden'), [])

  const accept = useCallback(() => {
    saveConsentChoice('granted')
    // Load gtag and grant analytics.
    if (typeof w['__otpilotLoadGtag'] === 'function') {
      ;(w['__otpilotLoadGtag'] as (s: string) => void)('granted')
    } else {
      // Fallback: gtag already loaded (outside-EEA first visit).
      applyConsent('granted')
    }
    hide()
  }, [hide])

  const reject = useCallback(() => {
    saveConsentChoice('denied')
    applyConsent('denied')
    deleteGaCookies()
    hide()
  }, [hide])

  // Register the __otpilotOpenConsent hook whenever the banner is not loading.
  // We register it always so the footer button always works.
  useEffect(() => {
    w['__otpilotOpenConsent'] = () => {
      clearConsentChoice()
      setState('loading')
    }
  }, [])

  useEffect(() => {
    if (state !== 'loading') return

    let cancelled = false

    fetch('/api/geo')
      .then((r) => r.json())
      .then(({ country }: { country: string | null }) => {
        if (cancelled) return
        if (readConsentChoice() !== null) { setState('hidden'); return }
        setState(isConsentRequired(country) ? 'visible' : 'hidden')
      })
      .catch(() => {
        if (cancelled) return
        if (readConsentChoice() !== null) { setState('hidden'); return }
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
