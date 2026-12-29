import { Seo } from '../../seo'
import { Link } from 'react-router-dom'

export default function Security() {
  return (
    <div className="min-h-screen bg-[#0a0a0f] px-6 py-16">
      <Seo
        title="Security: how OTPilot protects your passwords and 2FA"
        description="End-to-end encryption in plain language: what OTPilot stores, what it never sees, and how your vault, sync and team sharing are protected."
        path="/security"
      />
      <div className="max-w-2xl mx-auto">
        <Link to="/" className="text-sm text-zinc-500 hover:text-zinc-300 transition-colors mb-8 inline-block">
          ← Back to home
        </Link>
        <h1 className="text-3xl font-bold text-white mb-2">Security</h1>
        <p className="text-zinc-500 text-sm mb-10">How OTPilot protects your data — in plain language.</p>

        <div className="space-y-8 text-zinc-400 leading-relaxed text-sm">
          <section>
            <h2 className="text-white font-semibold text-lg mb-3">What we store vs. what we never see</h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="rounded-lg border border-white/8 p-4">
                <p className="text-zinc-300 font-medium mb-2">We store</p>
                <ul className="space-y-1">
                  <li>Your email (via Supabase)</li>
                  <li>Your plan</li>
                  <li>Device metadata & last sync</li>
                  <li>Encrypted vault items it cannot read</li>
                  <li>Only if you turn it on: your vault key, encrypted with your master password</li>
                  <li>When you set up another computer: your vault key, encrypted with a key from the one-time code (handed out for 10 minutes, then deleted)</li>
                  <li>Team collections: membership & roles</li>
                  <li>A shared 2FA code's account name and email</li>
                  <li>The team activity log (who viewed or copied a team code, invites, removals)</li>
                  <li>AI agents: name, machine and client, and the text of their requests</li>
                  <li>What each agent did (the sites it signed in to, the programs it ran), and each grant's scope, expiry and allowed commands</li>
                  <li>IP addresses, used for rate limiting</li>
                  <li>The website domains we fetch icons for</li>
                </ul>
              </div>
              <div className="rounded-lg border border-white/8 p-4">
                <p className="text-zinc-300 font-medium mb-2">We never see</p>
                <ul className="space-y-1">
                  <li>Your passwords, notes & 2FA secrets (except a 2FA code you share with your team; see below)</li>
                  <li>What's inside a team collection</li>
                  <li>Your recovery key</li>
                  <li>Your master password</li>
                </ul>
              </div>
            </div>
          </section>

          <section>
            <h2 className="text-white font-semibold text-lg mb-3">Personal sync — zero-knowledge</h2>
            <p>Every item in your vault is encrypted on your device with AES-256-GCM, each with its own key, before it leaves it. Those keys are protected by your vault key (your recovery key) — generated locally, and on each device itself locked by your master password. It leaves them only encrypted, when you set up another computer with a code or turn on recovery with your master password (both below). The server holds only ciphertext it cannot read.</p>
          </section>

          <section>
            <h2 className="text-white font-semibold text-lg mb-3">Setting up another computer</h2>
            <p>A computer where OTPilot already works can show a one-time code of 16 characters. It uploads your vault key encrypted with a key derived from that code, your account and that one transfer; you type the code on the other computer. The code is never sent to us, and we delete the encrypted key once the other computer is set up. Otherwise we stop handing it out after 10 minutes and delete it afterwards, in a daily cleanup at the latest. We email you when a computer downloads it.</p>
            <p className="mt-3"><strong className="text-zinc-300">The risk.</strong> Someone who has got into your account and also gets the code from you can open your vault. Type it only into a computer in front of you: anyone who asks you for it by phone, chat or email is trying to steal your vault. Disconnecting a computer afterwards doesn't take the key back from it.</p>
          </section>

          <section>
            <h2 className="text-white font-semibold text-lg mb-3">Recovery with your master password — optional</h2>
            <p>Off unless you turn it on. OTPilot then keeps a copy of your vault key encrypted with your master password (PBKDF2-SHA256, 600,000 iterations, then AES-256-GCM), so you can recover your synced vault with your account and that password after losing your computer and your recovery key. Your master password is never sent, and we keep no hash of it.</p>
            <p className="mt-3"><strong className="text-zinc-300">The risk.</strong> Anyone who gets that copy, from a breach of our database or by getting into your account, can try passwords against it offline, with no limit we can enforce. A long password you use nowhere else lowers that risk; it doesn't remove it. OTPilot asks for a strong one before saving a copy.</p>
            <p className="mt-3">Downloads are limited, and we email you about them (notices close together may be grouped into one). Turning it off deletes our copy, not one already downloaded, and changing your master password doesn't cancel one either. Recovering needs a plan with sync; the copy is kept if your plan ends.</p>
          </section>

          <section>
            <h2 className="text-white font-semibold text-lg mb-3">Team collections — end-to-end encrypted</h2>
            <p>A collection's items are encrypted with a collection key that only its members hold: each member receives it wrapped to their own device key, and the server stores only those wrapped copies, the encrypted items and the encrypted name. Removing someone stops their access to future changes; anything they could already see may have been copied, so OTPilot suggests changing those passwords.</p>
          </section>

          <section>
            <h2 className="text-white font-semibold text-lg mb-3">Shared codes — 2-of-2 key split</h2>
            <p>When you share just a 2FA code (not a collection) with a teammate, the secret is encrypted with a key split in two halves: one is wrapped to your teammate's device key, the other stays on our server. <strong className="text-zinc-300">Neither half can decrypt the secret alone</strong>, so a leak of our database doesn't reveal it. To make each code, your teammate's app sends its half and the server rebuilds the secret briefly, generates the 6-digit code and discards it: teammates get the code, never the secret. Because the server sees the secret while it makes a code, shared codes are not end-to-end encrypted against a live server. Stop sharing at any time; remove a teammate and their access ends at once.</p>
          </section>

          <section>
            <h2 className="text-white font-semibold text-lg mb-3">Authentication & payments</h2>
            <p>No passwords to leak — we use magic links and Google sign-in via Supabase. Payments are handled by Stripe; we never receive card data, only a customer ID to identify your plan. All traffic is HTTPS/TLS. Among others, the extension talks to <code className="bg-white/5 px-1.5 py-0.5 rounded text-zinc-300">api.otpilot.app</code>, to Supabase Auth to sign you in, to Gmail's feed with your browser's own Gmail session (to fill codes sent by email), to the icon storage bucket, and to images on the page you're on (to read a QR code).</p>
          </section>

          <section>
            <p className="text-zinc-500">See also our <Link to="/privacy" className="text-teal-400 hover:text-teal-300 underline">Privacy Policy</Link>.</p>
          </section>
        </div>
      </div>
    </div>
  )
}
