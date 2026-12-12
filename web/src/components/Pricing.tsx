import { useState } from 'react'
import { useBrowser, browserMeta } from '../lib/browser'
import { FREE_AGENTS_LABEL, AUDIT_RETENTION_DAYS } from '../lib/agents'
import { track } from '../lib/analytics'

// A plan line; `isNew` adds the NEW tag (features of the latest release).
type Feature = string | { text: string; isNew: true; href?: string }

export default function Pricing() {
  const [yearly, setYearly] = useState(false)
  const { name: browserLabel, available: browserAvailable, href: browserHref } = browserMeta[useBrowser()]

  const plans: {
    name: string
    price: string
    priceNote: string
    annualEquiv?: string
    description: string
    cta: string
    ctaHref: string
    ctaExternal: boolean
    ctaDisabled?: boolean
    highlight: boolean
    badge?: string
    features: Feature[]
  }[] = [
    {
      name: 'Free',
      price: '$0',
      priceNote: 'forever',
      description: 'Unlimited passwords, 2FA codes and items on one browser. AI agents: 1 agent, 10 uses a month.',
      cta: browserAvailable ? `Add to ${browserLabel}` : 'Add to Chrome',
      ctaHref: browserAvailable ? browserHref! : 'https://chromewebstore.google.com/detail/otpilot/mbfpjhjhcmgcchnnnnjcdblkbjifgjpk',
      ctaExternal: true,
      highlight: false,
      features: [
        'Unlimited 2FA codes',
        'Unlimited passwords, notes & other items',
        'Auto-fill passwords and 2FA codes',
        'Password generator',
        'Email code auto-fill',
        'Import from other password managers',
        'Master password lock',
        { text: `AI agents: ${FREE_AGENTS_LABEL}`, isNew: true, href: '/ai-agents' },
        `Audit log retention: ${AUDIT_RETENTION_DAYS.free} days`,
      ],
    },
    {
      name: 'Personal',
      price: yearly ? '$30' : '$3',
      priceNote: yearly ? 'per year' : 'per month',
      annualEquiv: yearly ? 'Save 2 months vs monthly' : undefined,
      description: 'Sync across devices, unlimited AI agent uses. Start with a free 30-day trial, no card.',
      cta: 'Start 30-day free trial',
      ctaHref: '/dashboard/billing',
      ctaExternal: false,
      highlight: true,
      badge: 'Most popular',
      features: [
        'Everything in Free',
        'End-to-end encrypted sync',
        'Multi-device, multi-browser',
        'Cloud backup',
        { text: 'Unlimited AI agent uses', isNew: true, href: '/ai-agents' },
        `Audit log retention: ${AUDIT_RETENTION_DAYS.personal} days`,
        'Cancel anytime',
      ],
    },
    {
      name: 'Team Lite',
      price: yearly ? '$80' : '$8',
      priceNote: yearly ? 'per workspace / year' : 'per workspace / month',
      annualEquiv: yearly ? 'Save 2 months vs monthly' : undefined,
      description: 'Shared passwords and 2FA for small teams and startups.',
      cta: 'Get Team',
      ctaHref: '/dashboard/billing',
      ctaExternal: false,
      highlight: false,
      features: [
        'Everything in Personal',
        '5 seats included',
        'Shared collections (end-to-end encrypted)',
        'Share a 2FA code without revealing its secret',
        'View / edit / manage permissions',
        'Invite & revoke access instantly',
        { text: 'Unlimited AI agents for every member', isNew: true, href: '/ai-agents' },
        `Audit log retention: ${AUDIT_RETENTION_DAYS.team} days`,
        '+$2 / extra seat / month',
      ],
    },
  ]

  return (
    <section id="pricing" className="py-24 px-6 border-t border-white/5">
      <div className="max-w-6xl mx-auto">
        <div className="text-center mb-12">
          <h2 className="text-3xl md:text-4xl font-bold text-white mb-4 tracking-tight">
            Simple, honest pricing
          </h2>
          <p className="text-zinc-400 mb-8">
            Start free. Upgrade when you need more.
          </p>

          {/* Monthly / yearly — Personal and Team */}
          <div className="inline-flex items-center gap-3 p-1 rounded-xl bg-white/5 border border-white/10">
            <button
              onClick={() => setYearly(false)}
              className={`px-4 py-1.5 rounded-lg text-sm font-medium transition-all ${
                !yearly ? 'bg-white/10 text-white' : 'text-zinc-400 hover:text-white'
              }`}
            >
              Monthly
            </button>
            <button
              onClick={() => setYearly(true)}
              className={`px-4 py-1.5 rounded-lg text-sm font-medium transition-all flex items-center gap-2 ${
                yearly ? 'bg-white/10 text-white' : 'text-zinc-400 hover:text-white'
              }`}
            >
              Yearly
              <span className="text-xs px-1.5 py-0.5 rounded-md bg-teal-500/20 text-teal-400">
                Save 2 months
              </span>
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
          {plans.map((plan) => (
            <div
              key={plan.name}
              className={`relative rounded-2xl p-6 flex flex-col ${
                plan.highlight
                  ? 'bg-gradient-to-b from-teal-500/10 to-emerald-500/5 border border-teal-500/30'
                  : 'bg-white/[0.03] border border-white/8'
              }`}
            >
              {plan.badge && (
                <div className="absolute -top-3 left-1/2 -translate-x-1/2">
                  <span className="px-3 py-1 rounded-full text-xs font-medium bg-gradient-to-r from-teal-500 to-emerald-500 text-black">
                    {plan.badge}
                  </span>
                </div>
              )}

              <div className="mb-6">
                <h3 className={`font-semibold mb-3 ${plan.highlight ? 'text-teal-300' : 'text-zinc-300'}`}>
                  {plan.name}
                </h3>

                {/* Price block */}
                <div className="flex items-end gap-1.5 mb-1">
                  <span className="text-4xl font-bold text-white">{plan.price}</span>
                </div>

                <p className="text-xs text-zinc-500">{plan.priceNote}</p>
                {plan.annualEquiv && (
                  <p className="text-xs text-teal-400/70 mt-0.5">{plan.annualEquiv}</p>
                )}

                <p className="text-sm text-zinc-400 mt-3 leading-relaxed">{plan.description}</p>
              </div>

              <ul className="space-y-2.5 flex-1 mb-8">
                {plan.features.map((f) => {
                  const text = typeof f === 'string' ? f : f.text
                  return (
                    <li key={text} className="flex items-start gap-2.5 text-sm text-zinc-300">
                      <svg className="w-4 h-4 text-teal-400 mt-0.5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M4.5 12.75l6 6 9-13.5" />
                      </svg>
                      {typeof f === 'string' ? f : (
                        <span>
                          {f.href ? <a href={f.href} className="hover:text-white underline decoration-violet-400/40 underline-offset-2">{text}</a> : text}
                          <span className="ml-2 align-middle px-1.5 py-px rounded bg-violet-400 text-black text-[9px] font-bold tracking-wider">NEW</span>
                        </span>
                      )}
                    </li>
                  )
                })}
              </ul>

              {plan.ctaDisabled ? (
                <span className="w-full py-2.5 rounded-xl text-sm font-semibold text-center bg-white/4 text-zinc-600 border border-white/5 cursor-not-allowed block">
                  {plan.cta}
                </span>
              ) : (
                <a
                  href={plan.ctaHref!}
                  target={plan.ctaExternal ? '_blank' : undefined}
                  rel={plan.ctaExternal ? 'noopener noreferrer' : undefined}
                  onClick={plan.ctaExternal ? () => track('extension_install_click', { location: 'pricing' }) : undefined}
                  className={`w-full py-2.5 rounded-xl text-sm font-semibold text-center transition-all block ${
                    plan.highlight
                      ? 'bg-gradient-to-r from-teal-500 to-emerald-500 text-black hover:from-teal-400 hover:to-emerald-400'
                      : 'bg-white/8 text-white hover:bg-white/12 border border-white/10'
                  }`}
                >
                  {plan.cta}
                </a>
              )}
            </div>
          ))}
        </div>

        <p className="text-center text-xs text-zinc-600 mt-8">
          Paid plans renew automatically and can be cancelled anytime. 14-day refund window for technical issues.{' '}
          <a href="/refunds" className="underline hover:text-zinc-400 transition-colors">Refund policy →</a>
        </p>
      </div>
    </section>
  )
}
