#!/usr/bin/env node
// otpilot-mcp: connect this computer's agent to OTPilot, and serve it over
// MCP (stdio). docs/agents/plan.md
//
//   otpilot-mcp connect [--name "Claude Code"]   pair, verify the code, approve in the extension
//   otpilot-mcp status                            this MCP's version, who this agent is, its code, its accounts
//   otpilot-mcp disconnect                        forget this agent's credentials here
//   otpilot-mcp [serve]                           the MCP server (what the agent runs)
//
// --name is the agent's name in OTPilot. --profile <name> (or OTPILOT_PROFILE)
// keeps several agents apart on one computer: without it the first agent
// connected is `default` and a second one gets its name's slug (profiles.ts).
// --api <url> (or OTPILOT_API_URL).
import { spawn } from 'node:child_process'
import { hostname, platform } from 'node:os'
import { Api, ApiError, DEFAULT_API_URL } from './api.js'
import { agentCode } from './code.js'
import { generateKeyPair } from './ecies.js'
import { loadGrants } from './grants.js'
import { chooseProfile, connectSteps, missingMessage, setupLines, statusHeader } from './profiles.js'
import { scrubError, serve, unexpected, VERSION } from './server.js'
import * as store from './store.js'
import { agentSessionDir, purgeAgentSessions, NoSessionDir } from './sessionStore.js'

function args() {
  const argv = process.argv.slice(2)
  const flags: Record<string, string | boolean> = {}
  const rest: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=', 2)
      if (v !== undefined) flags[k] = v
      else if (argv[i + 1] && !argv[i + 1].startsWith('--')) flags[k] = argv[++i]
      else flags[k] = true
    } else rest.push(a)
  }
  return { cmd: rest[0] || 'serve', flags }
}

const say = (s = '') => process.stderr.write(`${s}\n`)
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

/** The agent running this, when its environment tells (else "AI agent"). */
function guessName(): string {
  if (process.env.CLAUDECODE || process.env.CLAUDE_CODE_ENTRYPOINT) return 'Claude Code'
  if (process.env.CODEX_HOME || process.env.CODEX_SANDBOX) return 'Codex'
  if (process.env.CURSOR_TRACE_ID) return 'Cursor'
  return 'AI agent'
}

function openUrl(url: string) {
  const cmd = platform() === 'darwin' ? 'open' : platform() === 'win32' ? 'cmd' : 'xdg-open'
  const a = platform() === 'win32' ? ['/c', 'start', '', url] : [url]
  try {
    const child = spawn(cmd, a, { stdio: 'ignore', detached: true })
    child.on('error', () => { /* no opener here: the printed URL works */ })
    child.unref()
  } catch { /* printed anyway */ }
}

async function connect(flags: Record<string, string | boolean>) {
  const name = typeof flags.name === 'string' ? flags.name : guessName()
  // --name is only the agent's name: without --profile the first agent here
  // is `default`, what plain status / serve use; a second one gets its own.
  const asked = requestedProfile(flags)
  const apiUrl = typeof flags.api === 'string' ? flags.api : process.env.OTPILOT_API_URL || DEFAULT_API_URL
  const keys = await generateKeyPair()
  const api = new Api(apiUrl)
  const pairing = await api.post<{ id: string; pair_secret: string; connect_url: string; expires_in: number }>('/agents/pair', {
    public_key: keys.publicKey, name, machine: hostname(),
  })
  const code = agentCode(keys.publicKey)
  say(`\nOTPilot — connecting "${name}" on ${hostname()}\n`)
  say(`  Verification code:  ${code}\n`)
  const open = flags.open !== 'false' && flags['no-open'] !== true
  for (const l of connectSteps(pairing.connect_url, open)) say(l)
  if (open) openUrl(pairing.connect_url)
  say('Waiting for you to press "Codes match · Continue" on that page…')
  const started = Date.now()
  const until = started + pairing.expires_in * 1000
  let last = 'pairing'
  let reminded = false
  while (Date.now() < until) {
    await sleep(2500)
    let r
    try {
      r = await api.call<{ status: string; token?: string }>('POST', `/agent/pair/${pairing.id}/token`, { pair_secret: pairing.pair_secret })
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) { say('\nThe request was denied or expired. Run connect again.'); process.exit(1) }
      continue // offline for a moment
    }
    if (r.body.status === 'pending' && last !== 'pending') say('✓ Continued. Now approve it in the OTPilot extension → Agents (same code)…')
    else if (r.body.status === 'pairing' && !reminded && Date.now() - started > 60_000) {
      reminded = true // a minute on: the page is probably open, its button not pressed
      say(`Still waiting: on ${pairing.connect_url}, press "Codes match · Continue" if it shows ${code}.`)
    }
    last = r.body.status
    if (r.body.token) {
      const creds = { apiUrl, agentId: pairing.id, name, token: r.body.token, publicKey: keys.publicKey, privateJwk: keys.privateJwk }
      const profile = asked ?? await store.pickProfile(name)
      const where = await store.save(profile, creds)
      say(`\n✓ Connected as "${name}" (profile ${profile}). Credentials saved ${where === 'keychain' ? 'in your keychain' : `to ${where}`}.\n`)
      say('Now allow it some accounts in the extension (Agents → + Add account), or let it ask with request_access.\n')
      for (const l of setupLines(profile, name)) say(l)
      return
    }
  }
  say('\nTimed out waiting for approval. Run connect again.')
  process.exit(1)
}

/** --profile, else OTPILOT_PROFILE; undefined when neither says. */
function requestedProfile(flags: Record<string, string | boolean>) {
  return typeof flags.profile === 'string' ? flags.profile : process.env.OTPILOT_PROFILE || undefined
}

/** The credentials for the profile asked for, or the one fitting it (profiles.ts). */
async function resolve(asked: string) {
  const exact = await store.load(asked)
  if (exact) return { profile: asked, creds: exact }
  const saved = await store.saved()
  const profile = chooseProfile(asked, saved)
  const creds = profile ? await store.load(profile) : null
  return profile && creds ? { profile, creds } : { profile: asked, creds: null, saved }
}

async function status(asked: string) {
  const r = await resolve(asked)
  if (!r.creds) { statusHeader(VERSION, null).forEach(l => say(l)); say(missingMessage(asked, r.saved ?? [])); process.exit(1) }
  const { profile, creds } = r
  statusHeader(VERSION, { name: creds.name, profile, asked, code: agentCode(creds.publicKey) }).forEach(l => say(l))
  try {
    const grants = await loadGrants(new Api(creds.apiUrl, creds.token), creds.privateJwk)
    say(grants.length ? `Accounts it may use:\n${grants.map(g => `  - ${g.title}`).join('\n')}` : 'No accounts allowed yet.')
  } catch (e) {
    say(e instanceof ApiError && e.status === 401 ? 'Not connected anymore (revoked in OTPilot?). Run connect again.' : `Could not reach OTPilot: ${e instanceof Error ? e.message : e}`)
  }
}

async function main() {
  const { cmd, flags } = args()
  const profile = requestedProfile(flags) ?? 'default'
  if (flags.version) { say(VERSION); return }
  if (cmd === 'connect') return connect(flags)
  if (cmd === 'status') return status(profile)
  if (cmd === 'disconnect') {
    const r = await resolve(profile)
    if (!r.creds) { say(missingMessage(profile, r.saved ?? [])); process.exit(1) }
    // Purge this agent's sessions before forgetting its credentials.
    try {
      const sessDir = agentSessionDir(r.creds.agentId)
      purgeAgentSessions(sessDir)
    } catch (e) {
      if (!(e instanceof NoSessionDir)) say(`Warning: could not remove session files: ${e instanceof Error ? e.message : e}`)
    }
    await store.remove(r.profile)
    say(`Forgot "${r.creds.name}" here (profile ${r.profile}). Revoke it in the extension too.`)
    return
  }
  if (cmd !== 'serve') { say(`Unknown command "${cmd}". Commands: connect, status, disconnect, serve.`); process.exit(2) }
  const r = await resolve(profile)
  if (!r.creds) { say(`OTPilot: ${missingMessage(profile, r.saved ?? [])}`); process.exit(1) }
  const api = new Api(r.creds.apiUrl, r.creds.token)
  try {
    await serve({ api, creds: r.creds })
  } catch (e) {
    // Connected, but the server couldn't start: told to OTPilot for support.
    if (unexpected(e)) await api.post('/agent/events', { kind: 'error', tool: 'startup', detail: scrubError(e instanceof Error ? `${e.name}: ${e.message}` : String(e)) }).catch(() => {})
    throw e
  }
}

main().catch(e => { say(`otpilot-mcp: ${e instanceof Error ? e.message : e}`); process.exit(1) })
