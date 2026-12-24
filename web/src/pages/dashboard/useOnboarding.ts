import { useEffect, useRef, useState } from 'react'
import { findExtension, type FoundExtension } from '../../lib/extensionBridge'
import {
  hideOnboarding, onboardingHidden, onboardingNeeded, onboardingSteps, refreshDue, type OnboardingSteps,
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
  /** When `user` was fetched. */
  updatedAt: number,
): Onboarding {
  const [found, setFound] = useState<{ userId: string; extension: FoundExtension | null }>()
  const [hiddenNow, setHiddenNow] = useState<string>()
  // When the account was last asked for, also by a request that failed.
  const asked = useRef(0)

  const open = !!userId && !!user && onboardingNeeded(user)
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
      if (!refreshDue(Math.max(asked.current, updatedAt))) return
      asked.current = Date.now()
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
  }, [open, userId, refresh, updatedAt])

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
