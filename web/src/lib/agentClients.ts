// How to connect each agent to OTPilot (mirrors mcp/README.md and what
// `npx -y @otpilot/mcp@latest connect` prints).
export type AgentClient = {
  id: string
  label: string
  steps: { text: string; code?: string }[]
  note?: string // a limit or a warning, shown under the steps
  noPrompt?: boolean // it can't run commands, so it can't set itself up
}

// The apps OTPilot names as supported: the same list everywhere (a test checks).
export const AGENT_APPS = 'Claude Code, Claude Desktop, the ChatGPT desktop app, Codex, Cursor, Pi, Pi Roam'

// `connect` may save under another profile than the example (that name's taken):
// said next to every server command that names one, here, in the README and for VPS.
export const profileRule = (p: string) => `If connect says another profile than ${p} (profile ${p}-2, for example), use that one here.`

// Shown with the ChatGPT desktop app's steps until someone tries them there.
export const CHATGPT_UNTESTED = 'These steps follow OpenAI’s documentation; we haven’t tested them in the ChatGPT app yet.'

// The plugin's server always runs as claude-code, whoever is saved there.
export const PLUGIN_CHECK = 'Check the plugin’s profile with npx -y @otpilot/mcp@latest status --profile claude-code: it must show "Claude Code". If it shows another agent, use the line connect prints instead of the plugin.'

export const AGENT_CLIENTS: AgentClient[] = [
  {
    id: 'claude',
    label: 'Claude Code',
    steps: [
      { text: 'Install the plugin (the MCP server plus a skill that teaches Claude to use it):', code: '/plugin install otpilot --marketplace OTPilot/OTPilot' },
      { text: `Connect it once, then approve it in the extension if the codes match. ${PLUGIN_CHECK}`, code: 'npx -y @otpilot/mcp@latest connect --name "Claude Code"' },
    ],
  },
  {
    id: 'claude-desktop',
    label: 'Claude Desktop',
    noPrompt: true,
    steps: [
      { text: 'In a terminal (Node 20+), connect it, then approve it in the extension if the codes match:', code: 'npx -y @otpilot/mcp@latest connect --name "Claude Desktop"' },
      { text: `In Claude Desktop, open Settings → Developer → Edit Config. It opens claude_desktop_config.json (macOS: ~/Library/Application Support/Claude/, Windows: %APPDATA%\\Claude\\). Add the server, keeping what’s there. If the file already has "mcpServers", add only the "otpilot" entry inside it. ${profileRule('claude-desktop')}`, code: '{\n  "mcpServers": {\n    "otpilot": { "command": "npx", "args": ["-y", "@otpilot/mcp@latest", "--profile", "claude-desktop"] }\n  }\n}' },
      { text: 'Quit Claude Desktop completely (closing the window isn’t enough) and open it again.' },
      { text: `On macOS, if it doesn’t start (the app may not see your terminal’s PATH), run “which npx” and use that full path as "command", with the folder it’s in added to PATH. The "otpilot" entry then reads as below. ${profileRule('claude-desktop')}`, code: '"otpilot": {\n  "command": "/folder/of/npx/npx",\n  "args": ["-y", "@otpilot/mcp@latest", "--profile", "claude-desktop"],\n  "env": { "PATH": "/folder/of/npx:/usr/bin:/bin" }\n}' },
    ],
  },
  {
    id: 'codex',
    label: 'ChatGPT & Codex',
    steps: [
      { text: 'The ChatGPT desktop app, Codex CLI and the IDE extension share one configuration, so one connection serves all three. In a terminal (Node 20+), connect it, then approve it in the extension if the codes match:', code: 'npx -y @otpilot/mcp@latest connect --name Codex' },
      { text: `In the ChatGPT desktop app: Settings → MCP servers → Add server. Name it otpilot, choose STDIO, give it this command, save, then select Restart. ${CHATGPT_UNTESTED} ${profileRule('codex')}`, code: 'npx -y @otpilot/mcp@latest --profile codex' },
      { text: `Or, without the app, add it to ~/.codex/config.toml yourself. ${profileRule('codex')}`, code: '[mcp_servers.otpilot]\ncommand = "npx"\nargs = ["-y", "@otpilot/mcp@latest", "--profile", "codex"]' },
    ],
    note: 'ChatGPT on the web or on your phone can’t use OTPilot by itself: the server is a program that runs on your computer.',
  },
  {
    id: 'cursor',
    label: 'Cursor',
    steps: [
      { text: 'Connect it, then approve it in the extension if the codes match:', code: 'npx -y @otpilot/mcp@latest connect --name Cursor' },
      { text: `Add the server to ~/.cursor/mcp.json. If the file already has "mcpServers", add only the "otpilot" entry inside it. ${profileRule('cursor')}`, code: '{\n  "mcpServers": {\n    "otpilot": { "command": "npx", "args": ["-y", "@otpilot/mcp@latest", "--profile", "cursor"] }\n  }\n}' },
    ],
  },
  {
    id: 'pi',
    label: 'Pi',
    steps: [
      { text: 'Connect it, then approve it in the extension if the codes match:', code: 'npx -y @otpilot/mcp@latest connect --name Pi' },
      { text: `Add the server to Pi (then /reload in a running session). ${profileRule('pi')}`, code: 'pi mcp add otpilot -- npx -y @otpilot/mcp@latest --profile pi' },
    ],
  },
  {
    id: 'pi-roam',
    label: 'Pi Roam',
    steps: [
      { text: 'On the computer Pi Roam runs on, connect it, then approve it in the extension if the codes match:', code: 'npx -y @otpilot/mcp@latest connect --name "Pi Roam"' },
      { text: `Make the session that will use it Private (Share → Private). Then, in its Settings: + New → MCP server → Connects through: Program on This device, with this command (if Pi Roam can’t find npx, restart it from a terminal: pi-roam restart). ${profileRule('pi-roam')}`, code: 'npx -y @otpilot/mcp@latest --profile pi-roam' },
    ],
    note: 'Pi Roam is alpha and can be shared: whoever can message a session’s agents can have them use these accounts. Sessions are shared by default, so a Participant or higher on the project or Pi above can message them. Add the server to one session made Private first (Share → Private), with nobody else added; Admins from above can still get in. Don’t add it in Global, in the Pi’s own ~/.config/pi/server/<name>/mcp.json (Global too), or in ~/.config/pi/mcp.json, which sessions working on that computer read unless it’s switched off.',
  },
  {
    id: 'server',
    label: 'Server / VPS',
    steps: [
      { text: 'On the machine where your agent runs (Node 20+), connect it. Open the link it prints on any device signed in to OTPilot, and approve it in the extension if the codes match:', code: 'npx -y @otpilot/mcp@latest connect --name VPS --no-open' },
      { text: `Point your agent at the server over stdio. ${profileRule('vps')}`, code: 'npx -y @otpilot/mcp@latest --profile vps' },
      { text: 'For browser sign-ins on a server without Chrome, add a headless Chromium. The credentials stay on that machine (a 0600 file when it has no keychain), so only connect machines you trust.', code: 'npx playwright install --with-deps chromium' },
    ],
  },
  {
    id: 'other',
    label: 'Any MCP agent',
    steps: [
      { text: 'Connect it with a name of your choice, then approve it in the extension if the codes match:', code: 'npx -y @otpilot/mcp@latest connect --name "My agent"' },
      { text: `Run the server over stdio. ${profileRule('my-agent')}`, code: 'npx -y @otpilot/mcp@latest --profile my-agent' },
    ],
  },
]

