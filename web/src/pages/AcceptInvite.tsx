import { useEffect, useState } from 'react'
import { useParams } from 'react-router-dom'
import { apiFetch } from '../lib/api'
import { supabase } from '../lib/supabase'
import { classifyAndTrackAuth } from '../lib/analytics'
import { findExtension } from '../lib/extensionBridge'
import InstallExtension from '../components/InstallExtension'
import { inviteView, type InviteView } from '../lib/onboarding'

const JOINED_TEXT: Record<Exclude<InviteView, 'redirect'>, string> = {
  install: "One thing left: your teammates can share with you once OTPilot is in your browser and you've signed in with this email.",
  'signed-out': 'One thing left: open OTPilot and sign in with this email.',
  other: 'OTPilot here is signed in to a different account. Sign out there first, then sign in with this email.',
  'has-device': "What your teammates share with you shows in OTPilot, on the browsers where you're signed in with this email.",
}

export default function AcceptInvite() {
  const { token } = useParams()
  const [state, setState] = useState<'loading' | 'need-auth' | 'ok' | 'joined' | 'error'>('loading')
  const [msg, setMsg] = useState('')
  // Joined without OTPilot ready here.
  const [joined, setJoined] = useState<{
    team?: string; userId: string; devices: number; view: InviteView
  }>()

  useEffect(() => {
    ;(async () => {
      const { data: { session } } = await supabase.auth.getSession()
      if (!session) { setState('need-auth'); return }
      // sync-user before accepting the invite so the account row exists
      // and we can classify the session correctly.
      const syncRes = await apiFetch('/auth/sync-user', { method: 'POST' }).catch(() => null)
      let devices = 0
      // Analytics is isolated: a failure here must never prevent the invite POST.
      try {
        if (syncRes?.ok) {
          const syncData = await syncRes.json().catch(() => null)
          if (syncData) {
            devices = syncData.devices_count ?? 0
            classifyAndTrackAuth(
              syncData.id,
              session.user.last_sign_in_at,
              !!syncData.is_new_user,
              !!syncData.trial_active,
              syncData.trial_ends_at,
            )
          }
        }
      } catch { /* telemetry failure — continue */ }
      const res = await apiFetch(`/teams/accept/${token}`, { method: 'POST' })
      if (res.ok) {
        const extension = await findExtension(session.user.id)
        const view = inviteView(extension, devices)
        if (view === 'redirect') {
          setState('ok')
          return
        }
        // Nothing can be shared with them until OTPilot has this account: say so.
        const team = await apiFetch('/teams')
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null)
        setJoined({ team: team?.name, userId: session.user.id, devices, view })
        setState('joined')
      } else {
        const j = await res.json().catch(() => ({}))
        setMsg(j.error ?? 'This invitation is invalid or expired.')
        setState('error')
      }
    })()
  }, [token])

  useEffect(() => {
    if (state !== 'ok') return
    const timer = setTimeout(() => { window.location.href = '/dashboard/team' }, 1200)
    return () => clearTimeout(timer)
  }, [state])

  // Back from installing or signing in: look for the extension again (the
  // invitation is accepted already).
  const waitingFor = state === 'joined' ? joined?.userId : undefined
  useEffect(() => {
    if (!waitingFor) return
    let live = true
    const back = async () => {
      if (document.visibilityState !== 'visible') return
      const extension = await findExtension(waitingFor)
      if (!live) return
      const view = inviteView(extension, joined?.devices ?? 0)
      if (view === 'redirect') setState('ok')
      else setJoined((j) => j && { ...j, view })
    }
    window.addEventListener('focus', back)
    document.addEventListener('visibilitychange', back)
    return () => {
      live = false
      window.removeEventListener('focus', back)
      document.removeEventListener('visibilitychange', back)
    }
  }, [waitingFor, joined?.devices])

  return (
    <div className="min-h-screen bg-[#0a0a0f] flex items-center justify-center px-6">
      <div className="max-w-sm w-full rounded-xl border border-zinc-800 bg-zinc-900 p-6 text-center space-y-3">
        <h1 className="text-lg font-bold text-zinc-100">
          {state !== 'joined' ? 'Team invitation' : joined?.team ? `You're in: ${joined.team}` : "You're in"}
        </h1>
        {state === 'loading' && <p className="text-sm text-zinc-500">Accepting…</p>}
        {state === 'need-auth' && (
          <>
            <p className="text-sm text-zinc-400">Sign in to accept this invitation.</p>
            <a href={`/auth/login?next=${encodeURIComponent(`/teams/accept/${token}`)}`}
               className="inline-block px-4 py-2 rounded-lg bg-teal-500 text-black text-sm font-semibold hover:bg-teal-400">
              Sign in
            </a>
          </>
        )}
        {state === 'ok' && <p className="text-sm text-teal-400">You're in! Redirecting…</p>}
        {state === 'joined' && joined && joined.view !== 'redirect' && (
          <>
            <p className="text-sm text-zinc-400">{JOINED_TEXT[joined.view]}</p>
            {joined.view === 'install' && <div><InstallExtension location="invite" /></div>}
            <a href="/dashboard/team" className="inline-block text-sm text-teal-300 hover:text-teal-200 underline">
              Go to the team
            </a>
          </>
        )}
        {state === 'error' && <p className="text-sm text-red-400">{msg}</p>}
      </div>
    </div>
  )
}
