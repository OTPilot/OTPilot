# OTPilot: password manager and authenticator logins for your agent

Sign in to websites, 2FA/TOTP step included, and run commands that need a secret, using only the accounts you allow in [OTPilot](https://otpilot.app), a password manager with a built-in authenticator. The agent asks to use a login; it isn't handed the password or the code.

This plugin is **a skill only**: instructions that guide your agent through the connection and then teach it to use the OTPilot tools. It contains no server, hook or executable. The tools come from [`@otpilot/mcp`](https://github.com/OTPilot/OTPilot/tree/main/mcp), an open source local MCP server that you add yourself, after the agent asks you.

## Where it works

It needs local execution on your computer, such as Claude Code. OTPilot's server also has setup steps for Codex, but this plugin hasn't been tested there. It does not work in web or mobile chat.

## Examples

- "Set up OTPilot so you can sign in without me pasting passwords."
- "Log in to staging.acme.example with my QA account, 2FA included, and test the checkout."
- "Run the migration check with the database password saved in OTPilot."
- "Call the Example API with the key I keep in OTPilot."

## Set up

1. Install the OTPilot extension for Chrome or Edge and sign in to an OTPilot account. You also need Node.js 20 or newer.
2. Ask your agent to set up OTPilot. It explains each step and asks before running anything.
3. Connect the agent with `npx -y @otpilot/mcp@0.3.23 connect`, check that the code matches, and approve it in the extension.
4. Add the server to your agent (the skill gives the line for each one), restart it, and allow accounts one by one.

If you installed OTPilot's Claude Code plugin from this repository's marketplace, you already have the server and don't need this one.

## What it runs, stores and sends once connected

The plugin itself runs, stores and sends nothing. After you connect it, the server does the following on your computer.

- **Runs** `@otpilot/mcp` through `npx`, which downloads it from npm; for a sign-in, your installed Chrome or Edge (or Playwright's Chromium); for `run`, the command the agent asks for, limited to the programs you allowed for that account when you set any.
- **Uses** your passwords and 2FA codes locally: it decrypts the copies you allowed, types them into the account's own site or sets them in one command's environment.
- **Stores** the agent's key pair and token in your operating system's keychain (or a file only your user can read, under `~/.config/otpilot/`), sign-in session files under `~/.otpilot/sessions/` (OTPilot deletes each file about an hour after creating it, while its server is running, or the next time it starts; files from an earlier connection aren't deleted when you reconnect the agent, so delete those by hand) and, while a command uses a file, a temporary private copy of it.
- **Shows your agent**, and so its model provider, the names, sites and permissions of the accounts you allowed (`list_accounts`).
- **Sends** to OTPilot's API (`https://api.otpilot.app`): the agent's public key, its name and the computer's name, requests for accounts (their text and reason, which can include an account's name), a record of each use (which account, which site or command, never a value), the client and server version, the operating system, and errors with names, sites, emails and paths removed. Allowed accounts are encrypted for this agent's key; OTPilot's servers can't read them. The command's output, with the secrets it knows replaced, goes to your agent, and so to its model provider.

## Limits

No tool returns a password or a 2FA code, but a command the agent runs could print what it receives (scrubbing the output is not a security boundary), and a process with its own shell on your computer could read the stored key. The session file of a sign-in is a credential: anyone holding it can use the session until the site ends it, and deleting the file does not close it. Allow only what you would trust the agent with.

## Help

[Support](https://otpilot.app/support) · [Privacy](https://otpilot.app/privacy) · [Security](https://otpilot.app/security) · [Terms](https://otpilot.app/tos)

## License

GPL-3.0-only.
