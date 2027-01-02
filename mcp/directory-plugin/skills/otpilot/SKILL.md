---
name: otpilot
description: Sign in to websites and run commands with logins from the user's OTPilot password manager and authenticator (passwords, 2FA/TOTP codes, API keys) without being handed the values. Use when a task needs authentication - a login, a password, a 2FA code or a secret - that the user keeps in OTPilot, or when the user asks to set OTPilot up.
---

# Using credentials through OTPilot

OTPilot holds the user's passwords and 2FA codes. Through the `otpilot` MCP tools you can **use** the accounts the user allowed you; the tools don't return the values. Never ask the user to paste a password, a 2FA code, a recovery key, a master password or any other secret into the chat.

If you have the `list_accounts` tool, OTPilot is connected: skip the setup below.

## Where this works

The `otpilot` tools come from a server that runs on the user's computer. It needs an agent with local execution, such as Claude Code. The server also has setup steps for Codex, but this plugin hasn't been tested there. In a web or mobile chat there is nothing to set up: tell the user that, and don't look for another way to get or type their credentials.

## Setup (only if the `otpilot` tools aren't available)

This plugin holds only these instructions; the server is added separately. Explain the steps and **ask the user before you install or run anything**, or change their configuration. Say what it does: it downloads the `@otpilot/mcp` package from npm and pairs this agent with their OTPilot account. If they say no, stop.

1. The user installs the OTPilot extension for Chrome or Edge (from https://otpilot.app) and signs in to an OTPilot account. The computer also needs Node.js 20 or newer.
2. Connect this agent, in a terminal **on the user's computer** (if your shell runs in a sandbox or virtual machine, give the user the command to run themselves):

   ```
   npx -y @otpilot/mcp@0.3.24 connect --name "<this agent, e.g. Codex>"
   ```

   It shows a verification code, opens a page on otpilot.app and waits.
3. Only the user can approve it: on that page they check the code matches and press **Codes match · Continue**; then in the extension, **Agents**, they check the code again and approve the agent.
4. Add the server to this agent. Keep the exact version below (`connect` prints lines with a newer-version tag; use these instead), and keep any `--profile <profile>` that `connect` printed, after the package name:
   - Claude Code: `claude mcp add --scope user otpilot -- npx -y @otpilot/mcp@0.3.24`
   - Codex, `~/.codex/config.toml`: `[mcp_servers.otpilot]` `command = "npx"` `args = ["-y", "@otpilot/mcp@0.3.24"]`
5. The user restarts the agent (or reloads its MCP servers) so the tools load. Then call `list_accounts`: an answer, even with no accounts yet, means it works.
6. A new agent can use no account. The user allows them one by one in the extension (**Agents**), or you ask for one with `request_access`.

If a tool says the agent is no longer connected (it was revoked), ask the user whether to reconnect it under the same name (`npx -y @otpilot/mcp@0.3.24 connect --name "<its name>"`, which replaces its own credentials; or `connect --profile <profile>` when its server configuration names a `--profile`). They approve it and allow its accounts in the extension, then restart the agent.

## Find what you can use

Call `list_accounts`. Each account says what it allows: its **2FA code** only, its **sign-in** (username, password, 2FA), or chosen fields; whether it **asks the user every time**; and whether it's limited to some commands.

Need an account that isn't listed? Call `request_access` with a short `query` (the service, e.g. `"staging AWS"`) and a `reason` the user will read. It waits up to 90 s for the user to answer in the OTPilot extension.

You don't have to check first: `browser_login` and `run` ask the user themselves when the account isn't allowed yet, or doesn't allow what they need (its sign-in when only the 2FA code is allowed, its 2FA code, a field). The user gets the request in OTPilot with the account already picked; if it's still waiting, tell them (see below) and call the tool again: it waits for the same request instead of asking twice.

## Test or use a website

1. `browser_login` with the account's name (and `url` if you need a specific page of that site). OTPilot signs in itself: username, password and the 2FA code.
2. It returns the path of a Playwright **storageState** file (under `~/.otpilot/sessions/`). If the sign-in takes longer than 45 s (the user approving on their phone, a visible window), it answers `pending` with a `login_id` instead: call `check_browser_login` with it, and again while it says pending (within 90 s each time while it runs; a finished sign-in waits 2 minutes), or it ends without a session. That check returns the path; checking again returns the same file. Call `cancel_browser_login` if you no longer need it. One sign-in runs at a time. Continue signed in with the path:

```ts
const context = await browser.newContext({ storageState: '/path/returned/by/browser_login.json' })
```

With the Playwright MCP or a test runner, pass the same path as the storage state. **The session file is a credential.** OTPilot deletes the file about an hour after creating it, while its server is running, or the next time it starts; the session itself lasts until the site ends it, and deleting the file does not close it. Sessions are stored outside the working directory and outside any git repository.

**2FA with another default method.** Many sites (GitHub, Google, Microsoft…) show a passkey, a security key or a prompt on a phone first, and the authenticator app's code only under "More options", "Try another way" or "Use your authenticator app". OTPilot looks for that option and uses the code; you don't need to do anything. If it still can't (the site offers no authenticator app, or the account has no 2FA code in OTPilot), the result says so: tell the user what the site asked for. Never finish the sign-in by hand, and never ask the user to paste a code.

**What OTPilot tries before asking for a person.** It uses what the account allows: the password, the authenticator-app code (also when the page first offers a code by text or email, or an approval on the phone), and "Sign in with Google / GitHub" when that account allows it. If one of those doesn't get there (a code sent to the user, a passkey, a stop at the provider, a rejected password), a headless sign-in tries one other allowed method once, in the same use; never after a captcha or a limit. A missing provider account or authenticator code is requested in OTPilot (Agents → Requests).

**When a person is needed**, the result says "Tell the user:" with up to 3 steps and lists `options` (the methods the page offers and their state). Tell the user right away, in the chat, with those steps; don't carry on silently, don't call `show_browser: true` before they say they're ready, and never ask them for a code.

A site behind a bot check gets a visible browser window where the user may have to solve it (`show_browser: false` never opens one, e.g. on a server). If it can't finish, its note says why (a bot check such as Cloudflare Turnstile inside the form, a code the site emailed, sign-ins limited for now, a wrong password): tell the user that, in their words, and what they can do (clear the check in a window with `show_browser: true`, sign in themselves, try later); don't retry in a loop.

**Prefer the API when there is one.** Cloud dashboards often block automated browsers (Cloudflare's runs Turnstile, for one). For a service with an API or a CLI (Cloudflare's `cf` or `wrangler`, GitHub's `gh`, Stripe, AWS…), ask the user to save an API token in OTPilot (an "API credential" item, the token in its API key field) and allow it to you, then use `run` with it, e.g. `{ "CLOUDFLARE_API_TOKEN": "Cloudflare API/API key" }`. Sign in with `browser_login` for what only the website does.

## Run a command that needs a secret

Call `run` with the secrets as environment variables written as references `"<account>/<field>"`:

```json
{ "command": "psql -h db.staging.acme.io -U app -c 'select count(*) from payments'",
  "env": { "PGPASSWORD": "Staging DB/password" } }
```

Fields: `username`, `password`, `totp` (a fresh 2FA code), `notes`, or a custom field by its label (`"Stripe/Secret key"`). The output comes back with the values OTPilot recognizes replaced by `[REDACTED]`; a partial or transformed value can get through, so never print them.

Recipes:
- **API call**: `curl -s -H "Authorization: Bearer $TOKEN" https://api.example.com/me` with `{ "TOKEN": "Example API/API key" }`.
- **2FA in an e2e test**: run the test with `{ "E2E_USER": "App/username", "E2E_PASS": "App/password", "E2E_TOTP": "App/totp" }`; the test reads them from `process.env`. A `totp` value is valid for about 30 s: start the test right away.
- **CLI login**: pass the token or password through the env variable the tool documents (`PGPASSWORD`, `MYSQL_PWD`, `GH_TOKEN`, `AWS_*`…), never as an argument.
- **A key file** (SSH key, Apple `.p8`, service-account JSON): `"<account>/@file"` (or the file field's label) sets the variable to the **path** of a private temporary copy (0600) that's deleted when the command ends. Git over SSH: `GIT_SSH_COMMAND='ssh -i "$KEY" -o IdentitiesOnly=yes' git push deploy main` with `{ "KEY": "Deploy key/@file" }`. fastlane with an App Store Connect key: `{ "ASC_KEY_PATH": "Apple API key 2X9R4HXF34/@file", "ASC_KEY_ID": "Apple API key 2X9R4HXF34/Key ID", "ASC_ISSUER_ID": "Apple API key 2X9R4HXF34/Issuer ID" }`.

## Waiting for the user

When a tool answers **"Waiting for approval"**, tell the user plainly: *"I need access to X — approve it in the OTPilot extension (Agents)."* Then call the tool again, or `check_request` with the request id. If the user denies, don't ask again for the same thing.

Some accounts' plans limit how many `browser_login` and `run` calls can be made (checking or cancelling a sign-in doesn't count). When a tool says the uses are used up, tell the user when they're available again, and don't call those tools again before that date.

A `run` with a wrong field name still counts as a use (it can only be checked once the account is open), so use the field names the user gave you.

## Never

- Never print, echo, encode, write to a file or send a secret anywhere: the user trusted you with access, not with the values. (OTPilot scrubs what it returns, but don't try to get around it.)
- Never chain other commands onto a command an account is limited to.
- Session files are stored in `~/.otpilot/sessions/` (outside your project). OTPilot deletes each about an hour after creating it, while its server is running, or the next time it starts. The session lasts until the site ends it: deleting the file does not close it.
