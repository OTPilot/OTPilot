/**
 * AnalyticsRouter — fires a sanitised page_view on every React Router
 * navigation, replacing the Enhanced Measurement "Page changes based on
 * browser history events" (which we disable in index.html to avoid
 * duplicates and to sanitise URLs before they reach GA).
 *
 * Mounted once inside Root (client-only: no SSR).
 */
import { useEffect, useRef } from 'react'
import { useLocation } from 'react-router-dom'
import { trackPageView } from '../lib/analytics'

export default function AnalyticsRouter() {
  const { pathname, search } = useLocation()
  // Don't fire for the first hydration render (gtag config already fired
  // the initial page_view via the script in index.html — but we control
  // it ourselves now, so we do want to fire on mount too).
  const mounted = useRef(false)

  useEffect(() => {
    if (typeof window === 'undefined') return
    // On first mount (the initial page load) we also track: the gtag config
    // in index.html has send_page_view: false.
    const url = window.location.origin + pathname + search
    trackPageView(url)
    if (!mounted.current) mounted.current = true
  }, [pathname, search])

  return null
}
