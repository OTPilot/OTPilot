// What a sign-in that stopped can still do: the methods the page offered and
// the steps the agent relays to the user. Closed vocabulary only: nothing
// from the page or the account goes into any of it.

export type Method = 'password' | 'google' | 'github' | 'apple' | 'microsoft' | 'email_code' | 'sms_code' | 'authenticator' | 'passkey'
export type MethodState = 'tried' | 'not_allowed' | 'needs_account' | 'needs_password' | 'needs_person' | 'unsupported'
export type MethodOption = { method: Method; state: MethodState }

/** What `browserLogin` saw: methods the pages showed, the ones it used, and whether anything says to stop trying. */
export type SignInMethods = {
  offered: Method[]
  tried: Method[]
  /** A captcha or a limit on sign-ins: nothing else is tried or suggested to retry. */
  halted: boolean
  /** It stopped on the provider's own pages. */
  atProvider?: boolean
  /** A username was submitted on its own (never submitted again by this call). */
  usernameSent?: boolean
  /** Stopped for lack of an account or password the user can add. */
  missing?: boolean
}

type Provider = 'google' | 'github'
const NAMES: Record<Provider, string> = { google: 'Google', github: 'GitHub' }

export type HelpContext = SignInMethods & {
  /** The step a person has to complete, when the page showed one. */
  intervention?: string
  why?: string
  /** The opened copy of the login holds a password / a 2FA secret. */
  hasPassword: boolean
  hasTotp: boolean
  /** Providers the login's grant allows, and those with exactly one usable account. */
  allowed: Provider[]
  accounts: Provider[]
  /** Providers with several usable accounts: OTPilot never picks one. */
  several: Provider[]
  /** This call already showed a window; this machine can show one. */
  shown: boolean
  screen: boolean
}

/** The stops the user can do something about. */
const HELPED = new Set(['code_sent', '2fa_step', 'sso_step', 'wrong_password', 'password_not_allowed', 'bot_check'])

const AGAIN = ' (on the Free plan that is another use)'
const windowStep = (what: 'code' | 'phone' | 'passkey' | 'captcha' | 'provider') => ({
  phone: 'Ask the user if they can approve the sign-in on their phone now. If yes, call browser_login again with show_browser: true: a window opens on their computer (it shows any number to match) and waits up to 3 minutes for the approval',
  code: 'Ask the user if they can type the code now. If yes, call browser_login again with show_browser: true: a window opens on their computer and waits up to 3 minutes for them to enter it there. Never in the chat',
  passkey: 'Ask the user if they can use their passkey or security key now. If yes, call browser_login again with show_browser: true: a window opens on their computer and waits up to 3 minutes. That browser may not reach every passkey',
  captcha: 'Ask the user if they can complete the check now. If yes, call browser_login again with show_browser: true: a window opens on their computer and waits up to 3 minutes for them',
  provider: 'Ask the user if they can finish the step now. If yes, call browser_login again with show_browser: true: a window opens on their computer and waits up to 3 minutes for them',
}[what] + AGAIN + '.')

export function signInHelp(c: HelpContext): { options: MethodOption[]; steps: string[]; remarks: string[] } | null {
  if (!c.why || !HELPED.has(c.why)) return null
  const stop = c.intervention
  const code = stop === 'email' || stop === 'sms' || stop === 'delivered_code'
  const offered = new Set<Method>([...c.offered, ...c.tried])
  if (code) offered.add(stop === 'sms' ? 'sms_code' : 'email_code')
  if (stop === 'passkey') offered.add('passkey')
  const state = (m: Method): MethodState => {
    if (m === 'apple' || m === 'microsoft') return 'unsupported'
    if (m === 'email_code' || m === 'sms_code' || m === 'passkey') return 'needs_person'
    if (c.tried.includes(m)) return 'tried'
    if (m === 'password') return c.hasPassword ? 'needs_person' : 'needs_password'
    if (m === 'authenticator') return c.hasTotp ? 'needs_person' : 'not_allowed'
    return !c.allowed.includes(m) ? 'not_allowed' : !c.accounts.includes(m) ? 'needs_account' : 'needs_person'
  }
  const options = [...offered].map(method => ({ method, state: state(method) }))

  const steps: string[] = []
  const remarks: string[] = []
  // A step in a window OTPilot opens. A limit on sign-ins: waiting is all there is.
  const kind = code ? 'code' : stop === 'phone_approval' ? 'phone' : stop === 'passkey' ? 'passkey' : stop === 'captcha' || c.why === 'bot_check' ? 'captcha'
    : c.why === 'sso_step' && !c.missing && (stop === 'oauth_consent' || c.tried.some(m => m === 'google' || m === 'github')) ? 'provider' : null
  if (kind && c.screen && !c.shown) steps.push(windowStep(kind))
  else if (kind && c.screen) steps.push(`The window OTPilot opened waited and the step wasn't completed. If the user is ready now, call browser_login again with show_browser: true${AGAIN}.`)
  else if (kind) remarks.push('This machine has no screen, so nobody can complete that step in OTPilot\'s browser.')
  for (const o of options) {
    if (o.method !== 'google' && o.method !== 'github') continue
    const name = NAMES[o.method]
    if (c.several.includes(o.method)) steps.push(`Ask the user to leave this agent only one ${name} login (OTPilot → Agents → this agent): it may use several and OTPilot doesn't pick one.`)
    else if (o.state === 'not_allowed') steps.push(`Ask the user to open OTPilot → Agents → this agent → this login → More options, allow "Sign in with ${name}", and give this agent their ${name} login (+ Add account).`)
    else if (o.state === 'needs_account') steps.push(`Ask the user to give this agent their ${name} login (OTPilot → Agents → this agent → + Add account).`)
  }
  if (c.why === 'wrong_password') steps.push('Ask the user to check the password saved in this login in OTPilot (Vault → this login → Edit).')
  else if (!c.hasPassword && (offered.has('password') || c.why === 'password_not_allowed')) steps.push('Ask the user to save the site\'s password in this login in OTPilot (Vault → this login → Edit).')
  if (code) {
    if (!c.hasTotp) steps.push('If the site lets the user turn on an authenticator app, saving its key in this login in OTPilot may avoid a code each time.')
    remarks.push('Each sign-in starts in a clean browser, so the site may ask for a code again.')
  }
  if (offered.has('apple')) remarks.push('Sign in with Apple isn\'t supported yet.')
  if (offered.has('microsoft')) remarks.push('Sign in with Microsoft isn\'t supported yet.')
  return { options, steps: c.halted && c.why !== 'bot_check' ? [] : steps.slice(0, 3), remarks }
}

/** The line the agent relays. */
export function tellTheUser(help: { steps: string[]; remarks: string[] }): string {
  const steps = help.steps.length ? `Tell the user: ${help.steps.map((s, i) => `${i + 1}. ${s}`).join(' ')}` : ''
  return [steps && `A person is needed: tell the user now, before doing anything else; don't carry on silently. ${steps}`, ...help.remarks].filter(Boolean).join(' ')
}
