// The MCP server: the only way an agent reaches OTPilot. No tool returns a
// password, a 2FA code or any other value: they use them and return results.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
// Tool inputs stay on zod's v3 API (shipped inside zod 4): the v4 one changes
// their JSON schemas (no additionalProperties: false) and what they accept (a
// stricter uuid). The SDK takes either.
import { z } from 'zod/v3'
import { randomUUID } from 'node:crypto'
import { setTimeout as pause } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { performance } from 'node:perf_hooks'
import { TOLD, approvalWait, waitingFor, diagnosticLine, humanStepName, loginDiagnostic, loginProgress, type DiagnosticReason, type HumanStep, type LoginStage } from './loginFeedback.js'
import { Api, ApiError, unreachable, VERSION } from './api.js'
import { allowPath, signInHelp, tellTheUser, UI, type MethodOption } from './loginOptions.js'
import { AccessChanged, browserLogin, screen, loginUrl, NoBrowser, NoSessionDir, SignInRefused, NPM_RECOVERY_ORIGIN, ownProviderOf, SSO_PROVIDERS, type LoginWhy, type SsoProvider } from './browser.js'
import { openRetry, allows, outdated, fieldValue, fileField, listGrants, loadGrants, matchGrant, MissingField, needText, NotOpened, openGrants, PendingApproval, scopeText, waitForAnswer, type Approvals, type Grant, type Need } from './grants.js'
import { jobTimes, LoginJobs, TryAgain, type LoginJob, type Outcome, type Publisher, type WaitResult } from './loginJobs.js'
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js'
import type { ServerNotification, ServerRequest } from '@modelcontextprotocol/sdk/types.js'
import type { StorageState } from './sessionPolicy.js'
import { agentSessionDir, purgeExpired, retireSession, saveCode, startSessionCleanup, sweepCondemned, writeSessionAtomic, SESSION_TTL_MS, type SaveCode } from './sessionStore.js'
import { redact } from './redact.js'
import { noteSecrets, safeMessage, withSecrets } from './secrets.js'
import { fileSecrets, resolveAllowed, runCommand, writeTempFiles } from './run.js'
import { Vault, VaultCrypto, type EncryptedRecord, type VaultItem } from './extension.js'
import { unwrap } from './ecies.js'
import type { Credentials } from './store.js'

export { VERSION }

/** What this MCP runs on, reported with each session (`win32 x64 · Node 22.12.0`). */
export const PLATFORM = `${process.platform} ${process.arch} · Node ${process.versions.node}`

export const INSTRUCTIONS = `OTPilot lets you use the user's accounts (passwords, 2FA codes, other fields) without handing them to you: no tool returns one.
- Never ask the user to paste a password, a 2FA code or a secret into the chat: use OTPilot instead.
- list_accounts shows the accounts the user allowed you. To use another one, call request_access; the user approves it in the OTPilot browser extension. browser_login and run ask by themselves when an account isn't allowed yet, or doesn't allow what they need (its sign-in, its 2FA code, a field): the user sees the request in OTPilot.
- browser_login uses what the account allows before needing anyone: its password, its authenticator-app option (even when the page first offers a code by email or SMS), and the sign-in provider allowed for it; when something is missing it asks the user in OTPilot and goes on if they answer in time. If a person is needed, tell the user now, with the steps of the "Tell the user:" line, and don't carry on silently. Never retry automatically, choose a different verification method yourself, attempt to use the user's mailbox or ask for a code or link in chat.
- For npm, set request_npm_recovery only when the user explicitly wants to use a recovery code. A second approval in the extension is required; the code is reserved even if npm does not confirm success. Never retry recovery automatically or ask for a code in chat.
- To test or use a website, call browser_login: OTPilot signs in (password and 2FA included) and gives you a Playwright storageState file path. The session is a credential: it lasts until the site ends it. OTPilot deletes the file about an hour after creating it, while its server is running, or the next time it starts; deleting the file does not close the session on the site. Load it in your browser (e.g. browser.newContext({ storageState })) to continue signed in.
- If a completed sign-in redirects to a new site, the user is asked to add it, with why you need it: browser_login's reason (shown as given when starting), else the reason you pass to check_browser_login when asked. The user must approve adding it in OTPilot. Only a check after approval can collect the session; waiting never extends the original 10-minute limit.
- A sign-in that takes longer than 45 s (a phone approval, a visible window waiting for the user) answers status "pending" with a login_id: call check_browser_login with that login_id (it waits up to 45 s) and again while it says pending, within 90 s each time (a finished sign-in waits 2 minutes), or it ends without a session. Only the check that gets the session saves it; checking again returns the same file. Call cancel_browser_login if you no longer need it. One sign-in runs at a time.
- For a service with an API or a CLI (Cloudflare, GitHub, Stripe, AWS…), prefer run with an API token the user keeps in OTPilot over signing in to its dashboard: many dashboards block automated browsers (Cloudflare's Turnstile never lets one through). If the user hasn't saved a token, ask them to (request_access names what you need).
- To run a command that needs a secret, call run with env values written as "<account>/<field>" (fields: username, password, totp for a fresh 2FA code, notes, or a custom field's label). The values OTPilot recognizes are removed from the output; a partial or transformed one can get through.
- A file (an SSH key, an Apple .p8, a service-account key file) comes as a path: "<account>/@file" (or the file field's label) sets the variable to a private temporary file that exists only while the command runs, e.g. { "KEY": "Deploy key/@file" } with GIT_SSH_COMMAND='ssh -i "$KEY" -o IdentitiesOnly=yes' git push.
- When a tool answers "Waiting for approval", tell the user to open the OTPilot extension (Agents) and approve, then call check_request with its request_id; call the tool again only once check_request says allowed.
- A browser_login or check_browser_login that didn't sign in ends its text with a line "[stage=… reason=… visible_state=…] Next: …": relay that next step to the user. A pending answer that says "The user must act in the open browser window now" means tell the user at once, then keep checking.
- On the Free plan, each browser_login or run call is one of 10 uses a month (a run with several accounts counts once); list_accounts, request_access, check_request, check_browser_login and cancel_browser_login are free. When a tool says the uses are used up, relay its message to the user as is, with the link, and don't call browser_login or run again before they renew.
- Never try to print, encode or send a secret elsewhere: the user trusts you with access, not with the values.`

/** What the person is told to do when the page's step isn't one OTPilot can name. */
export const UNNAMED_STEP = 'complete the step the browser window shows (for example a CAPTCHA, a device check or a code)'

/** browser_login's reason, sent with a request to add a site: written before the destination was known. */
export const GIVEN_AT_START = 'Given when starting: '
/** An npm recovery code the server reserved and OTPilot didn't submit. */
export const CODE_RESERVED = 'The npm recovery code you allowed was reserved, but OTPilot did not submit it. Tell the user: check their codes in Vault before allowing another one. Do not retry automatically.'

/** How long a tool waits for the user's answer before returning "waiting" (tests shorten it). */
export const wait = { ms: 90_000 }

type Ctx = {
  api: Api
  creds: Credentials
  /** Overrides the home folder of the session store (tests only). */
  sessionHome?: string
  /** Replaces the browser (tests only). */
  signIn?: typeof browserLogin
  /** Replaces the session folder lookup (tests only; on Windows it runs PowerShell, synchronously). */
  sessionDir?: typeof agentSessionDir
  /** Replaces the session write (tests only; on Windows it runs PowerShell, synchronously). */
  writeSession?: typeof writeSessionAtomic
}

/** What a sign-in that ended lacking a provider account saw, to ask for it and to say how that request stands. */
type Lacked = { offered: string[]; lacking?: SsoProvider }

/**
 * What one server remembers between calls: the account requests a tool made
 * (`asked`), the "ask every time" approvals still waiting (`waiting`) and the
 * requests whose wait is already in the activity log (`pendingReported`) and
 * when each failure that may repeat in a loop was last logged (`repeated`)
 * and the sign-ins that stopped for lack of an account or password (`doomed`:
 * the same one, with nothing changed, is answered without opening it again),
 * and whether an opened copy held an authenticator code (`authenticator`, by
 * item and revision: its label doesn't say).
 * Never shared between servers.
 */
type Memory = { asked: Map<string, string>; waiting: Approvals; pendingReported: Set<string>; repeated: Map<string, number>; doomed: Map<string, { at: number; answer: Answer; lacked?: Lacked }>; authenticator: Map<string, boolean>; denied: Map<string, number> }

const text = (s: string) => ({ content: [{ type: 'text' as const, text: s }] })
const fail = (s: string) => ({ content: [{ type: 'text' as const, text: s }], isError: true })
/** Marks an answer whose text is the server's own sentence, relayed as is (nothing appended). */
const RELAYED = Symbol('relayed')
const relay = (s: string) => ({ ...fail(s), [RELAYED]: true })
/** A tool's answer to the agent. */
type Answer = { content: { type: 'text'; text: string }[]; isError?: boolean; structuredContent?: Record<string, unknown> }
type LoginArgs = { account: string; url?: string; reason?: string; show_browser?: boolean; request_npm_recovery?: boolean }
type Extra = RequestHandlerExtra<ServerRequest, ServerNotification>

function describe(g: Grant): string {
  const scope = g.scope.kind === '2fa' ? '2FA code'
    : g.scope.kind === 'login' ? (g.hasPassword === false ? 'sign-in, but no password saved: browser_login can fill the username and 2FA only' : 'sign-in (the username, password and 2FA code this login has saved)')
    : `fields: ${(g.scope.parts || []).join(', ')}`
  const bits = [scope]
  if (g.askEveryTime) bits.push('asks the user every time')
  if (g.expiresAt) bits.push(`until ${g.expiresAt}`)
  if (g.commands.length) bits.push(`only with ${g.commands.join(', ')}`)
  return `- "${g.title}"${g.urls.length ? ` (${g.urls.join(', ')})` : ''}: ${bits.join('; ')}`
}

/**
 * Why a browser_login ended other than by what the site answered: before the
 * credentials opened, or in OTPilot or the browser.
 */
export type UnseenWhy = 'session_error' | 'session_save_error' | 'browser_missing' | 'browser_error' | 'approval_pending' | 'approval_denied' | 'api_error' | 'not_started' | 'no_website' | 'no_credentials'

/**
 * Failures that repeat however often the agent calls (machine, network, a login
 * with nothing to use, too many requests waiting — `NotOpened.repeats`): a loop
 * of them would push the real uses out of the activity log, so each is logged
 * once per account every 10 min.
 */
const REPEATING: ReadonlySet<string> = new Set<UnseenWhy>(['session_error', 'browser_missing', 'api_error', 'no_website', 'no_credentials'])
export const REPEAT_MS = 10 * 60_000

/**
 * Why a sign-in didn't finish, as the extension's activity log shows it after
 * the host (never a value). Fixed sentences: the API counts each under a code
 * (agent_use_reason in api/migrations), so a new one needs a migration too
 * (test/loginWhy.test.ts fails without it), deployed before the MCP sends it.
 */
export const LOGIN_WHY: Record<LoginWhy | UnseenWhy, string> = {
  no_answer: 'the site didn\'t answer in time',
  no_form: 'no sign-in form',
  bot_check: 'bot check',
  '2fa_step': '2FA step it can\'t fill',
  no_2fa_code: 'no 2FA code allowed',
  password_not_allowed: 'only the 2FA code allowed',
  still_asking: 'still asking (wrong password?)',
  window_closed: 'window closed',
  sso_step: 'stopped at the sign-in provider',
  code_sent: 'the site sent a code by email or SMS',
  recovery_code_required: 'the site asks for a recovery code',
  limited: 'the site limited sign-ins for now',
  wrong_password: 'the site said the password is wrong',
  site_error: 'the site answered with an error',
  export_refused: 'sign-in ended on an uncovered host',
  cancelled: 'cancelled before it finished',
  expired: 'the agent didn\'t check back in time',
  grant_changed: 'the access changed during sign-in',
  session_error: 'no private folder for the session',
  browser_missing: 'no browser to sign in with',
  browser_error: 'the browser failed',
  approval_pending: 'the user hasn\'t approved it yet',
  approval_denied: 'the user denied it',
  api_error: 'OTPilot couldn\'t be reached',
  not_started: 'ended before it started',
  session_save_error: 'the session couldn\'t be saved',
  no_website: 'no website it can sign in at',
  no_credentials: 'nothing to sign in with',
}

/** The host a sign-in is logged under: the login's first website, never its title, a URL or what the agent typed. */
function hostCaption(url: string | undefined): string {
  try { if (url) return new URL(loginUrl(url)).hostname || 'Sign-in' } catch { /* the generic label */ }
  return 'Sign-in'
}

/** How many times one sign-in tries to save its session. */
export const SAVE_ATTEMPTS = 3
/** Failures to save that may pass on their own; the rest are final at once. */
const PASSING: ReadonlySet<SaveCode> = new Set(['timeout', 'no_start', 'busy', 'denied', 'other'])
/** Why the session couldn't be saved, for the agent (`unsafe` has NoSessionDir's own text). */
const SAVE_WHY: Record<Exclude<SaveCode, 'unsafe'>, string> = {
  timeout: 'writing it on this computer took too long',
  no_start: 'the system program OTPilot writes it with (Windows PowerShell) could not be started',
  busy: 'its file was in use by another program',
  disk_full: 'the disk is full',
  denied: 'the system refused access to the private session folder',
  content: 'the session is too large or could not be read back',
  other: 'an error on this computer stopped the write',
}

/** Why the session folder couldn't be checked, before any sign-in. */
const FOLDER_WHY: Record<Exclude<SaveCode, 'unsafe'>, string> = {
  timeout: 'checking it took too long',
  no_start: 'the system program OTPilot checks it with (Windows PowerShell) could not be started',
  busy: 'it was in use by another program',
  disk_full: 'the disk is full',
  denied: 'the system refused access to it',
  content: 'the check could not be read back',
  other: 'an error on this computer stopped the check',
}

/** How long browser_login waits for its use to be recorded before answering. */
const REPORT_MS = 10_000

/** Resolves with `p`, or as soon as `signal` ends (`p` goes on). */
function unlessAborted(p: Promise<void>, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const done = () => { signal.removeEventListener('abort', done); resolve() }
    if (signal.aborted) return resolve()
    signal.addEventListener('abort', done)
    void p.finally(done)
  })
}

/**
 * Whether an error is worth reporting for support: one OTPilot didn't write
 * (the browser's — Playwright's `browserType.launch: …`, a timeout —, the
 * system's — ENOENT —, an exception). A missing browser is an answer too
 * ("No browser to sign in with"): OTPilot wrote it, so it isn't reported. OTPilot's own errors are answers to
 * the agent (no such account, denied, not allowed), never reported: they also
 * name accounts and fields in words scrubError can't tell apart.
 */
export function unexpected(e: unknown): boolean {
  if (e instanceof PendingApproval || e instanceof MissingField || e instanceof ApiError) return false
  if (!(e instanceof Error)) return true
  return e.name !== 'Error' || 'code' in e
    || /^(?:browserType|browser|browserContext|page|frame|locator|elementHandle|context|apiRequestContext)\.[a-zA-Z]+:/.test(e.message)
}

/**
 * An error message as it may go to OTPilot's servers for support: what
 * names something of the user's (an account's title or a site, quoted or
 * not, a URL, an email, a file path) is replaced, so the server, which never
 * sees the vault in clear, doesn't learn it from an error either.
 */
export function scrubError(message: string): string {
  return message
    .replace(/https?:\/\/\S+/gi, '<url>')
    .replace(/["“][^"”\n]{0,200}["”]/g, '"…"')
    .replace(/(^|[^A-Za-z])['‘][^'’\n]{1,200}['’](?![A-Za-z])/g, '$1"…"')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[a-z]{2,}/gi, '<email>')
    .replace(/(?:[A-Za-z]:\\|~?\/)[^\s:"]+/g, '<path>')
    .replace(/\b(?:[a-z0-9-]+\.)+(?:[a-z]{2,})\b/gi, m => /^(?:browser(?:Type)?|locator|page|frame|elementHandle|context|net|fs|child_process)\./i.test(m) ? m : '<host>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300)
}

/**
 * The providers a login's grant lets it sign in with (its scope's `sso`),
 * never the login's own provider: Google's own login doesn't sign in "with
 * Google" (a box left checked in its scope is ignored).
 */
export function ssoScope(grant: Grant): SsoProvider[] {
  const own = ownProviderOf(grant.urls)
  return (grant.scope.kind === 'login' ? grant.scope.sso || [] : [])
    .filter((p): p is SsoProvider => Object.hasOwn(SSO_PROVIDERS, p) && p !== own)
}

/**
 * The provider accounts a login's grant lets browser_login use (its scope's
 * `sso`, set by the user in the extension): per provider, the one allowed
 * account that signs in on the provider's sign-in host. None (several, or
 * none) leaves that provider out: OTPilot never guesses which Google account.
 */
export async function ssoGrants(ctx: Ctx, grant: Grant): Promise<{ provider: SsoProvider; grant: Grant }[]> {
  const wanted = ssoScope(grant)
  if (!wanted.length) return []
  return providerCandidates(await loadGrants(ctx.api, ctx.creds.privateJwk), grant)
    .filter(c => c.grants.length === 1).map(c => ({ provider: c.provider, grant: c.grants[0] }))
}

/**
 * A login without a password that signs in with a provider, and no usable
 * account of it: the user is asked for one before anything is opened (no
 * use). Several of one provider: OTPilot doesn't pick. The login may sign in
 * with its authenticator code instead, which its label doesn't say: until a
 * copy has shown it holds none, an unanswered request doesn't stop it.
 */
async function providerAccounts(ctx: Ctx, mem: Memory, grant: Grant, signal: AbortSignal, asking: (what: string) => void): Promise<Awaited<ReturnType<typeof ssoGrants>>> {
  const wanted = ssoScope(grant)
  let providers = await ssoGrants(ctx, grant)
  const authenticator = mem.authenticator.get(`${grant.itemId}@${grant.revision}`)
  // It may sign in with its authenticator code instead, which the label doesn't say:
  // opened as it is, and the account asked for only if the sign-in ends lacking it.
  const mayHaveCode = authenticator === undefined && (grant.scope.kind === 'login' || !!grant.scope.parts?.includes('totp'))
  if (grant.hasPassword !== false || !wanted.length || providers.length || authenticator || mayHaveCode) {
    if (providers.length) for (const p of wanted) mem.asked.delete(askKey(grant, p))
    return providers
  }
  const names = wanted.map(p => SSO_PROVIDERS[p].name).join(' or ')
  const several = async () => providerCandidates(await loadGrants(ctx.api, ctx.creds.privateJwk), grant).filter(c => c.grants.length > 1).map(c => SSO_PROVIDERS[c.provider].name)
  const tooMany = (which: string[]) => new NotOpened('no_credentials', `"${grant.title}" has no password and signs in with ${names}, but this agent may use several ${which.join(' and ')} logins and OTPilot doesn't pick one. Nothing was opened (no use counted). Tell the user: leave this agent only one of them (OTPilot → Agents → this agent), then try again.`)
  let which = await several()
  if (which.length) throw tooMany(which)
  // A request already waiting is for the provider it named.
  const provider = wanted.find(p => mem.asked.has(askKey(grant, p))) ?? wanted[0]
  const name = SSO_PROVIDERS[provider].name, key = askKey(grant, provider)
  // Denied, and nothing changed since (this login and every account that could serve): not asked again.
  const state = await providerState(ctx, grant, provider)
  const refused = Date.now() - (mem.denied.get(state) ?? -Infinity) < REPEAT_MS
  if (!refused) asking(`your ${name} login for "${grant.title}"`)
  const r = refused ? { id: '', answer: 'denied' as const }
    : await askUser(ctx, mem.asked, key, name, `browser_login: "${grant.title}" has no password and signs in with ${names}; it needs your ${name} login.`, 'browser_login', wait.ms, signal)
  if (r.answer === 'denied' && !refused) mem.denied.set(state, Date.now())
  if (r.answer === 'pending') throw new PendingApproval(r.id, `your ${name} login, to sign in to "${grant.title}"`)
  if (r.answer === 'denied') throw new NotOpened('approval_denied', `The user didn't allow their ${name} login (or didn't answer in time). Nothing was opened. Don't ask again for it.`)
  providers = await ssoGrants(ctx, grant)
  if (providers.length) return providers
  which = await several()
  if (which.length) throw tooMany(which)
  throw new NotOpened('no_credentials', `The user answered, but this agent still has no ${names} login it may sign in with. Nothing was opened. Tell the user: give this agent their ${name} login, with its sign-in allowed (OTPilot → Agents → this agent → ${UI.add}).`)
}

/**
 * What a grant allows, to tell whether an approval given mid sign-in changed
 * anything else. Not its revision, nor the label's optional hasPassword; a
 * "Choose fields" grant may only have gained the 2FA code.
 */
function accessOf({ revision: _, hasPassword: __, scope, ...rest }: Grant) {
  return { ...rest, scope: scope.kind === 'fields' ? { ...scope, parts: (scope.parts || []).filter(p => p !== 'totp').sort() } : scope }
}
/** The grants listed anew: a passing failure (no answer, 5xx, 429) is tried again, as the open is. */
async function listedAgain(ctx: Ctx, signal?: AbortSignal): Promise<Grant[]> {
  for (let attempt = 0; ; attempt++) {
    try { return (await listGrants(ctx.api, ctx.creds.privateJwk, signal)).grants } catch (e) {
      const passing = !(e instanceof ApiError) || e.status >= 500 || e.status === 429
      if (signal?.aborted || !passing || attempt >= 2) throw e
      await pause(openRetry.ms * (attempt + 1))
    }
  }
}

/**
 * The one rule: what a sign-in may do is what the grant says whose revision was
 * opened. Every grant it uses still listed, with that revision and access.
 * Asked after every wait, before anything is opened or a browser starts.
 */
async function stillListed(ctx: Ctx, used: Grant[], signal?: AbortSignal, unopened = false): Promise<boolean> {
  const listed = await listedAgain(ctx, signal)
  return used.every(g => {
    const now = listed.find(x => x.itemId === g.itemId)
    if (!now || !isDeepStrictEqual(accessOf(now), accessOf(g))) return false
    // Nothing opened yet and only the revision moved (the copy was republished): that one is used.
    if (unopened) Object.assign(g, now)
    return now.revision === g.revision
  })
}
const CHANGED_UNOPENED = 'The access to this login changed in OTPilot while the sign-in waited (removed, edited or expired), so nothing was opened. Check it with the user in OTPilot before signing in again.'
/** A copy without what granting its 2FA code changes. */
const copyButCode = ({ totp: _, updatedAt: __, ...rest }: VaultItem & { updatedAt?: unknown }) => rest
/** A copy without its date (another account's: its revision is compared too). */
const undated = ({ updatedAt: _, ...rest }: VaultItem & { updatedAt?: unknown }) => rest
/** A "Choose fields" access that became the whole sign-in, and nothing else. */
function widened(now: Grant, was: Grant): boolean {
  const rest = ({ scope: _, ...g }: ReturnType<typeof accessOf>) => g
  return was.scope.kind === 'fields' && now.scope.kind === 'login' && isDeepStrictEqual(rest(accessOf(now)), rest(accessOf(was)))
}

/** One request per login and provider: each is waited for and reused on its own. */
const askKey = (grant: Grant, provider: SsoProvider) => `sso|${grant.itemId}|${provider}`

/** What a denied provider account is remembered by: this login, the provider and every account that could serve. */
const providerState = async (ctx: Ctx, grant: Grant, provider: SsoProvider) => JSON.stringify([provider, ...[grant, ...providerCandidates(await loadGrants(ctx.api, ctx.creds.privateJwk), grant).flatMap(c => c.grants)]
  .map(g => [g.itemId, g.revision ?? null])])

/**
 * The sign-in ended lacking a provider account the login allows: asked for in
 * OTPilot, without waiting, and said. Never twice, nor again once denied.
 */
async function requestProvider(ctx: Ctx, mem: Memory, grant: Grant, { offered, lacking }: Lacked, post = true): Promise<string | undefined> {
  // The one whose page had nobody to fill it, if allowed. Else, with several, the one the site
  // offers; not knowing which, the text alone.
  const wanted = ssoScope(grant)
  const shown = wanted.filter(p => offered.includes(p))
  const provider = lacking ? wanted.find(p => p === lacking)
    : wanted.length === 1 ? wanted[0] : shown.length === 1 ? shown[0] : wanted.find(p => mem.asked.has(askKey(grant, p)))
  if (!provider) return
  const name = SSO_PROVIDERS[provider].name, key = askKey(grant, provider)
  const pending = `Tell the user: approve the request for their ${name} login waiting in OTPilot → Agents → Requests, then try again.`
  const denied = `The user didn't allow their ${name} login (or didn't answer in time). Don't ask again for it.`
  try {
    if (providerCandidates(await loadGrants(ctx.api, ctx.creds.privateJwk), grant).some(c => c.grants.length)) return
    const state = await providerState(ctx, grant, provider)
    if (Date.now() - (mem.denied.get(state) ?? -Infinity) < REPEAT_MS) return denied
    let id = mem.asked.get(key)
    if (id) {
      const { status } = await ctx.api.get<{ status: string }>(`/agent/requests/${id}`)
        .catch(e => ({ status: e instanceof ApiError && e.status === 404 ? 'gone' : 'pending' }))
      if (status === 'denied') { mem.asked.delete(key); mem.denied.set(state, Date.now()); return denied }
      if (status !== 'pending') { mem.asked.delete(key); id = undefined }
    }
    if (!id && !post) return
    if (!id) {
      id = (await ctx.api.post<{ id: string }>('/agent/requests', { query: name, tool: 'browser_login',
        reason: `browser_login: "${grant.title}" has no password and signs in with ${name}; it needs your ${name} login.` })).id
      mem.asked.set(key, id)
    }
    return pending
  } catch { return }
}

/** Per provider the login allows, the agent's accounts that could sign in on it. */
function providerCandidates(all: Grant[], grant: Grant): { provider: SsoProvider; grants: Grant[] }[] {
  return ssoScope(grant).map(provider => ({ provider, grants: all.filter(g => g.itemId !== grant.itemId && allows(g, { kind: 'signin' })
    && SSO_PROVIDERS[provider].hosts.some(h => Vault.loginCoversHost(g.urls, h))) }))
}

export async function guard<T>(fn: () => Promise<T>, onError?: (e: unknown) => ReturnType<typeof fail> | void) {
  return withSecrets(async () => { try {
    return await fn()
  } catch (e) {
    if (e instanceof PendingApproval) return fail(`${e.message} (request ${e.requestId}). Call check_request with request_id ${e.requestId} to see the answer; don't call this tool again until it says allowed.`)
    if (e instanceof ApiError && e.status === 401) return fail('This agent is no longer connected to OTPilot (revoked?). Ask the user to run: npx -y @otpilot/mcp@latest connect')
    // The server writes these sentences (date, link): relayed as they are.
    if (e instanceof ApiError && e.status === 402) return relay(`${e.message} Tell the user this message, with the link. Don't call browser_login or run again before it renews.`)
    if (e instanceof ApiError && e.status === 426) return relay(`${e.message} Tell the user this message.`)
    // Never the raw message: Playwright's spells out what it typed.
    return onError?.(e) ?? fail(safeMessage(e))
  } })
}

/** Asks the user (an account request, matched by `query` in the extension) and waits for the answer.
 * `asked`: the requests a tool made for something it didn't find, by what was
 * asked: calling the tool again waits for that request instead of asking twice. */
async function askUser(ctx: Ctx, asked: Map<string, string>, key: string, query: string, reason: string, tool: string, waitMs: number, signal?: AbortSignal) {
  let id = asked.get(key)
  for (let fresh = !id; ; fresh = true) {
    if (signal?.aborted) return { id: id ?? '', answer: 'pending' as const, itemId: null }
    if (!id) {
      try {
        id = (await ctx.api.post<{ id: string }>('/agent/requests', { query: query.slice(0, 200), reason: reason.slice(0, 500), tool }, signal)).id
      } catch (e) {
        if (signal?.aborted) return { id: '', answer: 'pending' as const, itemId: null }
        if (e instanceof ApiError && e.status === 429) throw new NotOpened('approval_pending', 'Too many requests from this agent are already waiting for the user. Ask them to answer them in the OTPilot extension (Agents), then try again.', true)
        throw e
      }
      asked.set(key, id)
    }
    try {
      const answer = await waitForAnswer(ctx.api, id, waitMs, signal)
      if (answer !== 'pending') asked.delete(key)
      if (answer !== 'allowed') return { id, answer, itemId: null }
      const r = await ctx.api.get<{ item_id?: string | null }>(`/agent/requests/${id}`, undefined, signal).catch(() => ({ item_id: null }))
      return { id, answer, itemId: r.item_id ?? null }
    } catch (e) {
      if (signal?.aborted) return { id: id ?? '', answer: 'pending' as const, itemId: null }
      // Forgotten by the server (answered a day ago): asked anew, once.
      if (e instanceof ApiError && e.status === 404 && !fresh) { asked.delete(key); id = undefined; continue }
      throw e
    }
  }
}

/**
 * The grant `ref` names, when it gives what `need`s. Otherwise the user is
 * asked in OTPilot (an account request: the extension lists the matching
 * accounts, the one already allowed too) and the call waits for the answer.
 */
async function ensureGrant(ctx: Ctx, mem: Memory, ref: string, need: Need, tool: string, reason: string, cache: { grants?: Grant[] } = {}, signal?: AbortSignal, asking?: (what: string) => void): Promise<Grant> {
  // One list per tool call (`cache`), reloaded only once the user answered.
  const grants = cache.grants ??= await loadGrants(ctx.api, ctx.creds.privateJwk)
  const found = matchGrant(grants, ref)
  if (found && allows(found, need)) return found
  const what = needText(need)
  const ask = found
    ? `${tool}: needs ${what} of "${found.title}"; it may only use ${scopeText(found)} now.`
    : `${tool}: needs ${need.kind === 'signin' ? 'to sign in to' : `${what.replace(/^its /, 'the ')} of`} "${ref.trim()}", which it isn't allowed to use.`
  const key = `${found?.itemId ?? ref.trim().toLowerCase()}|${what}`
  asking?.(found ? `${what} of "${found.title}"` : `access to "${ref.trim()}"`)
  const r = await askUser(ctx, mem.asked, key, found?.title || ref.trim(), `${ask}${reason ? ` ${reason}` : ''}`, tool, wait.ms, signal)
  if (r.answer === 'pending') throw new PendingApproval(r.id, found ? `${what} of "${found.title}"` : `access to "${ref.trim()}"`)
  if (r.answer === 'denied') throw new NotOpened('approval_denied', found ? `The user didn't allow ${what} of "${found.title}" (or didn't answer in time). Don't ask again for it.` : `The user denied access to "${ref.trim()}" (or didn't answer in time). Don't ask again for it.`)
  const fresh = cache.grants = await loadGrants(ctx.api, ctx.creds.privateJwk)
  const now = (r.itemId && fresh.find(g => g.itemId === r.itemId)) || matchGrant(fresh, found?.itemId ?? ref)
  if (!now) throw new Error(`The user answered with an account that doesn't match "${ref}". Call list_accounts to see its name.`)
  if (!allows(now, need)) throw new Error(`The user answered, but "${now.title}" still doesn't allow ${what}.`)
  return now
}

/** Tells the user (no wait) that a field the agent needed wasn't in the account's copy. */
async function reportMissing(ctx: Ctx, mem: Memory, grant: Grant, need: Need, tool: string, reason: string): Promise<string> {
  const { asked } = mem
  const what = needText(need)
  try {
    const key = `${grant.itemId}|${what}`
    let id = asked.get(key)
    // Only a request still waiting is pointed to again: one answered,
    // expired or forgotten gets a new one.
    // A passing failure (timeout, 5xx) keeps it: asking again would leave duplicates.
    if (id) {
      const st = await ctx.api.get<{ status: string }>(`/agent/requests/${id}`)
        .catch(e => (e instanceof ApiError && e.status === 404 ? { status: 'gone' } : { status: 'pending' }))
      if (st.status !== 'pending') { asked.delete(key); id = undefined }
    }
    if (!id) {
      id = (await ctx.api.post<{ id: string }>('/agent/requests', {
        query: grant.title, tool,
        reason: `${tool}: needs ${what} of "${grant.title}", which its copy doesn't hold.${reason ? ` ${reason}` : ''}`.slice(0, 500),
      })).id
      asked.set(key, id)
    }
    return tool === 'browser_login'
      ? ` OTPilot asked the user to review this login’s permission (request ${id}). Only start a new sign-in if the user explicitly asks.`
      : ` OTPilot asked the user to allow it (request ${id}): once they do, call check_request, then try again.`
  } catch { return '' }
}

/** Sign-in errors can carry page content outside Playwright's call log.
 * For support, retain only a known operation, error type, or system code. */
function browserErrorKind(e: unknown): string {
  if (e instanceof Error) {
    const kind = /^(?:TimeoutError|TypeError|RangeError|ReferenceError|SyntaxError)$/.exec(e.name)?.[0]
    const code = 'code' in e && typeof e.code === 'string'
      ? /^(?:ENOENT|EACCES|EPERM|ECONNREFUSED|ENOTFOUND|ETIMEDOUT)$/.exec(e.code)?.[0] : undefined
    const operation = /^(browserType\.launch|page\.(?:goto|waitForURL)|locator\.(?:fill|click|press)):/.exec(e.message)?.[1]
    return kind ?? code ?? operation ?? 'Unexpected error'
  }
  return 'Unexpected error'
}

/**
 * The browser_login calls still running on a server, and whether it is
 * shutting down: a call that hasn't saved its session by then never does.
 */
type Lifecycle = { jobs?: LoginJobs<Answer, any>; reports: Set<Promise<void>> }
const lifecycles = new WeakMap<McpServer, Lifecycle>()

/** Resolves once `server` has no sign-in running and no use being recorded. */
export async function whenIdle(server: McpServer): Promise<void> {
  const life = lifecycles.get(server)
  const seen = new Set<Promise<void>>()
  const left = () => [...(life?.jobs?.running() ?? []), ...(life?.reports ?? [])].filter(p => !seen.has(p))
  for (let next = left(); next.length; next = left()) {
    next.forEach(p => seen.add(p))
    await Promise.allSettled(next)
  }
}

/**
 * Stops `server`: from now on no browser_login saves a session, the sign-ins
 * running are cancelled, and this waits, up to `ms`, for their browsers and
 * for the uses still being recorded (a client may leave as soon as it has its
 * answer).
 */
export async function shutdownServer(server: McpServer, ms: number): Promise<void> {
  lifecycles.get(server)?.jobs?.closeAll()
  // At once too: the client may kill the process before the waits below end.
  sweepCondemned()
  try { await server.close() } catch { /* already closed */ }
  let timer: NodeJS.Timeout | undefined
  await Promise.race([
    whenIdle(server),
    new Promise<void>(r => { timer = setTimeout(r, ms); timer.unref() }),
  ])
  clearTimeout(timer)
  sweepCondemned()
}

export function buildServer(ctx: Ctx): McpServer { // sessionHome: optional override for agentSessionDir (tests only)
  const server = new McpServer({ name: 'otpilot', version: VERSION }, { instructions: INSTRUCTIONS })
  const life: Lifecycle = { reports: new Set() }
  lifecycles.set(server, life)
  const mem: Memory = { asked: new Map(), waiting: new Map(), pendingReported: new Set(), repeated: new Map(), doomed: new Map(), authenticator: new Map(), denied: new Map() }
  // Records a use (best effort, sent once), kept until done so a shutdown waits for it.
  const keep = (work: Promise<unknown>): Promise<void> => {
    const p: Promise<void> = work.then(() => {}, () => {}).finally(() => life.reports.delete(p))
    life.reports.add(p)
    return p
  }
  const record = (itemId: string | null, action: string, detail: string, timeoutMs = 30_000) =>
    keep(ctx.api.call('POST', '/agent/uses', { item_id: itemId, action, detail: detail.slice(0, 200) }, timeoutMs))
  /** A sign-in that didn't finish, under its fixed sentence. */
  const attempted = (itemId: string | null, caption: string, why: LoginWhy | UnseenWhy, timeoutMs?: number, repeats = REPEATING.has(why)): Promise<void> => {
    const detail = `${caption} · ${LOGIN_WHY[why]}`
    if (!repeats) return record(itemId, 'login_attempt', detail, timeoutMs)
    const key = `${why}|${itemId ?? ''}`
    if (Date.now() - (mem.repeated.get(key) ?? -Infinity) < REPEAT_MS) return Promise.resolve()
    mem.repeated.set(key, Date.now())
    // One that never arrived added nothing to the log: the next one is sent.
    return keep(ctx.api.call('POST', '/agent/uses', { item_id: itemId, action: 'login_attempt', detail }, timeoutMs)
      .catch(() => { mem.repeated.delete(key) }))
  }
  // Which client this session runs in (its MCP clientInfo, e.g. claude-code):
  // the extension shows it, so the user can tell agents apart. Best effort.
  server.server.oninitialized = () => {
    const client = server.server.getClientVersion()
    // The MCP's own version goes in its header (x-otpilot-mcp) on every call.
    void ctx.api.post('/agent/client', { name: client?.name || 'unknown', version: client?.version ?? '', platform: PLATFORM }).catch(() => {})
  }
  // An error a tool hit (not an answer: a denial, a limit), for support.
  const tool = (name: string, unexpectedAnswer?: () => ReturnType<typeof fail>) => <T>(fn: () => Promise<T>) => guard(fn, e => {
    if (!unexpected(e)) return
    const detail = scrubError(name === 'browser_login' ? browserErrorKind(e)
      : e instanceof Error ? `${e.name === 'Error' ? '' : `${e.name}: `}${safeMessage(e)}` : safeMessage(e))
    if (detail) void ctx.api.post('/agent/events', { kind: 'error', tool: name, detail }).catch(() => {})
    return unexpectedAnswer?.()
  })

  let updateTold = false
  // The app this server runs in, by the name people know it ("Claude Code").
  const CLIENTS: Record<string, string> = { 'claude-code': 'Claude Code', 'claude-ai': 'Claude Desktop', 'local-agent-mode-otpilot': 'Claude Desktop', 'codex-mcp-client': 'Codex', 'cursor-vscode': 'Cursor', cursor: 'Cursor', pi: 'pi' }
  const clientName = () => { const n = server.server.getClientVersion()?.name || ''; return CLIENTS[n.toLowerCase()] || n }

  server.registerTool('list_accounts', {
    title: 'List allowed accounts',
    annotations: { readOnlyHint: true, openWorldHint: false },
    description: 'The accounts the user allowed this agent to use, with what each allows. Names only, never values. Never counts as a use; on the Free plan it also says how many uses are left this month.',
    inputSchema: {},
  }, () => tool('list_accounts')(async () => {
    const { grants, usage, mcpLatest } = await listGrants(ctx.api, ctx.creds.privateJwk)
    // An older MCP than npm's: `@latest` only loads again when the client restarts.
    // Once per session: a second list_accounts doesn't repeat it.
    const update = !updateTold && outdated(VERSION, mcpLatest)
      ? `\nOTPilot's MCP server ${mcpLatest} is out (this one is ${VERSION}). Tell the user: restarting ${clientName() || 'their AI app'} loads it when it runs @otpilot/mcp@latest; otherwise update it.`
      : ''
    if (update) updateTold = true
    const notice = `${usage?.notice ? `\n${usage.notice}` : ''}${update}`
    if (!grants.length) return text(`No accounts allowed yet. Call request_access to ask the user for one.${notice}`)
    return text(`Accounts ${ctx.creds.name} may use:\n${grants.map(describe).join('\n')}${notice}`)
  }))

  server.registerTool('request_access', {
    title: 'Ask the user for an account',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    description: 'Ask the user to let this agent use an account it doesn\'t have yet (e.g. "github", "staging database"). The user picks it in the OTPilot extension. Waits up to 90 s for the answer. Never counts as a use.',
    inputSchema: {
      query: z.string().min(1).max(200).describe('What account you need, in a few words: the site or service name.'),
      reason: z.string().max(500).describe('Why you need it, shown to the user.'),
    },
  }, ({ query, reason }) => tool('request_access')(async () => {
    const req = await ctx.api.post<{ id: string }>('/agent/requests', { query, reason, tool: 'request_access' })
    const answer = await waitForAnswer(ctx.api, req.id, wait.ms)
    if (answer === 'denied') return fail('The user denied this request.')
    if (answer === 'pending') throw new PendingApproval(req.id, `access to "${query}"`)
    const grants = await loadGrants(ctx.api, ctx.creds.privateJwk)
    return text(`Allowed. Accounts ${ctx.creds.name} may use now:\n${grants.map(describe).join('\n')}`)
  }))

  server.registerTool('check_request', {
    title: 'Check a pending approval',
    annotations: { readOnlyHint: true, openWorldHint: false },
    description: 'Whether the user answered a request that was still waiting (by its id). Never counts as a use.',
    inputSchema: { request_id: z.string().uuid() },
  }, ({ request_id }) => tool('check_request')(async () => {
    const r = await ctx.api.get<{ status: string }>(`/agent/requests/${request_id}`)
    return text(r.status === 'pending' ? 'Still waiting for the user.' : `The user ${r.status} it.`)
  }))

  /** A ready sign-in, waiting for a check to save its session. */
  type Ready = {
    session: StorageState
    note?: string
    secrets: string[]
    caption: string
    outDir: string
    /** The grants it used (the login's, the provider's) and their revision when opened. */
    used: { itemId: string; revision?: number }[]
    itemId: string
    amended?: { original: Grant; host: string }
    /** Failed attempts to save it. */
    save: { failures: number }
  }
  /** `answer` with more at the end of its text. */
  const said = (answer: Answer, more: string): Answer => {
    const [first, ...rest] = answer.content
    return { ...answer, content: [{ ...first, text: `${first.text}${more}` }, ...rest] }
  }
  const status = (answer: Answer, s: string) => ({ ...answer, structuredContent: { status: s, ...(answer.structuredContent || {}) } })

  /**
   * Saves a ready session for the call whose `signal` is live: the grants it
   * used are listed again (nothing opened), everything the answer needs is
   * prepared, then, with no await in between: this call still live and within
   * the cap, every grant still listed at the revision of the copy opened and
   * not expired by the clock now, the write, the answer. A passing failure of
   * the check (no answer, 5xx), or of the write (which leaves no file), throws
   * TryAgain, the latter up to SAVE_ATTEMPTS times: only the save is repeated,
   * never the sign-in or the open. Any other outcome is one final answer.
   */
  const publish: Publisher<Answer, Ready> = async (ready, signal, step) => {
    let current: Grant[]
    try {
      current = (await listGrants(ctx.api, ctx.creds.privateJwk, signal)).grants
    } catch (e) {
      if (signal.aborted) return
      // Revoked agent, or anything definite: the access changed. A passing failure: tried again.
      if (!(e instanceof ApiError) || e.status >= 500 || e.status === 429) throw new TryAgain()
      current = []
    }
    if (!step.wanted(jobTimes.writeMs)) return
    const unchanged = () => ready.used.every(u => {
      const g = current.find(x => x.itemId === u.itemId)
      if (ready.amended && u.itemId === ready.itemId) {
        const { original, host } = ready.amended
        // hasPassword is optional metadata of the label (an extension that
        // writes it republishes an older label with it): never a change of
        // access. Revision, scope, identity and sites are still compared.
        const meta = ({ hasPassword: _, ...rest }: Grant) => rest
        if (!g || !isDeepStrictEqual(meta(g), meta({ ...original, revision: u.revision, urls: [...original.urls, host] }))) return false
      }
      return !!g && Number.isSafeInteger(u.revision) && g.revision === u.revision
        && (!g.expiresAt || Date.parse(g.expiresAt) > Date.now())
    })
    const changed = () => {
      if (!step.commit(status({ ...fail('The access to this login changed in OTPilot during the sign-in (removed, edited or expired), so the session was not saved. Check it with the user in OTPilot before signing in again.'),
        structuredContent: loginDiagnostic('save_session', 'grant_changed', 0) }, 'failed'))) return
      void attempted(ready.itemId, ready.caption, 'grant_changed')
    }
    try { purgeExpired(ready.outDir) } catch { /* non-fatal */ }
    // Everything the answer needs, before the file exists: nothing can fail
    // after the write. Only OTPilot's own text is redacted; the path (random,
    // no value in it) is put in after, so no secret can rewrite it.
    let body: (path: string) => Answer
    try {
      const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString()
      // OTPilot's own text holds no value; only the site's note is redacted.
      const head = 'Signed in to the website.\nSession: '
      const middle = '\nThe session is a credential: it lasts until the site ends it. OTPilot deletes the file about an hour after creating it, while its server is running, or the next time it starts; deleting the file does not close the session.\nLoad it with Playwright: browser.newContext({ storageState: '
      const tail = ` })${ready.note ? `\n${redact(ready.note, ready.secrets)}` : ''}`
      body = path => ({ ...text(`${head}${path}${middle}${JSON.stringify(path)}${tail}`),
        structuredContent: { status: 'signed_in', storage_state: path, expires_at: expiresAt } })
      body('')
    } catch {
      if (step.commit(status({ ...fail('Could not finish signing in: OTPilot could not prepare the session\'s answer, so the session was not saved.'),
        structuredContent: loginDiagnostic('save_session', 'session_save_error', 0) }, 'failed'))) void attempted(ready.itemId, ready.caption, 'session_save_error')
      return
    }
    // Synchronous from here to the commit: the last checks (this call still
    // live with time left to write, the cap and the grants' expiry by the
    // clock now), the write, the answer.
    if (!step.wanted(jobTimes.writeMs)) return
    if (!unchanged()) return changed()
    let sessionPath: string
    try { sessionPath = (ctx.writeSession ?? writeSessionAtomic)(ready.outDir, ready.session) } catch (e) {
      // Only the fixed code is kept of the error, for support too: every
      // failed attempt, so one a retry saves is seen.
      const code = saveCode(e)
      const attempt = ++ready.save.failures
      void keep(ctx.api.post('/agent/events', { kind: 'error', tool: 'browser_login', detail: `Session save: ${code} (attempt ${attempt} of ${SAVE_ATTEMPTS})` }))
      if (PASSING.has(code) && attempt < SAVE_ATTEMPTS) throw new TryAgain()
      const message = code === 'unsafe' ? new NoSessionDir().message
        : `Could not finish signing in: the sign-in worked, but its session could not be saved because ${SAVE_WHY[code]}. Ask the user before signing in again.`
      if (step.commit(status({ ...fail(message), structuredContent: loginDiagnostic('save_session', code === 'unsafe' ? 'session_error' : 'session_save_error', 0) }, 'failed'))) {
        void attempted(ready.itemId, ready.caption, 'session_save_error')
      }
      return
    }
    // Decided once, now that the file exists: delivered to this call (still
    // live, within its 45 s), or removed and left ready for another check.
    if (!step.deliver(body(sessionPath))) { retireSession(sessionPath); return }
    // Recorded without holding the answer: the path goes to the agent right away.
    void record(ready.itemId, 'browser_login', ready.caption)
  }
  const jobs = new LoginJobs<Answer, Ready>(publish, e => status({ ...fail(safeMessage(e)), structuredContent: loginDiagnostic('save_session', 'browser_error', 0) }, 'failed'))
  life.jobs = jobs
  // The client is gone: nobody can check a sign-in any more.
  const closed = server.server.onclose
  server.server.onclose = () => { jobs.closeAll(); closed?.() }

  /** One sign-in, run as a job (its own secrets: guard → withSecrets). */
  const signIn = ({ account, url, reason, show_browser, request_npm_recovery }: LoginArgs) => (job: LoginJob<Answer, Ready>): Promise<Outcome<Answer, Ready>> => {
    const started = performance.now()
    const duration = () => Math.round(performance.now() - started)
    let failure: DiagnosticReason = 'approval_not_completed'
    const signal = job.signal
    const cancelled = () => ({ answer: status({ ...fail('Cancelled.'), structuredContent: loginDiagnostic(job.stage, 'cancelled', duration()) }, 'cancelled') })
    // What the activity log names when nothing was opened: the login's grant,
    // from the labels already listed (null until then, or when none fits).
    const cache: { grants?: Grant[] } = {}
    let found: Grant | undefined
    const save = { failures: 0 }
    const listed = (grants = cache.grants): Grant | undefined => {
      if (found) return found
      try { return (grants && matchGrant(grants, account)) || undefined } catch { return undefined } // ambiguous
    }
    const unseen = (why: LoginWhy | UnseenWhy, repeats?: boolean, g = listed()) => attempted(g?.itemId ?? null, hostCaption(g?.urls[0]), why, REPORT_MS, repeats)
    job.onUnopened = () => { if (job.claimReport()) void unseen('not_started') }
    /** Why it ended before the credentials opened, for the log; nothing for an answer that isn't one of these (no such account, a limit, a revoked agent…). */
    const endedUnopened = (e: unknown) => {
      if (signal.aborted) return // the job's own end records it
      if (e instanceof PendingApproval) {
        // Once per request: calling again waits for the same one.
        if (mem.pendingReported.has(e.requestId)) return
        mem.pendingReported.add(e.requestId)
        if (job.claimReport()) void unseen('approval_pending')
      } else if (e instanceof NotOpened) {
        if (job.claimReport()) void unseen(e.why, e.repeats || undefined)
      } else if (unreachable(e) || (e instanceof ApiError && e.status === 429)) {
        if (job.claimReport()) void unseen('api_error')
      }
    }
    const execute = async (): Promise<Answer | { ready: Ready }> => {
      // Before opening the account: a sign-in never ends with nowhere to save it.
      // Use per-agent subdirectory so disconnect can purge exactly this agent's sessions.
      // A storage failure is reported but doesn't block other tools (run, list, etc.).
      let outDir: string
      try { outDir = (ctx.sessionDir ?? agentSessionDir)(ctx.creds.agentId, ctx.sessionHome) } catch (e) {
        const code = saveCode(e)
        // For support, at most once per code every 10 min, like the activity log.
        const key = `session folder|${code}`
        if (Date.now() - (mem.repeated.get(key) ?? -Infinity) >= REPEAT_MS) {
          mem.repeated.set(key, Date.now())
          void keep(ctx.api.post('/agent/events', { kind: 'error', tool: 'browser_login', detail: `Session folder: ${code}` })
            .catch(() => { mem.repeated.delete(key) }))
        }
        if (job.claimReport()) {
          // Named after its login when the labels can be listed; the answer
          // doesn't wait. No such account (or several): nothing is logged.
          void keep(loadGrants(ctx.api, ctx.creds.privateJwk).catch(() => undefined).then(grants => {
            const g = listed(grants)
            if (!grants || g) return unseen('session_error', undefined, g)
          }))
        }
        const message = code === 'unsafe' ? new NoSessionDir().message
          : `OTPilot did not start the sign-in: the private session folder could not be prepared because ${FOLDER_WHY[code]}. No use was counted. Ask the user before trying again.`
        return { ...fail(message), structuredContent: loginDiagnostic('save_session', 'session_error', duration()) }
      }
      if (signal.aborted) return cancelled().answer
      let grant: Grant, providers: Awaited<ReturnType<typeof ssoGrants>>, opened: Awaited<ReturnType<typeof openGrants>>
      // The same sign-in as one that stopped for lack of an account or password.
      let attemptKey: string | undefined
      // One use for the whole sign-in: the login and its providers, opened once.
      const useId = randomUUID()
      try {
        const asking = (what: string) => job.progress('approval', undefined, approvalWait(what))
        grant = found = await ensureGrant(ctx, mem, account, { kind: 'signin' }, 'browser_login', reason || '', cache, signal, asking)
        if (signal.aborted) return cancelled().answer
        // "Sign in with Google / GitHub": only providers this login's grant allows,
        // each with the one account of that provider this agent may sign in with.
        // Chosen fields without the password (none saved) or the 2FA code: known without opening.
        if (grant.hasPassword === false && grant.scope.kind === 'fields' && !grant.scope.parts?.includes('totp')) {
          throw new NotOpened('no_credentials', `"${grant.title}" has no password saved and this agent may not use its 2FA code, so there is nothing to sign in with. Nothing was opened (no use counted). Tell the user: save the site's password in this login in OTPilot (Vault → this login), or allow this agent its whole sign-in (OTPilot → Agents → this agent → this login).`)
        }
        providers = await providerAccounts(ctx, mem, grant, signal, asking)
        // A visible window isn't remembered: the person may be ready now. Every account
        // of the providers counts: giving or taking one away is a change.
        const wanted = ssoScope(grant).length ? providerCandidates(await loadGrants(ctx.api, ctx.creds.privateJwk), grant) : []
        const versions = [grant, ...wanted.flatMap(c => c.grants)].map(g => [g.itemId, g.revision ?? null])
        if (!show_browser && versions.every(([, revision]) => revision !== null)) attemptKey = JSON.stringify([versions, url ?? null])
        const before = attemptKey ? mem.doomed.get(attemptKey) : undefined
        if (before && Date.now() - before.at < REPEAT_MS) {
          const waiting = before.lacked ? await requestProvider(ctx, mem, grant, before.lacked, false) : undefined
          return said(before.answer, `${waiting ? `\n${waiting}` : ''}\nNothing changed in OTPilot since the last try, so the account wasn't opened again (no use counted).`)
        }
        const chosen = [grant, ...providers.map(p => p.grant)]
        if (chosen.some(g => g.askEveryTime)) asking('this use of the account')
        opened = await openGrants(ctx.api, ctx.creds.privateJwk, chosen, 'browser_login', reason || '', useId, wait.ms, signal, mem.waiting,
          async () => { if (!(await stillListed(ctx, chosen, signal, true))) throw new NotOpened('grant_changed', CHANGED_UNOPENED) })
      } catch (e) {
        if (e instanceof NotOpened && e.why === 'grant_changed') failure = 'grant_changed'
        endedUnopened(e)
        throw e
      }
      const { items, revisions } = opened
      mem.authenticator.set(`${grant.itemId}@${revisions.get(grant.itemId)}`, !!items.get(grant.itemId)!.totp?.secret)
      const caption = hostCaption(items.get(grant.itemId)!.urls[0])
      // The credentials are open: the safety cap starts, and a sign-in the agent
      // cancels or stops checking from now on is recorded with its reason.
      // Expired after a save that failed: that is why the session was lost.
      job.opened(why => { if (job.claimReport()) void attempted(grant.itemId, caption, why !== 'expired' ? why : save.failures ? 'session_save_error' : job.site ? 'export_refused' : why) })
      if (signal.aborted) return cancelled().answer
      const item = items.get(grant.itemId)!
      const sso = providers.map(p => ({ provider: p.provider, item: items.get(p.grant.itemId)! }))
      let accessChanged: 'changed' | 'widened' | undefined
      // Stops the sign-in there: the browser closes, nothing more goes in.
      const stop = (how: 'changed' | 'widened' = 'changed'): never => { accessChanged = how; throw new AccessChanged() }
      const used = () => [grant, ...providers.map(p => p.grant)]
      // The same rule, for whatever waits once the browser is open.
      const stillAllowed = async () => { if (!(await stillListed(ctx, used(), signal))) stop() }
      const changedAnswer = () => {
        if (job.claimReport()) void attempted(grant.itemId, caption, 'grant_changed', REPORT_MS)
        return status({ ...fail(accessChanged === 'widened'
          ? 'This agent\'s access to this login was widened in OTPilot during the sign-in, so no session was saved. If the user still needs it, sign in again: it uses the new access.'
          : 'The access to this login changed in OTPilot during the sign-in (removed, edited or expired), so the session was not saved. Check it with the user in OTPilot before signing in again.'),
        structuredContent: loginDiagnostic(job.stage, 'grant_changed', duration()) }, 'failed')
      }
      // Opened at another revision than the one whose permissions would be used.
      if (used().some(g => g.revision !== undefined && revisions.get(g.itemId) !== undefined && revisions.get(g.itemId) !== g.revision)) {
        accessChanged = 'changed'
        return changedAnswer()
      }
      // npm recovery: one request per sign-in. An approved code is reserved
      // even if the sign-in is then cancelled; it is never asked again here.
      let recoveryAsked = false
      const npmRecovery = request_npm_recovery && grant.scope.kind === 'login' ? async () => {
        if (recoveryAsked) return null
        recoveryAsked = true
        try {
          job.progress('approval')
          const req = await ctx.api.post<{ id: string }>('/agent/requests', {
            tool: 'npm_recovery', item_id: grant.itemId, query: 'www.npmjs.com', reason: reason || '', recovery_use_id: useId,
          }, signal)
          if (await waitForAnswer(ctx.api, req.id, wait.ms, signal) !== 'allowed') return null
          // Reserved from here on, used or not: said until it is on the page.
          job.note = CODE_RESERVED
          const payload = await ctx.api.post<{ record: EncryptedRecord; wrapped_key: string }>(`/agent/requests/${req.id}`, {}, signal)
          const key = VaultCrypto.b64e(await unwrap(payload.wrapped_key, ctx.creds.privateJwk))
          const opened = await VaultCrypto.decryptItem(payload.record, key) as VaultItem & { item_id?: string; origin?: string }
          if (opened.id !== req.id || opened.item_id !== grant.itemId || opened.origin !== NPM_RECOVERY_ORIGIN) return null
          const code = opened.fields?.length === 1 && opened.fields[0].id === 'recovery' ? opened.fields[0].value : null
          if (!code || code.length > 256 || /\s/.test(code)) return null
          noteSecrets(code)
          await stillAllowed()
          return code
        } catch (e) {
          if (e instanceof AccessChanged) throw e
          return null
        }
        finally { job.progress('authenticator') }
      } : undefined
      // The authenticator code a copy lacks: asked while the sign-in waits, once
      // per account. The same use id and accounts open again without counting
      // another use; anything but that code having changed ends the sign-in.
      const codeAnswers = new Map<string, 'given' | 'pending' | 'denied' | 'none_saved' | 'not_ticked' | 'no_uses' | 'not_approved' | 'not_got'>()
      const needTotp = async (provider: SsoProvider | null) => {
        const target = provider ? providers.find(p => p.provider === provider)?.grant : grant
        if (!target || codeAnswers.has(target.itemId) || accessChanged) return null
        const itemId = target.itemId
        // "Ask every time" accounts are approved again for the second open.
        let allowed = false
        const again_ = used().some(g => g.askEveryTime) ? ', and then this use of the account once more (it asks every time)' : ''
        try {
          job.progress('approval', undefined, approvalWait(`the 2FA code of "${target.title}"${again_}`))
          // A "Choose fields" access has to gain the code itself: said which box.
          const tick = target.scope.kind === 'fields' && !target.scope.parts?.includes('totp') ? ` Tick "${UI.code}" under "${UI.fields}".` : ''
          const r = await askUser(ctx, mem.asked, `${itemId}|its 2FA code`, target.title,
            `browser_login: the ${provider ? `${SSO_PROVIDERS[provider].name} step` : 'site'} asks for an authenticator code; needs its 2FA code of "${target.title}".${tick}`, 'browser_login', wait.ms, signal)
          if (r.answer !== 'allowed') { codeAnswers.set(itemId, r.answer); return null }
          allowed = true
          const listed = await listedAgain(ctx, signal)
          const now = used().map(g => listed.find(x => x.itemId === g.itemId))
          const differs = used().filter((g, i) => !now[i] || !isDeepStrictEqual(accessOf(now[i]!), accessOf(g))
            || (g.itemId !== itemId && now[i]!.revision !== revisions.get(g.itemId)))
          if (differs.length) {
            const at = now[used().findIndex(g => g.itemId === itemId)]
            stop(differs.length === 1 && differs[0].itemId === itemId && at && widened(at, differs[0]) ? 'widened' : 'changed')
          }
          const listedNow = now[used().findIndex(g => g.itemId === itemId)]!
          if (used().some(g => g.askEveryTime)) job.progress('approval', undefined, approvalWait('this use of the account once more'))
          const again = await openGrants(ctx.api, ctx.creds.privateJwk, used(), 'browser_login', reason || '', useId, wait.ms, signal, mem.waiting)
          // The copy opened is the one just listed: the second approval may have taken a while.
          if (used().some(g => g.itemId === itemId
            ? again.revisions.get(g.itemId) !== listedNow.revision || !isDeepStrictEqual(copyButCode(again.items.get(g.itemId)!), copyButCode(items.get(g.itemId)!))
            : again.revisions.get(g.itemId) !== revisions.get(g.itemId) || !isDeepStrictEqual(undated(again.items.get(g.itemId)!), undated(items.get(g.itemId)!)))) stop()
          const totp = again.items.get(itemId)?.totp
          if (!totp?.secret) {
            codeAnswers.set(itemId, listedNow.scope.kind === 'fields' && !listedNow.scope.parts?.includes('totp') ? 'not_ticked' : 'none_saved')
            return null
          }
          // What the session is checked against at the save (and a new site asked with) is this copy.
          revisions.set(itemId, again.revisions.get(itemId))
          codeAnswers.set(itemId, 'given')
          items.get(itemId)!.totp = totp
          const fresh = listedNow
          if (provider) providers = providers.map(p => p.provider === provider ? { provider, grant: fresh } : p)
          else grant = found = fresh
          return totp
        } catch (e) {
          if (e instanceof AccessChanged) throw e
          if (e instanceof NotOpened && e.why === 'grant_changed') stop()
          if (e instanceof ApiError && e.status === 402) codeAnswers.set(itemId, 'no_uses')
          else if (e instanceof PendingApproval || e instanceof NotOpened) codeAnswers.set(itemId, 'not_approved')
          else if (allowed) codeAnswers.set(itemId, 'not_got')
          return null
        } finally { if (!signal.aborted) job.progress('authenticator') }
      }
      job.progress('open_page')
      failure = 'browser_error'
      let result
      try {
        // Returns the session in memory: nothing is written while the browser runs.
        // The providers this login signs in with (its scope), even without their account: never its own credentials there.
        const ssoAllowed = ssoScope(grant)
        result = await (ctx.signIn ?? browserLogin)(item, { url, show: show_browser, sso, ssoAllowed, npmRecovery, npmWritten: () => { job.note = undefined }, needTotp, stillAllowed, signal, progress: (next, step, words) => job.progress(next, step, words) })
      } catch (e) {
        if (signal.aborted) return cancelled().answer
        if (accessChanged) return changedAnswer()
        const why = e instanceof SignInRefused ? e.why : e instanceof NoBrowser ? 'browser_missing' : unexpected(e) ? 'browser_error' : null
        if (why && job.claimReport()) void attempted(grant.itemId, caption, why, REPORT_MS)
        // No password or code after all: what's missing is the account already asked for.
        const lacked: Lacked = { offered: [] }
        const waiting = why === 'no_credentials' && !providers.length ? await requestProvider(ctx, mem, grant, lacked) : undefined
        const needed = waiting ? 'This login has no password or 2FA code for OTPilot to use: it signs in with its provider.' : undefined
        const answer = { ...fail(needed ?? safeMessage(e)), structuredContent: loginDiagnostic(job.stage, 'approval_not_completed', duration()) }
        if (why === 'no_credentials' && attemptKey) mem.doomed.set(attemptKey, { at: Date.now(), answer: status(answer, 'failed'), ...(needed ? { lacked } : {}) })
        if (needed) return said(answer, `\n${waiting}`)
        throw e // Let the tool's guard report unexpected errors once, without page evidence.
      }
      // The browser is closed by now.
      if (result.cancelled || signal.aborted) return cancelled().answer
      if (accessChanged) return changedAnswer()
      if (job.note) result.note = result.note?.replace(/No npm recovery code was released\.\s*/, '')
      const howLong = duration()
      // The browser is closed: a pending answer from now on never asks to act in it.
      const finalStage = job.stage
      if (!(result.status === 'signed_in' && result.session)) job.progress('finishing')
      const secrets = [item, ...sso.map(x => x.item)].flatMap(i => [...i.fields.map(f => f.value || ''), i.totp?.secret || '']).concat(result.sent || []).filter(Boolean)
      const candidate = result.addSite
      const base = revisions.get(grant.itemId)
      if (candidate && result.why === 'export_refused' && Number.isSafeInteger(base) && grant.revision === base) {
        // The reason browser_login was given goes with the request, marked as
        // given when the sign-in started (before the destination was known);
        // without one it's asked once the destination is known (in
        // check_browser_login).
        const given = reason?.trim()
        const prompt: { host: string; title: string; reason?: string; requested: boolean } = { host: candidate.host, title: grant.title, requested: false,
          ...(given ? { reason: `${GIVEN_AT_START}${given}`.slice(0, 500) } : {}) }
        const withinCap = () => !signal.aborted && !job.overdue()
        let requestId: string | undefined
        let allowed = false
        // A passing failure (no answer, 5xx, 429) is retried within the cap; anything definite ends it.
        const passing = (e: unknown) => !(e instanceof ApiError) || e.status >= 500 || e.status === 429
        try {
          const proposal = { item_id: grant.itemId, host: candidate.host, from: candidate.from, revision: base, expires_at: new Date(job.capAt).toISOString() }
          // A 404: the grant isn't the one the sign-in opened any more (the
          // access changed). Anything else refused (403 view-only, 400 / 405
          // from an API without this request) keeps export_refused.
          const ask = async <T>(body: object) => {
            try { return await ctx.api.post<T>('/agent/requests/site', body, signal) } catch (e) {
              if (e instanceof ApiError && e.status === 404) {
                result.why = 'grant_changed'
                result.note = 'The access to this login changed in OTPilot during the sign-in (removed, edited or expired), so the session was not saved. Check it with the user in OTPilot before signing in again.'
              }
              throw e
            }
          }
          // No pending request or notice: probe editability and support on this API first.
          const probe = await ask<{ editable?: boolean }>({ ...proposal, check_only: true })
          if (!probe.editable || !withinCap()) throw new Error('Unavailable')
          job.site = prompt
          job.progress('approval'); job.notify()
          await job.until(() => !!prompt.reason)
          if (!withinCap()) return cancelled().answer
          const req = await ask<{ id: string }>({ ...proposal, reason: prompt.reason })
          if (!req.id) throw new Error('Unsupported request')
          requestId = req.id
          prompt.requested = true
          job.site = prompt; job.progress('approval'); job.notify()
          // Waiting on the user now: the 90 s between checks no longer applies (a timer set meanwhile goes).
          job.reschedule()
          // Even an immediate approval is delivered by a check, never the starting call.
          await job.until(() => job.delivered)
          while (withinCap()) {
            let decision: { status: string; site_revision?: number }
            try {
              decision = await ctx.api.get<{ status: string; site_revision?: number }>(`/agent/requests/${req.id}`, undefined, signal)
            } catch (e) {
              if (!passing(e) || !withinCap()) throw e
              await pause(5000, undefined, { signal })
              continue
            }
            if (!withinCap()) return cancelled().answer
            if (decision.status === 'allowed') {
              const revision = decision.site_revision
              if (!Number.isSafeInteger(revision) || revision === base) break
              const via = result.provider ? providers.find(p => p.provider === result.provider) : undefined
              const used = [{ itemId: grant.itemId, revision }, ...(via ? [{ itemId: via.grant.itemId, revision: revisions.get(via.grant.itemId) }] : [])]
              allowed = true
              job.site = undefined
              job.progress('save_session')
              return { ready: { session: candidate.state, caption, secrets, outDir, used, itemId: grant.itemId, amended: { original: grant, host: candidate.host }, save } }
            }
            if (decision.status !== 'pending') break
            await pause(2000, undefined, { signal })
          }
        } catch { /* Missing route, lost permission, denial or a definite error: no session. */ }
        finally {
          // Not waited for any more: the user isn't asked to add a site whose session nobody collects.
          if (requestId && !allowed) void ctx.api.call('DELETE', `/agent/requests/${requestId}`).catch(() => {})
        }
        if (!withinCap()) return cancelled().answer
        if (prompt.requested && result.why === 'export_refused') result.note = `The user did not add ${candidate.host} to ${grant.title} in OTPilot (denied, or the access changed), so no session was saved.`
        job.site = undefined
      }
      if (result.status === 'signed_in' && result.session && !candidate) {
        const via = result.provider ? providers.find(p => p.provider === result.provider) : undefined
        const used = [grant, ...(via ? [via.grant] : [])].map(g => ({ itemId: g.itemId, revision: revisions.get(g.itemId) }))
        job.progress('save_session')
        return { ready: { session: result.session, note: result.note, secrets, caption, outDir, used, itemId: grant.itemId, save } }
      }
      // A cancel stops the wait, not the report.
      // The extension's help for "no 2FA code" is about this login's own code: a
      // provider's account lacking it is a stop at the provider.
      const logged = result.why === 'no_2fa_code' && result.provider ? 'sso_step' : result.why
      if (job.claimReport()) await unlessAborted(logged ? attempted(grant.itemId, caption, logged, REPORT_MS) : record(grant.itemId, 'login_attempt', caption, REPORT_MS), signal)
      // The account that lacks it: the login, or the provider's.
      const lacking = (result.provider && providers.find(p => p.provider === result.provider)?.grant) || grant
      // Already asked in this sign-in: what came of it, never a second request.
      const answered = codeAnswers.get(lacking.itemId)
      const more = answered ? ({
        given: '',
        pending: ` OTPilot's request for the 2FA code of "${lacking.title}" is still waiting (OTPilot → Agents → Requests). Once the user approves it, they can ask you to sign in again.`,
        denied: ` The user didn't allow the 2FA code of "${lacking.title}" (or didn't answer in time). Don't ask again for it.`,
        none_saved: ` "${lacking.title}" has no 2FA code saved in OTPilot. Tell the user: save the authenticator app's key in that login (Vault → that login).`,
        no_uses: ` The 2FA code was allowed, but "${lacking.title}" asks every time and this month's Free uses are used up, so OTPilot couldn't ask for this use again. No use was counted for it. Tell the user; don't sign in again before the uses renew.`,
        not_ticked: ` The user answered without allowing its 2FA code. Tell the user: tick "${UI.code}" under "${UI.fields}" for "${lacking.title}" (OTPilot → Agents → this agent → that login), then sign in again.`,
        not_got: ` The 2FA code of "${lacking.title}" was allowed, but OTPilot couldn't get it: sign in again. Don't ask for it again.`,
        not_approved: ` The 2FA code was allowed, but the second approval for this use ("ask every time") wasn't given. Tell the user to approve it, then try again.`,
      })[answered] : result.status === 'needs_user' && result.why === 'no_2fa_code' && result.needs === '2fa' && !result.intervention
        ? await reportMissing(ctx, mem, lacking, { kind: 'field', field: 'totp' }, 'browser_login', '') : ''
      // Only a sign-in that really ended lacking it: never for a captcha, a limit or a site's error.
      const lacked = result.methods?.missing && !result.intervention && !result.methods.halted && !result.methods.limited
        && (result.why === 'sso_step' || result.why === 'password_not_allowed') && !providers.length && !Vault.getValue(item, 'password')
      const seen: Lacked | undefined = lacked ? { offered: result.methods!.offered, lacking: result.methods!.lacking } : undefined
      const waiting = seen ? await requestProvider(ctx, mem, grant, seen) : undefined
      // The kind of step the page asks the person for, in fixed words.
      const asks = result.intervention ? `the page asks for ${humanStepName[result.intervention]}, which the user must complete themselves. ` : ''
      const head = result.still === 'site_unreachable' ? '' : 'Could not finish signing in: '
      // What the user can do about it, and the methods the page offered.
      const accounts = providers.map(p => p.provider)
      const several = result.methods && ssoScope(grant).some(p => !accounts.includes(p))
        ? providerCandidates(cache.grants ?? [], grant).filter(c => c.grants.length > 1).map(c => c.provider) : []
      // A code asked on the provider's pages is that account's.
      const codeAt = result.methods?.atProvider ? providers.find(p => result.methods!.tried.includes(p.provider))?.provider : undefined
      const help = result.methods ? signInHelp({
        ...result.methods, why: result.why, intervention: result.intervention, codeAt,
        mixed: Vault.mixedProviders(grant.urls).map(m => m.provider as SsoProvider), own: ownProviderOf(grant.urls) ?? undefined,
        hasPassword: !!Vault.getValue(item, 'password'),
        hasTotp: !!(codeAt ? sso.find(x => x.provider === codeAt)?.item : item)?.totp?.secret,
        allowed: ssoScope(grant), accounts, several,
        shown: show_browser === true && screen.available(), screen: screen.available(),
      }) : null
      const tell = help ? tellTheUser(help) : ''
      const diagnostic = loginDiagnostic(finalStage, result.why ?? 'still_asking', howLong, result.intervention, result.appVisible, result.still)
      if (help?.steps.length) diagnostic.suggestion = TOLD
      const answer = status({ ...fail(redact(`${head}${asks}${result.note}${more}`, secrets) + (tell ? `\n${tell}` : '')),
        structuredContent: { ...diagnostic, ...(help ? { options: help.options satisfies MethodOption[] } : {}) } }, 'needs_user')
      if (result.methods?.missing && attemptKey) mem.doomed.set(attemptKey, { at: Date.now(), answer, ...(seen ? { lacked: seen } : {}) })
      return waiting ? said(answer, `\n${waiting}`) : answer
    }
    return (async () => {
      const answer = await tool('browser_login', () => fail(job.stage === 'approval'
        ? 'Could not finish signing in: OTPilot encountered an unexpected error before opening the browser.'
        : 'Could not finish signing in: the browser encountered an error.'))(execute)
      if ('ready' in answer) return { ready: answer.ready }
      const a = answer as Answer
      const withDiag = a.isError && !a.structuredContent ? { ...a, structuredContent: loginDiagnostic(job.stage, failure, duration()) } : a
      const waiting = withDiag.content[0]?.text.startsWith('Waiting for approval')
      return { answer: withDiag.isError && !(withDiag.structuredContent as { status?: string } | undefined)?.status ? status(withDiag, waiting ? 'needs_user' : 'failed') : withDiag }
    })()
  }

  const accountKey = (a: string) => a.trim().toLowerCase()
  const live = (j: LoginJob<Answer, Ready>) => j.state === 'running' || j.state === 'ready'

  /** What a wait ended with, for the agent. */
  const present = (r: WaitResult<Answer>, job?: LoginJob<Answer, Ready>): Answer => withLine(withNote(answerFor(r, job), r.kind === 'pending' ? undefined : job?.note))
  const withNote = (a: Answer, note?: string): Answer => {
    const [first, ...rest] = a.content
    return note ? { ...a, content: [{ ...first, text: `${first.text}\n${note}` }, ...rest] } : a
  }
  /**
   * A failed or unfinished sign-in's diagnostic, repeated as the text's last
   * line: some clients (Claude Code) show the agent only the text of an
   * error, never its structured content. Fixed words only.
   */
  const withLine = (a: Answer): Answer => {
    const d = a.structuredContent as { stage?: unknown; reason?: unknown } | undefined
    if (!a.isError || !d?.stage || !d.reason || (a as { [RELAYED]?: boolean })[RELAYED]) return a
    const [first, ...rest] = a.content
    return { ...a, content: [{ ...first, text: `${first.text}\n${diagnosticLine(d)}` }, ...rest] }
  }
  const answerFor = (r: WaitResult<Answer>, job?: LoginJob<Answer, Ready>): Answer => {
    if (r.kind === 'answer') return r.answer
    // The page needs the person (visible window): the agent tells them now, while the window waits.
    const action = job?.stage === 'intervention' ? (job.step ? humanStepName[job.step] : UNNAMED_STEP) : ''
    const act = action ? ` ${job!.step ? waitingFor(job!.step) : `The user must act in the open browser window now: ${action}. Tell them right away; OTPilot waits a short while and never fills that step.`}${job!.waiting ? ` ${job!.waiting}` : ''}`
      : job?.waiting ? ` ${job.waiting}` : ''
    if (r.kind === 'pending' && job?.site) {
      const s = job.site
      const note = s.requested || s.reason ? `Waiting for the user to approve adding ${s.host} to ${s.title} in OTPilot; tell them why you need it.`
        : `Call check_browser_login with reason explaining why you need ${s.host} added to ${s.title}. No approval request is sent without it.`
      return { ...text(`${note} Call check_browser_login with login_id ${r.id}.`), structuredContent: { status: 'pending', login_id: r.id, note } }
    }
    if (r.kind === 'pending') return {
      ...text(`Still signing in (login_id ${r.id}).${act} Call check_browser_login with this login_id to get the session; it waits up to ${Math.round(jobTimes.answerMs / 1000)} s each time. Call it again within ${Math.round(jobTimes.idleMs / 1000)} s or the sign-in is abandoned. Don't start another sign-in meanwhile.`),
      structuredContent: { status: 'pending', login_id: r.id, note: 'call check_browser_login', ...(job ? { stage: job.stage } : {}), ...(action && job?.step ? { intervention: job.step } : {}), ...(act ? { user_action_needed: true, user_action: action || job!.waiting } : {}) },
    }
    if (r.kind === 'cancelled') return status({ ...fail('This sign-in was cancelled; no session was saved. Start a new one only if the user still needs it.'), structuredContent: loginDiagnostic(job?.stage ?? 'save_session', 'cancelled', 0) }, 'cancelled')
    if (r.kind === 'expired' && job?.site) return status({ ...fail(job.site.requested
      ? `The user didn't approve adding ${job.site.host} to ${job.site.title} before the sign-in's 10-minute limit; no session was saved.`
      : `Nobody explained why ${job.site.host} is needed (check_browser_login with reason) within ${Math.round(jobTimes.idleMs / 1000)} s, so the sign-in ended; no session was saved.`), structuredContent: loginDiagnostic('approval', 'export_refused', 0) }, 'expired')
    if (r.kind === 'expired') return status({ ...fail('This sign-in expired before its session was collected (nobody checked in time, or it ran too long); no session was saved. Start a new one only if the user still needs it.'), structuredContent: loginDiagnostic(job?.stage ?? 'save_session', 'expired', 0) }, 'expired')
    if (r.kind === 'forgotten') return { ...fail(`The sign-in with login_id ${r.id} was answered earlier; OTPilot no longer keeps that answer. A session saved then lasts until the site ends it; OTPilot deletes its file about an hour after saving it, while its server is running, or the next time it starts. Start a new sign-in only if the user still needs it.`), structuredContent: { status: 'forgotten', login_id: r.id } }
    if (r.kind === 'lost') return { ...fail(`This OTPilot server no longer has the sign-in with login_id ${r.id} (it did not restart). Start a new one only if the user still needs it.`), structuredContent: { status: 'unknown', login_id: r.id } }
    return { ...fail(`No sign-in with login_id ${r.id} in this OTPilot server: another OTPilot server process started it (OTPilot restarted, or more than one OTPilot server is set up for this agent; check it with the server that answered browser_login). Start a new one only if the user still needs it.`), structuredContent: { status: 'unknown', login_id: r.id } }
  }

  /** Progress notifications to one call, while it waits. */
  const progressFor = (extra: Extra) => {
    const token = extra._meta?.progressToken
    const updates = token == null ? undefined : loginProgress((progress, message) => {
      void extra.sendNotification({ method: 'notifications/progress', params: { progressToken: token, progress, message } }).catch(() => {})
    })
    const stop = () => updates?.stop()
    extra.signal.addEventListener('abort', stop, { once: true })
    return { watch: updates ? (stage: LoginStage, step?: HumanStep, waiting?: string) => updates.update(stage, step, waiting) : undefined,
      stop: () => { stop(); extra.signal.removeEventListener('abort', stop) } }
  }

  server.registerTool('browser_login', {
    title: 'Sign in to a website',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    description: 'OTPilot signs in to the account\'s website itself (username, password and 2FA code, only on the account\'s own site; or "Sign in with Google / GitHub" when the user allowed it for that account and the provider\'s account) and returns the path of a Playwright storageState file with the signed-in session. If the sign-in takes longer than 45 s (a phone approval, a visible window waiting for the user), it returns status "pending" with a login_id instead: call check_browser_login with it (within 90 s, again while it says pending) to get the session. One sign-in at a time. The session is a credential: it lasts until the site ends it. OTPilot deletes the file about an hour after creating it, while its server is running, or the next time it starts; deleting the file does not close the session. Load it in your browser to continue signed in. No tool returns the credentials to you. On the Free plan each call is one of 10 uses a month; checking or cancelling it is free.',
    inputSchema: {
      account: z.string().min(1).describe('The account, as list_accounts names it.'),
      url: z.string().trim().min(1).max(2048).optional().describe('The page to start from (must be one of the account\'s sites). Defaults to its first saved site. HTTPS by default, HTTP for bare loopback addresses.'),
      reason: z.string().max(500).optional().describe('Why, shown to the user if this account asks every time, or if the sign-in ends on a new site to add to the login.'),
      show_browser: z.boolean().optional().describe('true: use a visible browser when a display is available, with a short pause for the user if needed. Default: headless. Never reopen or retry automatically.'),
      request_npm_recovery: z.boolean().optional().describe('Only if the user explicitly asks for npm recovery: request one code approval in the extension if www.npmjs.com asks for a recovery code. The approved code is reserved even if the outcome is uncertain; never retry automatically.'),
    },
  }, async (args, extra) => {
    // The call's 45 s start now: what comes before the wait (starting the sign-in) counts too.
    const deadline = Date.now() + jobTimes.answerMs
    const busy = jobs.active()
    if (busy) {
      // Its login_id only to a call for the same account, once it was handed
      // out: never another account's sign-in, nor one its own call may still cancel.
      const same = busy.delivered && live(busy) && busy.account === accountKey(args.account)
      return same
        ? { ...fail(`A sign-in for this account is already running (login_id ${busy.id}). Call check_browser_login with that login_id, or cancel_browser_login to stop it.`),
          structuredContent: { status: 'busy', login_id: busy.id } }
        : { ...fail('Another sign-in is running: OTPilot runs one at a time. Finish or cancel it (check_browser_login / cancel_browser_login with its login_id), or try again in a minute.'),
          structuredContent: { status: 'busy' } }
    }
    const job = jobs.start(signIn(args), accountKey(args.account))
    const progress = progressFor(extra)
    try {
      const r = await jobs.wait(job.id, extra.signal, deadline, progress.watch)
      // Cancelled before this call could hand out its login_id: nobody can
      // check the sign-in, so it stops now (and isn't recorded as an attempt).
      if (extra.signal.aborted && r.kind !== 'answer') { jobs.abandon(job.id); return present({ kind: 'cancelled', id: job.id }, job) }
      if (r.kind === 'pending') { job.delivered = true; job.notify() }
      return present(r, job)
    } finally { progress.stop() }
  })

  server.registerTool('check_browser_login', {
    title: 'Check a sign-in still running',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description: 'The result of a browser_login that answered "pending" (by its login_id): waits up to 45 s, then answers pending (call it again within 90 s), needs_user, failed, cancelled, expired, or the signed-in session (saved once; checking again gives the same file). Cancelling this call doesn\'t stop the sign-in. Never counts as a use.',
    inputSchema: { login_id: z.string().uuid(), reason: z.string().trim().min(1).max(500).optional().describe('When asked, explain why this sign-in needs the proposed destination host.') },
  }, async ({ login_id, reason }, extra) => {
    const deadline = Date.now() + jobTimes.answerMs
    const progress = progressFor(extra)
    // Whoever checks it has its login_id: from now on its first call can't cancel it.
    const known = jobs.get(login_id)
    if (known) {
      known.delivered = true
      // Only once it asked for it (the destination known): never one written before.
      if (reason && known.site && !known.site.reason && !known.overdue() && !known.signal.aborted) known.site.reason = reason
      known.notify()
    }
    try { return present(await jobs.wait(login_id, extra.signal, deadline, progress.watch), known) } finally { progress.stop() }
  })

  server.registerTool('cancel_browser_login', {
    title: 'Cancel a sign-in',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description: 'Stops a browser_login still running (by its login_id): its browser closes and no session is saved. A use already counted isn\'t given back. Never counts as a use.',
    inputSchema: { login_id: z.string().uuid() },
  }, async ({ login_id }) => {
    const r = jobs.cancel(login_id)
    if (r.kind === 'cancelled') return withNote({ ...text('Cancelled: the browser closes and no session is saved.'), structuredContent: { status: 'cancelled', login_id } }, jobs.get(login_id)?.note)
    return present(r, jobs.get(login_id))
  })

  server.registerTool('run', {
    title: 'Run a command with secrets',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    description: 'Runs a shell command with secrets from allowed accounts in its environment, for that process only. env values are references "<account>/<field>" (username, password, totp = a fresh 2FA code, notes, or a custom field\'s label; "<account>/@file" or a file field\'s label = the path of a private temporary copy of that file, deleted when the command ends). Returns the exit code and the output with the values OTPilot recognizes removed (a partial or transformed one can get through). On the Free plan each call is one of 10 uses a month, however many accounts it uses.',
    inputSchema: {
      command: z.string().min(1).max(4000).describe('The command, e.g. psql -h db.example.com -c "select 1"'),
      env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string()).describe('Environment variables to set, as references: { "PGPASSWORD": "Staging DB/password" }'),
      cwd: z.string().optional(),
      timeout_seconds: z.number().int().min(1).max(600).optional(),
      reason: z.string().max(500).optional().describe('Why, shown to the user if an account asks every time.'),
    },
  }, ({ command, env, cwd, timeout_seconds, reason }) => tool('run')(async () => {
    // Account, scope, allowlist and reference shape are checked before opening (an account
    // not allowed, or not for that field, is asked for); a wrong custom field name is only
    // found after, and that call still counts as a use.
    const refs: { name: string; grant: Grant; field: string }[] = []
    const cache: { grants?: Grant[] } = {}
    let program: { path: string; rest: string } | undefined
    for (const [name, ref] of Object.entries(env)) {
      const cut = ref.lastIndexOf('/')
      if (cut <= 0) return fail(`env ${name}: write it as "<account>/<field>", e.g. "Staging DB/password".`)
      if (!ref.slice(cut + 1).trim()) return fail(`env ${name}: the field is empty. Write "<account>/<field>", e.g. "Staging DB/password".`)
      const grant = await ensureGrant(ctx, mem, ref.slice(0, cut), { kind: 'field', field: ref.slice(cut + 1) }, 'run', reason || '', cache)
      const limit = resolveAllowed(command, grant.commands, cwd)
      if (limit && 'error' in limit) return fail(`${grant.title}: ${limit.error}`)
      if (limit) program = limit
      refs.push({ name, grant, field: ref.slice(cut + 1) })
    }
    // Every account opened at once: one approval each, and one use for the command.
    const used = new Map(refs.map(r => [r.grant.itemId, r.grant]))
    const { items } = used.size
      ? await openGrants(ctx.api, ctx.creds.privateJwk, [...used.values()], 'run', reason || '', randomUUID(), wait.ms, undefined, mem.waiting)
      : { items: new Map<string, VaultItem>() }
    const values: Record<string, string> = {}
    const secrets: string[] = []
    const files: { name: string; bytes: Uint8Array; env: string }[] = []
    for (const { name, grant, field } of refs) {
      const item = items.get(grant.itemId)!
      try {
        const file = fileField(item, field)
        if (file) {
          files.push({ name: file.name, bytes: file.bytes, env: name })
          secrets.push(...fileSecrets(file.bytes, Vault.fileText(file)))
        } else {
          values[name] = await fieldValue(item, field)
          noteSecrets(values[name])
          secrets.push(values[name])
        }
      } catch (e) {
        if (e instanceof MissingField) return fail(`${e.message}${await reportMissing(ctx, mem, grant, { kind: 'field', field }, 'run', reason || '')}`)
        throw e
      }
      secrets.push(...item.fields.map(f => f.value || ''), item.totp?.secret || '')
    }
    const temp = writeTempFiles(files)
    files.forEach((f, i) => { values[f.env] = temp.paths[i] })
    let r: Awaited<ReturnType<typeof runCommand>>
    try {
      r = await runCommand(command, values, { cwd, timeoutSec: timeout_seconds, secrets: secrets.filter(Boolean), program })
    } finally { temp.cleanup() }
    const programName = command.trim().split(/\s+/)[0] || 'command'
    for (const g of used.values()) await record(g.itemId, 'run', programName)
    const out = [`exit code: ${r.exitCode ?? 'none'}${r.timedOut ? ' (timed out)' : ''}`]
    if (r.stdout) out.push(`stdout:\n${r.stdout}`)
    if (r.stderr) out.push(`stderr:\n${r.stderr}`)
    return text(out.join('\n'))
  }))

  return server
}

export async function serve(ctx: Ctx) {
  const server = buildServer(ctx)
  // Start periodic cleanup of expired sessions for this agent.
  // A storage failure at startup does not prevent non-session tools from working.
  const cleanup = startSessionCleanup(ctx.creds.agentId, ctx.sessionHome)
  const transport = new StdioServerTransport()
  await server.connect(transport)

  // The client is gone (stdin ended or closed) or the process is asked to
  // stop: pending calls are cancelled (their browsers close) and waited for,
  // up to a limit; none saves a session after this point.
  let stopping = false
  const shutdown = async (reason: string) => {
    if (stopping) return
    stopping = true
    cleanup.stop()
    debug_serve(`${reason}: closing`)
    await shutdownServer(server, SHUTDOWN_WAIT_MS)
    process.exit(0)
  }
  process.stdin.once('end', () => void shutdown('stdin closed'))
  process.stdin.once('close', () => void shutdown('stdin closed'))
  process.once('SIGTERM', () => void shutdown('SIGTERM'))
  process.once('SIGINT', () => void shutdown('SIGINT'))
}

/** How long serve() waits for pending calls when it stops. */
export const SHUTDOWN_WAIT_MS = 8_000

const debug_serve = (m: string) => { if (process.env.OTPILOT_DEBUG) process.stderr.write(`[otpilot-serve] ${m}\n`) }
