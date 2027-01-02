# OTPilot for AI agents (`@otpilot/mcp`)

[![skills.sh](https://skills.sh/b/OTPilot/OTPilot)](https://skills.sh/OTPilot/OTPilot)

Let **Claude Code, Claude Desktop, the ChatGPT desktop app, Codex, Cursor, Pi, Pi Roam** or any MCP agent sign in to websites and run commands with your passwords and 2FA codes — **without the agent being handed them**. You choose which accounts each agent may use, in the [OTPilot](https://otpilot.app) browser extension.

```bash
npx -y @otpilot/mcp@latest connect
```

1. It shows a **verification code** and opens a page to sign in to OTPilot (a free account works). Press **Codes match · Continue** there if the page shows the same code.
2. In the extension, **Agents** shows the agent: approve it if the code matches.
3. Allow it some accounts (Agents → **+ Add account**), or let it ask for them as it works.

**Claude Code plugin** (the MCP server plus a skill that teaches Claude to use it):

```
/plugin install otpilot --marketplace OTPilot/OTPilot
```

(Before Claude Code 2.1.275: `/plugin marketplace add OTPilot/OTPilot`, then `/plugin install otpilot@otpilot`.)

then connect it once: `npx -y @otpilot/mcp@latest connect --name "Claude Code"`. Check the plugin’s profile with `npx -y @otpilot/mcp@latest status --profile claude-code`: it must show "Claude Code". If it shows another agent, use the line `connect` prints instead of the plugin.

Or add the server to your agent yourself (`connect` prints these for you):

These lines are for the first agent on this computer. For another one, use the lines `connect` prints, with its `--profile`.

| Agent | |
|---|---|
| Claude Code | `claude mcp add --scope user otpilot -- npx -y @otpilot/mcp@latest` |
| Codex | `~/.codex/config.toml`: `[mcp_servers.otpilot]` `command = "npx"` `args = ["-y", "@otpilot/mcp@latest"]` |
| Cursor | `~/.cursor/mcp.json` (if it already has `mcpServers`, add only the `"otpilot"` entry inside it): `{ "mcpServers": { "otpilot": { "command": "npx", "args": ["-y", "@otpilot/mcp@latest"] } } }` |
| [Pi](https://pi.dev) | `pi mcp add otpilot -- npx -y @otpilot/mcp@latest` |

**Claude Desktop:** connect it (`npx -y @otpilot/mcp@latest connect --name "Claude Desktop"`, in a terminal), then open Settings → Developer → Edit Config, which opens `claude_desktop_config.json` (macOS `~/Library/Application Support/Claude/`, Windows `%APPDATA%\Claude\`). Add the server, keeping what's there (if the file already has `mcpServers`, add only the "otpilot" entry inside it), then quit Claude Desktop completely and open it again. If connect says another profile than claude-desktop (profile claude-desktop-2, for example), use that one here. If the app doesn’t start the server (ChatGPT says “Tools unavailable”), it may not see your terminal’s `PATH`: on macOS, use as the command the full path that `which npx` prints in the same terminal you ran `connect` in (with another Node, the macOS keychain may not let it read the agent’s key), and add that folder to `PATH` in `env`. The entry then reads `"otpilot": { "command": "<that path>", "args": ["-y", "@otpilot/mcp@latest", "--profile", "claude-desktop"], "env": { "PATH": "<that folder>:/usr/bin:/bin" } }`.

```json
{ "mcpServers": { "otpilot": { "command": "npx", "args": ["-y", "@otpilot/mcp@latest", "--profile", "claude-desktop"] } } }
```

**ChatGPT desktop app, Codex CLI and the IDE extension** [share one configuration](https://developers.openai.com/codex/mcp), so one connection serves all three (`connect --name Codex`). Add it to `~/.codex/config.toml`, keeping what's there. If connect says another profile than codex (profile codex-2, for example), use that one here.

```toml
[mcp_servers.otpilot]
command = "npx"
args = ["-y", "@otpilot/mcp@latest", "--profile", "codex"]
```

Then quit the ChatGPT app completely, open it again and start a new chat (in Codex CLI, start a new session). Instead of editing the file, in the app: Plugins → MCPs → Add, with **Command to launch** `npx` and each argument in its own field with **+ Add argument**: `-y`, `@otpilot/mcp@latest`, `--profile`, `codex`. Pasted together they become one and it doesn't start. If connect says another profile than codex (profile codex-2, for example), use that one here.

If the app doesn’t start the server (ChatGPT says “Tools unavailable”), it may not see your terminal’s `PATH`: on macOS, use as the command the full path that `which npx` prints in the same terminal you ran `connect` in (with another Node, the macOS keychain may not let it read the agent’s key), and add that folder to `PATH` in `env`. In the file, `command` is then that path, plus `[mcp_servers.otpilot.env]` with `PATH = "<that folder>:/usr/bin:/bin"`.

ChatGPT on the web or on your phone can't use OTPilot by itself: the server is a program that runs on your computer.

**Pi Roam:** on the computer Pi Roam runs on, `npx -y @otpilot/mcp@latest connect --name "Pi Roam"`. Make the session that will use it Private (Share → Private); then, in its Settings: + New → MCP server → Connects through **Program on This device**, command `npx -y @otpilot/mcp@latest --profile pi-roam`. If connect says another profile than pi-roam (profile pi-roam-2, for example), use that one here. Also: if Pi Roam can't find `npx`, restart it from a terminal (`pi-roam restart`) ([Pi Roam's MCP docs](https://github.com/earendil-works/pi/blob/main/apps/roam/plugins/mcp/README.md)).

> Pi Roam is alpha and can be shared: whoever can message a session's agents can have them use these accounts. Sessions are shared by default, so a Participant or higher on the project or Pi above can message them. Add the server to one session made Private first (Share → Private), with nobody else added; Admins from above can still get in. Don't add it in Global, in the Pi's own `~/.config/pi/server/<name>/mcp.json` (Global too), or in `~/.config/pi/mcp.json`, which sessions working on that computer read unless it's switched off.

**Skill for any agent:** [`plugin/skills/otpilot/SKILL.md`](https://github.com/OTPilot/OTPilot/blob/main/mcp/plugin/skills/otpilot/SKILL.md) teaches an agent when and how to use these tools (and how to set them up). Install it with `npx skills add OTPilot/OTPilot` (it asks which agents), or copy it to your agent's skills folder. This repository is its only official source.

For Codex and other agents that read `AGENTS.md`, add a line so they reach for it: *"For passwords, 2FA codes, API keys or any login, use the `otpilot` MCP tools (list_accounts, browser_login, run); never ask me to paste a secret."*

Each agent is its own identity, approved on its own: connect Claude Code and Codex separately (`connect --name Codex`). `--name` is the name OTPilot shows. The first agent connected on a computer is the **default profile**, which the lines above use; a second one gets its own (`--name Codex` → profile `codex`, or pick one with `--profile`), and `connect` prints its server lines with `--profile codex`. With a single agent on the computer, the plain server finds it whatever its profile.

### On a server or VPS

Run it where the agent runs — your laptop, a VPS, a container. On a server without a browser, skip the opener and open the printed link on any device signed in to OTPilot, then approve it in the extension if the codes match:

If connect says another profile than vps (profile vps-2, for example), use that one here.

```bash
npx -y @otpilot/mcp@latest connect --name VPS --no-open
npx -y @otpilot/mcp@latest --profile vps                 # what the agent runs
npx playwright install --with-deps chromium       # only for browser_login without Chrome
```

With no keychain (a bare Linux box) the credentials go to `~/.config/otpilot/mcp-<profile>.json` (0600): the accounts you allow are opened on that machine, so connect only machines you trust — whoever has root there can use them.

### Updating

Set up as above (`npx -y @otpilot/mcp@latest`), there's nothing to install: **restart your agent** (quit and reopen it, or start a new session) and npx fetches the newest version when the server starts. Your connection stays: no need to run `connect` again or approve the agent again.

- Which version runs: `npx -y @otpilot/mcp@latest --version` (the releases are in the [changelog](https://github.com/OTPilot/OTPilot/blob/main/CHANGELOG.md)).
- Still the old one after a restart? npx reused its cache: `rm -rf ~/.npm/_npx`, then restart the agent.
- Pinned a version (`@otpilot/mcp@0.2.0`) or installed it globally (`npm i -g`)? Switch to `@otpilot/mcp@latest` in your agent's configuration, or run `npm i -g @otpilot/mcp@latest`.
- Claude Code plugin: `/plugin update otpilot` also updates the skill. The skill installed with `npx skills add OTPilot/OTPilot`: run it again.

## Tools

| Tool | What the agent gets |
|---|---|
| `list_accounts` | The accounts it may use, by name and site |
| `request_access(query, reason)` | Asks you for another account; you pick it in the extension |
| `browser_login(account, url?)` | OTPilot signs in (username, password, 2FA — only on the account's own site) and returns a Playwright `storageState` file with the session. A sign-in longer than 45 s (a phone approval, a visible window waiting for you) answers `pending` with a `login_id` instead |
| `check_browser_login(login_id, reason?)` | The result of a pending sign-in: waits up to 45 s, then `pending` again, or the session file (saved once; asking again returns the same file), or why it stopped. While the sign-in runs, the agent must check again within 90 s; once it finished, its result waits 2 minutes for a check. Otherwise it ends and nothing is saved. Each call waits at most 45 s, saving included |
| `cancel_browser_login(login_id)` | Stops a pending sign-in: its browser closes and nothing is saved |
| `run(command, env)` | Runs the command with secrets in its environment (`{ "PGPASSWORD": "Staging DB/password" }`, `…/totp` for a fresh 2FA code); output comes back with the values it recognizes removed (a partial or transformed one can get through) |
| `check_request(request_id)` | Whether you answered a request that was still waiting |

No tool returns a password, a 2FA code or any other value.

## Plans

- **Free:** one connected agent, any number of accounts, and **10 uses a month** (UTC; they renew on the 1st, unused ones don't carry over). A use is one `browser_login` or one `run` call, however many accounts it uses. `list_accounts`, `request_access`, `check_request`, `check_browser_login` and `cancel_browser_login` never count; `list_accounts` says how many uses are left. When they run out, the tools answer with the date they renew and a link to upgrade, and the agent should tell you. A `run` with a wrong field name (a custom field's label that doesn't exist) still counts as a use, because the name can only be checked once the account is open: use the field names the user gave you.
- **Personal, Team, and the 30-day Personal trial:** unlimited agents and uses.

The limit is a meter, counted where OTPilot's server hands an account's encrypted copy to the MCP (`POST /agent/grants/open`, once per tool call; a retry of the same call isn't counted twice). It's not a security boundary: this MCP is open source, and a modified one could keep the copies it opened. What protects your accounts is what you allow each agent (above), not the count.

The MCP sends its version on every call (`x-otpilot-mcp`). An older MCP (0.2.0 and before) on the Free plan is told to update: restart the agent so `npx -y @otpilot/mcp@latest` fetches the current one. (Releases: the API goes out first, then this package.)

## Security

- **The agent's own key.** `connect` creates an ECDH P-256 keypair; the private key stays in your OS keychain. Each account you allow is a copy, holding only what you chose (just the 2FA code, the sign-in, or chosen fields), encrypted for that key in the extension. OTPilot's servers only see ciphertext.
- **Two approvals.** Connecting an agent gives it nothing; each account is allowed per agent. The verification code is derived from the agent's public key on every side, so a swapped key shows a different code.
- **Limits you set:** for a while or until revoked, "ask me every time", and "only with these commands": `run` then accepts only that program, called by name and resolved on the server's PATH (never from the working or temp directory), as a single command with no chaining or redirection — a guard against mistakes and simple tricks, not against an agent that can plant its own binary on your PATH. One call can wait for at most 10 "ask me every time" approvals: a command using more is refused before anything is asked. One call can also use at most 20 accounts in all (the server's limit): a command using more is refused the same way.
- **Only over HTTPS** (plain HTTP just for local hosts), and the secrets it recognizes are scrubbed from what comes back — before the output is cut, so none is left half-removed (a partial or transformed value can get through). A timeout kills the command and everything it started.
- **Only on the right site.** `browser_login` fills only on pages the account's saved sites cover.
- **Activity and revoke** in the extension's Agents view.
- **The honest limit:** an agent that runs commands decides what they do and could try to reveal a secret on purpose. OTPilot scrubs secrets from what it returns; for sensitive accounts allow only the 2FA code, limit the commands, or turn on "ask me every time".

## Commands

```
otpilot-mcp connect [--name "Claude Code"] [--profile p] [--no-open]
                                       # --name: shown in OTPilot; --profile: where it's saved here
                                       # (default: `default` for the first agent, else the name's slug)
otpilot-mcp status [--profile p]       # MCP version, name, profile, verification code, allowed accounts
otpilot-mcp disconnect [--profile p]   # forget the credentials here (revoke it in the extension too)
otpilot-mcp [serve] [--profile p]      # the MCP server (stdio) — what your agent runs
```

`browser_login` uses your installed Google Chrome (or Edge); without one, run `npx playwright install chromium`. Live sessions are saved only in `~/.otpilot/sessions/<agentId>/`, never in the working directory. **A session file is a credential.** OTPilot deletes it about an hour after creating it, while its server is running, or the next time it starts; the session itself lasts until the site ends it, and deleting the file does not close it. OTPilot checks `0700` directories and creates `0600` files on POSIX; on Windows it checks private filesystem ACLs and creates the file with a protected ACL for the current user. If private storage cannot be verified, it refuses before opening the grant. `~/.otpilot/sessions/.gitignore` contains `*` so git never commits session files. If saving it fails for a passing reason, only the save is tried again (up to 3 times), without signing in again. A session is saved only when the agent collects it (`browser_login` itself, or `check_browser_login`) and only if the login's access in OTPilot is unchanged since the sign-in started. A sign-in runs at most 10 minutes; one MCP process runs one sign-in at a time and keeps nothing across restarts. `disconnect` deletes this agent's session files. It does not move or delete old session files from working directories.

**What you have first, then you.** Without a window, `browser_login` uses what the account allows before needing a person (with `show_browser: true` it signs in as usual and you do the step): its password, its authenticator-app code (also when the page first offers a code by text or email, or an approval on your phone) and the provider you allowed for it. Headless, if the first way ends in a code sent to you, a passkey, a stop at the provider or a rejected password, it tries one other allowed way once, in the same use; never after a captcha or a sign-in limit, and nothing already sent is sent again. It asks you in OTPilot (Agents → Requests) for an authenticator code a copy lacks, and for a provider account a passwordless login needs: before opening it when that login can't have a code, otherwise only once the sign-in ends lacking the account. "Ask every time" accounts need a second approval after you allow a 2FA code. Otherwise the answer tells the agent what to tell you: "Tell the user:" with up to three steps, and `options` in its structured content. It opens no window on its own, and it doesn't support Sign in with Apple or Microsoft.

**Sign in with Google / GitHub.** Each page's role — the site, or the provider it signs in with — is decided by its origin and checked again right before each fill; the provider's account fills only on its exact sign-in host (never a look-alike), whether the site's button led there or the site redirected there by itself, and the session is saved only back on one of the login's sites. A login that signs in with a provider never fills its own credentials there. A login holding both a site and a provider's sign-in (without signing in with it) fills nothing on the provider's domains and stops with what to do: open it in OTPilot's Vault and choose **Separate…**. A login that is only the provider's (signing in on Google directly) signs in there itself, even with "Sign in with" that same provider checked, and when the provider then sends the browser to another of its own domains (`accounts.google.com` → `myaccount.google.com`) the session is saved with only that provider's cookies and storage. A field is filled only with evidence that it signs in, tied to the control that will send it (a sign-up action, page or new-password field refuses it; a "Sign in with Google", "Already have an account?" or Show password beside it never counts; with several submit buttons OTPilot clicks the one it chose): OTPilot follows the page's "Sign in" link instead, only when it leads to a site the login covers, or answers `no_form`. A redirect loop stops the sign-in with a reason.

Clients that request MCP progress receive periodic updates during approval and browser waits. Failed sign-ins return text, plus local `structuredContent`: `stage`, `reason`, `duration_ms`, `visible_state` and `suggestion`. The text ends with the same diagnostic in one line (`[stage=… reason=… visible_state=…] Next: …`), for clients that show an agent only the text of an error. These fields contain no page content, credentials or file paths; a site the browser couldn't open is named by the address tried (origin and path, no query). A `pending` answer while a visible window waits on the user says which step they must complete there now. Email/SMS delivery, passkeys, human checks and provider consent are for the user. Headless sign-ins stop at an identified manual step; an explicitly visible sign-in on a machine with a display may briefly wait and signal what the user needs to do. OTPilot never reopens a blocked login. On a 2FA challenge without a code field, it may choose the authenticator-app option (or open More options first, then wait for the list of methods) only when that account already permits TOTP. It never selects SMS, email, recovery, push, or passkeys. OTPilot leaves delivery-code fields alone even if they mask input like a password and only their label or placeholder identifies email or SMS. A phone may host an authenticator app; explicit delivery or ambiguous instructions still require the user. A permitted app gets a short grace period for its signed-in UI after a manual step; OTPilot still requires positive sign-in evidence (such as a newly visible sign-out action). A redirect or vanished prompt alone is not enough. Without TOTP permission, OTPilot can suggest and request access for the login if a clearly named authenticator option is already visible and there is no code field, or if the actual field clearly asks for an authenticator. A generic or delivery-code field cannot trigger that request. Agents → Activity explains the existing failure reason; a recent manual intervention can show a generic card in the extension's existing notice poll.

License: GPL-3.0. Source: [github.com/OTPilot/OTPilot](https://github.com/OTPilot/OTPilot/tree/main/mcp).
