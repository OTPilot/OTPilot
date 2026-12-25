import { useEffect } from 'react'
import { NavLink, Outlet, Navigate, useNavigate, useLocation } from 'react-router-dom'
import { useQueryClient, useQuery } from '@tanstack/react-query'
import { useAuth } from '../../lib/useAuth'
import { useCrisp } from '../../lib/useCrisp'
import { supabase } from '../../lib/supabase'
import { apiFetch } from '../../lib/api'
import { noteAccount } from '../../lib/accountSwitch'
import Logo from '../../components/Logo'
import { setUserPlan, classifyAndTrackAuth, handlePurchaseReturn } from '../../lib/analytics'
import type { UserData } from '../../lib/plan'
import { REFRESH_MIN_MS } from '../../lib/onboarding'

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
  const { search } = useLocation()
  useCrisp({ email: user?.email, name: user?.user_metadata?.full_name })
  const queryClient = useQueryClient()

  // Drop any cached data from a previous account when the signed-in user changes
  // (e.g. switching Supabase accounts in the same browser profile) so one user
  // never sees another's plan/team/devices.
  useEffect(() => { noteAccount(queryClient, user?.id) }, [user?.id, queryClient])

  // Handle Stripe Checkout return: validate session_id, fire purchase, clean URL.
  // Preserves the hash (e.g. #section) and any surviving query params.
  useEffect(() => {
    if (!search.includes('upgraded=1') && !search.includes('session_id=')) return
    handlePurchaseReturn(search, (qs) => {
      const newSearch = qs ? `?${qs}` : ''
      navigate(
        { pathname: window.location.pathname, search: newSearch, hash: window.location.hash },
        { replace: true },
      )
    })
  // Run whenever the query string changes (e.g. navigating to ?upgraded=1).
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search])

  // Hide Billing from team members who aren't the owner (the owner manages billing).
  const { data: me } = useQuery<UserData>({
    queryKey: ['user-plan'],
    queryFn: async () => {
      const r = await apiFetch('/auth/sync-user', { method: 'POST' })
      if (!r.ok) throw new Error('sync-user failed')
      return r.json()
    },
    enabled: !!user,
    // Coming back to the tab doesn't ask again right away.
    staleTime: REFRESH_MIN_MS,
  })
  const { data: team } = useQuery<{ owner_id: string } | null>({
    queryKey: ['team'],
    queryFn: () => apiFetch('/teams').then((r) => (r.ok ? r.json() : null)),
    enabled: !!user,
  })
  const isNonOwnerMember = !!team && !!me && team.owner_id !== me.id
  const items = navItems.filter((i) => i.to !== '/dashboard/billing' || !isNonOwnerMember)

  // Set user plan property and classify this session as sign_up or login.
  useEffect(() => {
    if (!me || !user) return
    setUserPlan(me.plan)
    const lastSignIn = user.last_sign_in_at
    classifyAndTrackAuth(
      user.id,
      lastSignIn,
      !!me.is_new_user,
      !!me.trial_active,
      me.trial_ends_at,
    )
  }, [me, user])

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
      <header className="border-b border-zinc-800 px-4 sm:px-6 min-h-14 flex flex-wrap items-center gap-x-4">
        <a href="/" className="flex items-center gap-2 mr-4 h-14">
          <Logo size={22} />
          <span className="font-bold text-sm text-zinc-100">OTPilot</span>
        </a>

        {/* Its own row on a phone: beside the logo it ran off the screen. */}
        <nav className="flex gap-1 order-last w-full pb-2 sm:order-none sm:w-auto sm:pb-0">
          {items.map(({ to, label, end }) => (
            <NavLink
              key={to}
              to={to}
              end={end}
              className={({ isActive }) =>
                `px-2 sm:px-3 py-1.5 rounded-md text-sm font-medium transition-colors ${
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
