// Local-only, closed vocabulary. Never insert strings from the page, account,
// browser exceptions or tool arguments into progress or structured diagnostics.
export type LoginStage = 'approval' | 'open_page' | 'find_form' | 'username' | 'password' | 'authenticator' | 'provider' | 'intervention' | 'save_session' | 'finishing'
export type HumanStep = 'email' | 'sms' | 'delivered_code' | 'phone_approval' | 'passkey' | 'oauth_consent' | 'captcha'
export type LoginProgress = (stage: LoginStage, intervention?: HumanStep, request?: string) => void
export type LoginWhy = 'no_answer' | 'no_form' | 'bot_check' | '2fa_step' | 'no_2fa_code' | 'password_not_allowed' | 'still_asking' | 'window_closed' | 'sso_step' | 'code_sent' | 'recovery_code_required' | 'limited' | 'wrong_password' | 'site_error' | 'export_refused' | 'cancelled' | 'expired' | 'grant_changed'
export type DiagnosticReason = LoginWhy | 'browser_error' | 'session_error' | 'session_save_error' | 'approval_not_completed'
/** What the page still showed when a sign-in stopped without a known human step (closed vocabulary). */
export type StillShowing = 'password_form' | 'username_form' | 'code_form' | 'bot_check' | 'second_step' | 'site_unreachable'

/** The kind of step a person has to complete, for the agent (never page text). */
export const humanStepName: Record<HumanStep, string> = {
  email: 'a device verification: a code or link the site sent by email',
  sms: 'a device verification: a code the site sent by text message',
  delivered_code: 'a device verification: a code or approval the site sent to the user',
  phone_approval: 'an approval on the user\'s phone',
  passkey: 'a passkey or security key',
  oauth_consent: 'the sign-in provider\'s consent screen',
  captcha: 'a bot check (captcha)',
}

/** What the page still showed, for the agent. */
export const stillShowingName: Record<StillShowing, string> = {
  password_form: 'the password form (the password was probably rejected)',
  username_form: 'the username step (the username was not accepted)',
  code_form: 'the 2FA code field (the code was not accepted, or the saved authenticator doesn\'t match)',
  bot_check: 'a bot check (captcha)',
  second_step: 'a 2FA step OTPilot cannot complete (no authenticator code available)',
  site_unreachable: 'no page: the browser could not open the site',
}

const stillAdvice: Record<StillShowing, string> = {
  password_form: 'Ask the user to check the saved password in OTPilot, or to sign in themselves. Do not retry automatically.',
  username_form: 'Ask the user to check the saved username in OTPilot, or to sign in themselves.',
  code_form: 'Ask the user to check this login\'s authenticator setup in OTPilot, or to complete the step themselves.',
  bot_check: 'Ask the user to complete the bot check themselves. Do not retry automatically.',
  second_step: 'Ask the user to complete the verification themselves, or to review this login\'s authenticator setup in OTPilot.',
  site_unreachable: 'Check that the site is running and that the saved address is right. Do not retry automatically.',
}

/** Why the browser could not open a page (Playwright's net::ERR_… codes), closed vocabulary. */
export type NetFailure = 'connection_refused' | 'name_not_resolved' | 'timed_out' | 'connection_reset' | 'address_unreachable' | 'tls_error' | 'network_error'

export const netFailureName: Record<NetFailure, string> = {
  connection_refused: 'connection refused',
  name_not_resolved: 'the address could not be resolved',
  timed_out: 'it timed out',
  connection_reset: 'the connection was closed',
  address_unreachable: 'the address is unreachable',
  tls_error: 'a TLS/certificate error',
  network_error: 'a network error',
}

/** A navigation error's category, or null when it isn't a network failure. Only the code is read. */
export function netFailure(e: unknown): NetFailure | null {
  const m = e instanceof Error ? `${e.name} ${e.message.split(/\n?\s*Call log:/)[0]}` : String(e)
  const code = /net::(ERR_[A-Z_]+)/.exec(m)?.[1]
  if (!code) return /^TimeoutError\b/.test(m) && /page\.goto:/.test(m) ? 'timed_out' : null
  if (code === 'ERR_CONNECTION_REFUSED') return 'connection_refused'
  if (/^ERR_NAME_(?:NOT_RESOLVED|RESOLUTION_FAILED)$/.test(code)) return 'name_not_resolved'
  if (/^ERR_(?:CONNECTION_)?TIMED_OUT$/.test(code)) return 'timed_out'
  if (/^ERR_(?:CONNECTION_RESET|CONNECTION_CLOSED|CONNECTION_ABORTED|EMPTY_RESPONSE)$/.test(code)) return 'connection_reset'
  if (/^ERR_(?:ADDRESS_UNREACHABLE|ADDRESS_INVALID|INTERNET_DISCONNECTED|NETWORK_CHANGED)$/.test(code)) return 'address_unreachable'
  if (/^ERR_(?:SSL_|CERT_|BAD_SSL)/.test(code)) return 'tls_error'
  if (/^ERR_(?:HTTP_RESPONSE_CODE_FAILURE|BLOCKED|ABORTED)/.test(code)) return null
  return 'network_error'
}

/** The note for a page that still shows `still` once OTPilot stopped (`waited`: a visible window waited for the person). */
export function stillNote(still: StillShowing, waited: boolean): string {
  return `The site still shows ${stillShowingName[still]}${waited ? ' after the window OTPilot opened waited for the user' : ''}. ${stillAdvice[still]}`
}

/** The note for a site the browser could not open: the address tried (origin + path, never a query) and why. */
export function unreachableNote(address: string, why: NetFailure, local: boolean): string {
  return `Could not open ${address} (${netFailureName[why]}). ${local ? 'Start the site, or check' : 'Check that the site is up and'} the saved address in OTPilot. OTPilot did not fill in credentials.`
}

const humanAdvice: Record<HumanStep, string> = {
  email: 'Open your own inbox and complete the email step directly on the site. Never share the code or link in chat.',
  sms: 'Complete the text-message step directly on the site. Never share the code in chat.',
  delivered_code: 'Check the destination shown by the site and complete the step yourself. Never share the code or link in chat.',
  phone_approval: 'Approve the sign-in on your phone. If it asks for a number, it is the one shown in the browser window.',
  passkey: 'Use your own device to complete the passkey or security-key prompt, or choose the authenticator app if the site offers it.',
  oauth_consent: 'Review the permissions on the provider’s page and decide yourself whether to consent.',
  captcha: 'Complete the human check yourself in your browser. Do not retry automatically.',
}

export const humanSuggestion = (step: HumanStep, appVisible = false) => humanAdvice[step]
  + (appVisible && step !== 'passkey' ? ' The page also shows an authenticator-app option; you can choose it yourself.' : '')

/** The diagnostic's next step when the answer already lists what to tell the user. */
export const TOLD = 'Relay the "Tell the user" steps above. Never ask for a code or link in chat.'

const advice: Record<DiagnosticReason, string> = {
  bot_check: humanAdvice.captcha,
  code_sent: humanAdvice.delivered_code,
  approval_not_completed: 'Check the account and any pending permission in OTPilot. Only proceed with the user’s approval.',
  no_answer: 'Check whether the site answered before trying again.',
  no_form: 'Open the saved site yourself and verify where its sign-in form starts.',
  no_2fa_code: 'If the site asks for an authenticator code, check this login’s authenticator setup and this agent’s permission for this login only.',
  '2fa_step': 'Check the verification options on the site. Use the authenticator app only if the site offers it.',
  password_not_allowed: 'This agent’s copy of the login holds no password. If the user signs in to this site with Google or GitHub, ask them to allow “Sign in with” that provider in this agent’s access. Otherwise, ask them to save the password in this login in OTPilot.',
  still_asking: 'Check the sign-in form and saved login before trying again.',
  window_closed: 'Complete sign-in yourself if you still need it.',
  sso_step: 'Ask the user to make the change in OTPilot described above. If the sign-in stopped on the provider’s own page instead, ask them to complete that step there.',
  recovery_code_required: 'Complete recovery yourself; never share a recovery code in chat.',
  limited: 'Wait until the site lifts the sign-in limit. Do not retry automatically.',
  wrong_password: 'Check the saved login in OTPilot before trying again.',
  site_error: 'Check the site in your own browser.',
  browser_error: 'Check the browser and the saved site. Do not retry automatically.',
  session_error: 'Check what the message says about the private session folder before trying again.',
  session_save_error: 'Ask the user to check what the message says before signing in again.',
  export_refused: 'The sign-in ended outside the saved sites. Add the destination to this login\'s saved sites in OTPilot if it belongs to the same app.',
  cancelled: 'The sign-in was cancelled before it finished. Try again if you still need it.',
  expired: 'The agent stopped waiting for the sign-in. Try again if you still need it.',
  grant_changed: 'This agent\'s access to the login changed during the sign-in. Check it in OTPilot, then try again.',
}

export function loginDiagnostic(stage: LoginStage, reason: DiagnosticReason, duration_ms: number, human?: HumanStep, appVisible = false, still?: StillShowing) {
  const visible_state = human ?? still ?? (reason === 'no_form' ? 'no_form'
    : reason === 'no_answer' ? 'waiting_for_site'
    : reason === 'no_2fa_code' ? 'authenticator_or_verification'
    : ['wrong_password', 'limited', 'site_error'].includes(reason) ? 'site_error'
    : ['still_asking', 'password_not_allowed'].includes(reason) ? 'sign_in_form'
    : reason === 'recovery_code_required' ? 'recovery_prompt'
    : reason === 'window_closed' ? 'window_closed' : 'unknown')
  return { stage, reason: human ?? reason, duration_ms, visible_state,
    suggestion: human ? humanSuggestion(human, appVisible) : still ? stillAdvice[still] : advice[reason] }
}

/**
 * The diagnostic as one line of the answer's text: some clients (Claude Code)
 * show an agent only the text of a failed tool call, never its structured
 * content. Fixed words only: nothing from the page or the account.
 */
export function diagnosticLine(d: { stage?: unknown; reason?: unknown; visible_state?: unknown; suggestion?: unknown }): string {
  const word = (v: unknown, allowed: string[]) => typeof v === 'string' && allowed.includes(v) ? v : 'unknown'
  const humans = Object.keys(humanStepName)
  const visible = [...humans, ...Object.keys(stillShowingName), 'no_form', 'waiting_for_site', 'authenticator_or_verification',
    'site_error', 'sign_in_form', 'recovery_prompt', 'window_closed']
  const suggestions = [TOLD, ...Object.values(advice), ...Object.values(stillAdvice),
    ...humans.flatMap(k => [humanSuggestion(k as HumanStep), humanSuggestion(k as HumanStep, true)])]
  const next = typeof d.suggestion === 'string' && suggestions.includes(d.suggestion) ? d.suggestion : 'Ask the user to check the sign-in.'
  return `[stage=${word(d.stage, Object.keys(stageMessage))} reason=${word(d.reason, [...humans, ...Object.keys(advice)])} visible_state=${word(d.visible_state, visible)}] Next: ${next}`
}

const stageMessage: Record<LoginStage, string> = {
  approval: 'Checking OTPilot permissions or waiting for approval.',
  open_page: 'Opening the sign-in page.', find_form: 'Looking for the sign-in form.',
  username: 'Waiting for the username step.', password: 'Waiting for the password step.',
  authenticator: 'Waiting for verification.', provider: 'Waiting for the sign-in provider.',
  intervention: 'The site needs your attention in the visible browser. Complete the step yourself.',
  save_session: 'Saving the private session.',
  finishing: 'The browser has closed. Finishing the sign-in report.',
}

/** What a sign-in waits on the person for, in the progress message and in a pending answer alike. */
export const waitingFor = (step: HumanStep) => `The user must act in the open browser window now: ${humanStepName[step]}. Tell them right away; OTPilot waits a short while and never does that step. ${humanSuggestion(step)}`
/** The same, for a request waiting in the extension (fixed words and what is asked). */
export const approvalWait = (what: string) => `Tell the user now: approve ${what} in OTPilot (the browser extension → Agents → Requests). The sign-in waits a short while and goes on by itself.`

export function loginProgress(send: (progress: number, message: string) => void, interval = 5000) {
  let stage: LoginStage = 'approval', human: HumanStep | undefined, sequence = 0
  let stopped = false, waiting: string | undefined
  const tick = () => { if (!stopped) send(++sequence, human ? `${stageMessage.intervention} The page asks for ${humanStepName[human]}. ${waitingFor(human)}${waiting ? ` ${waiting}` : ''}` : waiting ?? stageMessage[stage]) }
  const timer = setInterval(tick, interval).unref()
  return {
    update(next: LoginStage, step?: HumanStep, request?: string) {
      stage = next; human = step; waiting = request
      if (step || request) tick() // don't wait for the next heartbeat when the person is needed
    },
    stop() { stopped = true; clearInterval(timer) },
  }
}
