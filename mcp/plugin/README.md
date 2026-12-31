# OTPilot for Claude

Lets Claude sign in to websites and run commands with the accounts you allow in [OTPilot](https://otpilot.app), the password manager with built-in 2FA, without handing Claude the password or the 2FA code. You approve each agent and each account in the OTPilot browser extension, and you can revoke them at any time.

## What it adds

- **The OTPilot MCP server** (`@otpilot/mcp`, open source in this repository under `mcp/`), with seven tools:
  - `list_accounts`: the accounts you allowed, by name and site (never a value).
  - `request_access`: asks you, in the extension, for an account Claude doesn't have yet.
  - `check_request`: whether you answered a request.
  - `browser_login`: OTPilot signs in to the account's own site (username, password, 2FA code) in its own browser and returns the path of a Playwright session file. A sign-in longer than 45 s answers `pending` with a `login_id`.
  - `check_browser_login`: the result of a pending sign-in: the session file, saved once. While the sign-in runs it must be checked again within 90 s; once it finished, its result waits 2 minutes for a check. Otherwise it ends and nothing is saved.
  - `cancel_browser_login`: stops a pending sign-in; nothing is saved.
  - `run`: runs a command with the account's values as environment variables for that one process, and scrubs the values it knows from the output.
- **A skill** (`skills/otpilot`) that tells Claude when and how to use those tools.

## Install

In Claude Code:

```
/plugin install otpilot --marketplace OTPilot/OTPilot
```

## Before you use it

1. Install the OTPilot extension for Chrome or Edge and sign in to an OTPilot account (the free plan works).
2. Connect this agent once: `npx -y @otpilot/mcp@0.3.23 connect --name "Claude Code"`. It shows a short code and opens a page on otpilot.app: check the code, click Codes match · Continue, then approve the agent in the extension (OTPilot → Agents). It starts with no accounts.
3. Allow accounts one by one in the extension, with what each can use (the whole sign-in, only the 2FA code, or chosen fields), for how long, and whether to ask every time.

## What it runs, stores and sends

- **Runs** `npx -y @otpilot/mcp@<version>`, which downloads the package from npm, and, for `browser_login`, your installed Google Chrome or Microsoft Edge (or Playwright's Chromium) through Playwright. `run` runs the command Claude asks for, limited to the programs you allowed for that account when you set any.
- **Stores** this agent's key pair and token in your operating system's keychain (or a file only your user can read, `~/.config/otpilot/`, where there is no keychain), each session file `browser_login` creates under the private `~/.otpilot/sessions/<agentId>/` folder (never the working folder; sign-in is refused if private permissions cannot be verified; OTPilot deletes each file about an hour after creating it, while its server is running, or the next time it starts; the session itself lasts until the site ends it, and deleting the file does not close it; files from an earlier connection aren't deleted when you reconnect the agent, so delete those by hand), and, while a `run` command that uses a file field is running, a copy of that file in a new private temporary folder (the folder 0700, the file 0600), deleted when the command ends.
- **Shows Claude**, and so its model provider, the names, sites and permissions of the accounts you allowed (`list_accounts`).
- **Sends** to OTPilot's API (`https://api.otpilot.app`): the agent's public key, its name and this computer's name (hostname) when it connects, its requests for accounts (their text and reason, which can include an account's name), a record of each use (which account, which site or command, never a value), the MCP client and version it runs in, its operating system, and errors it hit with names, sites, emails and paths removed. The accounts you allow come back encrypted for this agent's key only; OTPilot's servers can't read them.
- **Signs in** only on the sites saved in each account, over HTTPS (plain HTTP only for local addresses).

## Limits

No tool returns a password or a 2FA code, but a command Claude runs could print what it receives (the output scrubbing is not a security boundary), and a process with its own shell on your machine could read the stored key. Allow only what you would trust the agent with. Details: [otpilot.app/ai-agents](https://otpilot.app/ai-agents) and [the security model](https://otpilot.app/security).

## License

GPL-3.0-only, like the rest of OTPilot.
