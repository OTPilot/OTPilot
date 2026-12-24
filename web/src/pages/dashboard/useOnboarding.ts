import { useEffect, useState } from 'react'
import { findExtension, type FoundExtension } from '../../lib/extensionBridge'
import {
  hideOnboarding, onboardingDone, onboardingHidden, onboardingSteps, type OnboardingSteps,
} from '../../lib/onboarding'
import type { UserData } from '../../lib/plan'

/** Whether the getting-started card shows. `checking` until it's known, so
 *  nothing is drawn and then taken away. */
export type Onboarding =
  | { status: 'checking' }
  | { status: 'over' }
  | { status: 'show'; steps: OnboardingSteps; hide: () => void }

export function useOnboarding(
  userId: string | undefined,
  user: UserData | undefined,
  refresh: (options: { cancelRefetch: boolean }) => unknown,
): Onboarding {
  const [found, setFound] = useState<{ userId: string; extension: FoundExtension | null }>()
  const [hiddenNow, setHiddenNow] = useState<string>()

  const open = !!userId && !!user && !onboardingDone(user)
    && hiddenNow !== userId && !onboardingHidden(userId)

  // Ask the extension now, and again when the user comes back to the tab
  // (from the store, or from signing in there).
  useEffect(() => {
    if (!open) return
    let live = true
    const check = () => {
      findExtension(userId).then((extension) => { if (live) setFound({ userId, extension }) })
    }
    const back = () => {
      if (document.visibilityState !== 'visible') return
      check()
      // Focus and visibility both fire: one request.
      refresh({ cancelRefetch: false })
    }
    check()
    window.addEventListener('focus', back)
    document.addEventListener('visibilitychange', back)
    return () => {
      live = false
      window.removeEventListener('focus', back)
      document.removeEventListener('visibilitychange', back)
    }
  }, [open, userId, refresh])

  if (!userId || !user) return { status: 'checking' }
  if (!open) return { status: 'over' }
  if (found?.userId !== userId) return { status: 'checking' }
  const steps = onboardingSteps(user, found.extension)
  if (!steps.next) return { status: 'over' }
  return {
    status: 'show',
    steps,
    hide: () => { hideOnboarding(userId); setHiddenNow(userId) },
  }
}
