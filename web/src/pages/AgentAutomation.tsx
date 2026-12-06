import { Head } from 'vite-react-ssg'
import { Seo } from '../seo'
import Navbar from '../components/Navbar'
import Footer from '../components/Footer'
import AgentTerminal from '../components/AgentTerminal'
import AgentSetup from '../components/AgentSetup'
import { CHROME_STORE_URL } from '../lib/browser'
import { FREE_AGENTS, FREE_AGENT_USES } from '../lib/agents'

// 2FA for AI agents and automation: the use-case page (recurring jobs that
// sign in to many accounts with 2FA). Every claim here must match what the
// extension + the OTPilot MCP server do today: check before adding one.

const useCases = [
  {
    title: 'QA on staging and test accounts',
    text: 'Your agent signs in to each environment\'s test accounts, 2FA included, and hands the session to Playwright. No shared phone, no TOTP secret in the test repo.',
  },
  {
    title: 'Back-office and finance portals',
    text: 'Statements, invoices and reports behind a 2FA login: the agent signs in, downloads what the job needs, and you get the result.',
  },
  {
    title: 'Daily checks on dashboards',
    text: 'Admin panels and consoles a person used to open every morning. The agent signs in when the job runs, on the site saved in the account and nowhere else.',
  },
  {
    title: 'Many accounts, one process',
    text: 'Client portals, regions, tenants: allow the agent the twenty accounts a job touches, each one on its own, and see every use in the log.',
  },
  {
    title: 'End-to-end tests with 2FA',
    text: 'A test that logs in with 2FA gets a fresh code injected at run time (MY_APP/totp), so it passes without anyone holding a phone.',
  },
  {
    title: 'Scripts with API keys and secrets',
    text: 'psql, curl, deploy scripts: secrets go in as environment variables for that one command and are scrubbed from the output the agent reads.',
  },
]

const compare: [string, string, string][] = [
  ['Where the secret lives', 'In plaintext, in a .env file or a CI variable', 'Encrypted for that agent\'s key; the agent is never handed it'],
  ['What the agent can do with it', 'Read it, print it, reuse it anywhere', 'Ask OTPilot to sign in, on the account\'s own site only'],
  ['Who decides', 'Whoever has the file', 'You, per agent and per account, in the extension'],
  ['Limits', 'None', 'Scope (2FA only, sign-in, fields), expiry, or ask every time'],
  ['Record', 'None', 'Every use: which agent, which account, when'],
  ['Taking it back', 'Rotate the secret everywhere it was copied', 'Revoke the agent or one account, in one click'],
]

const handled = [
  {
    title: 'The whole sign-in',
    text: 'Username, password and the 2FA code; two-step pages, "Continue with email", and 2FA steps that show a phone prompt first: OTPilot picks the authenticator app.',
  },
  {
    title: 'Sign in with Google or GitHub',
    text: 'For sites without a password, when you allow it for that account. Google\'s password only goes to Google\'s own sign-in page, and your agent gets the site\'s session, not your Google one.',
  },
  {
    title: 'Headless by default',
    text: 'Sign-ins run in a browser no one sees, on your computer or the server where your agent runs. On a computer with a screen, a bot check opens a window so you can clear it.',
  },
  {
    title: 'It reads the page',
    text: 'A code sent by email, sign-ins limited for now, a wrong password: OTPilot says so to the agent instead of retrying, so a job never locks an account.',
  },
]

const faq = [
  {
    q: 'Is this a separate product?',
    a: 'No. It is OTPilot, the password manager with built-in 2FA, plus the OTPilot MCP server your agent runs. You manage your accounts and approvals in the browser extension; the agent only ever talks to the MCP server.',
  },
  {
    q: 'Which agents and tools does it work with?',
    a: 'Any agent that supports the Model Context Protocol (MCP): Claude Code, Claude Desktop, Codex, Cursor and others. Signed-in sessions are Playwright storageState files, so the agent\'s browser automation can load them.',
  },
  {
    q: 'Can the agent see the password or the 2FA code?',
    a: 'Not through OTPilot: no tool returns a secret, and errors never include one. An agent that runs commands decides what those commands do, though, and an agent with its own shell on your machine could read the MCP server\'s stored key. Only allow what you would trust the agent with; for sensitive accounts allow only the 2FA code, limit the commands, or turn on "ask every time".',
  },
  {
    q: 'Does it work unattended?',
    a: 'Yes, for accounts you allowed until you revoke them: the job doesn\'t need Chrome open or anyone at the keyboard. Accounts set to "ask every time", and new accounts the agent asks for, wait for your approval in the extension.',
  },
  {
    q: 'What happens when a site asks for something OTPilot can\'t do?',
    a: 'It stops and tells the agent why: a code the site emailed, a captcha, a permission to give, sign-ins limited for now. Nothing is resubmitted on its own.',
  },
  {
    q: 'What does it cost?',
    a: `It is included in every plan. Free connects ${FREE_AGENTS} agent with as many accounts as you like and ${FREE_AGENT_USES} uses a month (a use is one sign-in or one command); Personal and Team have no limit on uses.`,
  },
]

function Check({ className = 'text-teal-400' }: { className?: string }) {
  return (
    <svg className={`w-4 h-4 mt-0.5 shrink-0 ${className}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5} aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" d="M4.5 12.75l6 6 9-13.5" />
    </svg>
  )
}

const CTA = 'inline-flex items-center gap-2 px-6 py-3 rounded-xl bg-gradient-to-r from-violet-400 to-teal-400 text-black font-semibold hover:opacity-90 transition-opacity shadow-lg shadow-violet-500/20'

export default function AgentAutomation() {
  return (
    <div className="min-h-screen bg-[#0a0a0f]">
      <Seo
        title="2FA for AI agents and automation — OTPilot"
        description="The authenticator your AI agents and automations can use: they sign in with passwords and 2FA codes, and run jobs across many accounts, without ever seeing the secrets. Approved per agent and per account."
        path="/2fa-for-ai-agents"
        image="https://otpilot.app/og-agents.png"
        imageAlt="OTPilot for AI agents: an agent signs in through OTPilot while the extension asks to allow it, without the agent seeing the password"
      />
      <Head>
        <script type="application/ld+json">{JSON.stringify({
          '@context': 'https://schema.org',
          '@type': 'FAQPage',
          mainEntity: faq.map(f => ({ '@type': 'Question', name: f.q, acceptedAnswer: { '@type': 'Answer', text: f.a } })),
        })}</script>
      </Head>
      <Navbar />

      {/* Hero */}
      <section className="relative pt-36 pb-20 px-6 overflow-hidden">
        <div className="absolute inset-0 pointer-events-none" aria-hidden="true">
          <div className="absolute top-1/4 left-1/2 -translate-x-1/2 w-[700px] h-[600px] bg-violet-500/10 rounded-full blur-[130px]" />
          <div className="absolute top-1/2 left-1/4 w-[400px] h-[400px] bg-teal-500/8 rounded-full blur-[110px]" />
        </div>
        <div className="relative max-w-6xl mx-auto text-center">
          <div className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full border border-violet-400/25 bg-violet-500/10 text-violet-300 text-xs font-medium mb-8">
            2FA for AI agents and automation
          </div>
          <h1 className="text-5xl md:text-7xl font-bold text-white tracking-tight leading-[1.05] mb-6">
            The authenticator
            <br />
            <span className="bg-gradient-to-r from-violet-300 via-teal-300 to-emerald-300 bg-clip-text text-transparent">
              your agents can use.
            </span>
          </h1>
          <p className="text-lg md:text-xl text-zinc-400 max-w-2xl mx-auto mb-10 leading-relaxed">
            Jobs that sign in to many accounts with 2FA, every day, without a person typing codes.
            Your agent gets the session; the passwords and 2FA secrets stay with OTPilot.
          </p>
          <div className="flex flex-col sm:flex-row gap-4 justify-center items-center mb-16">
            <a href={CHROME_STORE_URL} target="_blank" rel="noopener noreferrer" className={CTA}>
              Add to Chrome — it's free
            </a>
            <a
              href="#setup"
              className="inline-flex items-center gap-2 px-6 py-3 rounded-xl border border-white/10 text-zinc-300 text-sm font-medium hover:border-white/20 hover:text-white transition-all"
            >
              Connect your agent
            </a>
          </div>
          <div className="max-w-3xl mx-auto">
            <AgentTerminal />
          </div>
          <p className="mt-5 text-xs text-zinc-600">Claude Code · Claude Desktop · Codex · Cursor · any MCP agent</p>
        </div>
      </section>

      {/* Use cases */}
      <section className="py-20 px-6 border-t border-white/5">
        <div className="max-w-6xl mx-auto">
          <h2 className="text-3xl md:text-4xl font-bold text-white tracking-tight text-center mb-4">
            For the jobs that stop at the 2FA step
          </h2>
          <p className="text-zinc-400 text-center max-w-2xl mx-auto mb-12">
            Agents can already run the process. What stops them is the login: a password nobody wants to paste, and a
            code on someone's phone.
          </p>
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {useCases.map(u => (
              <div key={u.title} className="p-6 rounded-2xl border border-violet-400/10 bg-gradient-to-br from-violet-400/[0.08] to-teal-400/[0.03]">
                <p className="text-white font-semibold mb-2">{u.title}</p>
                <p className="text-zinc-400 text-sm leading-relaxed">{u.text}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* vs secrets in env */}
      <section className="py-20 px-6 border-t border-white/5">
        <div className="max-w-5xl mx-auto">
          <h2 className="text-3xl md:text-4xl font-bold text-white tracking-tight text-center mb-4">
            Instead of a TOTP secret in a .env file
          </h2>
          <p className="text-zinc-400 text-center max-w-2xl mx-auto mb-10">
            The usual way to automate a 2FA login is to give the script the 2FA secret itself. Whoever reads that file
            has the account forever.
          </p>
          <div className="overflow-x-auto rounded-2xl border border-white/8">
            <table className="w-full text-sm text-left border-collapse">
              <thead>
                <tr className="bg-white/[0.03]">
                  <th className="py-3 px-4 text-zinc-500 font-medium" />
                  <th className="py-3 px-4 text-zinc-300 font-semibold">Secret in .env / CI</th>
                  <th className="py-3 px-4 text-teal-300 font-semibold">OTPilot</th>
                </tr>
              </thead>
              <tbody>
                {compare.map(([what, env, otp]) => (
                  <tr key={what} className="border-t border-white/5">
                    <td className="py-3 px-4 text-zinc-300 font-medium">{what}</td>
                    <td className="py-3 px-4 text-zinc-500">{env}</td>
                    <td className="py-3 px-4 text-zinc-300">{otp}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      {/* What it handles */}
      <section className="py-20 px-6 border-t border-white/5">
        <div className="max-w-6xl mx-auto">
          <h2 className="text-3xl md:text-4xl font-bold text-white tracking-tight text-center mb-12">
            Real sign-in pages, handled
          </h2>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {handled.map(h => (
              <div key={h.title} className="p-6 rounded-2xl border border-white/8 bg-white/[0.03]">
                <div className="flex gap-2.5">
                  <Check />
                  <div>
                    <p className="text-white font-semibold mb-1.5">{h.title}</p>
                    <p className="text-zinc-400 text-sm leading-relaxed">{h.text}</p>
                  </div>
                </div>
              </div>
            ))}
          </div>
          <p className="text-center text-sm text-zinc-500 mt-10">
            <a href="/ai-agents" className="text-violet-300 hover:text-violet-200">How approvals and the security model work →</a>
          </p>
        </div>
      </section>

      {/* Set up */}
      <section id="setup" className="py-20 px-6 border-t border-white/5">
        <div className="max-w-3xl mx-auto">
          <h2 className="text-3xl md:text-4xl font-bold text-white tracking-tight text-center mb-4">Connect your agent</h2>
          <p className="text-zinc-400 text-center max-w-xl mx-auto mb-10">
            You need the OTPilot extension and an OTPilot account (free works). Then allow the accounts your job needs,
            one by one.
          </p>
          <AgentSetup />
        </div>
      </section>

      {/* FAQ */}
      <section className="py-20 px-6 border-t border-white/5">
        <div className="max-w-3xl mx-auto">
          <h2 className="text-3xl font-bold text-white tracking-tight text-center mb-10">Questions</h2>
          <dl className="space-y-7">
            {faq.map(f => (
              <div key={f.q}>
                <dt className="text-white font-medium mb-1.5">{f.q}</dt>
                <dd className="text-zinc-400 leading-relaxed">{f.a}</dd>
              </div>
            ))}
          </dl>
          <div className="mt-16 p-8 rounded-2xl border border-violet-400/20 bg-violet-500/5 text-center">
            <p className="text-2xl font-bold text-white mb-2">Let the job finish on its own</p>
            <p className="text-zinc-400 mb-6">Passwords and 2FA for your agents, approved by you. Free to start.</p>
            <a href={CHROME_STORE_URL} target="_blank" rel="noopener noreferrer" className={CTA}>
              Add to Chrome — it's free
            </a>
          </div>
        </div>
      </section>

      <Footer />
    </div>
  )
}
