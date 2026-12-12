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
  const prevUrlRef = useRef<string | null>(null)

  useEffect(() => {
    if (typeof window === 'undefined') return
    const url = window.location.origin + pathname + search
    // On SPA navigations the browser's document.referrer doesn't update;
    // pass the previous URL as the referrer explicitly.
    const referrer = prevUrlRef.current ?? document.referrer
    trackPageView(url, referrer)
    prevUrlRef.current = url
  }, [pathname, search])

  return null
}
