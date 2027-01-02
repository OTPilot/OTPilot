import { useState } from 'react'
import { Head } from 'vite-react-ssg'
import { FREE_AGENTS, FREE_AGENT_USES } from '../lib/agents'
import { AGENT_APPS } from '../lib/agentClients'

const faqs = [
  {
    q: 'Does OTPilot work without an account?',
    a: 'Yes. The extension is fully functional without creating an account: passwords, notes, 2FA codes and auto-fill all work locally in your browser. Cloud sync is an optional paid feature.',
  },
  {
    q: 'Can OTPilot read my passwords or 2FA secrets?',
    a: 'No. Every item in your vault is encrypted on your device, each with its own key, protected by your master password. Synced items reach our servers only as ciphertext, and the key to read them leaves your devices only encrypted: with a one-time code we never see, when you set up another computer (handed out for 10 minutes at most, then deleted); or with your master password if you turn on that recovery (off by default). Your master password is never sent anywhere.',
  },
  {
    q: 'What does the free plan include?',
    a: 'Yes. Free keeps unlimited passwords, 2FA codes and items on one browser. It doesn\'t sync across devices. Personal adds sync, at $3/month or $30/year, with a free 30-day trial.',
  },
  {
    q: 'Can my AI agent use my passwords and 2FA codes?',
    a: `Yes, without being handed them. Connect ${AGENT_APPS} or any MCP agent, approve it in the extension, and allow it the accounts it may use, one by one. The agent asks OTPilot to sign in or run a command; OTPilot uses the password and 2FA code itself and returns only the result. Free: ${FREE_AGENTS === 1 ? 'one connected agent' : `${FREE_AGENTS} connected agents`}, with as many accounts as you like, and ${FREE_AGENT_USES} uses a month. A use is one browser_login or one run. Listing accounts and asking for access cost nothing. Uses renew on the 1st of each month (UTC) and don't roll over. Personal, Team and the trial have no limit.`,
  },
  {
    q: 'Can I try Personal before paying?',
    a: 'Yes. A new account gets 30 days of Personal free, with no card: sync your whole vault across every browser while it lasts. An account created earlier on the free plan can start the same trial from the billing page or the extension\'s Sync view, once. When it ends you go back to Free and nothing is deleted. Subscribing with more than two days of the trial left keeps them free: the first charge comes when the trial would have ended.',
  },
  {
    q: 'How does billing work? Can I cancel?',
    a: 'Personal is $3/month or $30/year; Team Lite is $8/month or $80/year per workspace. Plans renew automatically and you can cancel anytime from the billing page; you keep the plan until the end of the period you paid for. After that your vault stays on your devices, on the free plan: nothing is deleted, you just lose sync.',
  },
  {
    q: 'Can I import from another password manager?',
    a: 'Yes. Export a CSV from Chrome, Edge, Brave, Firefox, Bitwarden, 1Password, LastPass, Dashlane or KeePass and import it in the extension\'s Settings. If you already have a site\'s 2FA code in OTPilot, the imported password is added to that same login. You can also export your whole vault as CSV at any time.',
  },
  {
    q: 'How does sharing with my team work?',
    a: 'Two ways. Collections share everything (passwords, notes, 2FA) with the teammates you choose, end-to-end encrypted: each member gets the collection key wrapped to their own device key, so our servers never see the content. Members can view, edit or manage a collection. Or share just a live 2FA code: the key that protects the secret is split in two halves, one wrapped to the teammate\'s device key and one on our server, and the teammate only ever gets the current 6-digit code, never the secret. See "How does team 2FA sharing work?" for what that does and doesn\'t protect.',
  },
  {
    q: 'How does team 2FA sharing work?',
    a: 'The secret is encrypted with a key, and that key is split in two halves: one wrapped to the teammate\'s device key, the other kept on our server. Teammates get the live code, never the secret: they can\'t copy it, export it or add it to another app. To make each code the app sends its half, the server rebuilds the key, decrypts the secret for a moment, makes the code and discards both. So team 2FA codes are not end-to-end encrypted: our server sees the secret while it makes a code. The split protects against a database leak. Code use shows in the team activity log (team owner): views, and copies as reported by the teammate\'s app. Stop sharing at any time; remove a teammate and their access ends at once. Your personal vault, shared items, collections and agent copies are end-to-end encrypted.',
  },
  {
    q: 'How does OTPilot protect AI agents without exposing secrets?',
    a: 'An agent talks to the OTPilot MCP server on your computer, and no tool returns a secret. It asks OTPilot to sign in or run a command; OTPilot uses the password and 2FA code itself. Each allowed account is encrypted end-to-end for that agent\'s own key, a sign-in works only on the account\'s own site over HTTPS (plain HTTP only for local addresses), and a command gets its secrets as environment variables, with the output scrubbed.',
  },
  {
    q: 'Can I control what an agent accesses?',
    a: 'Yes. A new agent starts with zero accounts and you approve it in the extension after comparing its XXXX-XXXX code. Then you allow accounts one by one, each with a scope (2FA code only, the whole sign-in, or chosen fields), an expiry or "ask every time", and a command allowlist. You can revoke an agent or a single account at any time.',
  },
  {
    q: 'Can I audit what an agent did?',
    a: 'Yes. Every use through OTPilot\'s tools is logged in the extension\'s Agents view: which agent, which account and what it did, never a value.',
  },
  {
    q: "What can't it protect against?",
    a: 'An approved agent acts with its account, so only allow what you would trust it with. A command an agent runs could print a secret on purpose: output is scrubbed (base64, hex, URL and JSON forms), which is not a guarantee. A sign-in leaves a live session file in a private folder under your home directory. An agent with its own shell on your machine can read the MCP\'s stored key and open the copies you granted, without a log entry. And nothing protects a compromised machine.',
  },
  {
    q: 'What happens if I leave a team, or the team plan is cancelled?',
    a: 'You lose access to what was shared with you: the team\'s collections and shared codes. Your own vault is never touched. If you also pay for Personal you go back to it; otherwise you go back to the free plan, keeping all your items.',
  },
  {
    q: 'Is OTPilot open source?',
    a: 'Yes. The extension is GPL v3 and the backend is AGPL v3 — both OSI-approved open source licenses. You can read, audit, and fork every line. The copyleft terms mean that anyone who distributes a modified version must also keep it open source under the same license.',
  },
  {
    q: 'Can I get a refund?',
    a: 'Yes, within 14 days of a payment (for yearly plans, of the first purchase; renewals are not refunded), if the service didn\'t work as documented or there was a billing error. We don\'t offer refunds for "changed my mind", but you can cancel anytime and the free plan lets you try everything first.',
  },
  {
    q: 'Which browsers does OTPilot support?',
    a: 'OTPilot is available on Chrome and Edge. Firefox and Safari support is coming soon.',
  },
  {
    q: 'Can I use OTPilot on multiple devices without paying?',
    a: 'Yes. On the free plan you can move your logins and 2FA codes between devices manually with the encrypted backup (export on one browser, import on another). CSV export and import can also move your secure notes. CSV exports include servers and API credentials too, but OTPilot cannot yet import those items back from CSV. Automatic, real-time sync of everything is part of the Personal plan.',
  },
  {
    q: "I'm currently using Google Authenticator, can I switch?",
    a: 'Yes. Google Authenticator has a built-in "Transfer accounts" export that generates one or more QR codes. Screenshot them and select the images in OTPilot\'s Settings — your accounts are imported instantly, no retyping secrets. Everything is decoded locally on your device.',
  },
]

export default function FAQ() {
  const [open, setOpen] = useState<number | null>(null)

  return (
    <section id="faq" className="py-24 px-6 border-t border-white/5">
      <Head>
        <script type="application/ld+json">{JSON.stringify({
          '@context': 'https://schema.org',
          '@type': 'FAQPage',
          mainEntity: faqs.map(f => ({ '@type': 'Question', name: f.q, acceptedAnswer: { '@type': 'Answer', text: f.a } })),
        })}</script>
      </Head>
      <div className="max-w-3xl mx-auto">
        <div className="text-center mb-12">
          <h2 className="text-3xl md:text-4xl font-bold text-white mb-4 tracking-tight">
            Frequently asked questions
          </h2>
        </div>

        <div className="space-y-2">
          {faqs.map((faq, i) => (
            <div
              key={i}
              className="rounded-xl border border-white/8 bg-white/[0.02] overflow-hidden"
            >
              <button
                onClick={() => setOpen(open === i ? null : i)}
                aria-expanded={open === i}
                className="w-full flex items-center justify-between px-5 py-4 text-left"
              >
                <span className="text-sm font-medium text-zinc-200">{faq.q}</span>
                <svg
                  className={`w-4 h-4 text-zinc-500 shrink-0 ml-4 transition-transform ${open === i ? 'rotate-180' : ''}`}
                  fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}
                >
                  <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
                </svg>
              </button>
              {/* Always in the HTML (search engines read it), shown when open. */}
              <div className="px-5 pb-4" hidden={open !== i}>
                <p className="text-sm text-zinc-400 leading-relaxed">{faq.a}</p>
              </div>
            </div>
          ))}
        </div>
      </div>
    </section>
  )
}
