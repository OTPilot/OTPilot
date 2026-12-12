import { useEffect } from 'react'
import { useNavigate } from 'react-router-dom'
import { supabase } from '../../lib/supabase'
import { track } from '../../lib/analytics'

// Handles the redirect after magic link or OAuth sign-in.
// Supabase puts the session tokens in the URL hash — the JS client
// picks them up automatically; we just need to wait and redirect.
export default function Callback() {
  const navigate = useNavigate()

  useEffect(() => {
    function redirectAfterLogin() {
      // An email link opens in a new tab, which has no sessionStorage of the
      // tab that asked: a page that must be continued (connecting an agent)
      // also leaves it in localStorage for 30 minutes.
      let saved = sessionStorage.getItem('auth_next')
      if (!saved) {
        try {
          const kept = JSON.parse(localStorage.getItem('auth_next') || 'null')
          if (kept && Date.now() - kept.at < 30 * 60_000) saved = kept.path
        } catch { /* nothing kept */ }
      }
      const next = saved && saved.startsWith('/') && !saved.startsWith('//') ? saved : null
      sessionStorage.removeItem('auth_next')
      try { localStorage.removeItem('auth_next') } catch { /* ignore */ }
      navigate(next || '/dashboard', { replace: true })
    }

    function handleSession(session: { user: { app_metadata?: Record<string, unknown> } } | null) {
      if (!session) return
      // Determine sign-in method from Supabase's app_metadata.
      const provider = (session.user.app_metadata?.provider as string | undefined) ?? 'email'
      const method: 'google' | 'email' = provider === 'google' ? 'google' : 'email'
      // sessionStorage flag so only the first callback tab fires this.
      sessionStorage.setItem('otpilot_signup_method', method)
      if (!sessionStorage.getItem('otpilot_auth_tracked')) {
        sessionStorage.setItem('otpilot_auth_tracked', '1')
        track('login', { method })
      }
      redirectAfterLogin()
    }

    supabase.auth.getSession().then(({ data: { session } }) => {
      if (session) {
        handleSession(session)
      } else {
        const { data: { subscription } } = supabase.auth.onAuthStateChange((_e, s) => {
          if (s) {
            subscription.unsubscribe()
            handleSession(s)
          }
        })
      }
    })
  }, [navigate])

  return (
    <div className="min-h-screen bg-zinc-950 flex items-center justify-center">
      <div className="flex flex-col items-center gap-3">
        <div className="w-6 h-6 rounded-full border-2 border-teal-400/30 border-t-teal-400 animate-spin" />
        <p className="text-sm text-zinc-500">Signing you in…</p>
      </div>
    </div>
  )
}
