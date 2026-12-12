import { useEffect, useRef } from 'react'
import { NavLink, Outlet, Navigate, useNavigate } from 'react-router-dom'
import { useQueryClient, useQuery } from '@tanstack/react-query'
import { useAuth } from '../../lib/useAuth'
import { useCrisp } from '../../lib/useCrisp'
import { supabase } from '../../lib/supabase'
import { apiFetch } from '../../lib/api'
import { noteAccount } from '../../lib/accountSwitch'
import Logo from '../../components/Logo'
import { track, setUserPlan } from '../../lib/analytics'

const navItems = [
  { to: '/dashboard',          label: 'Overview',  end: true },
  { to: '/dashboard/billing',  label: 'Billing' },
  { to: '/dashboard/devices',  label: 'Devices' },
  { to: '/dashboard/team',     label: 'Team' },
  { to: '/dashboard/settings', label: 'Settings' },
]

export default function DashboardLayout() {
  const { user, loading } = useAuth()
  const navigate = useNavigate()
  useCrisp({ email: user?.email, name: user?.user_metadata?.full_name })
  const queryClient = useQueryClient()

  // Drop any cached data from a previous account when the signed-in user changes
  // (e.g. switching Supabase accounts in the same browser profile) so one user
  // never sees another's plan/team/devices.
  useEffect(() => { noteAccount(queryClient, user?.id) }, [user?.id, queryClient])

  // Track sign_up, trial_start, and set user plan property once per session.
  const trackedRef = useRef(false)

  // Hide Billing from team members who aren't the owner (the owner manages billing).
  const { data: me } = useQuery<{ id: string }>({
    queryKey: ['user-plan'],
    queryFn: () => apiFetch('/auth/sync-user', { method: 'POST' }).then((r) => r.json()),
    enabled: !!user,
  })
  const { data: team } = useQuery<{ owner_id: string } | null>({
    queryKey: ['team'],
    queryFn: () => apiFetch('/teams').then((r) => (r.ok ? r.json() : null)),
    enabled: !!user,
  })
  const isNonOwnerMember = !!team && !!me && team.owner_id !== me.id
  const items = navItems.filter((i) => i.to !== '/dashboard/billing' || !isNonOwnerMember)

  // Set user plan property and fire sign_up / trial_start once per session.
  useEffect(() => {
    if (!me || trackedRef.current) return
    const userData = me as unknown as {
      plan: string
      created_at: string
      trial_active?: boolean
      trial_ends_at?: string | null
    }
    trackedRef.current = true
    setUserPlan(userData.plan)
    // sign_up: account created within the last 2 minutes.
    const ageMs = Date.now() - Date.parse(userData.created_at)
    if (ageMs < 2 * 60 * 1000 && !sessionStorage.getItem('otpilot_signup_tracked')) {
      sessionStorage.setItem('otpilot_signup_tracked', '1')
      // Method was recorded by Callback; re-read it for the sign_up event.
      const method = sessionStorage.getItem('otpilot_signup_method') as 'google' | 'email' | null ?? 'email'
      track('sign_up', { method })
      if (userData.trial_active && userData.trial_ends_at) {
        track('trial_start')
      }
    }
  }, [me])

  if (loading) {
    return (
      <div className="min-h-screen bg-zinc-950 flex items-center justify-center">
        <div className="w-6 h-6 rounded-full border-2 border-teal-400/30 border-t-teal-400 animate-spin" />
      </div>
    )
  }

  if (!user) {
    sessionStorage.setItem('auth_next', window.location.pathname + window.location.search)
    return <Navigate to="/auth/login" replace />
  }

  async function handleSignOut() {
    queryClient.clear()
    await supabase.auth.signOut()
    navigate('/', { replace: true })
  }

  return (
    <div className="min-h-screen bg-zinc-950 text-zinc-100">
      {/* Top bar */}
      <header className="border-b border-zinc-800 px-6 h-14 flex items-center gap-4">
        <a href="/" className="flex items-center gap-2 mr-4">
          <Logo size={22} />
          <span className="font-bold text-sm text-zinc-100">OTPilot</span>
        </a>

        <nav className="flex gap-1">
          {items.map(({ to, label, end }) => (
            <NavLink
              key={to}
              to={to}
              end={end}
              className={({ isActive }) =>
                `px-3 py-1.5 rounded-md text-sm font-medium transition-colors ${
                  isActive
                    ? 'bg-zinc-800 text-zinc-100'
                    : 'text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800/50'
                }`
              }
            >
              {label}
            </NavLink>
          ))}
        </nav>

        <div className="ml-auto flex items-center gap-3">
          <span className="text-xs text-zinc-500 hidden sm:block">{user.email}</span>
          <button
            onClick={handleSignOut}
            className="text-xs text-zinc-500 hover:text-zinc-300 transition-colors"
          >
            Sign out
          </button>
        </div>
      </header>

      {/* Page content */}
      <main className="max-w-4xl mx-auto px-6 py-8">
        <Outlet />
      </main>
    </div>
  )
}
