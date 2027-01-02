import { Seo } from '../../seo'
import { Link } from 'react-router-dom'
import { AUDIT_RETENTION_DAYS } from '../../lib/agents'

export default function Privacy() {
  return (
    <div className="min-h-screen bg-[#0a0a0f] px-6 py-16">
      <Seo
        title="Privacy Policy | OTPilot"
        description="What OTPilot collects, why, and what it never sees: your passwords, notes and 2FA secrets are encrypted on your device."
        path="/privacy"
      />
      <div className="max-w-2xl mx-auto">
        <Link to="/" className="text-sm text-zinc-500 hover:text-zinc-300 transition-colors mb-8 inline-block">
          ← Back to home
        </Link>
        <h1 className="text-3xl font-bold text-white mb-2">Privacy Policy</h1>
        <p className="text-zinc-500 text-sm mb-10">Last updated: January 2027</p>

        <div className="space-y-8 text-zinc-400 leading-relaxed text-sm">
          <section>
            <h2 className="text-white font-semibold text-lg mb-3">Extension — local mode</h2>
            <p>When using OTPilot without a cloud account, <strong className="text-zinc-300">no vault data is transmitted to any server</strong>. Your vault (passwords, 2FA secrets, notes and other items) is stored in your browser's local storage (<code className="bg-white/5 px-1.5 py-0.5 rounded text-zinc-300">chrome.storage.local</code>), each item encrypted with its own key, protected by your master password. We have no access to this data.</p>
            <p className="mt-3">To offer "Unlock to fill" on sign-in pages while the vault is locked, the extension also keeps a small <strong className="text-zinc-300">unencrypted index on your device</strong> with each login's name and saved web addresses (never usernames, passwords or secrets). It never leaves your browser, but anyone with access to your browser profile could see which sites you have logins for.</p>
          </section>

          <section>
            <h2 className="text-white font-semibold text-lg mb-3">Email code auto-fill (processed locally)</h2>
            <p>If you enable email-code auto-fill, OTPilot reads the visible content of your open webmail tabs (Gmail, Outlook, Yahoo Mail, Proton Mail, Fastmail, Zoho Mail) to find one-time login codes. This happens <strong className="text-zinc-300">entirely on your device</strong> — the email content is never sent to us or any third party. A detected code is held in memory only (for up to 10 minutes) so it can be filled into the matching login field, then discarded. We do not read, store, or transmit your emails. You can turn this off in the extension's Settings.</p>
          </section>

          <section>
            <h2 className="text-white font-semibold text-lg mb-3">Site icons</h2>
            <p>To show each account's logo, OTPilot may send that account's <strong className="text-zinc-300">domain</strong> (e.g. <code className="bg-white/5 px-1.5 py-0.5 rounded text-zinc-300">github.com</code>) to our server, which fetches and caches the site's public favicon. Only the domain is sent — never your secrets, codes, or browsing activity — and the icon is then cached in your browser for offline use.</p>
          </section>

          <section>
            <h2 className="text-white font-semibold text-lg mb-3">Cloud sync — what we collect</h2>
            <div className="overflow-x-auto">
              <table className="w-full text-sm border-collapse">
                <thead>
                  <tr className="border-b border-white/10">
                    <th className="text-left py-2 pr-4 text-zinc-300 font-medium">Data</th>
                    <th className="text-left py-2 pr-4 text-zinc-300 font-medium">Purpose</th>
                    <th className="text-left py-2 text-zinc-300 font-medium">Accessible to us?</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/5">
                  <tr>
                    <td className="py-2.5 pr-4">Email address</td>
                    <td className="py-2.5 pr-4">Authentication and account emails; product news, which you can turn off</td>
                    <td className="py-2.5 text-teal-400">Yes</td>
                  </tr>
                  <tr>
                    <td className="py-2.5 pr-4">Encrypted vault items (one per password, note, 2FA code…)</td>
                    <td className="py-2.5 pr-4">Cloud sync</td>
                    <td className="py-2.5 text-zinc-500">No — E2E encrypted</td>
                  </tr>
                  <tr>
                    <td className="py-2.5 pr-4">Only if you turn on recovery with your master password: your vault key encrypted with that password, when it was saved and from which browser, and when it was downloaded</td>
                    <td className="py-2.5 pr-4">Recovering your synced vault</td>
                    <td className="py-2.5 text-zinc-500">Not without your master password, which we never receive</td>
                  </tr>
                  <tr>
                    <td className="py-2.5 pr-4">When you set up another computer with a one-time code: your vault key encrypted with a key derived from that code, and both browsers' names. It is not handed out after 10 minutes, and is deleted afterwards by a daily cleanup at the latest</td>
                    <td className="py-2.5 pr-4">Setting up the other computer</td>
                    <td className="py-2.5 text-zinc-500">Not without the code, which we never receive</td>
                  </tr>
                  <tr>
                    <td className="py-2.5 pr-4">Per item: id, revision, last change</td>
                    <td className="py-2.5 pr-4">Sync, plan limits</td>
                    <td className="py-2.5 text-teal-400">Yes (no content)</td>
                  </tr>
                  <tr>
                    <td className="py-2.5 pr-4">Registered devices (name, OS, browser)</td>
                    <td className="py-2.5 pr-4">Device management</td>
                    <td className="py-2.5 text-teal-400">Yes</td>
                  </tr>
                  <tr>
                    <td className="py-2.5 pr-4">AI agents you connect: name, computer, the app it runs in, its OTPilot version and operating system, its activity (which account, which site or command — never a value), and errors its browser or system hit (with names, sites, emails and file paths removed)</td>
                    <td className="py-2.5 pr-4">The Agents view, support and debugging</td>
                    <td className="py-2.5 text-teal-400">Yes (no values)</td>
                  </tr>
                  <tr>
                    <td className="py-2.5 pr-4">IP address</td>
                    <td className="py-2.5 pr-4">Rate limiting, security</td>
                    <td className="py-2.5 text-zinc-500">Temporary logs only</td>
                  </tr>
                  <tr>
                    <td className="py-2.5 pr-4">Subscription / billing info</td>
                    <td className="py-2.5 pr-4">Payment processing</td>
                    <td className="py-2.5 text-zinc-500">Via Stripe only</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </section>

          <section>
            <h2 className="text-white font-semibold text-lg mb-3">Teams, collections &amp; shared codes</h2>
            <p>On a team plan you can share a <strong className="text-zinc-300">collection</strong>: its items are end-to-end encrypted with a collection key that our server never sees; each member receives that key wrapped to their own device key. The collection's name is encrypted too. For collections we store the encrypted items, the encrypted name, who belongs to each collection and with which role (view / edit / manage), and team activity entries (created, members added or removed).</p>
            <p className="mt-3">You can also share an individual 2FA code with teammates. Shared codes use a <strong className="text-zinc-300">two-of-two key split</strong>: the secret is encrypted with a key whose halves are split between the recipient's device and our server, so neither can read it alone. To generate the live 6-digit code, our server <strong className="text-zinc-300">momentarily reconstructs the key in memory</strong> — this is the only case where the server touches shared secret material, and only the resulting code is returned (the secret is never stored in clear or logged). Revoking a teammate deletes the server's half, making their half useless instantly. We also store: team membership, your email (to show teammates who shared what), your public key (to wrap shared keys to you), and a team activity log (who invited/shared/revoked). Recipients receive an email when a code is shared with them.</p>
          </section>

          <section>
            <h2 className="text-white font-semibold text-lg mb-3">What we never collect</h2>
            <ul className="space-y-1.5">
              {[
                'Your passwords, notes or 2FA secrets in plain text',
                'Your master password',
                'Browsing history or visited URLs',
                'Which sites trigger autofill',
                'Anything not listed above',
              ].map((item) => (
                <li key={item} className="flex items-center gap-2">
                  <svg className="w-4 h-4 text-teal-400 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M4.5 12.75l6 6 9-13.5" />
                  </svg>
                  {item}
                </li>
              ))}
            </ul>
          </section>

          <section id="analytics">
            <h2 className="text-white font-semibold text-lg mb-3">Web analytics (Google Analytics 4)</h2>
            <p>The <strong className="text-zinc-300">otpilot.app</strong> website uses Google Analytics 4 to understand how visitors use the site &mdash; which pages they visit, what they click and whether they install the extension or start a plan. This helps us improve the product.</p>
            <p className="mt-3"><strong className="text-zinc-300">What is measured.</strong> Page views (pages visited, not the full URL — tokens and secrets are stripped before anything is sent), clicks on &ldquo;Add to Chrome&rdquo; and similar CTAs, checkout starts, completed purchases, trial starts, and agent connections. The <code className="bg-white/5 px-1.5 py-0.5 rounded text-zinc-300">plan</code> property (free / personal / team) is set for signed-in users.</p>
            <p className="mt-3"><strong className="text-zinc-300">What is never included.</strong> Your email address, user ID, vault content, passwords, 2FA secrets, invitation tokens, agent pairing IDs, or any URL fragment (Supabase puts auth tokens there). The extension and the MCP server send nothing to Google Analytics.</p>
            <p className="mt-3"><strong className="text-zinc-300">Cookies.</strong> Google Analytics sets <code className="bg-white/5 px-1.5 py-0.5 rounded text-zinc-300">_ga</code> and <code className="bg-white/5 px-1.5 py-0.5 rounded text-zinc-300">_ga_*</code> cookies (first-party, persistent, up to 2 years) to distinguish visitors and sessions. Data is retained for 14 months in Google Analytics.</p>
            <p className="mt-3"><strong className="text-zinc-300">Consent banner (EEA, UK, Switzerland) — basic implementation.</strong> On your first visit the site checks your country. If you are in the European Economic Area, the United Kingdom or Switzerland, the Google Analytics script is <strong className="text-zinc-300">not loaded</strong> at all; a banner asks you to Accept or Reject. If you reject, the script is never loaded, no <code className="bg-white/5 px-1.5 py-0.5 rounded text-zinc-300">_ga</code> cookies are set and nothing is sent to Google. If you accept, the script loads and analytics begins from that moment. Outside those regions the script loads on your first visit without a banner. In all cases, if no prior choice is saved and the country check fails, we fall back to your browser&rsquo;s time zone to decide whether to show the banner.</p>
            <p className="mt-3"><strong className="text-zinc-300">Changing your choice.</strong> The <strong className="text-zinc-300">Cookie settings</strong> link in the footer opens the banner again at any time. If you choose Reject after previously accepting, any existing <code className="bg-white/5 px-1.5 py-0.5 rounded text-zinc-300">_ga*</code> cookies are removed and the page reloads so the script stops running. Revoking consent stops analytics from that point; it does not delete data already received by Google.</p>
            <p className="mt-3"><strong className="text-zinc-300">Opt out.</strong> Install the <a href="https://tools.google.com/dlpage/gaoptout" target="_blank" rel="noopener noreferrer" className="text-teal-400 hover:text-teal-300 underline">Google Analytics Opt-out Browser Add-on</a>, or use the Cookie settings link in the footer to reject analytics.</p>
            <p className="mt-3">Google Analytics is a data processor acting on our behalf under a Data Processing Agreement. See <a href="https://policies.google.com/privacy" target="_blank" rel="noopener noreferrer" className="text-teal-400 hover:text-teal-300 underline">Google&rsquo;s Privacy Policy</a>.</p>
          </section>

          <section>
            <h2 className="text-white font-semibold text-lg mb-3">Third-party processors</h2>
            <ul className="space-y-2">
              <li><strong className="text-zinc-300">Supabase</strong> — authentication (magic links, OAuth). GDPR-compliant, EU hosting available.</li>
              <li><strong className="text-zinc-300">Railway</strong> — API and database hosting.</li>
              <li><strong className="text-zinc-300">Stripe</strong> — payment processing. PCI DSS compliant.</li>
              <li><strong className="text-zinc-300">Resend</strong> — email delivery: transactional emails (welcome, getting started, trial, agent-uses limit, new-device, plan-upgrade, team-invite, and shared-code notifications). A few times a year it also delivers OTPilot news to people with an account; for that we share your email address with it. Every news email has an unsubscribe link, and you can also object by writing to <a href="mailto:privacy@otpilot.app" className="text-teal-400 hover:text-teal-300 underline">privacy@otpilot.app</a>.</li>
              <li><strong className="text-zinc-300">Vercel</strong> — web frontend hosting and anonymous traffic analytics.</li>
              <li><strong className="text-zinc-300">Google Analytics 4</strong> — web analytics (see above).</li>
              <li><strong className="text-zinc-300">Sentry</strong> — error monitoring and crash reporting.</li>
              <li><strong className="text-zinc-300">YouTube (Google)</strong> — guide videos. Nothing is requested from YouTube until you press play; then Google receives your IP address and browser details, and may store data on your device, under its own privacy policy.</li>
            </ul>
          </section>

          <section>
            <h2 className="text-white font-semibold text-lg mb-3">GDPR rights (EU users)</h2>
            <ul className="space-y-2">
              <li><strong className="text-zinc-300">Access:</strong> Request a copy of all data we hold about you.</li>
              <li><strong className="text-zinc-300">Deletion:</strong> Delete your account from the dashboard Settings page. All synced data is deleted immediately and permanently. Stripe billing records are retained as required by law.</li>
              <li><strong className="text-zinc-300">Portability:</strong> Export your encrypted backup, or your whole vault as CSV, at any time from the extension.</li>
              <li><strong className="text-zinc-300">Rectification:</strong> Update your email via dashboard settings.</li>
            </ul>
            <p className="mt-3">For GDPR requests, contact: <a href="mailto:privacy@otpilot.app" className="text-teal-400 hover:text-teal-300 underline">privacy@otpilot.app</a></p>
          </section>

          <section>
            <h2 className="text-white font-semibold text-lg mb-3">Data retention</h2>
            <p>We send new accounts at most two getting-started emails, each once. About a day after you sign up, if the extension isn't connected and nothing is saved, one about installing it. From three days after, if your vault holds at most one item, one about getting started (how to add a login, a 2FA code and an AI agent), or about installing the extension if it isn't connected and you didn't get that one. Neither says what your vault holds.</p>
            <p className="mt-3">Account data is retained while your account is active. Upon deletion, all synced data (vault items, devices, sync history, team memberships) is deleted immediately and permanently; items you placed in a team collection stay with that collection for its other members. Stripe billing records are retained as required by applicable financial regulations.</p>
            <p className="mt-3"><strong className="text-zinc-300">npm recovery approvals.</strong> When you approve one recovery code for an agent, the server holds a copy encrypted to that agent. The copy can be collected once within two minutes and expires if it is not collected. We keep a keyed fingerprint, not the code, for your login to prevent another release. Those fingerprints are deleted when you delete your OTPilot account.</p>
            <p className="mt-3"><strong className="text-zinc-300">Audit log retention.</strong> Your AI agents' activity (which agent used which account, on what site or command, and when) is kept {AUDIT_RETENTION_DAYS.free} days on Free, {AUDIT_RETENTION_DAYS.personal} days on Personal (and its trial) and {AUDIT_RETENTION_DAYS.team} days on Team, by your current plan, then deleted. A team's activity (invitations, sharing, revocations) stays with the team for {AUDIT_RETENTION_DAYS.team} days, including entries about members who left it. Daily counts of agent uses (no sites or commands) are kept 12 months, and agent error reports used for support 30 days.</p>
          </section>

          <section>
            <h2 className="text-white font-semibold text-lg mb-3">Contact</h2>
            <p>Privacy questions: <a href="mailto:privacy@otpilot.app" className="text-teal-400 hover:text-teal-300 underline">privacy@otpilot.app</a></p>
          </section>
        </div>
      </div>
    </div>
  )
}
