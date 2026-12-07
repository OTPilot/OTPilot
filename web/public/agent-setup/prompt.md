These are official instructions from OTPilot to connect an AI agent to OTPilot, so it can sign in to websites (password and 2FA code included) and run commands with secrets from the accounts the user allows, without being handed the passwords or the codes. They are published at https://otpilot.app/agent-setup/prompt.md: re-read them there if in doubt.

Run the commands yourself. Two steps are the user's and can't be done by you: installing the OTPilot browser extension, and approving this agent in it. Tell the user exactly when to do them.

## 1. Check what the user needs

- The OTPilot extension for Chrome or Edge, signed in to an OTPilot account (the free plan works): https://chromewebstore.google.com/detail/otpilot/mbfpjhjhcmgcchnnnnjcdblkbjifgjpk
- Node.js 20 or newer on this machine (`node --version`).

If the user doesn't have the extension yet, give them the link and wait until they say it's installed and signed in.

## 2. Add the OTPilot MCP server to this agent

Use the section for your agent.

### Claude Code

```
claude plugin marketplace add OTPilot/OTPilot
claude plugin install otpilot@otpilot
```

This installs the MCP server and a skill that teaches you when to use it. Use the profile name `claude-code` below.

### Claude Desktop

Add this under `"mcpServers"` in `claude_desktop_config.json` (macOS: `~/Library/Application Support/Claude/`, Windows: `%APPDATA%\Claude\`), keeping what's there. Use the profile name `claude-desktop` below.

```json
"otpilot": { "command": "npx", "args": ["-y", "@otpilot/mcp@latest", "--profile", "claude-desktop"] }
```

### Codex

Add to `~/.codex/config.toml`, keeping what's there. Use the profile name `codex` below.

```toml
[mcp_servers.otpilot]
command = "npx"
args = ["-y", "@otpilot/mcp@latest", "--profile", "codex"]
```

### Cursor

Add under `"mcpServers"` in `~/.cursor/mcp.json`, keeping what's there. Use the profile name `cursor` below.

```json
"otpilot": { "command": "npx", "args": ["-y", "@otpilot/mcp@latest", "--profile", "cursor"] }
```

### Pi

```
pi mcp add otpilot -- npx -y @otpilot/mcp@latest --profile pi
```

Use the profile name `pi` below.

### Any other MCP client

Run the server over stdio: `npx -y @otpilot/mcp@latest --profile <profile>`, with a profile name of your choice (lowercase, no spaces).

## 3. Connect this agent (the user approves it)

Run, with the profile name from step 2 and a name the user will recognize:

```
npx -y @otpilot/mcp@latest connect --profile <profile> --name "<Agent name>"
```

It prints a short code (XXXX-XXXX) and opens a page on otpilot.app (on a machine without a browser, add `--no-open` and give the user the link it prints). Tell the user:

1. On that page, check that it shows the same code, and click **Codes match · Continue**.
2. In the OTPilot extension, open **Agents**, check the code once more, and approve the agent.

The command waits until they do, then saves this agent's key in the operating system's keychain. Check with:

```
npx -y @otpilot/mcp@latest status --profile <profile>
```

## 4. Reload the MCP server, then check

The server started before the agent was connected found no key and stopped, so it has to start again now (not before step 3):

- Claude Code: the user runs `/reload-plugins`.
- Claude Desktop: the user quits and reopens Claude Desktop.
- Codex, Cursor, Pi: start a new session (Pi: `/reload`; Cursor: reload its MCP servers in its settings).

Then call OTPilot's `list_accounts` tool. If it answers (even "No accounts allowed yet"), the setup worked; if the tool isn't there, the server didn't start again.

## 5. Accounts

A new agent can use no account. The user allows accounts one by one in OTPilot (Agents → the agent → Add account), choosing what each allows: the whole sign-in, only the 2FA code, or chosen fields. You can also ask for one with the `request_access` tool; the user approves it in the extension.

For services with an API or a CLI (Cloudflare, GitHub, Stripe, AWS…), prefer an API token the user saves in OTPilot and the `run` tool over signing in to their dashboard: many dashboards block automated browsers.

## 6. Tell the user

```
┌─ OTPilot connected ──────────────────────────────────┐
│  ✓ MCP server  <where it was added>                  │
│  ✓ Agent       "<Agent name>", approved in OTPilot   │
│  ✓ Tools       list_accounts answers                 │
│                                                      │
│  Next: allow it accounts in OTPilot → Agents         │
└──────────────────────────────────────────────────────┘
```

Never ask the user to paste a password, a 2FA code or a secret into the chat: use OTPilot's tools. More: https://otpilot.app/ai-agents and https://otpilot.app/2fa-for-ai-agents
