import type { ReactNode } from 'react'
import InstallExtension from '../../components/InstallExtension'
import { useBrowser } from '../../lib/browser'
import type { OnboardingSteps } from '../../lib/onboarding'

export default function OnboardingCard({ email, steps, onHide }: {
  email: string | undefined
  steps: OnboardingSteps
  onHide: () => void
}) {
  const browser = useBrowser() === 'edge' ? 'Edge' : 'Chrome'
  return (
    <section aria-labelledby="onboarding-title">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 id="onboarding-title" className="text-xl font-bold text-zinc-100">Get OTPilot working in 2 minutes</h1>
          <p className="text-sm text-zinc-500 mt-1">You're signed in as {email}</p>
        </div>
        <button onClick={onHide} className="text-xs text-zinc-500 hover:text-zinc-300">Hide</button>
      </div>
      <ol className="mt-4 rounded-xl border border-zinc-800 bg-zinc-900 px-5 divide-y divide-zinc-800">
        <Step n={1} title={`Add OTPilot to ${browser}`} done={steps.installed} active={steps.next === 1}
          text="It fills your passwords and 2FA codes right on the page."
          action={<InstallExtension location="onboarding" />} />
        <Step n={2} title="Open it and sign in with this email" done={steps.signedIn} active={steps.next === 2}
          text={steps.otherAccount
            ? 'OTPilot is signed in to a different account. Sign out there, then sign in with this email.'
            : 'Click the OTPilot icon next to the address bar.'} />
        <Step n={3} title="Save your first login" done={steps.saved} active={steps.next === 3}
          text="Import from your current password manager, or just sign in to a site. Only logins synced to your account tick this step." />
      </ol>
    </section>
  )
}

function Step({ n, title, text, done, active, action }: {
  n: number
  title: string
  text: string
  done: boolean
  active: boolean
  action?: ReactNode
}) {
  const mark = done ? 'bg-teal-400 border-teal-400 text-zinc-950'
    : active ? 'border-teal-400 text-teal-400'
    : 'border-zinc-700 text-zinc-500'
  return (
    <li className="flex gap-3.5 py-4" aria-current={active ? 'step' : undefined}>
      <span className={`shrink-0 w-7 h-7 rounded-full border grid place-items-center text-xs font-bold ${mark}`}>
        {done ? <><span aria-hidden="true">✓</span><span className="sr-only">Done</span></> : n}
      </span>
      <div>
        <p className={`text-sm font-semibold ${active ? 'text-zinc-100' : 'text-zinc-400'}`}>{title}</p>
        {!done && <p className="text-sm text-zinc-500">{text}</p>}
        {active && action && <div className="mt-2.5">{action}</div>}
      </div>
    </li>
  )
}
