// Local-only, closed vocabulary. Never insert strings from the page, account,
// browser exceptions or tool arguments into progress or structured diagnostics.
export type LoginStage = 'approval' | 'open_page' | 'find_form' | 'username' | 'password' | 'authenticator' | 'provider' | 'intervention' | 'save_session'
export type HumanStep = 'email' | 'sms' | 'delivered_code' | 'passkey' | 'oauth_consent' | 'captcha'
export type LoginProgress = (stage: LoginStage, intervention?: HumanStep) => void
export type LoginWhy = 'no_answer' | 'no_form' | 'bot_check' | '2fa_step' | 'no_2fa_code' | 'password_not_allowed' | 'still_asking' | 'window_closed' | 'sso_step' | 'code_sent' | 'recovery_code_required' | 'limited' | 'wrong_password' | 'site_error' | 'export_refused' | 'cancelled' | 'expired' | 'grant_changed'
export type DiagnosticReason = LoginWhy | 'browser_error' | 'session_error' | 'approval_not_completed'

const humanAdvice: Record<HumanStep, string> = {
  email: 'Open your own inbox and complete the email step directly on the site. Never share the code or link in chat.',
  sms: 'Complete the text-message step directly on the site. Never share the code in chat.',
  delivered_code: 'Check the destination shown by the site and complete the step yourself. Never share the code or link in chat.',
  passkey: 'Use your own device to complete the passkey or security-key prompt, or choose the authenticator app if the site offers it.',
  oauth_consent: 'Review the permissions on the provider’s page and decide yourself whether to consent.',
  captcha: 'Complete the human check yourself in your browser. Do not retry automatically.',
}

export const humanSuggestion = (step: HumanStep, appVisible = false) => humanAdvice[step]
  + (appVisible && step !== 'passkey' ? ' The page also shows an authenticator-app option; you can choose it yourself.' : '')

const advice: Record<DiagnosticReason, string> = {
  bot_check: humanAdvice.captcha,
  code_sent: humanAdvice.delivered_code,
  approval_not_completed: 'Check the account and any pending permission in OTPilot. Only proceed with the user’s approval.',
  no_answer: 'Check whether the site answered before trying again.',
  no_form: 'Open the saved site yourself and verify where its sign-in form starts.',
  no_2fa_code: 'If the site asks for an authenticator code, check this login’s authenticator setup and this agent’s permission for this login only.',
  '2fa_step': 'Check the verification options on the site. Use the authenticator app only if the site offers it.',
  password_not_allowed: 'Sign in yourself or review this agent’s permission for this login in OTPilot.',
  still_asking: 'Check the sign-in form and saved login before trying again.',
  window_closed: 'Complete sign-in yourself if you still need it.',
  sso_step: 'Open the provider in your own browser and check which step it needs.',
  recovery_code_required: 'Complete recovery yourself; never share a recovery code in chat.',
  limited: 'Wait until the site lifts the sign-in limit. Do not retry automatically.',
  wrong_password: 'Check the saved login in OTPilot before trying again.',
  site_error: 'Check the site in your own browser.',
  browser_error: 'Check the browser and the saved site. Do not retry automatically.',
  session_error: 'Check the private session folder permissions before trying again.',
  export_refused: 'The sign-in ended outside the saved sites. Add the destination to this login\'s saved sites in OTPilot if it belongs to the same app.',
  cancelled: 'The sign-in was cancelled before it finished. Try again if you still need it.',
  expired: 'The agent stopped waiting for the sign-in. Try again if you still need it.',
  grant_changed: 'This agent\'s access to the login changed during the sign-in. Check it in OTPilot, then try again.',
}

export function loginDiagnostic(stage: LoginStage, reason: DiagnosticReason, duration_ms: number, human?: HumanStep, appVisible = false) {
  const visible_state = human ?? (reason === 'no_form' ? 'no_form'
    : reason === 'no_answer' ? 'waiting_for_site'
    : reason === 'no_2fa_code' ? 'authenticator_or_verification'
    : ['wrong_password', 'limited', 'site_error'].includes(reason) ? 'site_error'
    : ['still_asking', 'password_not_allowed'].includes(reason) ? 'sign_in_form'
    : reason === 'recovery_code_required' ? 'recovery_prompt'
    : reason === 'window_closed' ? 'window_closed' : 'unknown')
  return { stage, reason: human ?? reason, duration_ms, visible_state,
    suggestion: human ? humanSuggestion(human, appVisible) : advice[reason] }
}

const stageMessage: Record<LoginStage, string> = {
  approval: 'Checking OTPilot permissions or waiting for approval.',
  open_page: 'Opening the sign-in page.', find_form: 'Looking for the sign-in form.',
  username: 'Waiting for the username step.', password: 'Waiting for the password step.',
  authenticator: 'Waiting for verification.', provider: 'Waiting for the sign-in provider.',
  intervention: 'The site needs your attention in the visible browser. Complete the step yourself.',
  save_session: 'Saving the private session.',
}

export function loginProgress(send: (progress: number, message: string) => void, interval = 5000) {
  let stage: LoginStage = 'approval', human: HumanStep | undefined, sequence = 0
  let stopped = false
  const tick = () => { if (!stopped) send(++sequence, human ? `${stageMessage.intervention} ${humanSuggestion(human)}` : stageMessage[stage]) }
  const timer = setInterval(tick, interval).unref()
  return {
    update(next: LoginStage, step?: HumanStep) {
      stage = next; human = step
      if (step) tick() // don't wait for the next heartbeat when the person is needed
    },
    stop() { stopped = true; clearInterval(timer) },
  }
}
