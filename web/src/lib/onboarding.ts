// Getting a new account to a working OTPilot, in the same three steps as the
// welcome email: add it to the browser, sign in to it, save a first login.
import { browserMeta, type Browser } from './browser'
import type { FoundExtension } from './extensionBridge'
import type { UserData } from './plan'

export type OnboardingSteps = {
  installed: boolean
  signedIn: boolean
  saved: boolean
  /** The step to do now (the first not done), or null when all are. */
  next: 1 | 2 | 3 | null
  /** The extension here is signed in to another account. */
  otherAccount: boolean
}

type Account = Pick<UserData, 'devices_count' | 'accounts_count' | 'has_saved_items'>

function hasSaved(user: Account) {
  return user.has_saved_items ?? user.accounts_count > 0
}

/** Nothing left to do, known from the account alone (no need to ask the extension). */
export function onboardingDone(user: Account) {
  return user.devices_count > 0 && hasSaved(user)
}

export function onboardingSteps(user: Account, extension: FoundExtension | null): OnboardingSteps {
  // A registered device means the extension signed in somewhere, maybe not here.
  const device = user.devices_count > 0
  const installed = device || !!extension
  const signedIn = device || extension?.account === 'same'
  const saved = hasSaved(user)
  return {
    installed,
    signedIn,
    saved,
    next: !installed ? 1 : !signedIn ? 2 : !saved ? 3 : null,
    otherAccount: !signedIn && extension?.account === 'other',
  }
}

export type InstallTarget =
  | { kind: 'store'; name: string; href: string }
  /** A desktop browser OTPilot doesn't run in. */
  | { kind: 'unsupported' }
  | { kind: 'mobile' }

export function installTarget(browser: Browser, mobile: boolean): InstallTarget {
  if (mobile) return { kind: 'mobile' }
  const { name, available, href } = browserMeta[browser]
  return available && href ? { kind: 'store', name, href } : { kind: 'unsupported' }
}

// "Hide" on the card, remembered per account in this browser. Storage may be
// blocked: the card then just comes back.
const hiddenKey = (userId: string) => `onboarding-hidden:${userId}`

export function onboardingHidden(userId: string): boolean {
  try { return localStorage.getItem(hiddenKey(userId)) === '1' } catch { return false }
}

export function hideOnboarding(userId: string) {
  try { localStorage.setItem(hiddenKey(userId), '1') } catch { /* blocked */ }
}
