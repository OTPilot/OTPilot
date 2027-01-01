import { Head } from 'vite-react-ssg'
import { Seo } from '../seo'
import Navbar from '../components/Navbar'
import Footer from '../components/Footer'
import AgentTerminal from '../components/AgentTerminal'
import AgentSetup from '../components/AgentSetup'
import { AGENT_APPS } from '../lib/agentClients'
import { CHROME_STORE_URL } from '../lib/browser'
import { FREE_AGENTS, FREE_AGENT_USES } from '../lib/agents'
import { track } from '../lib/analytics'

// 2FA for AI agents and automation: the use-case page (recurring jobs that
// sign in to many accounts with 2FA). Every claim here must match what the
// extension + the OTPilot MCP server do today: check before adding one.

const useCases = [
  {
    title: 'QA on staging and test accounts',
    text: 'Your agent asks OTPilot to sign in to a test account, 2FA included, and starts its Playwright run from the session it gets back. No shared phone, no 2FA secret in the test repo.',
  },
  {
    title: 'Back-office and finance portals',
    text: 'Portals with statements, invoices and reports behind a 2FA login: your job starts signed in, and does the rest (finding and downloading what it needs) itself.',
  },
  {
    title: 'Daily checks on dashboards',
    text: 'Admin panels and consoles someone used to open every morning: when your job runs, it gets a signed-in session, and OTPilot types the password only on the site saved in the account.',
  },
  {
    title: 'Many accounts, one process',
    text: 'Client portals, regions, tenants: allow the agent the accounts a job touches, each one on its own, and see each use in the agent\'s recent activity.',
  },
  {
    title: 'End-to-end tests with 2FA',
    text: 'A test that signs in by itself gets a fresh 2FA code in an environment variable from OTPilot\'s run tool (an "Acme staging/totp" reference), with no 2FA secret in the repo.',
  },
  {
    title: 'Scripts with API keys and secrets',
    text: 'psql, curl, deploy scripts: secrets go in as environment variables for that one command, and OTPilot scrubs the values it knows from the output. Only run commands you trust.',
  },
]

const compare: [string, string, string][] = [
  ['What the process gets', 'The 2FA secret itself, in a .env file or a CI variable', 'browser_login: a signed-in session file. run: the values you approved, for that one command'],
  ['Where a password is typed', 'Anywhere the script sends it', 'browser_login fills it only on the site saved in the account'],
  ['Who decides', 'Whoever can read the file', 'You, per agent and per account, in the extension'],
  ['Limits', 'Whatever your secret store offers', 'Scope (2FA only, sign-in, fields), expiry, or ask every time'],
  ['Taking it back', 'Rotate the secret everywhere it went', 'Revoke the agent or one account: no more access through OTPilot. End open sessions at the site, and rotate anything a command exposed'],
]

const handled = [
  {
    title: 'The whole sign-in, on supported pages',
    text: 'Username, password and the 2FA code, including two-step pages and "Continue with email". When a verification step needs a person, OTPilot explains what to do and can point out a visible authenticator option.',
  },
  {
    title: 'Sign in with Google or GitHub',
    text: 'For sites without a password, when you turn it on for that account and allow the agent exactly one Google or GitHub login. That password only goes to the provider\'s own sign-in page, and the session your agent gets is the site\'s, not the provider\'s.',
  },
  {
    title: 'Unattended, headless',
    text: 'Accounts with an active grant work without anyone at the keyboard, in a browser no one sees, on your computer or a server. On a computer with a screen, a bot check before the sign-in opens a window you can clear.',
  },
  {
    title: 'Stops instead of retrying',
    text: 'When a site still needs a person (a code it emailed, a captcha, sign-ins limited for now, a rejected password), OTPilot stops and tells the agent what the page said, without submitting the form again.',
  },
]

const faq = [
  {
    q: 'Is this a separate product?',
    a: 'No. It is OTPilot, the password manager with built-in 2FA, plus the OTPilot MCP server your agent runs. You manage your accounts and approvals in the browser extension; the agent only ever talks to the MCP server.',
  },
  {
    q: 'Which agents and tools does it work with?',
    a: 'Agents that can run a local MCP server (stdio): ' + AGENT_APPS + ' and others. Your job calls the OTPilot MCP server: browser_login to start from a signed-in Playwright session (a storageState file), or run to inject a fresh code or a secret into a command that signs in itself.',
  },
  {
    q: 'Can the agent see the password or the 2FA code?',
    a: 'No OTPilot tool returns a password or a 2FA code: browser_login returns a session file, run returns the command\'s output with the secret values OTPilot knows scrubbed out (not a security boundary). An agent that runs commands decides what they do, and an agent with its own shell on your machine could read the MCP server\'s stored key. Only allow what you would trust the agent with; for sensitive accounts allow only the 2FA code, limit the commands, or turn on "ask every time".',
  },
  {
    q: 'Does it work unattended?',
    a: 'Yes, on supported sign-in flows, for accounts with an active grant (not expired, not "ask every time"): the job doesn\'t need Chrome open or anyone at the keyboard. Accounts set to "ask every time", and new accounts the agent asks for, wait for your approval in the extension. A site can still ask for a person (a captcha, a code it emailed); then OTPilot stops and says so.',
  },
  {
    q: 'What happens when a site asks for something OTPilot can\'t do?',
    a: 'It stops and tells the agent what it found (a code the site emailed, a captcha, a permission to give, sign-ins limited for now) when the page says so. Nothing is resubmitted on its own.',
  },
  {
    q: 'What does it cost?',
    a: `It is included in every plan. Free connects ${FREE_AGENTS} agent with as many accounts as you like and ${FREE_AGENT_USES} uses a month (one use per browser_login or run call that opens your accounts, even if the site then turns the sign-in down; a run with several accounts counts once); Personal and Team have no limit on uses.`,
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
        description="2FA for AI agents and automation: your agent signs in to supported sites with passwords and authenticator codes, and gets back a session, not the password or the code. Approved per agent and per account."
        path="/2fa-for-ai-agents"
        image="https://otpilot.app/og-agents-v2.png"
        imageAlt="OTPilot for AI agents: an AI agent signs in through OTPilot while the extension asks to allow it, without the agent seeing the password"
      />
      <Head>
        <script type="application/ld+json">{JSON.stringify({
          '@context': 'https://schema.org',
          '@type': 'FAQPage',
          mainEntity: faq.map(f => ({ '@type': 'Question', name: f.q, acceptedAnswer: { '@type': 'Answer', text: f.a } })),
        })}</script>
      </Head>
      <Navbar />
      <main>

      {/* Hero */}
      <section className="relative pt-36 pb-20 px-6 overflow-hidden">
        <div className="absolute inset-0 pointer-events-none" aria-hidden="true">
          <div className="absolute top-1/4 left-1/2 -translate-x-1/2 w-[700px] h-[600px] bg-violet-500/10 rounded-full blur-[130px]" />
          <div className="absolute top-1/2 left-1/4 w-[400px] h-[400px] bg-teal-500/8 rounded-full blur-[110px]" />
        </div>
        <div className="relative max-w-6xl mx-auto text-center">
          <h1 className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full border border-violet-400/25 bg-violet-500/10 text-violet-300 text-xs font-medium mb-8">
            2FA for AI agents and automation
          </h1>
          <p className="text-5xl md:text-7xl font-bold text-white tracking-tight leading-[1.05] mb-6">
            The authenticator
            <br />
            <span className="bg-gradient-to-r from-violet-300 via-teal-300 to-emerald-300 bg-clip-text text-transparent">
              your agents can use.
            </span>
          </p>
          <p className="text-lg md:text-xl text-zinc-400 max-w-2xl mx-auto mb-10 leading-relaxed">
            Your agent signs in to supported sites with your passwords and authenticator codes, and OTPilot hands
            back a signed-in Playwright session, not the password or the code. Built for jobs that touch many 2FA
            accounts, every day.
          </p>
          <div className="flex flex-col sm:flex-row gap-4 justify-center items-center mb-16">
            <a href={CHROME_STORE_URL} target="_blank" rel="noopener noreferrer" className={CTA}
              onClick={() => track('extension_install_click', { location: 'automation_hero' })}>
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
          <p className="mt-5 text-xs text-zinc-400">{AGENT_APPS} and other agents that run a local MCP server</p>
        </div>
      </section>

      {/* Use cases */}
      <section className="py-20 px-6 border-t border-white/5">
        <div className="max-w-6xl mx-auto">
          <h2 className="text-3xl md:text-4xl font-bold text-white tracking-tight text-center mb-4">
            Automate sign-in on supported sites
          </h2>
          <p className="text-zinc-400 text-center max-w-2xl mx-auto mb-12">
            Agents can already run the process. What stops them is the login: a password nobody wants to paste, and a
            code on someone's phone.
          </p>
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {useCases.map(u => (
              <div key={u.title} className="p-6 rounded-2xl border border-violet-400/10 bg-gradient-to-br from-violet-400/[0.08] to-teal-400/[0.03]">
                <h3 className="text-white font-semibold mb-2">{u.title}</h3>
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
            Instead of a 2FA secret in a .env file
          </h2>
          <p className="text-zinc-400 text-center max-w-2xl mx-auto mb-10">
            The usual way to automate a 2FA login is to give the script the 2FA secret itself. Whoever reads that file
            can generate codes until the secret is rotated.
          </p>
          <div
            className="overflow-x-auto rounded-2xl border border-white/8 focus-visible:outline focus-visible:outline-2 focus-visible:outline-teal-400"
            tabIndex={0}
            role="region"
            aria-label="2FA secret in a .env file compared with OTPilot"
          >
            <table className="w-full min-w-[560px] text-sm text-left border-collapse">
              <thead>
                <tr className="bg-white/[0.03]">
                  <th scope="col" className="py-3 px-4 text-zinc-400 font-medium">Question</th>
                  <th scope="col" className="py-3 px-4 text-zinc-300 font-semibold">2FA secret in .env / CI</th>
                  <th scope="col" className="py-3 px-4 text-teal-300 font-semibold">OTPilot</th>
                </tr>
              </thead>
              <tbody>
                {compare.map(([what, env, otp]) => (
                  <tr key={what} className="border-t border-white/5">
                    <th scope="row" className="py-3 px-4 text-zinc-300 font-medium">{what}</th>
                    <td className="py-3 px-4 text-zinc-400">{env}</td>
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
                    <h3 className="text-white font-semibold mb-1.5">{h.title}</h3>
                    <p className="text-zinc-400 text-sm leading-relaxed">{h.text}</p>
                  </div>
                </div>
              </div>
            ))}
          </div>
          <p className="text-center text-sm text-zinc-500 mt-10">
            <a href="/ai-agents" className="text-violet-300 hover:text-violet-200">How approvals and the security model work →</a>
            <span className="mx-3 text-zinc-700">·</span>
            <a href="/guides/playwright-2fa-login" className="text-violet-300 hover:text-violet-200">Playwright login with 2FA →</a>
            <span className="mx-3 text-zinc-700">·</span>
            <a href="/guides/claude-sign-in-2fa" className="text-violet-300 hover:text-violet-200">Let Claude sign in with 2FA →</a>
            <span className="mx-3 text-zinc-700">·</span>
            <a href="/guides/why-ai-agents-fail-to-log-in" className="text-violet-300 hover:text-violet-200">Why agents fail to log in →</a>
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
            <a href={CHROME_STORE_URL} target="_blank" rel="noopener noreferrer" className={CTA}
              onClick={() => track('extension_install_click', { location: 'automation_footer' })}>
              Add to Chrome — it's free
            </a>
          </div>
        </div>
      </section>

      </main>
      <Footer />
    </div>
  )
}
