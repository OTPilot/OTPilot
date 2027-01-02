// Search-intent pages (rendered by GuidePage, prerendered, listed in the
// sitemap and the footer). Every claim here must match what the extension
// does today: check before adding one. Claims about other products are dated
// (AS_OF): re-check them before changing that date.
import { AGENT_APPS, PLUGIN_CHECK, profileRule } from '../../lib/agentClients'
import { FREE_AGENTS, FREE_AGENT_USES, PERSONAL_PRICE } from '../../lib/agents'

const AS_OF = 'October 2026'
// The AI agents comparison was checked on its own, later.
const AGENTS_AS_OF = 'December 2026'
const COST = 'Free for unlimited passwords, 2FA codes and items on one browser. Sync across devices is $3/month or $30/year.'

export type GuideVideo = {
  /** The video on YouTube (the 11 characters after `v=`). Until it is there,
   * null: no player and no VideoObject. */
  youtubeId: string | null
  /** Our own image, shown until the visitor presses play. */
  poster: string
  /** Shown under the player. */
  note?: string
  name: string
  description: string
  seconds: number
  /** The day it went up on YouTube (YYYY-MM-DD): set it with the id. */
  uploadDate: string
}

/** The video's id when it has the form of one, else null. */
export const youtubeId = (v: GuideVideo) => (v.youtubeId && /^[A-Za-z0-9_-]{11}$/.test(v.youtubeId) ? v.youtubeId : null)

/** YouTube's player without cookies until it plays. */
export const embedUrl = (id: string) => `https://www.youtube-nocookie.com/embed/${id}`

/** schema.org data for a video that is up, else null. */
export function videoObject(v: GuideVideo) {
  const id = youtubeId(v)
  return id ? {
    '@context': 'https://schema.org',
    '@type': 'VideoObject',
    name: v.name,
    description: v.description,
    thumbnailUrl: `https://otpilot.app${v.poster}`,
    embedUrl: embedUrl(id),
    uploadDate: `${v.uploadDate}T00:00:00Z`,
    duration: `PT${v.seconds}S`,
  } : null
}

/** A guide's text without its `code`, **bold** and [link](href) marks (structured data). */
export const plain = (text: string) => text.replace(/\[([^\]]+)\]\([^)\s]+\)/g, '$1').replace(/\*\*|`/g, '')

export type Guide = {
  path: string
  /** 'compare': an alternative / comparison page; 'guide': how to do something. */
  kind: 'compare' | 'guide'
  /** Short link text (footer, "more" lists). */
  nav: string
  title: string
  description: string
  h1: string
  intro: string
  /** More paragraphs of the introduction. */
  introMore?: string[]
  image?: { src: string; alt: string }
  video?: GuideVideo
  /** The closing card, when the password manager one doesn't fit the page. */
  closing?: { title: string; text: string; link: { href: string; label: string } }
  sections: {
    h2: string
    /** Anchor for links to this section. */
    id?: string
    /** An example request to an agent, quoted before the paragraphs. */
    quote?: string
    paragraphs?: string[]
    steps?: string[]
    /** Shown after the steps (a caveat about them). */
    after?: string[]
    bullets?: { title: string; text: string }[]
    /** Bullets without a title. */
    list?: string[]
    /** Titled steps (h3), each with its text and a command to copy. */
    subsections?: { h3?: string; paragraphs?: string[]; command?: string; after?: string[] }[]
    table?: { head: string[]; rows: string[][] }
    /** The page's video goes after this section, not after the introduction. */
    videoHere?: boolean
  }[]
  faq: { q: string; a: string }[]
  /** A line after the questions. */
  afterFaq?: string
}

const FILL_SHOT = {
  src: '/screens/2-fill-2fa.webp',
  alt: 'A two-factor authentication page with the code already filled in by OTPilot',
}

/** The closing card of the pages about AI agents. */
const AGENT_CLOSING = {
  title: 'Let your agent finish the job',
  text: 'Sign-ins, 2FA and secrets, handled by OTPilot. Free to start.',
  link: { href: '/ai-agents', label: 'OTPilot for AI agents' },
}

/** The Claude Code setup video, shown by its guide and the agents comparison. */
const CLAUDE_2FA_VIDEO: GuideVideo = {
  youtubeId: '9keXwOV33oc',
  poster: '/screens/claude-code-2fa.webp',
  name: 'Claude Code signs in to a site with 2FA',
  description: 'Connect Claude Code to OTPilot once, allow an account, and it signs in by itself, 2FA included.',
  note: 'The terminal is a recreation; the connection, the approval and the sign-in are real, on a made-up site.',
  seconds: 39,
  uploadDate: '2026-12-28',
}

export const GUIDES: Guide[] = [
  {
    path: '/google-authenticator-for-chrome',
    kind: 'compare',
    nav: 'Google Authenticator for Chrome',
    title: 'Google Authenticator for Chrome: your 2FA codes, filled in | OTPilot',
    description:
      'Use your Google Authenticator codes in Chrome without reaching for your phone. OTPilot imports your accounts and fills the 2FA code on the login page. Free.',
    h1: 'Google Authenticator codes, right in Chrome',
    intro:
      'Google Authenticator lives on your phone, so every sign-in means unlocking it and typing six digits before they expire. OTPilot keeps the same codes in your browser and fills them in on the login page, along with your password.',
    image: FILL_SHOT,
    sections: [
      {
        h2: 'Move your accounts in a minute',
        paragraphs: ['Google Authenticator can export its accounts as QR codes. OTPilot reads them from screenshots, on your device: nothing is uploaded.'],
        steps: [
          'In Google Authenticator, open the ⋮ menu → Transfer accounts → Export accounts, and select the accounts.',
          'Take a screenshot of each QR code it shows.',
          'In OTPilot, open Settings → From Google Authenticator, click Select screenshots… and choose them.',
          'Check the accounts to bring over and click Import selected.',
          'Google Authenticator doesn\'t record which website each code belongs to, so link each one the first time: on the site\'s 2FA page, open the OTPilot popup, pick the account and click Fill Page. OTPilot asks to save the site ("It\'ll auto-fill here next time"): click Save. From then on the code fills on its own.',
        ],
        after: ['OTPilot supports the codes almost every site uses: six digits, changing every 30 seconds. Accounts with other settings are skipped, and the import says how many.'],
      },
      {
        h2: 'What changes when your codes are in the browser',
        bullets: [
          { title: 'Filled for you', text: 'When a site asks for the code, OTPilot fills the current one and submits the form. No phone, no typing.' },
          { title: 'Only on the right site', text: 'Each code is tied to the sites you saved it for, so it is never filled on a lookalike page.' },
          { title: 'Several accounts, one site', text: 'Work and personal accounts on the same service? OTPilot asks which one, in one click.' },
          { title: 'Your passwords too', text: 'OTPilot is a full password manager: it fills the username and password first, then the code.' },
        ],
      },
      {
        h2: 'Same standard, same codes',
        paragraphs: [
          'Google Authenticator and OTPilot both use the TOTP standard (RFC 6238): for the same account they show exactly the same code. You can keep Google Authenticator on your phone as a backup while OTPilot does the work on your computer.',
        ],
      },
      {
        h2: 'Is it safe to keep 2FA codes in the browser?',
        paragraphs: [
          'Your vault is encrypted on your device under your master password (AES-256-GCM, with the key derived through 600,000 PBKDF2 iterations) and locks itself after the time you choose. If you turn on sync, our servers only ever store ciphertext. The extension is open source.',
          'Keeping your password and your second factor in one vault is a trade-off: it removes the friction that makes people skip 2FA, and codes are only filled on the sites they belong to. Read how OTPilot protects your data on the security page.',
        ],
      },
    ],
    faq: [
      { q: 'Do I need an account?', a: 'No. OTPilot works without an account, fully on your device. An account is only needed to sync across devices.' },
      { q: 'Can I keep using Google Authenticator?', a: 'Yes. Both apps generate the same codes from the same secret, so you can use both at the same time.' },
      { q: 'Is there a phone app?', a: 'No. OTPilot runs in your browser: Chrome, Edge and other Chromium browsers. Keep your phone app for signing in on your phone.' },
      { q: 'How much does it cost?', a: 'Free for unlimited passwords, 2FA codes and items on one browser. Sync across devices is $3/month or $30/year.' },
    ],
  },
  {
    path: '/authy-alternative',
    kind: 'compare',
    nav: 'Authy alternative',
    title: 'Authy alternative for your computer: 2FA codes in the browser | OTPilot',
    description:
      'Authy no longer has desktop apps. OTPilot puts your 2FA codes in Chrome, fills them on the login page and syncs them end-to-end encrypted. Free to start.',
    h1: 'An Authy alternative that lives in your browser',
    intro:
      'Authy no longer offers desktop apps, so signing in on your computer means picking up your phone for every code. OTPilot keeps your 2FA codes in the browser and fills them in on the login page, together with your password.',
    image: FILL_SHOT,
    sections: [
      {
        h2: 'Moving from Authy',
        paragraphs: [
          'Authy does not let you export your 2FA secrets, so no app can import them directly. The way out is to re-add each account, and OTPilot makes that quick: when a site shows its 2FA setup QR code, OTPilot detects it and saves the account in one click.',
        ],
        steps: [
          'Install OTPilot and set your master password.',
          'For each account, open the site\'s security settings and set up the authenticator app again.',
          'When the QR code appears, click "Add account" in the OTPilot prompt on the page, then finish the setup on the site with the code.',
          'Keep Authy until every account works in OTPilot, then remove it from the ones you moved.',
        ],
      },
      {
        h2: 'What you get',
        bullets: [
          { title: 'Codes filled on the page', text: 'When a site asks for the code, OTPilot fills the current one and submits. No phone.' },
          { title: 'Sync without trusting us', text: 'Sync across your devices is end-to-end encrypted: our servers only ever see ciphertext.' },
          { title: 'Your codes are yours', text: 'Export everything any time, as an encrypted backup or a CSV.' },
          { title: 'Passwords and teams', text: 'A full password manager, with sharing for teams, including live 2FA codes shared without revealing the secret.' },
        ],
      },
      {
        h2: 'Authy and OTPilot side by side',
        table: {
          head: ['', 'Authy', 'OTPilot'],
          rows: [
            ['Desktop', 'No desktop apps', 'Chrome, Edge and other Chromium browsers'],
            ['Fills the code on the login page', 'No', 'Yes'],
            ['Export your 2FA secrets', 'No', 'Yes: encrypted backup or CSV'],
            ['Passwords', 'No', 'Yes'],
            ['Phone app', 'Yes', 'No'],
          ],
        },
      },
    ],
    faq: [
      { q: 'Can OTPilot import my Authy accounts?', a: 'Not directly: Authy does not export secrets. Re-add each account from the site\'s 2FA settings; OTPilot detects the setup QR code and saves it in one click.' },
      { q: 'Do I need an account?', a: 'No. OTPilot works without an account, fully on your device. An account is only needed to sync across devices.' },
      { q: 'How much does it cost?', a: 'Free for unlimited passwords, 2FA codes and items on one browser. Sync across devices is $3/month or $30/year.' },
    ],
  },
  {
    path: '/autofill-2fa-codes-chrome',
    kind: 'guide',
    nav: 'Autofill 2FA codes in Chrome',
    title: 'Autofill 2FA codes in Chrome | OTPilot',
    description:
      'Stop copying six-digit codes. OTPilot fills your 2FA code on the login page and submits it, on the sites you saved it for. Also reads email codes. Free.',
    h1: 'Autofill your 2FA codes in Chrome',
    intro:
      'Two-factor authentication should not mean copying six digits from your phone on every sign-in. OTPilot generates the code in your browser and fills it in the moment the site asks for it.',
    image: FILL_SHOT,
    sections: [
      {
        h2: 'How it works',
        steps: [
          'Save the account: OTPilot detects the 2FA setup QR code on the page, or you paste the setup key, or import from Google Authenticator (imported accounts are linked to their site the first time you use Fill Page there).',
          'Sign in: OTPilot offers your saved login in the username field and fills the password.',
          'The code field appears: OTPilot fills the current code and submits the form.',
          'Several accounts on that site? Pick one in the prompt. Vault locked? Unlock it right on the page.',
        ],
      },
      {
        h2: 'Email codes too',
        paragraphs: [
          'Some sites send the code by email. OTPilot reads it from an open Gmail, Outlook, Yahoo Mail, Proton Mail, Fastmail or Zoho Mail tab and fills it in. The email is read only on your device and never sent anywhere; you can turn it off in Settings.',
        ],
      },
      {
        h2: 'Built to stay out of the way',
        bullets: [
          { title: 'Only on the right site', text: 'A code is filled only on the sites you saved it for, never on a lookalike domain.' },
          { title: 'Sites that block automatic submit', text: 'Some sites reject a form submitted by an extension. OTPilot notices, and on those sites fills the code and leaves the final click to you.' },
          { title: 'Works offline', text: 'Codes are generated on your device from the standard TOTP algorithm (RFC 6238). No network needed.' },
        ],
      },
    ],
    faq: [
      { q: 'Does autofilling 2FA codes make 2FA useless?', a: 'It keeps your second factor in the same vault as your password, which is a trade-off. You still get what most people need 2FA for: a leaked password alone does not get anyone in, and codes are only filled on the sites they belong to.' },
      { q: 'Which sites does it work with?', a: 'Sites that use standard authenticator-app codes: six digits, changing every 30 seconds (TOTP with SHA-1), which is what almost every site uses. Plus email codes from the supported webmails.' },
      { q: 'How much does it cost?', a: 'Free for unlimited passwords, 2FA codes and items on one browser. Sync across devices is $3/month or $30/year.' },
    ],
  },
  {
    path: '/microsoft-authenticator-alternative',
    kind: 'compare',
    nav: 'Microsoft Authenticator alternative',
    title: 'Microsoft Authenticator alternative for passwords and 2FA | OTPilot',
    description: 'Microsoft Authenticator no longer fills passwords. OTPilot keeps your passwords and 2FA codes together in Chrome and fills both on the login page. Free to start.',
    h1: 'Passwords and 2FA codes together, after Microsoft Authenticator',
    intro: 'In 2025 Microsoft removed password autofill from Microsoft Authenticator: saved passwords moved to Microsoft Edge, and the app kept 2FA codes and passkeys. OTPilot keeps your passwords and your 2FA codes in one place in your browser, and fills both on the login page.',
    image: FILL_SHOT,
    sections: [
      {
        h2: 'What changed in Microsoft Authenticator',
        paragraphs: [
          'Microsoft stopped password autofill in Authenticator in July 2025 and removed the saved passwords from the app in August 2025; they stay in your Microsoft account and in Edge. The app still generates 2FA codes on your phone.',
        ],
      },
      {
        h2: 'What OTPilot does instead',
        bullets: [
          { title: 'One place for both', text: 'Your password and your 2FA code for a site live in the same login, and are filled one after the other.' },
          { title: 'No phone at sign-in', text: 'The code is generated in your browser and filled on the page.' },
          { title: 'Bring your passwords', text: 'Export your passwords from Edge (or any browser) as a CSV and import them in Settings → From a password manager.' },
          { title: 'Encrypted on your device', text: 'Your vault is encrypted under your master password; sync only ever sends ciphertext.' },
        ],
      },
      {
        h2: 'Moving your 2FA codes',
        paragraphs: [
          'Microsoft Authenticator has no export for other apps, so 2FA accounts are moved one by one: in each site\'s security settings, set up the authenticator app again. OTPilot detects the setup QR code on the page and saves the account in one click. Keep Microsoft Authenticator until every account works in OTPilot.',
        ],
      },
    ],
    faq: [
      { q: 'Do I need an account?', a: 'No. OTPilot works without an account, fully on your device. An account is only needed to sync across devices.' },
      { q: 'Does OTPilot work in Edge?', a: 'Yes. OTPilot is available for Chrome and Edge, and works in other Chromium browsers.' },
      { q: 'How much does it cost?', a: 'Free for unlimited passwords, 2FA codes and items on one browser. Sync across devices is $3/month or $30/year.' },
    ],
  },
  {
    path: '/bitwarden-alternative',
    kind: 'compare',
    nav: 'Bitwarden alternative',
    title: 'Bitwarden alternative with free 2FA codes | OTPilot',
    description: 'Bitwarden\'s built-in authenticator is a Premium feature. OTPilot includes unlimited 2FA codes for free and fills them on the login page, after your password.',
    h1: 'A password manager with 2FA codes included, free',
    intro: 'Bitwarden can store your 2FA codes, but its built-in authenticator is part of Premium. In OTPilot, 2FA is the core: unlimited 2FA codes are free, and they are filled on the page right after your password.',
    image: FILL_SHOT,
    sections: [
      {
        h2: 'OTPilot and Bitwarden side by side',
        table: {
          head: ['', 'Bitwarden', 'OTPilot'],
          rows: [
            ['Built-in 2FA codes', 'Premium plan', 'Free, unlimited'],
            ['Email codes from your webmail', 'No', 'Yes'],
            ['AI agents', 'MCP server: the agent can read vault items, passwords included', 'Agents use only the accounts you allow, without being handed the secrets'],
            ['Platforms', 'Desktop, mobile and browser apps', 'Chrome, Edge and other Chromium browsers'],
            ['End-to-end encrypted', 'Yes', 'Yes'],
          ],
        },
        after: ['Bitwarden is a great open-source password manager with apps everywhere. If you sign in mostly from your computer\'s browser and want 2FA codes without a paid plan, OTPilot is built for that.'],
      },
      {
        h2: 'Switching',
        steps: [
          'In Bitwarden, export your vault as a CSV (unencrypted .csv).',
          'In OTPilot, open Settings → From a password manager and select the file. Passwords and 2FA keys come in together, and logins you already have are matched instead of duplicated.',
          'Delete the CSV afterwards: it isn\'t encrypted.',
        ],
      },
    ],
    faq: [
      { q: 'Do I need an account?', a: 'No. OTPilot works without an account, fully on your device. An account is only needed to sync across devices.' },
      { q: 'How much does it cost?', a: 'Free for unlimited passwords, 2FA codes and items on one browser. Sync across devices is $3/month or $30/year.' },
    ],
  },
  {
    path: '/authenticator-extension-chrome',
    kind: 'compare',
    nav: 'Authenticator extension for Chrome',
    title: 'Authenticator extension for Chrome that fills the code | OTPilot',
    description: 'Most authenticator extensions show a code for you to copy. OTPilot fills the 2FA code on the login page, saves accounts from setup pages, and keeps your passwords too.',
    h1: 'An authenticator extension that fills the code for you',
    intro: 'A typical authenticator extension shows a list of codes: you open it, find the account, copy the code and paste it. OTPilot skips all of that: when the site asks for the code, it is already in the field.',
    image: FILL_SHOT,
    sections: [
      {
        h2: 'What it does that a code list doesn\'t',
        bullets: [
          { title: 'Fills and submits', text: 'The current code is filled on the page and the form submitted. On sites that block that, the code is filled and the click is left to you.' },
          { title: 'Knows the site', text: 'Codes are tied to the sites you saved them for, so the right one is used, and never on a lookalike domain.' },
          { title: 'Saves accounts from the setup page', text: 'When you turn on 2FA somewhere, OTPilot detects the QR code and saves the account in one click.' },
          { title: 'Also a password manager', text: 'Username and password first, then the code: the whole sign-in.' },
          { title: 'Locked when you\'re away', text: 'A master password protects the vault, and it locks itself after the time you choose.' },
        ],
      },
    ],
    faq: [
      { q: 'Can I bring my codes from another authenticator?', a: 'From Google Authenticator, yes: screenshot its "Transfer accounts" QR codes and select them. From apps with a CSV export, use Settings → From a password manager. Otherwise, re-add each account from the site\'s 2FA settings.' },
      { q: 'Do I need an account?', a: 'No. OTPilot works without an account, fully on your device. An account is only needed to sync across devices.' },
      { q: 'How much does it cost?', a: 'Free for unlimited passwords, 2FA codes and items on one browser. Sync across devices is $3/month or $30/year.' },
    ],
  },
  {
    path: '/ai-agent-password-manager',
    kind: 'compare',
    nav: 'Password manager for AI agents',
    title: `Password manager for AI agents: which one fits yours (${AGENTS_AS_OF}) | OTPilot`,
    description: 'OTPilot, 1Password, Bitwarden and Proton Pass compared for Claude Code, Codex, Cursor and personal agents: who sees the password, who handles 2FA, and who signs in to websites.',
    h1: 'A password manager for AI agents that sign in to websites',
    intro: 'Agents need your accounts to do real work: test a login, read a dashboard, run a migration. Several password managers can help now, and they do different things. The first question is which agent you use.',
    video: CLAUDE_2FA_VIDEO,
    sections: [
      {
        h2: 'Which one fits you',
        list: [
          '**A coding agent (Claude Code, Codex, Cursor) that has to sign in to websites, 2FA included:** OTPilot. It\'s what we built it for.',
          '**A personal agent that runs in the cloud (ChatGPT Work, Claude Duet, Grok Bot), booking or shopping for you:** 1Password for Agents. It fills logins in their hosted browsers. OTPilot doesn\'t work there.',
          '**Only API keys for your code, no websites:** any of them, or your cloud\'s secret manager. If you already pay for one, start there.',
          '**You want your agent to read and edit your whole vault:** Bitwarden\'s MCP server does that. The agent sees the passwords, so think about it twice.',
        ],
        videoHere: true,
      },
      {
        h2: 'Side by side, for coding agents',
        table: {
          head: ['', 'OTPilot', '1Password', 'Proton Pass', 'Bitwarden MCP server'],
          rows: [
            ['Signs in to websites for Claude Code, Codex or Cursor', 'Yes, and hands over the session', 'Documented for supported personal agents, not for these', 'Gives the agent the credential; a built-in sign-in isn\'t documented', 'Gives the agent the credential; a built-in sign-in isn\'t documented'],
            ['2FA codes', 'Filled in for the agent', 'Filled for personal agents', 'The agent can read the code', 'The agent can read the code (with Premium, or in a paid shared vault)'],
            ['Can the agent read the password?', 'Not through its tools*', 'Not through its MCP server; it can from the `.env` file it mounts', 'Yes with `item view`; `run` hides it in the output', 'Yes'],
            ['What you approve', 'Each agent, and each account', 'Each project\'s secrets', 'The vaults or items each agent can open', 'The unlocked vault'],
            ['Secrets for commands', 'Yes, hidden in the output*', 'Yes, through a `.env` file, or `op run`, which hides them in the output', 'Yes, hidden in the output', 'No'],
            ['Free plan for agents', `Yes: ${FREE_AGENTS} agent, ${FREE_AGENT_USES} uses a month`, 'No, 14-day trial', 'No, needs a paid plan', 'The server is free'],
          ],
        },
        after: [
          '* An agent with a shell on your computer can still get at things on purpose: see the honest limit below.',
          `Checked in ${AGENTS_AS_OF} against each product's public documentation: [1Password for AI agents](https://www.1password.dev/security-for-ai), [Proton Pass access tokens](https://proton.me/support/pass-access-tokens), [Bitwarden MCP server](https://github.com/bitwarden/mcp-server). Bitwarden also has an early preview called [Agent Access](https://github.com/bitwarden/agent-access), which shares one credential at a time. Something changed? Tell us and we'll fix it.`,
        ],
      },
      {
        h2: 'Why it matters who sees the password',
        paragraphs: [
          'What enters an agent\'s context can end up in the transcript, in logs and at the model provider. And a page the agent reads can try to trick it into repeating a secret.',
          'With OTPilot, the agent asks for a sign-in or a command, OTPilot does it with the real values, and the agent gets the result: a signed-in session, or the output with the secrets removed.',
        ],
      },
      {
        h2: 'How OTPilot does it',
        bullets: [
          { title: 'Two approvals', text: 'An agent connects with a code you check in the extension, and gets no accounts. Each account is a separate approval for that agent.' },
          { title: 'Encrypted for that agent', text: 'An account you allow is encrypted for the agent\'s own key, kept in your keychain. Our servers only see ciphertext; revoke it and the agent can no longer open it.' },
          { title: 'Scope and time', text: 'Allow just the 2FA code, the whole sign-in or chosen fields; for an hour or until you revoke; or ask every time.' },
          { title: 'Only on the right site', text: 'A sign-in is only made on the site saved in the account.' },
          { title: 'Activity log', text: 'Every use, by agent and account, with one-click revoke.' },
        ],
      },
      {
        h2: 'The honest limit',
        paragraphs: [
          'An agent that runs commands chooses what those commands do, and could try to reveal a secret on purpose. No password manager can fully prevent that. OTPilot narrows it: secrets are scrubbed from what it returns, and for sensitive accounts you can allow only the 2FA code, limit the commands, or approve every use.',
          'The session matters too: whoever has it is signed in as you, until the site ends it. And an agent with a shell on your computer could read OTPilot\'s own stored key. Give each agent only the accounts you would trust it with.',
        ],
      },
    ],
    faq: [
      { q: 'Which agents does OTPilot work with?', a: 'Agents that can run a local MCP server on your computer: ' + AGENT_APPS + ' and others. A website sign-in comes back as a session file for Playwright, so the agent needs a browser tool that can load it.' },
      { q: 'Does the agent use the browser extension?', a: 'No. You manage agents and accounts in the extension; the agent only talks to the OTPilot MCP server on your computer.' },
      { q: 'I already use 1Password or Bitwarden. Do I have to move?', a: 'No. Keep your passwords where they are, and put in OTPilot only the accounts your agents need. You can import them from a CSV file.' },
      { q: 'Can it use passkeys, or get past a captcha?', a: 'No. If the site also accepts an authenticator app, OTPilot uses that. For the rest it stops and tells you: [why agents fail to log in](/guides/why-ai-agents-fail-to-log-in).' },
      { q: 'How much does it cost?', a: `Agents are in every plan: Free connects ${FREE_AGENTS} agent with as many accounts as you like and ${FREE_AGENT_USES} uses a month, Personal ($${PERSONAL_PRICE.monthly}/month) and Team have no limit on uses.` },
    ],
    afterFaq: '[Set it up with Claude Code](/guides/claude-sign-in-2fa)',
  },
  {
    path: '/1password-alternative',
    kind: 'compare',
    nav: '1Password alternative',
    title: '1Password alternative with a free plan and built-in 2FA | OTPilot',
    description: 'OTPilot is a password manager with built-in 2FA codes, a free plan, end-to-end encrypted sync and AI agent access. Import your 1Password CSV in a minute.',
    h1: 'A 1Password alternative that starts free',
    intro: '1Password is a polished password manager, with no free plan after its trial. OTPilot covers what most people use in the browser, passwords and 2FA codes filled together, and its free plan has no time limit.',
    image: FILL_SHOT,
    sections: [
      {
        h2: 'OTPilot and 1Password side by side',
        table: {
          head: ['', '1Password', 'OTPilot'],
          rows: [
            ['Free plan', 'No (14-day trial)', 'Yes: unlimited 2FA codes and items'],
            ['Built-in 2FA codes', 'Yes', 'Yes, filled after the password'],
            ['Email codes from your webmail', 'No', 'Yes'],
            ['AI agents', 'Yes', `Yes, also on the free plan (${FREE_AGENTS} agent, ${FREE_AGENT_USES} uses a month)`],
            ['Open source', 'No', 'Yes'],
            ['Platforms', 'Desktop, mobile and browser apps', 'Chrome, Edge and other Chromium browsers'],
          ],
        },
        after: [`Compared as of ${AS_OF}. If you need apps on your phone, 1Password has them; OTPilot lives in your computer's browser.`],
      },
      {
        h2: 'Switching',
        steps: [
          'In the 1Password desktop app, choose File → Export, pick your account and the CSV format.',
          'In OTPilot, open Settings → From a password manager and select the file. Passwords and 2FA keys come in together, and logins you already have are matched instead of duplicated.',
          'Delete the CSV afterwards: it isn\'t encrypted.',
        ],
      },
    ],
    faq: [
      { q: 'Do I need an account?', a: 'No. OTPilot works without an account, fully on your device. An account is only needed to sync across devices or connect AI agents.' },
      { q: 'How much does it cost?', a: COST },
    ],
  },
  {
    path: '/lastpass-alternative',
    kind: 'compare',
    nav: 'LastPass alternative',
    title: 'LastPass alternative: passwords and 2FA, encrypted on your device | OTPilot',
    description: 'Leaving LastPass? OTPilot keeps your passwords and 2FA codes together in Chrome, end-to-end encrypted, with a free plan that isn\'t limited by device type.',
    h1: 'Leaving LastPass? Bring your passwords and 2FA together',
    intro: 'LastPass\'s free plan works on one type of device only, computers or phones, and its 2022 breach led many people to look elsewhere. OTPilot keeps your passwords and 2FA codes in your browser, encrypted on your device under your master password.',
    image: FILL_SHOT,
    sections: [
      {
        h2: 'What you get',
        bullets: [
          { title: 'Passwords and 2FA, filled together', text: 'Username and password first, then the 2FA code when the site asks for it.' },
          { title: 'Encrypted on your device', text: 'Every item is encrypted locally; sync sends only ciphertext, and the extension is open source.' },
          { title: 'A free plan without a device-type rule', text: 'Free is local to one browser; Personal syncs every browser you use.' },
          { title: 'AI agents, safely', text: 'Let Claude Code or Codex use the accounts you allow, without being handed the passwords.' },
        ],
      },
      {
        h2: 'Switching',
        steps: [
          'In LastPass, open Advanced Options → Export and save the CSV.',
          'In OTPilot, open Settings → From a password manager and select the file. Logins with a 2FA key bring it along.',
          'Delete the CSV afterwards: it isn\'t encrypted.',
        ],
      },
    ],
    faq: [
      { q: 'Do I need an account?', a: 'No. OTPilot works without an account, fully on your device. An account is only needed to sync across devices or connect AI agents.' },
      { q: 'How much does it cost?', a: COST },
    ],
  },
  {
    path: '/guides/github-2fa',
    kind: 'guide',
    nav: 'Set up 2FA on GitHub',
    title: 'How to set up 2FA on GitHub with OTPilot | OTPilot',
    description: 'Turn on two-factor authentication on GitHub in two minutes and never type the code again: OTPilot saves the account from the setup page and fills the code at sign-in.',
    h1: 'Set up two-factor authentication on GitHub',
    intro: 'GitHub asks for an authenticator app code on every new sign-in. With OTPilot the code lives in your browser: it saves the account straight from GitHub\'s setup page and fills the code for you afterwards.',
    sections: [
      {
        h2: 'Turn on 2FA',
        steps: [
          'On GitHub, click your profile picture (top right) → Settings.',
          'In the sidebar, under Access, click Password and authentication.',
          'In the Two-factor authentication section, click Enable two-factor authentication.',
          'GitHub shows a QR code. OTPilot detects it and offers to save the account: click Add account. If the prompt doesn\'t appear, show the setup key on the site instead, then in OTPilot click + → 2FA code: paste the key, give it a name, enter github.com as the site (so the code fills there), and click Save.',
          'Type the current code from OTPilot into "Verify the code from the app" (open the OTPilot popup to see it).',
          'Download your recovery codes and keep them somewhere safe, then click I have saved my recovery codes.',
        ],
      },
      {
        h2: 'Next time you sign in',
        paragraphs: ['OTPilot fills the 2FA code when GitHub asks for it, and submits. Your username and password are filled too once your GitHub login is saved: OTPilot offers to save it the first time you sign in.'],
      },
    ],
    faq: [
      { q: 'What if I lose access to OTPilot?', a: 'Use one of GitHub\'s recovery codes to sign in, then set up 2FA again. Keep the codes outside OTPilot, or turn on sync so your vault is on more than one device.' },
    ],
  },
  {
    path: '/guides/google-account-2fa',
    kind: 'guide',
    nav: 'Authenticator app for your Google Account',
    title: 'How to use an authenticator app with your Google Account | OTPilot',
    description: 'Add an authenticator app to your Google Account\'s 2-Step Verification and let OTPilot fill the code on the sign-in page.',
    h1: 'Add an authenticator app to your Google Account',
    intro: 'Google\'s 2-Step Verification can use codes from an authenticator app. OTPilot can be that app: it saves the account from Google\'s setup page and fills the code when Google asks for it.',
    sections: [
      {
        h2: 'Set it up',
        steps: [
          'On a computer, go to your Google Account → Security → 2-Step Verification → Authenticator (myaccount.google.com/two-step-verification/authenticator).',
          'Click Set up authenticator.',
          'Google shows a QR code. OTPilot detects it and offers to save the account: click Add account. If the prompt doesn\'t appear, click Can\'t scan it? to see the key, then in OTPilot click + → 2FA code: paste the key, give it a name, enter accounts.google.com as the site, and click Save.',
          'Enter the current code from OTPilot to confirm.',
        ],
        after: ['Google notes it can take up to 7 days for the authenticator to show up as a sign-in option.'],
      },
    ],
    faq: [
      { q: 'Do I still need my phone?', a: 'Not for the code: OTPilot generates it in your browser. Google may still offer its other 2-Step Verification options, like prompts on your phone.' },
    ],
  },
  {
    path: '/guides/aws-mfa',
    kind: 'guide',
    nav: 'Set up MFA on AWS',
    title: 'How to set up MFA on AWS with an authenticator app | OTPilot',
    description: 'Assign a virtual MFA device to your AWS root user or IAM user with OTPilot as the authenticator, and get the MFA code filled at console sign-in.',
    h1: 'Set up MFA on AWS with OTPilot',
    intro: 'AWS calls an authenticator app a virtual MFA device. OTPilot works as one: it saves the device from the console\'s setup wizard and fills the MFA code when you sign in.',
    sections: [
      {
        h2: 'Assign the MFA device',
        steps: [
          'Sign in to the AWS Management Console. On the right of the navigation bar, choose your account name → Security credentials.',
          'In the Multi-Factor Authentication (MFA) section, choose Assign MFA device.',
          'Type a device name, choose Authenticator app, then Next.',
          'Choose Show QR code. OTPilot detects it and offers to save the account: click Add account. If the prompt doesn\'t appear, choose Show secret key, then in OTPilot click + → 2FA code: paste the key, give it a name, enter signin.aws.amazon.com as the site, and click Save.',
          'AWS asks for two consecutive codes: type the current code from OTPilot in MFA code 1, wait for the next one (up to 30 seconds) and type it in MFA code 2. Choose Add MFA.',
        ],
        after: ['Submit right after typing the second code: if you wait too long, AWS can register the device out of sync.'],
      },
      {
        h2: 'A backup you can count on',
        paragraphs: ['AWS lets you register up to eight MFA devices. Adding a second one (a security key, or the same secret on another device) means losing one never locks you out of the account.'],
      },
    ],
    faq: [
      { q: 'Does it work for IAM users too?', a: 'Yes: an IAM user can assign an MFA device from its own Security credentials page the same way (if its permissions allow it, or an administrator does it from IAM), and OTPilot fills the code at sign-in.' },
    ],
  },
  {
    path: '/guides/cloudflare-2fa',
    kind: 'guide',
    nav: 'Set up 2FA on Cloudflare',
    title: 'How to set up 2FA on Cloudflare with an authenticator app | OTPilot',
    description: 'Turn on two-factor authentication for your Cloudflare dashboard with OTPilot as the authenticator app, and get the code filled when you sign in.',
    h1: 'Set up two-factor authentication on Cloudflare',
    intro: 'Cloudflare protects your sites and DNS, so its dashboard deserves a second factor. OTPilot works as the authenticator app: it saves the account from Cloudflare\'s setup page and fills the code at sign-in.',
    sections: [
      {
        h2: 'Turn on 2FA',
        steps: [
          'In the Cloudflare dashboard, go to Profile → Authentication.',
          'Under Two-Factor Authentication, select Set up.',
          'Under Mobile App Authentication, select Add.',
          'Cloudflare shows a QR code. OTPilot detects it and offers to save the account: click Add account. If the prompt doesn\'t appear, show the setup key on the site instead, then in OTPilot click + → 2FA code: paste the key, give it a name, enter dash.cloudflare.com as the site (so the code fills there), and click Save.',
          'Enter the current code from OTPilot, then your Cloudflare password, and select Next.',
          'Enter your password again, select Next to review your backup codes, and Download, Print or Copy them somewhere safe. Select Next to finish.',
        ],
      },
    ],
    faq: [
      { q: 'What are the backup codes for?', a: 'They get you into your Cloudflare account if you lose access to your authenticator. Keep them outside OTPilot.' },
    ],
  },
  {
    path: '/guides/stripe-2fa',
    kind: 'guide',
    nav: 'Set up 2FA on Stripe',
    title: 'Stripe authenticator app: set up two-step authentication | OTPilot',
    description: 'Use an authenticator app for Stripe\'s two-step authentication: which apps work, how to add one from the Dashboard, the QR code, backup code, and what to do if you lose your phone.',
    h1: 'Use an authenticator app for Stripe two-step authentication',
    intro: 'Stripe asks for two-step authentication because your Dashboard moves money. Any authenticator app that shows 6-digit codes works with Stripe, OTPilot included: it saves the account from Stripe\'s QR code and fills the code when you sign in, right in Chrome.',
    image: FILL_SHOT,
    sections: [
      {
        h2: 'Which authenticator app works with Stripe?',
        paragraphs: [
          'Stripe uses standard time-based codes (TOTP), so it doesn\'t need its own app. Stripe\'s help center names Google Authenticator, Microsoft Authenticator, Authy, Duo Mobile and 1Password; any other TOTP app works the same way.',
          'OTPilot is a browser extension rather than a phone app: the code is where you sign in to the Dashboard, and OTPilot fills it for you instead of you typing it from your phone.',
        ],
      },
      {
        h2: 'Add an authenticator app to Stripe',
        steps: [
          'In the Stripe Dashboard, open your Personal details page.',
          'In the Two-step authentication section, click Add authentication method and select Use an authenticator app.',
          'Stripe shows a QR code. OTPilot detects it and offers to save the account: click Add account.',
          'If the prompt doesn\'t appear, select Enter code manually on Stripe to see the setup key. In OTPilot click + → 2FA code, paste the key, name it Stripe, enter dashboard.stripe.com as the site (so the code fills there), and click Save.',
          'Enter the current code from OTPilot to confirm.',
          'Write down the backup code Stripe shows and keep it somewhere safe, outside OTPilot.',
        ],
        after: ['At your next sign-in, Stripe asks for the code and OTPilot fills it.'],
      },
      {
        h2: 'Stripe\'s two-step authentication methods',
        paragraphs: ['Stripe lists its methods from most to least secure. It recommends turning on two or more, and avoiding SMS when you can.'],
        table: {
          head: ['Method', 'Notes'],
          rows: [
            ['Passkeys, security keys, Touch ID or Windows Hello', 'Linked to one device, so Stripe only lets you add them once another method is on.'],
            ['Authenticator app', 'Codes from an app (or OTPilot). Works on any device the app is on.'],
            ['Text messages (SMS)', 'Unencrypted and exposed to SIM swaps; keep it as a last resort.'],
          ],
        },
      },
      {
        h2: 'New phone or lost access',
        bullets: [
          { title: 'New device, still signed in', text: 'On the Personal details page, click … next to your authenticator app method and select Update, then scan the new QR code. The old app\'s codes stop working.' },
          { title: 'Your app syncs', text: 'If your authenticator syncs its accounts, nothing to do. With OTPilot, sync across devices is part of Personal: sign in to OTPilot on the new computer and the Stripe code is there.' },
          { title: 'Can\'t complete the sign-in', text: 'Sign in with your email and password, click Sign in another way, then I don\'t have any of these, and enter your backup code. It removes two-step authentication, so add a method again right after.' },
          { title: 'No backup code', text: 'An account owner submits an account recovery request to Stripe (a decision can take a couple of business days). A team member asks an account administrator to reset their two-step authentication from the Team settings page.' },
        ],
      },
    ],
    faq: [
      { q: 'Does Stripe have its own authenticator app?', a: 'No. Stripe works with any authenticator app that generates time-based codes, such as Google Authenticator, Microsoft Authenticator, Authy, 1Password or OTPilot.' },
      { q: 'Can I scan Stripe\'s QR code from my computer?', a: 'Yes, with OTPilot: it reads the QR code on the Stripe page and offers to save the account, no phone needed. You can also select Enter code manually and paste the setup key.' },
      { q: 'Where do I find my Stripe backup code?', a: 'Stripe shows it when you set up two-step authentication: write it down right then. It\'s what lets you remove two-step authentication if you lose your authenticator.' },
      { q: 'Can my team be required to use two-step authentication?', a: 'Yes. A team administrator can require it for everyone on Stripe\'s Team settings page.' },
    ],
  },
  {
    path: '/guides/playwright-2fa-login',
    kind: 'guide',
    nav: 'Playwright login with 2FA',
    title: 'Playwright login with 2FA, without a TOTP secret in your tests | OTPilot',
    description: 'Test a login that asks for a 2FA code with Playwright: start from a signed-in session, or get a fresh code at run time, without putting the account\'s TOTP secret in your repo or CI.',
    h1: 'Playwright login with 2FA, without a TOTP secret in your tests',
    intro: 'A test account with two-factor authentication stops a Playwright run at "enter the code from your app". The usual fix is to commit the account\'s TOTP secret and generate codes in the test. OTPilot gives your AI agent two ways around it, and the secret never goes into the repo.',
    sections: [
      {
        h2: 'Why a TOTP secret in the test is a problem',
        paragraphs: [
          'Generating the code in the test (with a library such as otplib) works, but it means the TOTP secret lives in a .env file or a CI variable. Whoever reads it can generate that account\'s codes until the secret is rotated, from anywhere, and nothing records it.',
          'With OTPilot the password and the 2FA secret stay in your vault. You allow your agent to use the test account, and it gets a signed-in session or a fresh code when it runs, through the OTPilot MCP server.',
        ],
      },
      {
        h2: 'Option 1: start from a signed-in session',
        paragraphs: ['Best when the tests are about what comes after the login. The agent asks OTPilot to sign in once, and every test reuses that session.'],
        steps: [
          'Connect your agent (Claude Code, Codex, Cursor…) to OTPilot and allow it the test account with its whole sign-in (browser_login needs it; the 2FA code alone isn\'t enough): see AI agents on otpilot.app for the setup.',
          'Ask the agent to sign in to the account with OTPilot\'s browser_login tool. OTPilot fills the username, password and 2FA code on the account\'s own site and returns the path of a Playwright storageState file.',
          'Load that file in Playwright: browser.newContext({ storageState: \'<the path>\' }), or storageState in playwright.config.ts. Every test starts signed in.',
        ],
        after: ['The file is a live session: OTPilot saves it in a private folder under your home directory (not the project); delete it when you\'re done.', 'If the sign-in doesn\'t go through, see [why AI agents fail to log in](/guides/why-ai-agents-fail-to-log-in).'],
      },
      {
        h2: 'Option 2: a fresh code when the test signs in itself',
        paragraphs: ['Best when the login flow is what you are testing. The agent runs your tests through OTPilot\'s run tool, which puts the account\'s values in environment variables for that one command.'],
        steps: [
          'Allow the agent the test account with its whole sign-in (only the 2FA code is enough if the test reads just the code), and optionally limit it to the npx command.',
          'In the test, read the values from the environment, for example process.env.TEST_PASSWORD and process.env.TEST_TOTP.',
          'Ask the agent to run the tests with run, mapping the variables to the account: TEST_PASSWORD = "Acme staging/password", TEST_TOTP = "Acme staging/totp" (a fresh code, made when the command starts).',
        ],
        after: [
          'A 2FA code lasts about 30 seconds: use it in a global setup that signs in first, then share the session with the other tests through storageState.',
          'OTPilot scrubs the values it knows from the command\'s output before the agent reads it. That is not a security boundary: only run tests you trust.',
        ],
      },
    ],
    faq: [
      { q: 'Does this work in CI without an agent?', a: 'Not today: the values reach your tests through the OTPilot MCP server, called by an agent you connected and approved. In CI, the usual options remain a secret in the CI\'s secret store, or a test environment without 2FA.' },
      { q: 'Which 2FA methods does it support?', a: 'Authenticator-app codes (TOTP). Other verification steps, such as a passkey, phone prompt, or an email or SMS code, are for the user. OTPilot explains when it needs help and can point out a visible authenticator option.' },
      { q: 'Can the agent read the password?', a: 'No OTPilot tool returns it: browser_login returns a session file and run returns the command\'s output with known values scrubbed. A command can still print what it receives, so allow only the accounts and commands you trust the agent with.' },
    ],
  },
  {
    // /claude-code-2fa (the address shown in the video) redirects here: vercel.json.
    path: '/guides/claude-sign-in-2fa',
    kind: 'guide',
    nav: 'Let Claude sign in with 2FA',
    title: 'Claude Code and 2FA: let Claude sign in without handing it your password | OTPilot',
    description: 'Claude Code stops at the 2FA code, or you paste your password into the chat. Set it up once so it signs in by itself, without handing it the password or the code.',
    h1: 'How to let Claude Code sign in to sites with 2FA',
    intro: 'You ask Claude Code to check something on your staging site. It reaches the login page and stops: it needs a password, and then a 6-digit code from your phone.',
    introMore: ['You can paste both into the chat. But then the password is in the conversation, and you\'re back for a new code at every sign-in. Here is how to set it up once, so Claude Code signs in on its own without being handed either.'],
    video: CLAUDE_2FA_VIDEO,
    sections: [
      {
        h2: 'What you need',
        list: [
          'Claude Code, and Node.js 20 or newer.',
          'Playwright, or another browser tool that can load a saved session, to use the site once signed in. Claude Code can install it for you.',
          'Chrome, with the OTPilot extension signed in. A free account is enough to try it.',
          'A site where your 2FA code comes from an authenticator app. (Codes sent by email or SMS are different: see below.)',
        ],
      },
      {
        h2: 'Set it up',
        subsections: [
          {
            h3: '1. Save the login in OTPilot, with its 2FA',
            paragraphs: ['Add the site\'s address, username and password. For the 2FA, use the setup key or QR code the site shows when you turn on two-factor authentication. If you already use another authenticator app, you may need to turn 2FA off and on again on that site to see it.'],
          },
          {
            h3: '2. Connect Claude Code',
            paragraphs: ['In a terminal:'],
            command: 'npx -y @otpilot/mcp@latest connect --name "Claude Code"',
            after: ['It shows a short code and opens a page. Sign in, check that it shows the same code, and click **Codes match · Continue**.'],
          },
          {
            h3: '3. Approve it in the extension',
            paragraphs: ['Open OTPilot → **Agents**. If the code matches again, click **Codes match · Connect**. Claude Code is now connected, but it can\'t use any account yet.'],
          },
          {
            h3: '4. Choose the accounts it can use',
            paragraphs: ['**Add accounts** opens by itself once you connect it (later, use **+ Add account**). Pick the site and leave **Everything to sign in**. You can limit it to an hour, or have it ask you every time. Then click **Allow**.'],
          },
          {
            h3: '5. Add the tools to Claude Code',
            command: 'claude mcp add --scope user otpilot -- npx -y @otpilot/mcp@latest --profile claude-code',
            after: ['`--scope user` makes it available in all your projects. `--profile` is the agent you connected at step 2. ' + profileRule('claude-code') + ' Restart Claude Code, and that\'s it.'],
          },
          {
            paragraphs: ['Or, instead of that command, install the plugin: the same server, plus a skill that teaches Claude Code when to use it. Type this inside Claude Code:'],
            command: '/plugin install otpilot --marketplace OTPilot/OTPilot',
            after: ['Before Claude Code 2.1.275: `/plugin marketplace add OTPilot/OTPilot`, then `/plugin install otpilot@otpilot`. Restart Claude Code afterwards, or run `/reload-plugins`.', PLUGIN_CHECK.replace('npx -y @otpilot/mcp@latest status --profile claude-code', '`$&`')],
          },
        ],
      },
      {
        h2: 'Using Claude Desktop?',
        subsections: [
          {
            paragraphs: ['Steps 1 to 4 are the same, with this command at step 2:'],
            command: 'npx -y @otpilot/mcp@latest connect --name "Claude Desktop"',
          },
          {
            paragraphs: ['Then, instead of step 5, add the server to `claude_desktop_config.json`, under `mcpServers`, and restart Claude Desktop. ' + profileRule('claude-desktop')],
            command: '"otpilot": { "command": "npx", "args": ["-y", "@otpilot/mcp@latest", "--profile", "claude-desktop"] }',
            after: ['To work in the site once it\'s signed in, Claude Desktop also needs a browser tool, such as the Playwright MCP server.'],
          },
        ],
      },
      {
        h2: 'Try it',
        quote: 'Sign in to Acme staging and check that the billing page loads.',
        paragraphs: [
          'Claude Code asks OTPilot to sign in. OTPilot signs in with its own browser, in the background (ask Claude to show it if you want to watch): it fills the username, the password and the current 2FA code, and gives Claude Code a signed-in session it can use with Playwright. If you haven\'t allowed that account yet, you get a request in the extension.',
          'Every use is listed in the agent\'s activity in OTPilot, and you can revoke an account or the whole agent at any time.',
        ],
      },
      {
        h2: 'What Claude Code gets, and what it doesn\'t',
        table: {
          head: ['It gets', 'It doesn\'t get'],
          rows: [
            ['The names and sites of the accounts you allowed', 'The password'],
            ['A signed-in session for that site, in a file OTPilot deletes after about an hour', 'The 2FA code, or the key that makes them'],
            ['Why a sign-in didn\'t work', 'Any other account in your vault'],
          ],
        },
        after: [
          '**The session matters too.** Whoever has it is signed in as you. OTPilot deletes the file about an hour after creating it, while its server is running, or the next time it starts, but that doesn\'t sign you out: the session lasts until the site ends it. For anything sensitive, give Claude Code its own user with only the permissions it needs.',
          '**So do the commands it runs.** A command Claude runs could print what it receives, and an agent with a shell on your machine could read the MCP server\'s stored key. Allow only what you would trust Claude with.',
        ],
      },
      {
        h2: 'When it won\'t work by itself',
        bullets: [
          { title: 'Codes sent by email or SMS', text: 'OTPilot doesn\'t generate those, so you finish the sign-in yourself, in a visible window: ask Claude Code to sign in again showing the browser, and type the code there. It waits up to 3 minutes.' },
          { title: 'Passkeys and security keys', text: 'If the site also accepts an authenticator app, OTPilot looks for that option. If not, it needs you.' },
          { title: 'Captchas and bot checks', text: 'Some sites block automated browsers. You may be able to clear the check in a window; some never let it through.' },
          { title: 'Services with an API', text: 'For GitHub, AWS or Cloudflare, an API token is usually the better way. Claude Code can use one from OTPilot without being handed it.' },
        ],
        after: ['When it can\'t finish, OTPilot stops and tells Claude Code why.', 'More on this: [why AI agents fail to log in](/guides/why-ai-agents-fail-to-log-in).'],
      },
    ],
    faq: [
      { q: 'Can\'t I just put the password in a `.env` file?', a: 'You can, but Claude Code can read files in your project, so the password can end up in the conversation. And a `.env` doesn\'t solve the 2FA code.' },
      { q: 'Is it safe to keep passwords and 2FA codes together?', a: 'It\'s a trade-off. Someone who gets into your vault has both, so use a strong master password. It still protects you when a password leaks from a site or is guessed.' },
      { q: 'Does it work with Codex or Cursor?', a: 'Yes, with any agent that supports MCP. The steps are the same, but use your app\'s own name at step 2 (`--name Codex`), so each agent is connected and approved on its own. For step 5, `connect` prints the setup for your app.' },
      { q: 'What does it cost?', a: `Free includes ${FREE_AGENTS} agent and ${FREE_AGENT_USES} uses a month (a sign-in, or a command run with a secret, is one). Personal is $${PERSONAL_PRICE.monthly} a month or $${PERSONAL_PRICE.yearly} a year, with no limit.` },
    ],
    closing: AGENT_CLOSING,
  },
  {
    path: '/guides/why-ai-agents-fail-to-log-in',
    kind: 'guide',
    nav: 'Why AI agents fail to log in',
    title: 'Why AI agents fail to log in to websites, and how to fix it | OTPilot',
    description: 'Captchas, 2FA codes, passkeys, sessions that don\'t stick: the 7 reasons an AI agent can\'t log in to a website, how to tell which one you have, and what to do.',
    h1: 'Why AI agents fail to log in, and how to fix it',
    intro: 'Your agent can write a whole feature, and then a login page stops it. "It didn\'t work" doesn\'t help much, because the reasons are very different: some you can fix in a minute, and some are the site saying no.',
    introMore: ['We build a tool that signs agents in to websites, so we see these failures all the time. Here are the seven most common, how to recognize each one, and what to do.'],
    sections: [
      {
        h2: 'Which one do you have?',
        table: {
          head: ['What you see', 'Likely reason'],
          rows: [
            ['The button spins, or nothing happens after submitting', '[1. A bot check](#bot-check)'],
            ['"Enter the code we sent you"', '[2. The wrong kind of 2FA](#wrong-2fa)'],
            ['The agent says it\'s in, but the next page asks to log in', '[3. It never got in](#never-signed-in), or [4. The session didn\'t travel](#session-not-carried)'],
            ['"This browser may not be secure"', '[5. Google blocks automated browsers](#sign-in-with-google)'],
            ['"Too many attempts"', '[6. It kept retrying](#retrying)'],
            ['It works for you, but not for the agent', '[7. The account itself](#the-account)'],
          ],
        },
      },
      {
        h2: '1. A bot check you can\'t see',
        id: 'bot-check',
        paragraphs: [
          'Many sites run a check that decides if the visitor is a person. When it isn\'t sure, it may show a puzzle, or it may show nothing: the button stays disabled, or the page waits forever.',
          '**What to do:** open a visible browser and let a person clear it. On your own staging site, turn the check off for test accounts, or use the provider\'s test keys. If it\'s someone else\'s site and it keeps blocking you, use their API. Don\'t look for ways around the check: it\'s the site\'s decision, and trying can get the account locked.',
        ],
      },
      {
        h2: '2. The wrong kind of 2FA',
        id: 'wrong-2fa',
        table: {
          head: ['Method', 'Can an agent do it alone?'],
          rows: [
            ['Authenticator app (6-digit code)', 'Yes, if a tool can generate the code'],
            ['Code by email or SMS', 'Not without access to the inbox or the phone'],
            ['Approve on your phone', 'No, a person has to'],
            ['Passkey or security key', 'Usually no'],
          ],
        },
        after: ['**What to do:** in the account\'s security settings, add an authenticator app. Many sites keep offering the passkey or the phone first, and the app is under "Try another way".'],
      },
      {
        h2: '3. It says it\'s in, but it isn\'t',
        id: 'never-signed-in',
        paragraphs: [
          'This is the worst one, because nobody notices. The form disappears, the agent takes that as success, and carries on without a session.',
          'We got this wrong ourselves: a site hid the form, never answered, and our tool reported "Signed in". Now, if the page hasn\'t moved on, it needs a sign that it worked.',
          '**What to do:** don\'t check that the form is gone. Check for something only a signed-in user sees: a sign-out button, the account\'s name, or a page that otherwise sends you to the login.',
        ],
      },
      {
        h2: '4. The session didn\'t travel',
        id: 'session-not-carried',
        paragraphs: ['The agent signs in with one browser and works in another. With Playwright, the session travels in a `storageState` file, with the cookies and the local storage. It doesn\'t include `sessionStorage`, or IndexedDB unless you ask for it, and some sites keep the session there. Others tie it to the IP address or the browser.'],
        subsections: [
          {
            paragraphs: ['**What to do:** load the file when you create the context, not afterwards:'],
            command: 'const context = await browser.newContext({ storageState: \'session.json\' })',
            after: ['Then open a page that needs the login. If it sends you back to sign in, do the sign-in and the work in the same browser. And treat that file like a password: whoever has it is signed in as you.'],
          },
        ],
      },
      {
        h2: '5. "Sign in with Google"',
        id: 'sign-in-with-google',
        paragraphs: [
          'The site sends you to Google, and Google often turns automated browsers away: "This browser or app may not be secure".',
          '**What to do:** if the site also lets you use an email and a password, and allows a separate user, create a login like that for the agent. It avoids the extra step, and you can give it fewer permissions than your own account.',
        ],
      },
      {
        h2: '6. It kept retrying',
        id: 'retrying',
        paragraphs: ['An agent that fails tends to try again. After a few attempts the site limits you or locks the account, and now you have two problems.'],
        subsections: [
          {
            paragraphs: ['**What to do:** one attempt, then read what the page says. You can put it in your `AGENTS.md` or `CLAUDE.md`:'],
            command: 'When a login fails, don\'t retry it. Tell me the exact message on the page\nand the address you ended on, without anything after ? or #.\nNever ask me to paste a password or a code.\nBefore you say you\'re signed in, open a page that requires it.',
          },
        ],
      },
      {
        h2: '7. The account itself',
        id: 'the-account',
        paragraphs: [
          'The password changed, the login is for another environment, or a new device needs approval by email. It works for you because your browser is already signed in.',
          '**What to do:** try it yourself in a private window, with exactly the same details. If it asks you for something extra, it will ask the agent too.',
        ],
      },
      {
        h2: 'The short version',
        list: [
          '**Is there an API?** Use it. It\'s what it\'s for, and it doesn\'t break when the page changes.',
          '**Your own site?** Give the agent a test account on staging, with an authenticator app and the captcha off.',
          '**Someone else\'s?** Its own user, few permissions, an authenticator app, and a person nearby for the first sign-in.',
        ],
      },
      {
        h2: 'Where OTPilot helps',
        paragraphs: [
          'OTPilot signs the agent in: it fills the password and the authenticator code, and the agent gets the session, not your password. When a site needs a person, it stops, says why, and can open a window for you to finish. It checks for a sign that the sign-in worked, and doesn\'t resubmit it on its own.',
          'It doesn\'t get past captchas, and an agent can\'t use your passkeys or the codes a site emails you.',
          '[See how to set it up with Claude Code](/guides/claude-sign-in-2fa)',
        ],
      },
    ],
    faq: [
      { q: 'Can an AI agent solve a captcha?', a: 'Some tools offer it. We don\'t recommend it: it usually breaks the site\'s terms, and it can cost you the account.' },
      { q: 'Is it OK to give an agent my password?', a: 'Better not in the chat: it stays in the conversation. Use a tool that signs in for it, or an API token with few permissions.' },
      { q: 'Why does it work on my computer but not on a server?', a: 'Sites trust your home connection and a browser they already know more than a new one in a data center. Expect more bot checks there.' },
    ],
    closing: AGENT_CLOSING,
  },
]
