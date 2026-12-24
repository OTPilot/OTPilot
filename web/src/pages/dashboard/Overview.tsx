import { Link } from 'react-router-dom'
import { useAuth } from '../../lib/useAuth'
import { useUserPlan } from '../../lib/plan'
import TrialCard from './TrialCard'
import OnboardingCard from './OnboardingCard'
import { useOnboarding } from './useOnboarding'

function formatRelative(iso: string) {
  const diffMs = Date.now() - new Date(iso).getTime()
  const diffMin = Math.floor(diffMs / 60_000)
  if (diffMin < 1) return 'Just now'
  if (diffMin < 60) return `${diffMin}m ago`
  const diffH = Math.floor(diffMin / 60)
  if (diffH < 24) return `${diffH}h ago`
  return new Date(iso).toLocaleDateString()
}

function formatMemberSince(iso: string) {
  return new Date(iso).toLocaleDateString(undefined, { month: 'long', year: 'numeric' })
}

export default function Overview() {
  const { user } = useAuth()
  const { data: userData, refetch, dataUpdatedAt, isError } = useUserPlan()
  const onboarding = useOnboarding(user?.id, userData, refetch, dataUpdatedAt)

  const PLAN_LABELS: Record<string, string> = {
    free: 'Free',
    personal: 'Personal',
    team_lite: 'Team',
    team_pro: 'Team Pro',
  }

  const planLabel  = userData
    ? (userData.trial_active ? 'Personal (trial)' : (PLAN_LABELS[userData.plan] ?? userData.plan))
    : '–'
  const lastSync   = userData?.last_sync_at ? formatRelative(userData.last_sync_at) : 'Never'

  // Nothing until it's known whether the card shows: no heading swapped under
  // the reader. An account that couldn't be read gets the plain page.
  if (onboarding.status === 'checking' && !isError) return <div aria-busy="true" />

  return (
    <div className="space-y-6">
      {onboarding.status === 'show' ? (
        <OnboardingCard email={user?.email} steps={onboarding.steps} onHide={onboarding.hide} />
      ) : (
        <div>
          <h1 className="text-xl font-bold text-zinc-100">Overview</h1>
          <p className="text-sm text-zinc-500 mt-1">Welcome back, {user?.email}</p>
        </div>
      )}

      {userData && (
        <TrialCard user={userData} brief={onboarding.status === 'show'} />
      )}

      {onboarding.status !== 'show' && (
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-4">
          <StatCard label="Plan"             value={planLabel}                                          to="/dashboard/billing" />
          <StatCard label="Last sync"        value={lastSync} />
          <StatCard label="Saved items"      value={String(userData?.saved_items ?? userData?.accounts_count ?? '–')} />
          <StatCard label="Devices"          value={String(userData?.devices_count    ?? '–')}          to="/dashboard/devices" />
          <StatCard label="Syncs this month" value={String(userData?.syncs_this_month ?? '–')} />
          <StatCard label="Member since"     value={userData ? formatMemberSince(userData.created_at) : '–'} />
        </div>
      )}
    </div>
  )
}

function StatCard({ label, value, to }: { label: string; value: string; to?: string }) {
  const content = (
    <>
      <p className="text-xs text-zinc-500 mb-1">{label}</p>
      <p className="text-lg font-bold text-zinc-100">{value}</p>
    </>
  )

  const cls = 'rounded-lg border border-zinc-800 bg-zinc-900 p-4' +
    (to ? ' hover:border-zinc-600 transition-colors' : '')

  if (to) return <Link to={to} className={cls}>{content}</Link>
  return <div className={cls}>{content}</div>
}
