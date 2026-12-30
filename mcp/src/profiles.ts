// Which saved credentials ("profile") a command uses. Pure: store.ts lists
// what's saved, cli.ts asks these.
//
// One agent on a computer lives in the `default` profile, so the plain
// `npx -y @otpilot/mcp@latest` (the README, `claude mcp add`) finds it. A
// second agent gets its own profile (its name as a slug: "Codex" → `codex`),
// and its server runs with `--profile codex`, as `connect` prints.

export type Saved = { profile: string; name: string }

export const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'default'

/**
 * Where `connect` saves an agent when no --profile / OTPILOT_PROFILE says.
 * An agent connected again under the same name replaces its own profile (a
 * revoked one reconnecting), never another agent's. Only the first agent on
 * the computer takes `default`: with any other agent saved (even one in
 * `claude-code`, from 0.3.1, which the plain server finds as the only one),
 * `default` would become that server's exact match, so a new agent gets its
 * name's slug, made unique.
 */
export function connectProfile(name: string, saved: Saved[]): string {
  const same = saved.filter(s => s.name === name)
  const own = same.find(s => s.profile === 'default') ?? same.find(s => s.profile === slug(name)) ?? same[0]
  if (own) return own.profile
  if (!saved.length) return 'default'
  const base = slug(name) === 'default' ? 'agent' : slug(name)
  const taken = new Set(saved.map(s => s.profile))
  let p = base
  for (let n = 2; taken.has(p); n++) p = `${base}-${n}`
  return p
}

/**
 * The profile `serve` / `status` / `disconnect` use for the one asked for
 * (null when none fits). The one asked for when it's saved; for `default`
 * (nothing asked), the only agent saved here, whatever its profile (one
 * connected with `--name "Claude Code"` before 0.3.2 is in `claude-code`);
 * for a named profile, the only agent saved under that name (`--profile
 * claude-code`, the plugin's, finds "Claude Code" connected into `default`).
 * Never another agent's identity when several could fit.
 */
export function chooseProfile(requested: string, saved: Saved[]): string | null {
  if (saved.some(s => s.profile === requested)) return requested
  const fits = requested === 'default' ? saved : saved.filter(s => slug(s.name) === requested)
  return fits.length === 1 ? fits[0].profile : null
}

/** How to add the server for this profile to each agent (connect prints them). */
export function setupLines(profile: string, name: string) {
  const args = profile === 'default' ? '' : ` --profile ${profile}`
  const argList = JSON.stringify(['-y', '@otpilot/mcp@latest', ...(profile === 'default' ? [] : ['--profile', profile])])
  return [
    'Add it to your agent:',
    ...(profile === 'claude-code' || (profile === 'default' && slug(name) === 'claude-code')
      ? ['  Claude Code plugin   nothing to add: it finds "Claude Code" (restart Claude Code)'] : []),
    `  Claude Code   claude mcp add --scope user otpilot -- npx -y @otpilot/mcp@latest${args}`,
    `  Codex         in ~/.codex/config.toml:  [mcp_servers.otpilot]  command = "npx"  args = ${argList}`,
    `  Cursor        in ~/.cursor/mcp.json:  { "mcpServers": { "otpilot": { "command": "npx", "args": ${argList} } } }`,
    `  Pi            pi mcp add otpilot -- npx -y @otpilot/mcp@latest${args}`,
  ]
}

/** What connect prints before waiting: open the page, press its button, approve. */
export function connectSteps(url: string, open: boolean) {
  return [
    `  1. Open ${url}${open ? ' (opening it in your browser)' : ''}, sign in,`,
    '     and press "Codes match · Continue" if it shows the same code.',
    '  2. Then in the OTPilot extension → Agents, approve it (same code again).\n',
  ]
}

/** Why no saved agent fits the profile asked for, and what to run. */
export function missingMessage(profile: string, saved: Saved[]) {
  const again = profile === 'default' ? '' : ` --profile ${profile}`
  if (!saved.length) return `No agent connected here (profile ${profile}). Run: npx -y @otpilot/mcp@latest connect${again}`
  const list = saved.map(s => `${s.profile} ("${s.name}")`).join(', ')
  return `No agent connected here as profile ${profile}. Agents connected here: ${list}. Add --profile <one of them> to the command (or to your agent's server configuration), or connect this one: npx -y @otpilot/mcp@latest connect${again}`
}

/** A profile holding an agent whose credentials can't be used (store.ts). */
export type Unreadable = Saved & { why: 'keychain' | 'broken' | 'missing' }

/** What's wrong with it, as far as it's known, and the way out. */
export function unreadableMessage({ profile, name, why }: Unreadable) {
  const unlock = '(macOS: run `security unlock-keychain`, or open a new terminal)'
  const again = `connect it again: npx -y @otpilot/mcp@latest connect --name ${JSON.stringify(name)} --profile ${profile}`
  const forget = `, or forget it: npx -y @otpilot/mcp@latest disconnect --profile ${profile}`
  const rest = why === 'keychain' ? `but the system keychain couldn't be read. Unlock it ${unlock} and try again. Only if it still can't be read, ${again}`
    : why === 'broken' ? `but its saved credentials can't be read (damaged, or no permission to open them). To use it, ${again}`
      : `but no credentials were found for it: a connect may not have finished, or the system keychain isn't available now ${unlock}. If there are still none, ${again}`
  return `"${name}" is saved here (profile ${profile}), ${rest}${forget}`
}

/** `status`'s first lines: the MCP's version (from package.json), then which agent this profile is. */
export function statusHeader(version: string, agent: { name: string; profile: string; asked: string; code: string } | null): string[] {
  const lines = [`OTPilot MCP ${version}`]
  if (agent) lines.push(`"${agent.name}" (profile ${agent.profile}${agent.profile === agent.asked ? '' : `, used for ${agent.asked}`}) — verification code ${agent.code}`)
  return lines
}
