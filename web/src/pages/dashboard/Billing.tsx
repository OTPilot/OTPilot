import { useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useSearchParams } from 'react-router-dom'
import { apiFetch } from '../../lib/api'
import { formatTrialEnd, trialCarriesOver, trialOfferOpen, useUserPlan } from '../../lib/plan'
import TrialCard from './TrialCard'
import { track } from '../../lib/analytics'

export default function Billing() {
  const [params] = useSearchParams()
  const justUpgraded = params.get('upgraded') === '1'
  const { data: userData, isLoading } = useUserPlan(justUpgraded)
  const [upgrading, setUpgrading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // The offer email links here with ?offer=1: yearly is the discounted one.
  const [yearly, setYearly] = useState(params.get('offer') === '1')

  async function checkout(path: string, body?: unknown) {
    setUpgrading(true)
    setError(null)
    try {
      const res = await apiFetch(path, { method: 'POST', ...(body ? { body: JSON.stringify(body) } : {}) })
      if (!res.ok) throw new Error((await res.json()).error ?? 'Checkout failed')
      const { url } = await res.json()
      // Fire begin_checkout only after Stripe confirmed the session.
      const isTeamCheckout = path.includes('/team')
      const planName = isTeamCheckout ? 'team_lite' : 'personal'
      const billingPeriod = yearly ? 'annual' : 'monthly'
      // value=0 when the trial carries over (first charge is deferred).
      const rawValue = planName === 'team_lite'
        ? (yearly ? 80 : 8)
        : (yearly ? (personalOffer ? 15 : 30) : 3)
      const value = !isTeamCheckout && trialCarriesOver(userData?.trial_ends_at) ? 0 : rawValue
      track('begin_checkout', { plan: planName, billing_period: billingPeriod, value, currency: 'USD' })
      // Store checkout context in sessionStorage for the purchase event on return.
      try {
        sessionStorage.setItem('otpilot_checkout', JSON.stringify({ plan: planName, billing_period: billingPeriod, value }))
      } catch { /* private mode */ }
      window.location.href = url
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Something went wrong')
      setUpgrading(false)
    }
  }
  const handleUpgrade = () => checkout('/billing/checkout', { annual: yearly })

  const [seatMsg, setSeatMsg] = useState<string | null>(null)
  const [confirmingSeat, setConfirmingSeat] = useState(false)
  const [seatBusy, setSeatBusy] = useState(false)
  async function addSeat() {
    setSeatMsg(null); setSeatBusy(true)
    const res = await apiFetch('/billing/extra-seat', { method: 'POST' })
    setSeatBusy(false); setConfirmingSeat(false)
    setSeatMsg(res.ok ? 'Seat added — it may take a moment to reflect.' : 'Could not add a seat.')
  }
  async function manageBilling() {
    setError(null)
    const res = await apiFetch('/billing/portal', { method: 'POST' })
    if (!res.ok) { setError('Could not open the billing portal.'); return }
    const { url } = await res.json()
    window.location.href = url
  }

  const { data: team } = useQuery<{ owner_id: string } | null>({
    queryKey: ['team'],
    queryFn: () => apiFetch('/teams').then((r) => (r.ok ? r.json() : null)),
  })

  const plan = userData?.plan ?? 'free'
  // On the trial `plan` is personal, but subscribing is still open.
  const isTrial = !!userData?.trial_active
  const isPaid = (plan === 'personal' && !isTrial) || plan === 'team_lite' || plan === 'team_pro'
  const trialEnd = isTrial ? userData?.trial_ends_at : null
  const isTeam = plan === 'team_lite' || plan === 'team_pro'
  // Re-rendered when the offer closes, so a page left open doesn't keep
  // showing $15 (the server stops applying it then).
  const [, setOfferTick] = useState(0)
  const offerEnd = userData?.trial_offer_until
  useEffect(() => {
    if (!offerEnd) return
    const ms = Date.parse(offerEnd) - Date.now()
    if (!(ms > 0) || ms > 2 ** 31 - 1) return
    const t = setTimeout(() => setOfferTick((n) => n + 1), ms + 1000)
    return () => clearTimeout(t)
  }, [offerEnd])
  const offerUntil = trialOfferOpen(userData?.trial_offer_until) ? userData!.trial_offer_until! : null
  const personalOffer = !!offerUntil && yearly && !isPaid
  const isOwner = !!team && !!userData && team.owner_id === userData.id
  const isNonOwnerMember = isTeam && !!team && !isOwner

  // Fire purchase event once when returning from a successful Stripe Checkout.
  const purchaseTrackedRef = useRef(false)
  useEffect(() => {
    if (!justUpgraded || purchaseTrackedRef.current) return
    purchaseTrackedRef.current = true
    try {
      const urlParams = new URLSearchParams(window.location.search)
      const sessionId = urlParams.get('session_id') ?? ''
      // Only process if Stripe returned a valid cs_... session id.
      if (!sessionId.startsWith('cs_')) return
      // Deduplicate: don't fire for the same session id twice.
      const SENT_KEY = 'otpilot_purchase_sent'
      let sentIds: string[] = []
      try { sentIds = JSON.parse(localStorage.getItem(SENT_KEY) ?? '[]') } catch { /* ignore */ }
      if (sentIds.includes(sessionId)) return
      const stored = sessionStorage.getItem('otpilot_checkout')
      if (!stored) return
      const { plan: checkoutPlan, billing_period, value } = JSON.parse(stored) as {
        plan: string; billing_period: string; value: number
      }
      track('purchase', {
        transaction_id: sessionId,
        value,
        currency: 'USD',
        plan: checkoutPlan,
        billing_period,
      })
      // Record as sent; keep only last 20 to bound storage.
      sentIds.push(sessionId)
      try { localStorage.setItem(SENT_KEY, JSON.stringify(sentIds.slice(-20))) } catch { /* ignore */ }
      sessionStorage.removeItem('otpilot_checkout')
      // Clean session_id from the URL bar without a navigation.
      const clean = new URLSearchParams(window.location.search)
      clean.delete('session_id')
      const qs = clean.toString()
      history.replaceState(null, '', window.location.pathname + (qs ? '?' + qs : ''))
    } catch { /* ignore */ }
  }, [justUpgraded])

  if (isNonOwnerMember) {
    return (
      <div className="space-y-6">
        <h1 className="text-xl font-bold text-zinc-100">Billing</h1>
        <div className="rounded-2xl border border-white/8 bg-white/[0.03] p-6 text-center space-y-2">
          <p className="text-sm text-zinc-300">You're on a team plan.</p>
          <p className="text-xs text-zinc-500">Billing is managed by your team owner. You can leave the team from the Team page.</p>
        </div>
        {userData?.personal_subscription && (
          <div className="rounded-2xl border border-white/8 bg-white/[0.03] p-5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
            <div>
              <p className="text-sm font-semibold text-zinc-200">Your Personal subscription</p>
              <p className="text-xs text-zinc-500">It keeps running while you're on the team (it's what you go back to if you leave). Update payment or cancel it here.</p>
              {error && <p className="text-xs text-red-400 mt-1">{error}</p>}
            </div>
            <button onClick={manageBilling}
              className="shrink-0 px-4 py-2 rounded-xl bg-white/8 text-white hover:bg-white/12 border border-white/10 text-sm font-semibold">
              Billing portal →
            </button>
          </div>
        )}
      </div>
    )
  }

  const freePlanFeatures = [
    'Unlimited 2FA codes',
    'Unlimited passwords & notes',
    'Auto-fill on any site',
    'Auto-detect 2FA setup',
    'Email code auto-fill',
    'Master password lock',
    'Local encrypted backup',
    'Chrome, Firefox & Edge',
  ]

  const personalFeatures = [
    'Everything in Free',
    'Unlimited AI agent uses',
    'End-to-end encrypted sync',
    'Multi-device, multi-browser',
    'Cloud backup',
  ]

  const teamFeatures = [
    'Everything in Personal',
    '5 seats included',
    'Shared TOTP accounts (end-to-end encrypted)',
    'Invite & revoke access instantly',
    '+$2 / extra seat / month',
  ]

  return (
    <div className="space-y-6">
      <h1 className="text-xl font-bold text-zinc-100">Billing</h1>

      {justUpgraded && (
        <div className="rounded-lg border border-teal-500/30 bg-teal-500/10 px-4 py-3 flex items-center gap-2">
          <svg className="w-4 h-4 text-teal-400 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
          </svg>
          <p className="text-sm text-teal-300">Payment confirmed — you're on the {isTeam ? 'Team' : 'Personal'} plan!</p>
        </div>
      )}

      {error && <p className="text-sm text-red-400">{error}</p>}

      {userData && <TrialCard user={userData} showSubscribe={false} />}

      {offerUntil && !isPaid && (
        <div className="rounded-2xl border border-teal-500/30 bg-teal-500/10 px-5 py-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <p className="text-sm font-semibold text-teal-300">50% off your first year of Personal</p>
            <p className="text-xs text-zinc-400">$15 instead of $30 when you choose yearly, until {formatTrialEnd(offerUntil)}. Applied at checkout, no code needed.</p>
          </div>
          {!yearly && (
            <button onClick={() => setYearly(true)}
              className="shrink-0 px-4 py-2 rounded-xl bg-white/8 text-white hover:bg-white/12 border border-white/10 text-sm font-semibold">
              Show yearly
            </button>
          )}
        </div>
      )}

      {/* Billing-period toggle (applies to Team Lite) */}
      <div className="flex justify-center">
        <div className="inline-flex items-center gap-2 p-1 rounded-xl bg-white/5 border border-white/10">
          <button onClick={() => setYearly(false)}
            className={`px-3 py-1 rounded-lg text-xs font-medium transition-all ${!yearly ? 'bg-white/10 text-white' : 'text-zinc-400 hover:text-white'}`}>
            Monthly
          </button>
          <button onClick={() => setYearly(true)}
            className={`px-3 py-1 rounded-lg text-xs font-medium transition-all flex items-center gap-1.5 ${yearly ? 'bg-white/10 text-white' : 'text-zinc-400 hover:text-white'}`}>
            Yearly <span className="text-[10px] px-1.5 py-0.5 rounded bg-teal-500/20 text-teal-400">Save 2 months</span>
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">

        {/* Free */}
        <PlanCard
          name="Free"
          price="$0"
          priceNote="forever"
          features={freePlanFeatures}
          current={plan === 'free'}
          highlight={false}
          cta={plan === 'free' ? 'Current plan' : null}
          ctaDisabled
        />

        {/* Personal Cloud */}
        <PlanCard
          name="Personal"
          price={yearly ? (personalOffer ? '$15' : '$30') : '$3'}
          priceLabel={personalOffer ? '50% off' : undefined}
          priceNote={yearly ? (personalOffer ? 'first year, then $30/year' : 'per year') : 'per month'}
          features={personalFeatures}
          current={plan === 'personal'}
          highlight={!isPaid}
          cta={isPaid ? (plan === 'personal' ? 'Current plan' : null) : (upgrading ? 'Redirecting to Stripe…' : `${isTrial ? 'Subscribe' : 'Upgrade'} — ${yearly ? (personalOffer ? '$15 first year' : '$30/yr') : '$3/mo'}`)}
          ctaDisabled={isPaid || isLoading}
          onCtaClick={!isPaid ? handleUpgrade : undefined}
          ctaNote={!isPaid
            ? (trialEnd && trialCarriesOver(trialEnd)
              ? `Your trial stays free: the first charge is on ${formatTrialEnd(trialEnd)} · cancel anytime`
              : 'Secure payment via Stripe · cancel anytime')
            : undefined}
        />

        {/* Team Lite */}
        <PlanCard
          name="Team Lite"
          price={yearly ? '$80' : '$8'}
          priceNote={yearly ? 'per workspace / year' : 'per workspace / month'}
          features={teamFeatures}
          current={isTeam}
          highlight={false}
          cta={isTeam ? 'Current plan' : (upgrading ? 'Redirecting to Stripe…' : (yearly ? 'Upgrade — $80/yr' : 'Upgrade — $8/mo'))}
          ctaDisabled={isTeam || isLoading}
          onCtaClick={!isTeam ? () => checkout('/billing/checkout/team', { annual: yearly }) : undefined}
          ctaNote={yearly && !isTeam ? 'Save 2 months vs monthly' : undefined}
        />

      </div>

      <p className="text-xs text-zinc-500">Free includes 10 AI agent uses a month. Personal removes that limit.</p>

      {isOwner && (
        <div className="rounded-2xl border border-white/8 bg-white/[0.03] p-5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <p className="text-sm font-semibold text-zinc-200">Need more seats?</p>
            <p className="text-xs text-zinc-500">Your plan includes 5 seats. Add more for $2/seat/month.</p>
            {seatMsg && <p className="text-xs text-teal-400 mt-1">{seatMsg}</p>}
          </div>
          {confirmingSeat ? (
            <div className="shrink-0 flex flex-col items-end gap-1.5">
              <p className="text-xs text-zinc-400">Add 1 seat for <strong className="text-zinc-200">$2/month</strong> (prorated)?</p>
              <div className="flex gap-2">
                <button onClick={() => setConfirmingSeat(false)} className="px-3 py-1.5 rounded-lg text-xs text-zinc-400 hover:text-zinc-200">Cancel</button>
                <button onClick={addSeat} disabled={seatBusy}
                  className="px-3 py-1.5 rounded-lg bg-teal-500 text-black text-xs font-semibold hover:bg-teal-400 disabled:opacity-50">
                  {seatBusy ? 'Adding…' : 'Confirm — $2/mo'}
                </button>
              </div>
            </div>
          ) : (
            <button onClick={() => { setSeatMsg(null); setConfirmingSeat(true) }}
              className="shrink-0 px-4 py-2 rounded-xl bg-white/8 text-white hover:bg-white/12 border border-white/10 text-sm font-semibold">
              + Add a seat
            </button>
          )}
        </div>
      )}

      {(isPaid || userData?.personal_subscription) && (
        <div className="rounded-2xl border border-white/8 bg-white/[0.03] p-5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <p className="text-sm font-semibold text-zinc-200">Manage subscription</p>
            <p className="text-xs text-zinc-500">
              {isTeam
                ? 'Change or remove seats, update payment, download invoices, or cancel (cancelling dissolves the team).'
                : 'Update payment, download invoices, or cancel your plan.'}
            </p>
          </div>
          <button onClick={manageBilling}
            className="shrink-0 px-4 py-2 rounded-xl bg-white/8 text-white hover:bg-white/12 border border-white/10 text-sm font-semibold">
            Billing portal →
          </button>
        </div>
      )}

      <p className="text-xs text-zinc-600 text-center">
        All plans include a 14-day refund window for technical issues.{' '}
        <a href="/refunds" className="underline hover:text-zinc-400 transition-colors">Refund policy →</a>
      </p>
    </div>
  )
}

function PlanCard({
  name, price, priceLabel, priceNote, badge, features,
  current, highlight, cta, ctaDisabled, onCtaClick, ctaNote,
}: {
  name: string
  price: string
  priceLabel?: string
  priceNote: string
  badge?: string
  features: string[]
  current: boolean
  highlight: boolean
  cta: string | null
  ctaDisabled?: boolean
  onCtaClick?: () => void
  ctaNote?: string
}) {
  return (
    <div className={`relative rounded-2xl p-5 flex flex-col ${
      highlight
        ? 'bg-gradient-to-b from-teal-500/10 to-emerald-500/5 border border-teal-500/30'
        : 'bg-white/[0.03] border border-white/8'
    }`}>
      {badge && (
        <div className="absolute -top-3 left-1/2 -translate-x-1/2">
          <span className="px-3 py-1 rounded-full text-xs font-medium bg-gradient-to-r from-teal-500 to-emerald-500 text-black">
            {badge}
          </span>
        </div>
      )}

      {current && (
        <div className="absolute top-3 right-3">
          <span className="text-xs font-semibold bg-teal-500/15 text-teal-400 border border-teal-500/25 px-2 py-0.5 rounded-full">
            Current plan
          </span>
        </div>
      )}

      <div className="mb-5">
        <h3 className={`font-semibold mb-3 ${highlight ? 'text-teal-300' : 'text-zinc-300'}`}>
          {name}
        </h3>

        {priceLabel && (
          <span className="inline-block text-xs font-semibold uppercase tracking-wider text-teal-400 mb-1.5">
            {priceLabel}
          </span>
        )}
        <div className="flex items-end gap-1.5 mb-1">
          <span className="text-4xl font-bold text-white">{price}</span>
        </div>
        <p className="text-xs text-zinc-500">{priceNote}</p>
      </div>

      <ul className="space-y-2.5 flex-1 mb-6">
        {features.map((f) => (
          <li key={f} className="flex items-start gap-2.5 text-sm text-zinc-300">
            <svg className="w-4 h-4 text-teal-400 mt-0.5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M4.5 12.75l6 6 9-13.5" />
            </svg>
            {f}
          </li>
        ))}
      </ul>

      {cta && (
        <div className="space-y-2">
          <button
            onClick={onCtaClick}
            disabled={ctaDisabled}
            className={`w-full py-2.5 rounded-xl text-sm font-semibold transition-all ${
              ctaDisabled
                ? 'bg-white/4 text-zinc-600 border border-white/5 cursor-not-allowed'
                : highlight
                  ? 'bg-gradient-to-r from-teal-500 to-emerald-500 text-black hover:from-teal-400 hover:to-emerald-400'
                  : 'bg-white/8 text-white hover:bg-white/12 border border-white/10'
            }`}
          >
            {cta}
          </button>
          {ctaNote && <p className="text-xs text-zinc-600 text-center">{ctaNote}</p>}
        </div>
      )}
    </div>
  )
}
