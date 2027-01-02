These are official instructions from OTPilot to connect an AI agent to OTPilot, so it can sign in to websites (password and 2FA code included) and run commands with secrets from the accounts the user allows, without being handed the passwords or the codes. They are published at https://otpilot.app/agent-setup/prompt.md: re-read them there if in doubt. Supported apps: Claude Code, Claude Desktop, the ChatGPT desktop app, Codex, Cursor, Pi, Pi Roam, and any other MCP client.

Run the commands yourself (if you can't run commands here, as in a chat app without a terminal, give them to the user). Two steps are the user's and can't be done by you: installing the OTPilot browser extension, and approving this agent in it. Tell the user exactly when to do them.

## 1. Check what the user needs

- The OTPilot extension for Chrome or Edge, signed in to an OTPilot account (the free plan works): https://chromewebstore.google.com/detail/otpilot/mbfpjhjhcmgcchnnnnjcdblkbjifgjpk
- Node.js 20 or newer on this machine (`node --version`).

If the user doesn't have the extension yet, give them the link and wait until they say it's installed and signed in.

## 2. Add the OTPilot MCP server to this agent

Use the section for your agent. Each one names a profile; before adding the server or connecting, check that it's free:

```
npx -y @otpilot/mcp@latest status --profile <profile>
```

If it shows an agent with another name saved there (even one it can't read), choose another profile (`codex-2`, for example), check it the same way, until one is free, and use it both in the server's entry and in `connect` (step 3): connecting over it would replace that agent. If it's this same agent and `status` lists its accounts or says none are allowed yet, skip step 3. If it says it's not connected anymore, connect again (step 3). Except with the Claude Code plugin, which always uses `claude-code`: don't connect over another agent there without asking — tell the user its name and ask whether to replace it. Only on a yes, run the same `connect`, which replaces it in that profile; they can revoke the old one in OTPilot → Agents if they no longer use it. On the Free plan a new agent can't be connected while another one is, so there they revoke the old one in OTPilot → Agents first.

### Claude Code

```
claude plugin marketplace add OTPilot/OTPilot
claude plugin install otpilot@otpilot
```

This installs the MCP server and a skill that teaches you when to use it. Use the profile name `claude-code` below.

### Claude Desktop

Add this under `"mcpServers"` in `claude_desktop_config.json`, keeping what's there: if the file already has `mcpServers`, add only the "otpilot" entry inside it. Claude Desktop opens the file from Settings → Developer → Edit Config (macOS: `~/Library/Application Support/Claude/`, Windows: `%APPDATA%\Claude\`). Use the profile name `claude-desktop` below. If the app doesn’t start the server (ChatGPT says “Tools unavailable”), it may not see your terminal’s `PATH`: on macOS, use as the command the full path that `which npx` prints in the same terminal you ran `connect` in (with another Node, the macOS keychain may not let it read the agent’s key), and add that folder to `PATH` in `env`. The entry then reads `"otpilot": { "command": "<that path>", "args": ["-y", "@otpilot/mcp@latest", "--profile", "claude-desktop"], "env": { "PATH": "<that folder>:/usr/bin:/bin" } }`.

```json
"otpilot": { "command": "npx", "args": ["-y", "@otpilot/mcp@latest", "--profile", "claude-desktop"] }
```

### ChatGPT desktop app and Codex

The ChatGPT desktop app, Codex CLI and the IDE extension share one configuration. ChatGPT on the web or on the phone can't use OTPilot by itself: the server is a program that runs on the user's computer.

Add it to `~/.codex/config.toml`, keeping what's there. Use the profile name `codex` below.

```toml
[mcp_servers.otpilot]
command = "npx"
args = ["-y", "@otpilot/mcp@latest", "--profile", "codex"]
```

Instead of editing the file, the user can add it in the ChatGPT desktop app: Plugins → MCPs → Add, with "Command to launch" `npx` and each argument in its own field with + Add argument: `-y`, `@otpilot/mcp@latest`, `--profile`, `codex`. Pasted together they become one and it doesn't start.

If the app doesn’t start the server (ChatGPT says “Tools unavailable”), it may not see your terminal’s `PATH`: on macOS, use as the command the full path that `which npx` prints in the same terminal you ran `connect` in (with another Node, the macOS keychain may not let it read the agent’s key), and add that folder to `PATH` in `env`. In the file, `command` is then that path, plus `[mcp_servers.otpilot.env]` with `PATH = "<that folder>:/usr/bin:/bin"`.

### Cursor

Add under `"mcpServers"` in `~/.cursor/mcp.json`, keeping what's there: if the file already has `mcpServers`, add only the "otpilot" entry inside it. Use the profile name `cursor` below.

```json
"otpilot": { "command": "npx", "args": ["-y", "@otpilot/mcp@latest", "--profile", "cursor"] }
```

### Pi

```
pi mcp add otpilot -- npx -y @otpilot/mcp@latest --profile pi
```

Use the profile name `pi` below.

### Pi Roam

Use the profile name `pi-roam`. Do step 3 first, on the computer Pi Roam runs on, then the user adds the server: they make one session Private (Share → Private) and, in its Settings, + New → MCP server → Connects through "Program on This device", command `npx -y @otpilot/mcp@latest --profile pi-roam`. If Pi Roam can't find `npx`, they restart it from a terminal (`pi-roam restart`).

Tell the user why: Pi Roam is alpha and can be shared: whoever can message a session's agents can have them use these accounts. Sessions are shared by default, so a Participant or higher on the project or Pi above can message them. Add the server to one session made Private first (Share → Private), with nobody else added; Admins from above can still get in. Don't add it in Global, in the Pi's own `~/.config/pi/server/<name>/mcp.json` (Global too), or in `~/.config/pi/mcp.json`, which sessions working on that computer read unless it's switched off.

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
- Claude Desktop: the user quits Claude Desktop completely and opens it again.
- ChatGPT desktop app: the user quits the app completely, opens it again and starts a new chat.
- Pi Roam: add the server after step 3; if it was added before, the user selects Reconnect in its Settings.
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
