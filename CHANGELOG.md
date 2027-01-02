# Changelog

## v2.1.22 — 2027-01-02

### MCP (`@otpilot/mcp` 0.3.25) — 2027-01-02

- **Sign-ins need you less**: `browser_login` uses what the account already allows, such as your authenticator code instead of one sent by text or email, or another allowed way to sign in (password, Google or GitHub). With a visible window it signs in as before.
- **Clearer when it does need you**: it asks in OTPilot for a missing account or 2FA code, and your agent is told exactly what to tell you.

### Web and docs

- Privacy policy: a few times a year, people with an account get OTPilot news by email (delivered by Resend), each with an unsubscribe link.
- Accounts that haven't connected the extension get the install email about a day after signing up instead of three, with a link to install it again. The getting-started email waits until the extension has been connected for a day.
- Setup steps for **Claude Desktop**, the **ChatGPT desktop app** (it shares its configuration with Codex) and **Pi Roam**, on the website, in the README and in the agent setup prompt. ChatGPT on the web or on a phone can't use OTPilot by itself.

### Extension

- Agents → an agent → **Add it to your agent app** also shows Claude Desktop, ChatGPT & Codex and Pi Roam.
- **Agents that need your help**: when a sign-in stops on something only you can sort out (a code by email or SMS, a captcha, a missing permission, a wrong password…), Agents → Requests shows it under **Needs your help** with what happened, the steps and a button to the right place. It counts on the bell and the toolbar icon, and stays until the agent gets in, you dismiss it or a day goes by. The card on the page names nothing and takes you there.
- **Agent session errors**: when a sign-in's session folder isn't ready or the session can't be saved, Agents → Activity no longer points only at who owns the folder. It says to ask the agent why, check disk space and antivirus or other programs using the folder, then permissions, and try again.
- **OTPilot's own frames on pages**: the sign-in offer and menu, saving a login, 2FA codes, setup offers, emailed codes, security answers, suggested passwords and API keys are shown in OTPilot's own frame. Names and codes are shown there; notices on the page don't name them. A button takes a click once it's in full view. Requires Chrome 128 or newer.
- **Unlocking**: **Unlock OTPilot** on a page opens OTPilot's popup or window, says what comes next, and carries on once you type your master password there.
- **Sign-in forms inside a frame** (App Store Connect): pick a login there and confirm it in OTPilot, which names the page, the frame and the login. **Open & sign in** works the same way.
- **Filling**: passwords and extra fields are filled over HTTPS or on a local address. A 2FA code fills by itself on the saved website, and elsewhere waits for a click. **Fill Page** says which site it filled and uses the account you chose.
- **2FA codes**: after sending a code, OTPilot waits for a click or a key from you before filling another on that site; picking your login again starts a new attempt. It leaves what you're typing as it is, doesn't press the button while the site is already sending, and types split code boxes digit by digit.
- **Saving a sign-in**: the offer appears for a sign-in you sent yourself and says what each choice changes: the password, extra fields, security questions, websites. Replacing an API key applies to the credential as the card shows it.
- **Email codes**: a code filled from Gmail isn't replaced by one from a webmail tab, each site's waiting code stays in Home, and when OTPilot can't tell who sent one (Outlook, Yahoo, Fastmail, Zoho), Home shows it to copy.

## Unreleased — v2.1.21

### AI agents

- A skills-only OTPilot plugin (`mcp/directory-plugin`) that guides the connection where the MCP server isn't set up yet, and clearer plugin descriptions.
- Clearer wording about sign-in session files (OTPilot deletes the file; the session lasts until the site ends it) and about what agents get (values aren't handed to them; a command they run could print one).

### Extension

<!-- Add extension changes here from now on. -->

- **Set up another computer with a code**: on a computer where OTPilot works, Sync → Set up another computer asks for your master password and shows a one-time code (10 minutes) you can copy. Type or paste it on the new computer, with that browser's master password, and your vault is there: no recovery key to copy. The code is never sent to us; you get an email when a computer downloads the encrypted key. On a new browser, Sync now offers the code first, with your recovery key and master password recovery one link away.
- Fixed: **sign-in forms inside a web component** (open shadow DOM, e.g. xStation): OTPilot now finds them and can fill, submit, offer to save, suggest a password and fill a 2FA code there, when the whole form is inside one component. Forms whose username and password sit in separate components are not supported yet; neither are closed shadow roots. With several such sign-ins on one page, use the OTPilot badge in the one you want.

- Fixed: **site icons after importing or restoring many accounts**. With more than 50 new sites the rest had no icon until you reopened OTPilot, and none showed until all were done. They're now fetched in small batches, the ones on screen first, and appear as they arrive.

- Fixed: **sync is tied to one account**. Signing in to another account on the same browser (or an expired session followed by another sign-in) no longer lets this vault, its sync progress, shares or team key reach that account: sync stays off for it, nothing is deleted, and the Sync view says whose vault it is and lets you switch back or, with your master password, use it with the new account.

- **Recover with your master password** (optional, off by default): your account can keep a copy of your vault key encrypted with your master password, to recover your synced vault without the recovery key. Turn it on from the recovery-key screen or Settings → Master password; it asks for a strong password. Recover from Sync on a new browser with **Use your master password**. Turn off deletes our copy (not one already downloaded). The master password is never sent.
- Restoring a recovery key now reads every item first. It accepts a key that opens your synced data even in part: when something can't be read (or the backup for 1.x devices), it says how much and asks before restoring what it can; the rest stays on the server.
- Fixed: after another account signed in while a "Start fresh" was unfinished, a background sync could still upload this vault to that account.
- Start fresh: a sign-in token renewed while a request waited is the one sent.

- **Start fresh finishes what it starts**: closing OTPilot, locking or losing the connection half way no longer leaves the server half replaced, and a background sync in the middle can't make items disappear from this browser. It resumes on the next sync (popup or background); Home and Sync say it isn't finished until the server has been replaced. A disconnect or erase from the dashboard is obeyed first, and after a day it asks before going on. Turning sync off, signing out on Free, restoring a key or signing in to another account cancels it.
- The lock button handles its lock once (the master password field is no longer cleared twice).
- **Check your recovery key**: instead of ticking "I saved it", paste your saved copy or type its last 6 characters (the key is off screen meanwhile; compared on your device only). **Remind me later** lets you go on, and Home asks again after 3 days ("Not now": 14). If you ticked the old box, Home asks you once after updating. Also from Settings, from Sync → Show recovery key, and before sync is enabled.
- Sync now turns on when you click **I've saved it — Enable sync**, not as soon as the key is shown.
- **Fill Page signs in too**: on Home, **Fill Page** now fills the username and password (or just the username on a two-step sign-in) when the page has no 2FA code field, also in a same-site sign-in frame. It shows for logins without a 2FA code, and says so when the login isn't saved for the site.
- **Welcome page**: a new install opens a page once that shows how to pin OTPilot (and marks it when Chrome says it's on the toolbar), with **Open OTPilot**. Never on an update.
- **An empty vault says what to do**: Home offers **Import from another manager**, signing in to a site as usual (OTPilot offers to save it) or adding one by hand, and **Sign in to sync** when signed out. If your account already has saved data and this browser has no recovery key, **Restore your saved logins** comes first. After the first import or save, you land on Home with it.
- Texts that sent you to Settings to add an account now point to the + button.
- **Restoring brings everything down first**: "Restored" now means every saved item is here (password-only logins and notes too), with **Try again** if the download fails. Home says it's getting your saved logins instead of showing an empty vault meanwhile.
- Restoring an account a 1.x device also uses never changes or deletes what's in the vault: it only adds the 2FA codes the vault doesn't have, also when retried or finished after reopening OTPilot.
- An account whose data is only in the per-item vault is asked for its recovery key (never given a new one), and a server error is never taken as "no data".
- Importing while your saved logins aren't restored yet asks first. When two copies of a login are paired by sync, the password that loses is kept in the password history.
- **Sign-ins that never started show in Activity**: when an agent's sign-in ends before the site is reached (not approved yet, denied, cancelled, no browser, no private session folder or a session that couldn't be saved, OTPilot unreachable, a browser failure, a login with no usable website or nothing to sign in with), Agents → Activity now lists it, with what to do. One that never reached the password reads as not started, and none raises a page reminder. An agent's "last used" isn't moved by those that opened nothing; an agent that has only tried links to its Activity.

- **Sign-in forms with random field ids** (BBVA): now and then an id spelled something like "cvc" or "pwd", and the extra fields weren't offered or the username wasn't recognized.
- **Agents**: an agent that only tried long ago is no longer shown as never set up when other agents have filled the latest activity.
- **Adding OTPilot to Claude Code**: the command shown (extension, `connect`, README, skill) now uses `--scope user`, so it works in every project instead of only the folder it was run in.
- **Trial ending**: the Home reminder also says AI agents go back to 10 uses a month on Free, not only that sync pauses.

### Web

- **Password manager for AI agents** (`/ai-agent-password-manager`): rewritten. It starts with which option fits which agent, compares OTPilot, 1Password, Proton Pass and Bitwarden's MCP server as of December 2026, and shows the Claude Code video. Guide text can link to other sites (https only, new tab), and wide tables scroll with the first column in view.
- New guide, `/guides/why-ai-agents-fail-to-log-in`: the seven reasons an agent can't log in and what to do. Guide text can link, and the Claude, Playwright and 2FA-for-agents pages point to it.
- **Claude Code and 2FA guide** (`/guides/claude-sign-in-2fa`, also at `/claude-code-2fa`): rewritten as a step-by-step setup with copyable commands and a 39 s video (played from YouTube, loaded only on play; the privacy policy says so).
- **Getting started on the dashboard**: until OTPilot works for your account, Overview shows "Get OTPilot working in 2 minutes": add it to Chrome (or Edge), open it and sign in with this email, save your first login (accounts created in the last 30 days, or without any device yet). The stat tiles wait until then. Steps tick themselves, also when you come back to the tab; "Hide" removes it. Firefox and Safari are told OTPilot works in Chrome and Edge, a phone to open the page on a computer. While it shows, the trial is one line with no payment button (the full card in its last 3 days).
- **Accepting a team invitation** without OTPilot signed in to that account now says what's left (install it, sign in, or sign out of the other account) instead of jumping to the team page, and notices when you come back with it done. On a phone it points to otpilot.app/dashboard.
- **Dashboard on a phone**: the menu no longer runs off the screen. The getting-started card says step 3 counts only logins synced to your account.
- **Saved items**: the Overview tile that read "Accounts" counts every item saved in the cloud (it showed 0 for logins without a 2FA code).
- Security: patched `ws` and `minimatch` in the website's build and lint dependencies (neither is in the code the browser gets).

### API

- `/recovery-copy` (migration `0039`): stores, returns and deletes the recovery copy of the vault key; downloads limited per sign-in and per account, changes and downloads emailed (the same notice close together is sent once).
- **New device email** (plans with sync) no longer says the vault was synced: it explains how to finish on the new browser with the recovery key, and that OTPilot doesn't have it and never asks for it by email.
- **Out of free agent uses**: the email now says when agents come back ("Your AI agents are paused until January 1") and, to an account that can still start the Personal trial, offers it instead of the upgrade. Still once a month.
- **Welcome email**: new subject ("Two minutes and your first login is saved"), one button first (Add OTPilot to Chrome), then the three steps, and the trial's end date last. Signing up in the extension gets only the last step; signing up from a team invitation gets no "add a team later" or "back to Free" lines.
- **Accepting an invitation twice** works: opening the link again (on your computer after your phone, or after installing) answers ok instead of "invite invalid or expired".
- **Getting-started email without the extension**: only about installing it, in the same order, without the rest of the tour.
- **Team activity**: an invitation accepted by signing up now shows there, like one accepted from its link.
- **Welcome email**: no longer lost when the connection drops while signing up.
- `POST /auth/sync-user` returns `saved_items` (items saved in the cloud, also 2.x logins without 2FA codes; `accounts_count` is unchanged). Deploy the API before or with the web.
- **Trial emails**: the "trial ends in 3 days" email said only sync stops on Free. It now says AI agents are limited too and their activity is kept for less time, and no longer mentions how many items or devices the account has. The half-price offer and the dashboard's trial card say it as well.

### MCP (`@otpilot/mcp` 0.3.24)

- **A sign-in isn't lost when saving its session fails once** (seen on Windows): the save alone is tried again, up to 3 times, without signing in again or counting another use. When it can't be saved, the agent is told why (it took too long, the file was in use, the disk is full, access refused…) instead of always being told to check the folder's permissions, also when the folder can't be prepared before signing in. A failed attempt leaves no session file behind, and support gets the failure as a fixed code, never a path or a system message.
- Fixed: **sessions from an earlier connection stayed on disk**. Each `connect` is a new agent, and only the current one's session folder was cleaned, so a session saved less than an hour before reconnecting was never deleted. Expired sessions are now removed from every agent's folder (never another agent's live one), and reconnecting a profile removes the replaced agent's sessions.

### MCP (`@otpilot/mcp` 0.3.23)

- Security: installs get patched dependencies. The package now ships the MCP SDK (1.32.3) and zod with everything they need, at tested versions, so an older copy already on the computer isn't used and npm can't resolve a vulnerable one (fixes the `hono`, `@hono/node-server`, `body-parser`, `fast-uri`, `cross-spawn` and `zod` advisories). No change in what the tools do.

### MCP (`@otpilot/mcp` 0.3.22) and API

- **Saved but unreadable**: with the keychain locked, or a damaged or forbidden credentials file, `serve`, `status` and `disconnect` say the agent is saved and what's wrong, instead of "No agent connected". Another agent is never used or saved over it, `connect` warns before replacing it, and `disconnect --profile <name>` forgets it. Reconnecting with the keychain locked no longer brings the old identity back once it's unlocked.
- `browser_login` records those endings as `login_attempt` with a fixed sentence (once per sign-in, and a pending approval once per request; never for an unknown or ambiguous account, invalid arguments, a Free limit, an outdated MCP or a revoked agent; a machine or network failure, a login with no usable website or nothing to sign in with, or too many requests already waiting: once per account every 10 minutes). Logging them spends no Free use. Uses still being recorded are waited for when the server stops, so a successful sign-in is no longer lost when the client leaves right after its answer. API migration 0038 adds their codes; deploy the API first.
- `browser_login` no longer sends a sign-in twice when the page is slow to take the click, nor a 2FA code the page had already sent itself. A code is no longer left unsent because of an unrelated long request or a busy element elsewhere on the page. Also better with code boxes wrapped one by one, fields the page redraws while they're typed into, and buttons in web components. A page that changes just as OTPilot reads its field no longer fails the sign-in with "The sign-in field changed".
- `browser_login` no longer ends a sign-in as still asking when you click a link in its visible window just as it checks the page: it reads the new page once it has loaded.

## v2.1.20

- **Agent sign-in redirects:** when a completed sign-in redirects to a new host, OTPilot can ask to add that host to the login. Review the starting site, destination and agent’s reason in Agents → Requests. Another service gets a warning, and so does a whole domain (it also covers every subdomain); a different tenant of the same hosting service (the Public Suffix List's private section, which the bundled list now marks) is refused. If the request ends after the login was changed, the error says the site was added. A host that would mix the login with a sign-in provider (Google, GitHub), or give it a second one, is refused: keep the provider in its own login (a login already mixed is told to be separated first). No session file exists until approval. Requires the API update, then the extension, then the MCP.

### Extension

- **AI agents on a second device**: OTPilot only encrypts to an agent whose code was checked on this device, and only what was allowed here; what the server lists is never taken as permission. An account another device allowed is now adopted here in one flow instead of being skipped in silence: the agent's page shows **Approved on another device** with its code to check, then **Allow here** for each account, its scope shown (exactly that scope is recorded, never wider, and its copy published from this device). An account's row says **Not allowed here**, or **Copy out of date** when the login changed after the agent's copy was written. Each **Allow here** adopts the grant its row shows (a copy taken when it's drawn), and each account row opens the grant it shows. Access whose permissions this version doesn't recognize shows "Unknown permissions" and is never allowed, adopted or encrypted to. An account the server lists twice for one agent is never offered, adopted, rewritten, changed or given a site: its sheet offers only Remove access.
- **Adding a site from a new device**: an agent's request to add a site to a login goes through the same steps in the request itself (check the code, allow the login here, then Add site), with the time left to answer (and, if the agent's copy was out of date, that it may have to sign in again), instead of failing with "Check this agent's code on this device first" and "allowed on another device". While it waits, copies are never rewritten underneath it.
- **Older copies after an edit**: saving a login that an agent holds through another device's approval says "<Agent> uses an older copy of <login>: allow it on this device to update it", with a way to do it; the login editor's AI agents section says it too. The same goes for a shared login saved to its collection or share. Logins allowed on this device are updated as before.
- **Agent requests**: always listed, whether or not the agent was checked on this device; a new request is counted on the Requests tab and the rail even while a sheet is open, a popup brought back refreshes at once, and a list asked for before another one (a refresh or the Agents window's update answered late) never replaces it, nor closes the window. A request to use an account ("<Agent> asks to use <account>", a key) and one to add a site ("<Agent> asks to add <host> to <login>", a globe) no longer look alike.
- **Sign in with a provider**: "Sign in with Google / GitHub" is no longer offered on that provider's own login (its websites are the provider's sign-in), in the account sheet or a request; one already saved there is dropped the next time the copy is published.
- **Grant labels**: the label an agent reads before opening a login now says whether it has a password (`hasPassword`), kept current when the login changes; older MCPs ignore it.
- **Extra sign-in fields (BBVA)**: the save offer names the username ("Username: …") and, on its own line, what else it will remember ("Also remembers for next time: Número de documento"). A list left on its default (document type DNI) is now saved along with another new field (never a language or a country, unless it's the document's). An empty extra field that a saved login fills gets the OTPilot badge too. Showing the password with the page's eye no longer saves it as an extra field or loses the save offer.

- **Separate a sign-in provider from a login**: a login whose websites hold a sign-in provider beside another site (for example `app.example.com` and `accounts.google.com`) says so in the editor and in an agent's access sheet, and offers **Separate…**. Nothing changes until you confirm. The provider's credentials go to a login of their own: a new "Google" login, or the vault's Google login with the same username (linked, never duplicated; when its password or 2FA code differs you choose which it keeps, and the other is kept — in the site's login, the password history, or a hidden field). By default the password and 2FA code move to the provider's login; a box keeps either in the site's login too. The site keeps its other websites, links to the provider's login and signs in with it: AI agents whose sign-in grant was approved on this device get "Sign in with Google" and the Google login (others are shown, unchanged: review them in Agents). Until a login is separated, AI agents can't sign in with it on the provider: the MCP answers that the user should open it and choose Separate…. Google's own domains include `google.<country>` (google.co.uk, google.de). The provider list (Google, GitHub) is shared with the MCP (`Vault.SIGN_IN_PROVIDERS`).

- **Agent sign-in help in Activity**: when an agent can't finish a sign-in, Agents → Activity says what to do for that reason, and the page shows a generic reminder to open OTPilot (it names no site, agent or account).
- **More sign-in reasons in Activity**: Agents → Activity explains a sign-in that ended on a site the login doesn't cover (add it to the login's websites), a recovery code the site asks for (where to save one), and a sign-in the agent cancelled, stopped waiting for, or whose access changed meanwhile (try again). Only a step the person must take on the site raises the page reminder.
- **Agent account requests**: suggestions recognize domains inside free-text requests and match the start of meaningful words instead of arbitrary substrings. Search the vault from the request to choose another account, even when there are no suggestions.

- **Recovery code button**: the login editor’s `+ Recovery code` button now matches the neighboring custom-field controls, including theme colors, hover, and keyboard focus.

- **Login name from page title**: when saving a new login, OTPilot suggests the site's brand name from the page's `og:site_name`, `application-name` or `document.title` (top frame only; frames are skipped because same-site ≠ same-origin). The extractor splits on separators with or without spaces, strips generic auth/password-reset/step phrases, picks the best non-generic part (≤ 40 chars), preferring the one that matches the registrable domain’s brand label (not the public suffix), then falls back to the host. The title must stay on the exact origin across capture, offer and save; this also applies to the title from step 1 of a two-step sign-in. Frame captures use the top host. The save overlay shows the suggested name in an editable `.otpilot-save-name` input — Enter and Escape require `isTrusted` (synthetic page events are ignored), IME composition is guarded, a `_saving` flag prevents double-fire, and focus-trap handlers are blocked at window-capture and retired when the overlay closes. A CSS focus ring marks the input during keyboard navigation. "Save as new" (from an update offer) reveals the name input on the first click (hides the picker and Update button) and saves on the second. Names are `sanitizeTitle`-cleaned (C0/C1 controls, bidi marks stripped) throughout.

- **Signed-out messaging**: when the user is signed out and has items saved on the browser (or was previously signed in), the Sync tab shows a contextual message instead of the generic "Cloud Sync" prompt. The heading reflects the reason: "Your session expired", "You signed out", or "You're signed out". The message names the item count and last email, and pre-fills the email field. The trial hint is hidden for accounts that already used a trial.

- **Refresh-token race fix**: concurrent background callers (alarm handlers, `refreshNotices`, `resolveIconUrls`…) that all see an expired token now share a single in-flight promise, preventing the double-refresh that triggers Supabase's token-reuse revocation and causes unexpected sign-outs.

- **Offline auth**: a failed network request during token refresh keeps the session and lets sync be retried. Signing out or stopping sync still clears the local session and shared access when auth is offline. Home no longer offers a new trial on older signed-out installs with trial history but no remembered email.

- **Sign-out reason**: `supabase.js` writes `signOutReason` (`'expired'` or `'signed-out'`) to `chrome.storage.local` so the popup can tell the user why they were signed out. Cleared on the next successful sign-in.

- **Item limit copy removed**: stale mentions of a "Free limit" on items have been removed from `SecuritySection.tsx`, `Privacy.tsx`, and a comment in `teamVault.ts`. The Free plan has had no item limit since extension 2.1.11.

- **Social preview**: new OG images (`og-2025.png`, `og-agents-2025.png`) with updated copy and UI reflecting the 2.x product (passwords + 2FA + AI agents); generated from HTML templates via `web/scripts/gen-og.mjs`. Pages using them updated in `seo.tsx`; old `og.png` / `og-agents.png` kept for cache-buster safety.

- **Recovery codes in agent grants**: recovery codes (`format: 'recovery-code'`) are now included in agent copies. The "Everything to sign in" scope (scope `login`) includes them alongside username, password and 2FA; `scopeSummary` names them when the account has any (e.g. "Username, password, 2FA & recovery codes"). In "Choose fields", all of an account's recovery codes appear as a single "Recovery codes" checkbox. Agents with an existing `login` grant will receive the codes on the next `syncCopies` run. Wallet secrets and security question answers remain excluded. The npm `request_npm_recovery` flow is unaffected.

- **Agent permissions**: add multiple accounts at once, review permissions per account, and see the Google and GitHub sign-in toggles without expanding advanced settings. `browser_login` tells you where to save an npm recovery code or authenticator secret, and distinguishes those from a code sent by email or SMS.

- **2FA setup**: detect Supabase's authenticator QR and offer to save it even when the issuer appears before the secret in the setup link.

- **Recovery codes**: save individual codes as hidden fields on a login. They're excluded from standard agent grants and `run`. On `www.npmjs.com`, `browser_login` can request one code with `request_npm_recovery: true` and a separate **Allow once** approval in the extension. The code is reserved at approval and never retried automatically, even if npm does not confirm the sign-in. On other sites, recovery remains manual.

### API

- **Agent sign-in reasons**: daily agent usage counts (`agent_usage_daily`) get fixed codes for five more reasons a sign-in didn't finish: `recovery_code_required` (until now counted as `other`), `export_refused`, `cancelled`, `expired` and `grant_changed` (migration `0036_agent_use_reasons.sql`; uses still in the activity log that were counted as `other` move to their code). The MCP's matching sentences (`LOGIN_WHY`) ship in a later `@otpilot/mcp` release, after this API is deployed.
- **Agent uses ran out**: a Free account that reaches its 10 agent uses in a month gets one email saying so, when they come back (the 1st, UTC) and where to upgrade (queued after the 10th use commits, at most once per UTC month).

- **Welcome email**: its button is now "Add OTPilot to Chrome" (the Chrome Web Store), with a line on installing the extension and signing in with the same email; the dashboard moves to the small link below. The trial variant keeps it too.
- **Getting-started email**: once, 3 days after signing up, to an account with at most one vault item (migration `0034_activation_email.sql`, claimed by `activation_sent_at` so it never goes twice). It shows how to add a login, a 2FA code, import and connect an AI agent, with pictures; it never says what the vault holds. No extension installed yet: the button is the Chrome Web Store. In a trial: its end date.

- **Audit log retention**: a daily job (`retention.rs`) keeps agent activity 7 days on Free, 30 on Personal (and the trial) and 90 on Team, by the user's current plan; team activity 90 days; daily agent usage counts (no sites or commands) 12 months; agent error reports for support 30 days. `GET /agents` returns `activity_days`.

### Extension

- **Auto-fill and sign-in**: opt-in sign-in on load handles a sign-in button that appears or becomes usable after the fields, including on the password step. It stops if you take over the form and does not retry a rejected username. In a saved login, **Auto-fill** and **Submit after filling** are separate controls. The editor names any disabled global setting needed and links directly to **Auto-fill & sign-in** without losing unsaved edits when you return.

- **Save offer after Chrome autofill + Enter**: pressing Enter from the username field now captures the login even on pages that don't fire a native form submit (a `type="button"` sign-in, or no `<form>`). Only that path is new: in a form OTPilot reads the controls the form owns (`form.elements`); without a form it walks up from the field to the nearest container holding exactly one password, sharing a submit control, and treats anything ambiguous (another form, a sibling panel) as a username step. Clicks, submits and Enter in a password field capture as before. A rejected password still isn't offered for saving while its form remains visible, even off-screen.

- The Activity tab of the Agents view says how long activity is kept on the user's plan.

- **AI agents in the login editor**: a login with no agent access shows “No agents” and a plus button. Choose an agent and confirm its permissions to grant access, or follow the setup instructions if none is connected. The picker and access rows show the agent's machine, plus its ID when name and machine match another agent. Removing the last grant restores the empty state.

### Web

- Pricing, the AI agents page, the privacy policy and `llms.txt` state the audit log retention (Free 7 days, Personal 30, Team 90).

### MCP (`@otpilot/mcp` 0.3.20)

- **"Signed in" only with a sign of it.** A form that stays on screen disabled, or goes away, while the site never answers was taken for a sign-in, and the agent got a session that wasn't signed in. When the page is still the one the password or code was sent from, OTPilot now needs a new session, an answer accepting it or a sign-out control; otherwise it answers `no_answer` (or `bot_check` when a captcha is waiting) and saves nothing.
- **Captchas shown by an "invisible" check** (Stripe) are seen as soon as they appear: the agent is told to ask the user at once. A visible window waits up to 3 minutes for the person (it was 35 seconds), then OTPilot goes on with the 2FA code by itself.
- **Usernames and passwords are typed key by key**, like 2FA codes: some sites ignore a value that lands at once. The page is checked again before every key.

### MCP (`@otpilot/mcp` 0.3.19)

- **Clearer next steps.** A sign-in that stops at a provider points to the change to make in OTPilot, instead of telling the user to open the provider. A login with no password saved also suggests allowing "Sign in with Google / GitHub", for sites the user signs in to that way.

- **Sign-in providers by origin.** Each page's role (the site, or the provider it signs in with) is decided by its origin and checked again right before every fill or submit; the fill is bound to the page that was checked, so another site in between gets nothing (the same page drawing the field again has it found again, a few times at most). A provider's sign-in page matches only its exact host (`accounts.google.com`, `github.com`), never a look-alike.
- **Redirects to the provider.** A site (or a gateway in front of it) that sends the browser to the provider by itself, without a "Sign in with" button, is followed like the button: the provider's account fills there when the user allowed it, and the session is saved only once the sign-in is back on one of the login's sites.
- **A login that signs in with a provider** (its access allows "Sign in with Google") never fills its own credentials on the provider's page, even while its websites still list it. Reaching a provider's sign-in without a provider login to use answers what to change in OTPilot (allow "Sign in with …" and give the agent that provider's login) instead of "redirected outside the saved sites".
- **A login holding both a site and a provider** (`app.example.com` and `accounts.google.com`) that doesn't sign in with that provider: its username, password and 2FA code are no longer filled anywhere on the provider's domains. The sign-in stops (`sso_step`) with `"<login>" mixes <site> with Google. Ask the user to open it in OTPilot and choose Separate…, then try again.` A login that is only the provider's (signing in on Google directly) is unchanged.
- **Redirect loops** end the sign-in with a reason (`site_error`, "a redirect loop") instead of a timeout. Nothing is filled. Only pages that go by with nothing done count: a fill, a click or the wait for the person starts the count again.
- **Choosing the authenticator.** After "Try another way", OTPilot waits for the list of methods to appear (up to 5 s) instead of a fixed delay, so a list drawn late (Google, after a phone prompt or a passkey) still leads to the authenticator app. SMS, email, recovery codes, prompts and passkeys are never chosen.

- **Sign-in diagnostics in the text.** Clients that show an agent only the text of a failed tool call (Claude Code) now see the diagnostic too: every `browser_login` / `check_browser_login` that doesn't sign in ends its text with `[stage=… reason=… visible_state=…] Next: …`, in fixed words (nothing from the page). `structuredContent` is unchanged.
- **Says which step needs the person.** After a step only the user can do, the answer names it (a bot check, a device verification by email or text message, a passkey, a provider's consent screen) instead of "still asking". A form that is still showing after the window waited says what it shows: the password form again (the password was probably rejected), the username step, the 2FA code field, a bot check, or a 2FA step OTPilot can't complete. A `pending` answer while a visible window waits on the user says "The user must act in the open browser window now: <step>" (and `user_action_needed`, `intervention` in `structuredContent`), so the agent can tell them in time.
- **Unreachable sites.** A site the browser can't open says which address it tried (origin and path, never the query) and why: connection refused, unknown name, timed out, connection closed, unreachable, TLS / certificate error. For example: "Could not open http://localhost:8000/ (connection refused). Start the site, or check the saved address in OTPilot. OTPilot did not fill in credentials." Reported in Activity as "the site didn't answer in time".
- **Adding a redirect destination to a login.** A sign-in that finishes on a new host, reached by a page redirect (HTTP) from one of the login's sites, keeps the filtered session in memory and answers `pending`. `check_browser_login` then asks why the agent needs that host (`reason` argument) before any request reaches the user, unless `browser_login` was given a `reason`: that one goes with the request, marked "Given when starting: …" (it was written before the destination was known), and the check doesn't ask again. An agent that doesn't answer within 90 s between checks frees the slot. The session is saved only by a check after the user adds that host in OTPilot, and only if the agent's access differs from the one used by that host alone (otherwise `grant_changed`). A denial, a read-only shared login, an older API or the sign-in's original 10-minute limit end it with `export_refused` and nothing saved; the access changed meanwhile (the API's 404) with `grant_changed`. Another tenant of a shared host (`a.github.io` → `b.github.io`) is never offered, nor a sign-in provider's domain (google.<suffix>, gmail.com, youtube.com, github.com) unless the sign-in started on the provider itself, nor a destination redirected from a page outside the login's own role (a provider's domain listed in a mixed login), nor a destination reached from a start address the agent chose (`url` other than a saved one, which could name it: `?next=…`). A request nobody waits for any more (cancelled, expired) is withdrawn, and a failed poll of the answer is retried.
- **Diagnostics.** The `[stage=… reason=… visible_state=…] Next: …` line only carries OTPilot's own words (anything else becomes `unknown` / the default advice), and once the browser has closed a pending answer no longer asks the user to act in it (stage `finishing`).
- **A login with no password saved.** When the site asks for a password and the agent's copy of a sign-in grant holds none (the login was saved with only its username and 2FA code), the answer says so and asks the user to add the password, instead of "This agent may only use the 2FA code". `list_accounts` describes a sign-in grant as "the username, password and 2FA code this login has saved". `OTPILOT_DEBUG=1` logs which parts the copy holds (yes / no, never a value).
- **A direct sign-in on the provider.** Google's own login (its websites are only Google's: `accounts.google.com`), started on Google's sign-in and ending on another Google domain (`myaccount.google.com`, by a redirect or by script, or after a verification the person completed in the visible window), gives the session without asking to add that host. Only an explicit list of the provider's own domains counts (`google.com` and its subdomains, `github.com` and its subdomains; never `google.com.zz` or another look-alike ending), and the session carries only cookies and storage on that list (never a third party's or another provider's). Not for an app's login (mixed, or one that signs in with a provider), not when it ends on another provider's domain, and not when the agent's own start address (`url`) names where to end. The same for GitHub.
- **A provider's own login ignores "Sign in with" that provider.** A Google login whose agent access has "Sign in with Google" checked signs in on Google itself instead of stopping with "this agent has no Google login".
- **Sign-up and newsletter forms are never filled: OTPilot fills a field only with evidence that it signs in.** Explicit sign-up signals refuse it whatever a button says: a new-password field, the form's own `action` (only one it has), id or name naming signing up, registering, joining, a newsletter or subscribing, a new-password field beside it, a sign-up page; a field named like a code (`pin`) gets nothing there either. Then the control that will send it decides, leaving out a provider's button ("Continue with Google"), a mode switch ("Already have an account? Sign in") and helpers (Show password, Clear): in a form, its submit buttons (one that signs up, by its label or its `formaction`, refuses it, alone or beside one that signs in); otherwise the controls around it (without a form, the nearest block holding one that counts), where "Sign in" or "Next" is the action and a "Create account" beside it the switch to signing up (Google). The field also needs evidence: that control signs in (English, Spanish, Dutch, Swedish, German, French and more) or moves on ("Next", "Continue"), or it is a password, or it is marked username / current-password; a lone email box sent by "Submit" gets nothing. OTPilot clicks the control it chose (for the 2FA code too) instead of pressing Enter, which can send another one (a provider's first submit), without waiting for the page: a cookie banner over it doesn't stop it, a slow answer isn't an error, a control disabled until a check passes isn't pressed (the page's bot check is reported), and a code the page already sent itself is never sent twice. Enter only when no control is identified. A code in one box per digit is decided by its first box (one-time-code there only is enough). Every submit of the form counts (an image button, one outside it with `form=`), by where it sends (`formaction`) even without text, and web components' open shadow roots are searched. A password field alone is evidence only once the form's action is known. The same decision runs again right before every value goes in and before sending: a form that turns into a sign-up meanwhile gets nothing more. A provider's own login needs every saved site on the provider's explicit domains (`accounts.google.com` beside `google.com.zz` isn't one). On a home page like GitHub's, OTPilot follows the page's "Sign in" link only when its address is one the login covers (checked before the click, and never a form's submit button); with no sign-in on the page it answers `no_form`.
- **A person's click in the visible window** while a sign-in is pending: the sign-in goes on from the page the person reached (read once it has loaded: a page still drawing no longer looks like nothing is asked, which ended the wait with "still asking"). A `login_id` this MCP process doesn't know says whether another OTPilot server process started it (a restart, or more than one OTPilot server set up for the agent) and never says "may have restarted" otherwise: every `login_id` carries a mark of the process that gave it.
- **The step the person must do.** A `pending` answer while a visible window waits on the user always says what to do: the step's name, or "complete the step the browser window shows (for example a CAPTCHA, a device check or a code)" (`user_action` in `structuredContent`).
- **Adding a site keeps the access when only `hasPassword` appears.** An older grant label republished with `hasPassword` (by an extension that writes it) when the site is added is the same access; its revision, scope, identity and sites are still compared.
- **`list_accounts`** says "no password saved: browser_login can fill the username and 2FA only" for a login whose label says it has no password (an extension that writes `hasPassword`; nothing is said without it).
- **`otpilot-mcp status`** prints the MCP's version first.
- **Pending approvals.** "Waiting for approval" tells the agent to call `check_request` with the request id, and not to call the tool again until it says allowed.

### MCP (`@otpilot/mcp` 0.3.18)

- **More sign-in reasons.** An unfinished sign-in reports a fixed reason for a recovery code the site asks for, a sign-in that ended on a site the login doesn't cover, a cancelled or expired sign-in, and access that changed while signing in, so Agents → Activity can say what to do.
- **Long sign-ins reach the agent.** A `browser_login` that takes longer than 45 s (a phone approval, a visible window waiting for the user) answers `pending` with a `login_id` instead of timing out. The agent calls the new `check_browser_login` (each call waits at most 45 s, saving included) to get the session, or `cancel_browser_login` to stop it. The session is saved only when a check collects it, and only if the login's access is unchanged since the sign-in started; checking again returns the same file. A sign-in nobody checks for 90 s, or a finished one nobody collects within 2 minutes, ends without saving anything; a sign-in runs at most 10 minutes. One sign-in runs at a time per MCP process (a call for another account is told to wait), and nothing is kept across restarts. Checking and cancelling are free; the sign-in is still one use. Activity records a sign-in the agent cancelled, stopped checking or whose access changed meanwhile.

### MCP (`@otpilot/mcp` 0.3.17)

- **Clearer sign-in results.** When `browser_login` can't finish, it returns structured details next to its text (`stage`, `reason`, `duration_ms`, `visible_state`, `suggestion`) and sends MCP progress notifications during long waits. Steps that need a person (a code sent by email or SMS, a passkey, a captcha, a provider consent screen) are reported right away instead of after a long wait.
- **Authenticator app.** When the account allows its 2FA code, OTPilot may open the site's verification options and pick the authenticator app, also on a sign-in provider's pages and again on the site's own 2FA step after it. It never picks SMS, email, push, recovery codes or passkeys, and never types the 2FA code into a field meant for a code sent elsewhere or for a recovery code. A link such as "Use a recovery code instead" next to the code field doesn't stop it.
- **Local sites and username fields.** A saved `localhost:<port>` address without a scheme opens over http (other hosts stay https). The username is never typed into a button or a hidden field.
- **Sessions stay contained.** Sessions are saved only in a private per-agent folder under `~/.otpilot/sessions` (with a `.gitignore`), never in the working folder, and expire after 1 hour. A call that is cancelled, or whose client goes away, saves nothing. The saved session holds only the cookies and storage of the sites the login covers; a sign-in that ends on a site the login doesn't cover saves nothing and says which site to add. `disconnect` removes that agent's sessions. Deleting a session file doesn't sign out of the site.

### MCP (`@otpilot/mcp` 0.3.16)

- **Recovery codes.** `browser_login` tells a recovery-code prompt from an authenticator-code prompt and never types the TOTP into it. On npm, with `request_npm_recovery: true`, it asks the user to approve one saved recovery code (**Allow once**), submits it once and never retries automatically; elsewhere the user enters it in a visible browser.
- **Says what to set up.** A missing authenticator secret, an npm recovery code or an emailed / texted code each get a note saying what the user should do (and where in OTPilot), never asking for a code in chat. After the user enters an emailed code in a visible window, the sign-in continues with the password and 2FA.
- **Browser start failures are reported.** Only a machine with no browser at all is treated as an answer; an installed Chrome or Edge that fails to start (missing libraries, sandbox) is reported with a fixed category and no paths.

### MCP (`@otpilot/mcp` 0.3.15)

- **Sign in with Google through Cloudflare Access.** `browser_login` now recognises the labels SSO gateways give a workspace login (Cloudflare Access: "Google Workspace ・ GSuite"; also "Google Workspace", "G Suite" and "GitHub Enterprise"), so an account that allows Google sign-in gets past a Cloudflare Access page to the site's own sign-in. Links that only mention the provider ("Google Play", "Privacy (Google)", "GitHub Pages") are still not clicked, and nothing is typed outside the account's sites and Google's sign-in host, as before.

### MCP (`@otpilot/mcp` 0.3.14)

- **A site that blocks automated sign-in points the agent to its API.** When `browser_login` stops at a bot check, the note suggests asking the user to save an API token in OTPilot and using `run` with it (Cloudflare: `cf` / `wrangler` with `CLOUDFLARE_API_TOKEN`; GitHub: `gh`), and the server instructions and the skill say to prefer a service's API or CLI over its dashboard (Cloudflare's dashboard runs Turnstile, which never lets an automated browser through).

### Web

- **[otpilot.app/agent-setup/prompt.md](https://otpilot.app/agent-setup/prompt.md)**: official instructions an AI agent follows to connect itself to OTPilot (add the MCP server for Claude Code, Claude Desktop, Codex, Cursor, Pi or any MCP client; run `connect`; tell the user when to check the code and approve it). The setup box on the AI agents pages offers it ("Set up OTPilot by following …"); in `llms.txt`.

### Claude plugin

- **Ready for Anthropic's plugin directory** (local MCP servers are listed as plugins now; `.mcpb` listings are gone): the plugin runs an exact `@otpilot/mcp` version (the directory refuses `@latest`; a test keeps it equal to the package's), has a README saying what it runs, stores and sends, and a LICENSE; descriptions say the agent isn't handed the password or code (not that it never sees them). `claude plugin validate` passes for the plugin and the marketplace.
- MCP tools carry annotations (`readOnlyHint`, `destructiveHint`, `openWorldHint`): `run` is the destructive one.

### Web

- Two guides for agent sign-in: [Playwright login with 2FA, without a TOTP secret in your tests](https://otpilot.app/guides/playwright-2fa-login) (start from a signed-in session, or a fresh code at run time) and [Let Claude sign in to websites with 2FA](https://otpilot.app/guides/claude-sign-in-2fa) (Claude Code and Claude Desktop). Linked from the automation page, the footer's Guides and `llms.txt`.

### MCP (`@otpilot/mcp` 0.3.13)

- **A bot check inside the sign-in form is reported as one** (Cloudflare's Turnstile: its response field `cf_challenge_response` / `cf-turnstile-response`, or a reCAPTCHA / hCaptcha response, still empty): `bot_check`, with what to do (a window with `show_browser: true`, or the user signs in), instead of "the site didn't answer in 60 s (it may be waking up)" (seen on dash.cloudflare.com). The skill tells the agent to relay the note's reason to the user. `OTPILOT_DEBUG` lists a stuck page's fields (kinds, names, filled or empty; never a value).

## v2.1.17

### Web

- **New page: [2FA for AI agents and automation](https://otpilot.app/2fa-for-ai-agents)** (`/2fa-for-ai-agents`): for jobs that sign in to many accounts with 2FA (QA on staging, back-office and finance portals, daily checks, end-to-end tests, scripts with secrets), compared with a TOTP secret in a .env file, and what OTPilot handles on real sign-in pages. In the sitemap, the Solutions menu ("For agents & automation"), the footer and `llms.txt`.
- **The home page leads with agents**: the hero links to the new page ("New · 2FA for AI agents and automation", and a second button "For AI agents and automation"), its subtitle says "…and the authenticator your AI agents can use", and the AI agents section comes right after the hero, with a link to the use cases.

### API

- **Agent uses are kept by day** (`agent_usage_daily`, migration `0033`: agent, day, action, and for an unfinished sign-in a fixed reason code mapped from the MCP's sentences, `other` for anything else; never a site, command or client text), so a busy agent's history outlives `agent_uses`' last 200. Counted by a trigger on `agent_uses` (once, whichever instance wrote the use) and filled from what `agent_uses` still holds.
- **The newest `@otpilot/mcp` on npm** is read every 6 hours (`mcp_latest.rs`) and returned by `GET /agents` (`mcp_latest`, and `mcp_outdated` per agent) and `GET /agent/grants`.
- **Sentry gets the errors**: `tracing::error!` (database and internal errors behind every 5xx) and an agent's tool error (`POST /agent/events`, at most 5 an hour per agent) become Sentry events, nothing else: no logs, no traces, no request (paths carry invite tokens); every event goes through an allowlist (`report.rs`: message and exception text scrubbed of quoted text, URLs, emails, ids, tokens, paths, hosts and long numbers; only the server's contexts kept). An agent's error reaches Sentry as its tool and kind only (`TimeoutError`, `browserType.launch`, `ENOENT`), and `POST /agent/events` takes 30 an hour per agent (the text it keeps is scrubbed by the API too).

### MCP (`@otpilot/mcp` 0.3.12)

- `list_accounts` tells the agent, once per session, when a newer MCP is out: restarting their app loads it when it runs `@otpilot/mcp@latest`, otherwise update it.

### Extension

- An agent's page says when its MCP is out of date ("0.3.12 available: restart Claude Desktop to load it, or update it if its version is pinned"), its row an "Update" pill.
- **An agent unused for 30 days** (or never used a month after connecting) shows "Unused" in the list, and its page says since when, that it still holds its accounts, and offers to revoke it.

### Extension

- **Sync no longer retries the same rejected edit forever.** An edit the server answered with 409 (it moved on) waits for the next pull to settle it, but a pull only brings revisions after the cursor: with the cursor already past that item (sync state from another server, as when a development build switches API), it never came, and the same 409 repeated on every sync (12 items, every 5 minutes, seen in production). The cursor now goes back to before the server's revision (`pullFromBefore`), for deletions too.

### MCP (`@otpilot/mcp` 0.3.11)

- **`browser_login` says what the site said** instead of "still asking": sign-ins temporarily limited (too many attempts, unusual activity: `limited`, and the agent is told not to retry, which makes it last longer) or a wrong username / password (`wrong_password`). A site answering the browser with an error status before its sign-in (x.com with a headless browser) is retried in a visible window, like a bot check (`site_error`), instead of failing with Playwright's error.

## v2.1.16

### MCP (`@otpilot/mcp` 0.3.10)

- `browser_login` started on a home page follows its "Log in" / "Sign in" link (once, never "Sign up"): Vercel signs in from `vercel.com` without a `url`.

### MCP (`@otpilot/mcp` 0.3.9)

- **Sign in with Google, headless, with Google's own 2FA** (checked on Vercel, twice in a row: Google's password, its "approve on your phone" switched to the authenticator app, Google's code, Vercel's code, the dashboard). A field a page draws a moment after loading is waited for (once per page, only while a step is still expected); the code field of a 2FA step can be its only number field (Google's `type=tel name=Pin`), never a lone number field elsewhere (a bank's PIN); and the step after a provider sign-in (the site's 2FA) is filled whether or not a window is shown.

### MCP (`@otpilot/mcp` 0.3.8)

- **"Sign in with Google" works end to end** (checked on Vercel: Google's email, password and 2FA, then Vercel's own 2FA; the session handed over holds no Google cookie). Fields whose `autocomplete` lists several tokens (Google's `username webauthn`) are found, and after clicking a provider OTPilot waits for its form to show before reading it.

### MCP (`@otpilot/mcp` 0.3.7)

- **`browser_login` reads the page before typing a code.** A code field whose page says the code was sent by email or text message ("Check your email", "We sent a code to…") never gets the 2FA code (it used to, on Vercel's email sign-in): it stops with `code_sent`, and in a visible window the person can type the emailed code and the sign-in counts. A login allowed to "Sign in with Google / GitHub" uses the provider before filling a username-first form.

### MCP (`@otpilot/mcp` 0.3.6) and extension

- **`browser_login` tries harder before giving up.** A sign-in page that hides its password form behind a choice ("Continue with email", "Use password") gets it opened; never a code or link sent by email, a passkey, another provider or a sign-up. The authenticator app is picked on any 2FA step that shows another method first, not only right after the password.
- **"Sign in with Google / GitHub"** (Vercel and other sites without a password): an account's permissions in the extension (More options) can let the agent use it. It works only with that provider's account also allowed to the agent (exactly one; OTPilot never guesses), the provider's credentials are only filled on its own sign-in host (`accounts.google.com`, `github.com`) and only if that account covers it, both accounts count as one use, and the session handed to the agent drops the provider's cookies (Vercel's session, not your Google one). A provider page OTPilot can't get past (a permission to give) is `sso_step`, the user's to finish.

### MCP (`@otpilot/mcp` 0.3.5)

- **Security: an error never shows a password to the agent.** When the browser couldn't type into a field, `browser_login` returned Playwright's whole error, whose call log spells out what it typed (`fill("<password>")`). Errors now drop the call log, and every value the tool call opened (passwords, 2FA secrets and codes, field values, notes) is replaced in any message, encoded too (`secrets.ts`). The support report was already scrubbed.
- `browser_login` skips a password field it can't type into (inside an `inert` part of the page, as on x.com) for the real one.

### API

- **What an AI agent's MCP server runs on is kept, for support and debugging:** its version (the `x-otpilot-mcp` header), its platform (`win32 x64 · Node 22.12.0`) and when its last session started (`agents.mcp_version` / `platform` / `session_at`, in `GET /agents`). `agent_events` keeps each session and each error a tool hit, the last 100 per agent. `POST /agent/events` takes `{ kind: "error", tool, detail }` (agent token). Never a value. Migration `0032_agent_diagnostics.sql`.

### MCP (`@otpilot/mcp` 0.3.4)

- `browser_login` started by an app that runs the MCP in a folder it can't write (a desktop app's install folder, `C:\Windows\System32`) saves the session in `~/.otpilot/sessions` instead of failing after signing in, and says where. The folder is checked before the account is opened, so it never costs a use.
- Reports its platform with each session, and an error a tool hit that OTPilot didn't write: the browser's (Chrome that won't launch, a timeout), the system's (`ENOENT`) or an exception. Names, sites, URLs, emails and file paths are removed first. OTPilot's own answers (no such account, denied…) are never reported: the agent already gets them, and they name accounts.

### Extension

- An agent's page says which OTPilot MCP version it runs and on what (`MCP 0.3.4 · Windows`), once it's on 0.3.4.

### Web

- **Search engines can index `/authy-alternative` and `/authenticator-extension-chrome` again.** `robots.txt`'s `Disallow: /auth` (meant for the sign-in pages) blocked every path starting with `/auth`; it's `/auth/` now, and a test checks every public page against it.
- The sitemap's `lastmod` is the day a page's text last changed (`web/sitemap-dates.json`), not every page on every deploy.
- Every page describes OTPilot as an organization and a website to search engines (logo, Chrome / Edge stores, GitHub, X, YouTube), for the brand's results.
- The Stripe guide covers what people search for: which authenticator apps work with Stripe, Stripe's methods, a new device, a lost backup code.
- The privacy policy lists what's kept about the AI agents you connect (the app and OTPilot version they run, the operating system, their activity and errors, never a value).
- The public pages (home, AI agents, security, guides) no longer show everything twice. Every prerendered page left its prerendered copy in place and drew a second one beside it, which showed once the two differed: signed in, the menu showed two shifted, overlapping copies ("Solutions Solutions", "Pricing Pricing"). The page now takes over the prerendered copy.

## v2.1.15

### API

- **A team member no longer sees the whole team.** `GET /teams/:id` gives a member (not the owner) only the owner, themselves and the teammates they share something with: the members of their collections, and whoever they share an item or a live 2FA code with, or get one from. Seats, the subscription and invitations are the owner's only (`GET /teams` too).

### Extension

- A member's Team tab lists the owner and the teammates they share something with, says so, and no longer shows the team's seats. Sharing offers those teammates and the member's collections.
- **Deleting an item deletes it right away**: confirming in the vault no longer waits for Save (which was easy to miss). Other unsaved edits in the editor stay as they were. The question is a dialog in the popup instead of the browser's prompt, and so are the other questions of the vault (remove a file or a section, leave a shared item, delete from a collection, share a wallet's secrets or security answers, leave unsaved edits).
- **Who can't be shared with yet, and why.** When sharing an item or adding people to a collection, a teammate who hasn't signed in to OTPilot 2.0 says "Can't add yet: hasn't signed in to OTPilot 2.0", and the team owner also sees the people invited who haven't accepted ("Invited · can't add until they accept and sign in to OTPilot 2.0"), greyed out, with a note: sharing is end-to-end encrypted with a key they get when they sign in, so they can be added once they do. Inviting someone says so too.
- **Sign in when a sign-in page loads** (Settings → Auto-fill & sign-in, off by default): a page showing a sign-in form for a site with exactly one saved login (Auto-fill on) is filled and signed in on its own, two-step sign-ins too, and then the 2FA code as usual. Once per tab and site every 10 minutes, so a rejected password or the form shown again after signing out waits for you; HTTPS only, and only while OTPilot is unlocked.
- **Auto-fill & sign-in, in one place**: the settings row that only held email codes now has four switches — sign in on page load, fill 2FA codes, fill codes sent by email, and submit after filling (off: OTPilot fills, you press Sign in; this also covers a login you pick and Open & sign in). Each login still opts out in its Advanced settings.

### Web

- The Team page shows a member only the teammates they share something with, without the seats.
- The Team page's sharing and collection pickers list invitations still waiting and teammates not signed in yet, disabled, saying why.

### Repo

- Agent guidance lives in `AGENTS.md` (read by pi, Codex, Cursor…); `CLAUDE.md` only imports it (`@AGENTS.md`), so Claude Code reads the same file.

## v2.1.14

### Extension

- **The Team tab is always there.** Without a team it says what Team does (share logins, notes and keys; live 2FA codes without the secret; collections; removing someone in one tap), its price ($8/month or $80/year, 5 people, +$2 per extra person) and **Start a team** (Billing on the website); signed out, it asks to sign in. An invitation waiting shows on top with Accept / Decline; with a Team plan but no team yet, it asks for the team's name and creates it. Without a Team plan, a saved login's **Sharing** section points to it.
- **Live 2FA codes for a collection**: pick a collection with *Live 2FA codes* and everyone in it gets the codes, never the secret — including whoever joins it later, with nothing to share again; whoever leaves or is removed stops getting them. It shows in the item's Sharing list and on the collection's page (Remove from collection). A collection's **+ Add an item** now asks what its members get (everything, the sign-in, live 2FA codes or chosen fields) instead of always sharing everything.
- **Sharing, redone like the Agents view.** One place to share an item: its editor's **Sharing** section (at the end, the same card as AI agents) lists who has it — a person (round avatar with initials) or a collection (square folder) — with **Edit** and **✕**, and one button, *Share with a teammate or collection*. Sharing with someone new is a sheet in two steps: **who** (people and collections in two groups, with a search; whoever already has it is listed below, and a teammate who hasn't set up OTPilot 2.0 yet says so) and **what they get** as cards: *Everything* (the default), *Sign-in*, *Live 2FA codes* or *Choose fields*, and whether they can view or edit (edit only for everything), with a summary ("Everything → Lucía, Billing · can view") before **Share**. **Live 2FA codes** (codes without the secret) is now one of those options — for people and collections — instead of a separate "Share 2FA code only" button, and each person getting them shows in the same list. A recipient's sheet shows what they have and changes their access; **Stop sharing** asks first, saying what they may keep and to change the password.
- A login's **Advanced settings** (auto-fill, sign in automatically) sit right under its sign-in fields (username, password, 2FA, websites), which is what they control.
- **Home** shows who an item is shared with as a card (a row per person or collection, and what they have; live 2FA codes too), or "Not shared with anyone" with **Share…**; an item shared with you says who shared it, through what, and your access.
- **Team, in two tabs** (Members | Collections), with the team on top (plan, seats used, a ⋯ menu: rename, the web dashboard, delete — saying the subscription is cancelled in Billing — or, for a member, leave). **Members**: each person with their role and collections; tap one for their collections and what you share with them directly, and (owner) **Remove from team**, which first says how many passwords and secrets they could see. Invitations still waiting are listed with when they expire, **Resend** and **Cancel**; **+ Invite a teammate** says how many seats it uses. **Collections**: each with its members, items and your role; a collection's page lists members (role and removal in a sheet — the passwords they could see are named *before* removing them now) and items (what members can do, Open in vault, Remove from collection, Convert for items stored in it), **+ Add** a teammate and **+ Add an item** from your vault. Anything taken away asks first.

### API

- `GET /teams/:id` lists the invitations still waiting (`invites`: id, email, sent, expires) to the team's owner. `DELETE /teams/:id/invites/:invite_id` withdraws one (its seat is free again); `POST /teams/:id/invites/:invite_id/resend` sends it again with the same link, valid 48 hours from then (an expired one only if a seat is free). Both owner-only and in the team's activity.
- `GET /teams/:id/codes/mine` says who has each shared 2FA code (`recipient_ids`), so the extension lists and stops them one person at a time.
- **Live 2FA codes shared with a collection** (`shared_code_collections`): `POST /teams/:id/codes` takes `collections` (a collection of the team the sharer can edit: K2 here, K1 encrypted under the collection key); `GET /teams/:id/codes` lists them to the collection's members (`collection_id` + `encrypted_collection_share`); `POST …/codes/:cid/totp` with `collection_id` checks membership at that moment; `GET …/codes/mine` adds `collection_ids`; `DELETE /teams/:id/codes/:cid/collections/:coll` stops it.

### Web

- The Team page says when a shared 2FA code reaches you through a collection.
- The Team page lists the invitations still waiting, with Resend and Cancel.

### MCP (`@otpilot/mcp` 0.3.3)

- `browser_login` on a site slow to answer the sign-in (a backend waking up, often the first sign-in after a few hours) waits while the page is still working on it (its sign-in request not answered yet, a busy or disabled submit), up to 60 s instead of giving up at 20 s. The password is still submitted once. One that never answers says so, and that calling again once is fine.
- A sign-in that doesn't finish says why in the agent's activity in the extension ("Tried to sign in to … · the site didn't answer in time", "no sign-in form", "bot check", "2FA step it can't fill", "still asking (wrong password?)", "window closed"). Never a value.

## v2.1.13

### Extension

- **Security questions**: a login keeps the security questions a site asks (the question, and its answer hidden). Add them in the editor with **+ Security question** (common questions suggested), or let OTPilot save them: a form that sets your password and picks questions ("Mother's maiden name" + its answer) offers them with the login ("Also saves: 2 security questions"); answering again with a new answer updates it. When a site asks one of them ("What is your mother's maiden name?"), the answer field gets the OTPilot badge and fills the saved answer with a click, never submitted; a question that doesn't clearly match a saved one is never guessed. They show on Home in their own section, and their answers are never given to AI agents.
- **Sign-in forms inside a frame of the same site** are filled and saved: App Store Connect's Apple ID sign-in (Apple's widget, `idmsa.apple.com`, in a frame of `appstoreconnect.apple.com`) gets the OTPilot badge and the login offer, and a sign-in typed there is offered on the page. A login fills there only when it covers both the page and the frame (one saved there does; signing in with one saved for the page offers to add the frame's site — never the page's site to one saved for the frame). Another site's frame never gets anything: "same site" is decided by the Public Suffix List, now bundled (`make psl` refreshes it), so each tenant of a shared host (x.github.io, a.uk.com) is its own site — the Gmail code check uses it too. "Open & sign in" goes over plain http only to this machine or a private network address, never a public IP.

### Web

- The dashboard's first page load no longer stays loading: opening **Billing** from the 50%-off email (or any dashboard page as you arrive) showed disabled Upgrade buttons and no offer until you clicked something. The cache is now cleared only when the signed-in account changes.

### MCP (`@otpilot/mcp` 0.3.2)

- **Connecting as the README says works with no extra flag.** `connect --name "Claude Code"` saved the agent under the profile `claude-code`, so the plain server (`claude mcp add otpilot -- npx -y @otpilot/mcp@latest`) and `status` answered "No agent connected here (profile default)". `--name` is now only the name OTPilot shows: the first agent connected on a computer is the default profile, a second one gets its own (`--name Codex` → `codex`, as before, never replacing the first) and `connect` prints its lines with `--profile codex`; connecting the same agent again replaces its own credentials.
- Already connected: nothing to do. With a single agent on the computer, the plain server, `status` and `disconnect` find it whatever its profile; a `--profile` finds the agent connected under that name (the Claude Code plugin's `--profile claude-code` finds "Claude Code"). With several agents and none fitting, they list the ones saved and say which `--profile` to add — never another agent's identity.
- `connect` says to press **Codes match · Continue** on the page it opens (until then nothing shows in the extension), reminds you after a minute if you haven't, and then says to approve it in the extension.
- The Claude Code plugin is 0.3.2 too (`/plugin update otpilot` brings the updated setup steps in the skill).

## v2.1.12

### Extension

- **Agents view, cleaner**: three tabs. *Agents* lists the connected agents (a notice says when something waits); open one to see what it can use, tap an account to change its permissions or remove it, and find rename, setup instructions and revoke (now confirmed first) in its ⋯ menu. *Requests* holds what waits for you: a new agent's code, an account request in two steps (which account, what it can use), and "ask every time" uses answered in one tap. *Activity* shows every agent's uses, or one agent's. Adding an account now gives the whole sign-in (username, password and 2FA) by default. Setup instructions include [Pi](https://pi.dev).
- An AI agent waiting for you (a new one to approve, an account request) shows a **card on the page you're on**, like "Unlock OTPilot", instead of opening a window; **Review in OTPilot** opens the extension on it. Connecting an agent from the website shows it right away.
- An agent's account can be changed from the login editor too (**Edit** beside the agent opens its permissions). An agent asking for more of an account it already has (its sign-in when only the 2FA code was allowed, its 2FA code, a field) gets a request whose form starts from what it has now, and allowing it updates that account (**Update**).
- Instagram's 2FA code is filled (its "Security Code" field, `verificationCode`, never matched).
- The OTPilot badge in sign-in fields no longer covers LastPass's icon or the site's show-password eye: it takes the free spot beside them, and its shield is bigger (28 px).
- The trial's days left never read more than 30 ("31 of 30" with a clock a few seconds behind the server's).

### API

- **Post-trial offer**: a week after a Personal trial ends without a subscription, one email offers the first year of the annual plan at $15 (50% off), open for 7 days; the discount is applied by the server at checkout. Off unless `STRIPE_TRIAL_OFFER_COUPON_ID` is set. Migration `0030_trial_offer.sql`.

### MCP (`@otpilot/mcp` 0.3.1)

- `browser_login` on a 2FA step that shows another method first (a passkey, a security key, a prompt on a phone: GitHub, Google, Microsoft) clicks the site's option to use the authenticator app ("Use your authenticator app", under "More options" / "Try another way" too; never SMS, email or recovery codes). A 2FA step it can't fill is no longer reported as signed in.
- `browser_login` and `run` ask the user by themselves (an account request in OTPilot, waited up to 90 s; calling again waits for the same one) when the account isn't allowed, or doesn't allow what they need (sign-in on a 2FA-only grant, a 2FA code, username / password / notes outside the scope). A field or 2FA code found missing only once the copy is open is reported to the user the same way.
- `connect` also prints how to add the server to Pi; the README and the skill list it too.
- **To update:** restart your agent (the setup runs `npx -y @otpilot/mcp@latest`); the connection stays. The README's new *Updating* section covers a pinned or global install and a stale npx cache. The Claude Code plugin is 0.3.1 too (`/plugin update otpilot` brings the new skill).

### Web

- Billing shows the post-trial offer ("$15 first year, then $30/year"); the email's link preselects yearly.
- The connect page tells the extension when an agent waits, so its card shows at once. The trial's days left never exceed 30.
- The agent setup guide has a Pi tab (`pi mcp add otpilot -- npx -y @otpilot/mcp@latest`).

## v2.1.11

### Extension

- **Extra sign-in fields**: a sign-in form with more than username and password (BBVA Argentina: document type and number) saves those fields on the login ("More fields") and fills them back, a bank's document type too when the page keeps its list inside its own control. Never card, CVV, IBAN, captcha or code fields; a field you added by hand is never filled on a page.
- A username field masked like a password (BBVA) is saved and filled as the username, with no password generator on it; a read-only PIN keypad field (ABANCA) is filled.
- Logins without a password (2FA only, with a username) are offered on sign-in forms as "no password saved": picking one fills the username and focuses the password field.
- The OTPilot badge sits beside another password manager's icon instead of under it.
- Toasts ("API key saved", "login saved"…) show above a site's modal dialog or side panel.
- Free keeps unlimited items: the 50-item limit is gone (a CSV import of any size works). The Agents view shows the monthly uses card for Free (N of 10, the renew date) and offers **Start free trial** / **Upgrade to Personal** when they run out.

### API

- AI agents on Free: 1 agent with any number of accounts and 10 uses a UTC month (a use = one `browser_login` or `run`; listing accounts and asking for access are free). New `POST /agent/grants/open` opens the copies for a tool call in one transaction and counts the use (retries with the same `use_id` aren't counted twice); at 10 it answers 402 `agent_uses_exhausted` with the upgrade link and whether a trial is available. `GET /agent/grants` returns labels and `usage`; `GET /agents` returns `usage`. Personal, Team and the trial are unlimited.

### MCP (`@otpilot/mcp` 0.3.0)

- Sends an `x-otpilot-mcp` header; `browser_login` and `run` open their accounts with one call (a `run` with several accounts is one use), and the server's limit and "update the MCP" messages are shown as they are. `list_accounts` ends with the monthly usage when on Free. Listed in the MCP Registry.

### Web

- Pricing, FAQ and the AI agents page describe the Free agent limits (1 agent, 10 uses a month) and no item limit.

## v2.1.10

### Extension

- **Save API keys from the page that shows them**: when a site shows a key you just created (OpenAI, Anthropic, Stripe, GitHub, Google Cloud, AWS…, or one listed in a credentials table), a card offers to save it as an API credential, linked to the site's login. No copy-paste: the key never goes to the clipboard. The card shows the key masked and stays above the site's side panels and dialogs. It also finds a key revealed by "Show" and saves a Client ID with its secret. A key already saved isn't offered again, and a site that already has credentials can **replace the key** in one of them (a rotated key; the old one goes to its history) or save it as new. "Never" per site.
- Search, on Home and in the vault, finds every item type (API credentials, notes, SSH keys…) by title, tags, websites and non-secret fields. Home lists them under "Vault items" while you search.
- **Daylight is the default theme** (popup and in-page overlays). If you picked Original, you keep it.
- A generated password is suggested on more sign-up pages: a lone password field whose button creates an account, a "Join" form loaded into the login page, Django-style forms (`password1`).
- An AI agent waiting for you (to be approved, or asking for an account) opens the Agents view in its own window, once per agent or request. It closes itself once nothing waits.
- Logins shared with you (team collections, shared items) fill on pages right after a browser restart or an unlock from a page, without opening the popup first. Signing in with one no longer offers to save a personal copy.
- The in-page unlock frame no longer logs a "Blocked autofocusing" error.

### API

- Revoking access to a shared item (share or grant removed, collection or member removed, leaving the team…) also deletes the AI agents' copies of it, in the same step.

### MCP

- The OTPilot skill sets itself up in any agent (Codex, Cursor…), not only in the Claude Code plugin.

### Web

- Home redesign: a security section (what stays on your device and what the server sees), team 2FA sharing, AI agents in the hero, a Solutions menu. Fixes a rendering error on browsers other than Chrome.

## v2.1.9

### Extension

- Chrome Web Store name: "OTPilot – Password Manager, 2FA Authenticator & AI Agents" (another listing uses "OTPilot Authenticator"); the toolbar still reads "OTPilot".

## v2.1.8

### Extension

- Sign in to sync with an email code: besides Google, enter your email and type the 6-digit code OTPilot emails you (the link in that email signs you in on the website).
- Personal trial: a new account gets 30 days of Personal free, no card. Sync shows the days left, and an existing Free account can start its trial there once. Home shows a note when the trial is ending (last 3 days) and after it ended, and suggests sync once you have a few 2FA codes (at most 3 times, 14 days apart).

### API

- 30-day Personal trial (`PERSONAL_TRIAL`): started by a new account's first sign-in, or once by an existing Free account (`POST /billing/trial`); `GET /billing/trial` says whether it's offered. Emails when it starts, 3 days before it ends (with what sync stored) and when it ended; at the end the account goes back to Free and keeps everything on each device.
- Subscribing during the trial keeps the days left: the first charge waits for the trial's end when at least 2 days are left.

### Web

- Dashboard: the trial's days left on Overview and Billing, or the offer to start it; subscribing during the trial says when the first charge happens.
- Pricing, FAQ and llms.txt: the 30-day trial.

## v2.1.7

### Extension

- Site icons: sites that had no icon before the server could find theirs (e.g. bbva.es, belo.app) get it right after the update, instead of a day later.
- Site icons: a secure note or any item without a website shows the icon of a login it's related to (the first linked login with an icon), in the vault and on Home; it follows links and deletions as you edit.

## v2.1.6

### Extension

- Codes sent by email are filled without opening the email or Gmail: OTPilot reads the recent unread emails of your browser's Gmail session (no extra permission or sign-in) and takes the code from an email of the site you're signing in to, sent in the last 10 minutes — the newest one first, read whole when the code is past the preview. A page never gets a code another site sent. It keeps looking for 3 minutes. Open Outlook, Yahoo, Proton, Fastmail and Zoho tabs still work as before.

### API

- Site icons: more sites get theirs — fetched like a browser (some sites refused the old fetcher), from the CDN a site points to, and from a favicon service as a last resort; sites with no icon so far are asked again.

## v2.1.5

### Extension

- Vault editor: the footer's Save follows the open item — on an item shared with you it saves it to its collection / share ("Save to <collection>"), disabled ("View only") without edit access; the second save button inside the editor is gone.
- Vault editor: "+ Add" is hidden while an item is open; clicking the open row closes it.
- Home: the edit button reads "Edit" next to its icon.
- Two-step sign-ins (email first, password on the next page — Rippling, Google…): the username page gets the OTPilot badge, the dropdown and the corner offer, and a pick fills the username only.
- The OTPilot badge shows in every sign-in field once the vault is set up, also on sites without a saved login (its dropdown says so).
- Locked vault: the badge's dropdown shows "Unlock OTPilot to fill…" with an Unlock button that opens the master-password prompt.
- A login saved from a page keeps the address its sign-in started on (e.g. `app.rippling.com/sign-in/id`, never the query), so "Open & sign in" goes straight there.
- Per-login Advanced settings: **Auto-fill** (off: no offer on its own and no automatic 2FA code — fill from the badge or the popup) and **Sign in automatically** (submit after filling the login or its 2FA code; on by default).

## v2.1.0

**OTPilot for AI agents**: Claude Code, Codex, Cursor or any MCP agent can sign in to websites and run commands with the accounts you allow — passwords and 2FA codes — without the agent ever seeing them.

### Extension

- **Agents** (new rail item): AI agents waiting to connect show their verification code (derived from the agent's own key; approve only if your terminal shows the same one). A connected agent gets no accounts until you allow them, one by one: just the 2FA code, the whole sign-in, or chosen fields; for an hour, a day, a week or until revoked; optionally "ask me every time" and "only with these commands". Agents can ask for an account as they work; you pick it here. Activity log, revoke an agent or a single account.
- Each allowed account is a copy holding only what you allowed, encrypted on your device for that agent's key: the server only stores ciphertext. Copies follow your edits; deleting an item removes its grants. A key is only encrypted to on a device where you checked its code, and only for what you approved there.
- **AI agents** section in the login editor; agents waiting are counted in the bell and on the toolbar badge (re-checked every 30 s while one waits).
- Free plan: one agent with up to 3 accounts; Personal and Team: unlimited.

### MCP server (`@otpilot/mcp`, new)

- `npx -y @otpilot/mcp connect` pairs an agent (keypair in the OS keychain); `status`, `disconnect`, `serve`.
- Tools that never return a value: `list_accounts`, `request_access`, `check_request`, `browser_login` (signs in itself — username, password, 2FA, only on the account's own site — and returns a Playwright session file), `run` (secrets as environment variables from `account/field` references, output scrubbed).
- Claude Code plugin with a skill (`/plugin install otpilot --marketplace OTPilot/OTPilot`).

### API

- Agents: pairing, approval, grants (with encrypted labels), requests, activity (migrations 0023–0024); agents waiting in `GET /notifications`.

### Web

- `/ai-agents` (feature page and setup for Claude Code, Codex, Cursor), `/agents/connect` (claim an agent after checking its code), a landing section, NEW lines in pricing, and comparison pages (AI agents vs 1Password and Bitwarden, 1Password and LastPass alternatives).

## v2.0.0

OTPilot becomes a **password manager with built-in 2FA**: one encrypted vault for logins, secure notes, servers and API credentials, with password and 2FA autofill on any site, import/export, team collections, and Personal as a subscription.

### Extension

- **Encrypted vault, item by item** — every item is encrypted on the device with its own key (AES-256-GCM, the item id as associated data); item keys are wrapped by the vault key (the recovery key), itself wrapped by the master password (PBKDF2-SHA256, 600k iterations). Existing 2FA accounts are migrated automatically on the first unlock (an encrypted v1 backup is kept).
- **Master password is mandatory; auto-lock** — lock on browser close, or after 15/60/240/480 minutes of inactivity. The master password is typed in an extension-origin frame on pages (the page can't read it).
- **Recovery** — recovery key + printable Emergency Kit; restore a forgotten master password with the recovery key, or reset the device.
- **Per-item sync** — the vault syncs item by item (`/vault/items`, revisions, conflicts resolved by the newest edit, deletions as tombstones). Devices still on 1.x keep working: 2.0 keeps exporting and merging the old sync blob during the transition.
- **Passwords on web pages** — fill a sign-in form with a click (never automatically): from an OTPilot badge inside the sign-in fields (or focusing an empty one) a dropdown under the field lists the site's logins, and the corner offer stays too. After signing in, offer to save the login, or to update one already saved (completing a login saved without a username, picking among several, or "Save as new"). Suggest a strong password under sign-up and change-password fields. A locked vault offers "Unlock & fill" only where a login matches. Logins saved from a page get the site's icon like 2FA accounts. A 2FA code set up on a page is offered to the site's existing login (also from a subdomain, e.g. cloud.digitalocean.com for digitalocean.com) instead of creating a second account, and only logins that hold a code are offered to fill one.
- **Item types and tags** — logins, secure notes, servers and API credentials (more types shown as "Soon"); a "2FA code" entry for adding just a code; a category plus any number of tags, with type and tag filters. The header's **+** opens the same type picker from any view. Every item — logins included — has **notes** and **custom fields** (label + value, optionally hidden with show/copy), so one account keeps its recovery codes, API token or server IP together. Two logins of the same account can be **merged** (Merge in the login editor): the fields that differ are chosen one by one, URLs / tags / custom fields are combined, and a password left behind stays in the history.
- **Password generator** — passwords and PINs, configurable, with a session history of copied values.
- **Import / export** — import CSV exports from Chrome, Edge, Brave, Firefox, Bitwarden, 1Password, LastPass, Dashlane and KeePass (a password for a site you already have a 2FA code for is added to that login); export the whole vault as CSV (master password required). The **encrypted backup** now carries the whole vault — every item type, passwords and their history, notes, custom fields — so exporting on one browser and importing on another (e.g. on the Free plan, without sync) restores everything; importing again updates what changed. OTPilot's own CSV round-trips every item type and custom field too.
- **Team collections** — share passwords, notes and 2FA end-to-end encrypted with chosen teammates (view / edit / manage); shared logins fill on pages too; removing someone suggests which passwords to change. Sharing a single 2FA code without revealing its secret still works as before.
- **Free plan: up to 50 items** — 2FA codes stay unlimited (a login holding only a 2FA code doesn't count).
- **Themes everywhere** — in-page overlays, toasts and banners follow the chosen theme.

### API

- `/vault/items` (per-item sync), `/collections` (team collections), Personal subscription checkout and webhooks, `GET /users/me/deletion` and a safer `DELETE /users/me` (cancels the user's subscriptions and dissolves their team first). Migrations 0016–0019.
- Fix: deleting the account of anyone who had acted in a team (audit log, shared codes, invites) used to fail.

### Web

- Personal is now a subscription — **$3/month or $30/year** (Team Lite unchanged); the dashboard's Billing page and the delete-account dialog (which lists what will be cancelled and dissolved) are updated.

## v1.4.0

### Extension

- **Themes** — Settings → Appearance now lets you pick the popup's visual identity: **Original** (the classic slate-and-sky-blue look this extension always shipped with — still the default, so nothing changes for existing users until they pick something else), **Vault** (graphite & brass, mechanical-counter code display), **Daylight** (calm paper-white, forest-green accent), **Terminal** (full monospace control panel, cyan accent), and **Signal** (bold navy with a coral accent). Switching applies instantly across every view (home, vault editor, settings, sync) with no reload. Architecturally this is a full token pass: every hardcoded color and the two font roles (`--font-ui`/`--font-code`) in `popup.html` were replaced with CSS custom properties, selected by `body[data-theme]`; the chosen theme is cached in `localStorage` so the popup never flashes the default color before applying your pick, with `chrome.storage.local` as the source of truth. Adding a future theme is two steps: a new `body[data-theme="…"]` token block in `popup.html`, and one entry in the `THEMES` array in `popup.js` — no other code changes. Google's own "Continue with Google" button is intentionally excluded (Google's brand mark, not ours to retheme).
- **New app shell: list + detail, everywhere** — The popup widens (300px → 600px) and moves from a bottom tab bar + cramped account chips to a persistent left icon rail (Home / Accounts / Settings / Sync / Team) next to a searchable list, with the selected item's detail on the right. This replaces three different past-their-limit patterns at once:
  - **Home** — the 3-chip-plus-overflow account switcher (names truncated to "Am…") is gone. A full-width search box and scrollable list replace it; the code display is now "code-first" (big live code + countdown up top, fields below) instead of a single stacked view. The account matching the active tab is still pre-selected on open — same `syncActiveIndexToUrl()` behavior as before, now shown as a small dot on its row.
  - **Accounts** — the accordion (click a row, it expands inline) is replaced by the same searchable list on the left with the edit form docked in a permanent right-hand panel, so switching between accounts to edit no longer means collapsing one and re-opening another. Add/edit/delete/share-with-team/category-picker all carried over unchanged.
  - **Settings** — the drill-down list (row → sub-view → back button) is replaced by a persistent menu on the left with the selected item's content on the right — Appearance, Backup & Restore, Google Authenticator import, auto-fill toggle, and change-password all work exactly as before, just without the back-and-forth navigation.
  - **Sync** and **Team** keep their existing single-pane content, now hanging off the same rail instead of the old bottom nav.
  - The "Buy me a coffee" footer stays its own row, now below the whole rail+content area rather than below a bottom tab bar.
- **Fix: theme picker's zero-flash script never actually ran** — The inline `<script>` added for instant theme apply on first paint silently violated the extension's Content Security Policy, which blocks inline script execution outright — it always failed, so every popup open flashed the default theme before `popup.js` applied the real one a moment later. Moved to an external `theme-boot.js` file (CSP allows external same-origin scripts), which actually executes.
- **Fix: category dots were invisible outside flex containers** — `.cat-dot` relied on being a flex child to render at all (a bare `<span>` ignores `width`/`height` unless given `display: inline-block`), which happened to be true everywhere it was already used. The new home list is the first non-flex usage, which exposed it. Fixed at the shared rule, benefiting any future usage too.
- **"Shared with team" badge, and the share picker knows what's already shared** — There was previously no way to tell, from Home or Accounts, that an account was currently shared with your team — you had to check the web dashboard. A small 👥 badge (with the live recipient count) now shows on the account's list row and in both detail headers. Re-opening "Share with team" on an already-shared account no longer re-presents the same empty picker as if nothing were shared — it shows "Already shared with N teammate(s)" and a Revoke button (calling the same endpoint as the dashboard's Revoke), falling through to the normal recipient picker once revoked. Two accounts with the same name (e.g. two "PayPal" entries for different emails) are matched correctly by name **and** email, matching how `shareCode()` already records it. Also gave the whole picker — checkboxes, recipient rows, the Share button — a real visual pass instead of the bare list it was.

## v1.3.6

### Extension

- **Canvas `willReadFrequently` warning on Google Authenticator import** — `decodeQrFromImageFile`'s jsQR fallback canvas was missing `{ willReadFrequently: true }`, regressing the fix from v1.0.3 for the one canvas added later (the Google Authenticator migration import, v1.3.0). Scanning multiple exported QR screenshots logged a repeated console warning; no functional impact, just noise.

## v1.3.5

### Extension

- **Icons for bot-protected sites (e.g. Binance)** — Some sites (Binance and others behind aggressive anti-bot protection) return an empty challenge page to the backend's server-side homepage fetch, so `/icons/resolve` could never discover their favicon no matter how many times it was retried. When an account is saved from the account editor, OTPilot now grabs the declared favicon from the popup's active tab (if it happens to be the site being added — the common case, since you're usually sitting on the site's 2FA page while adding it) and sends it as a hint, the same way the on-page "Save this site?" prompt already did. The backend downloads that exact URL directly instead of blind-fetching the homepage, sidestepping the bot challenge entirely. Best-effort and silent — falls back to the existing homepage scan when the active tab isn't the target site.

## v1.3.4

### API

- **Favicon resolution failing for JS-heavy homepages** — `/icons/resolve`'s homepage `<link rel="icon">` scan shared the same 512 KB download cap used for the actual icon image. Modern SPA homepages routinely exceed that (Figma's is ~1.6 MB), so the scan aborted before it ever read the `<head>`, the icon lookup fell through to a `/favicon.ico` that often doesn't exist, and the domain got negative-cached as `status: none`. The homepage scan now uses its own 4 MB budget (`MAX_HTML_DOWNLOAD`); the icon-image download keeps the original 512 KB cap. A negative (`none`) result is also now re-checked after 3 days instead of 30 (`NONE_REFRESH_AFTER_DAYS`), so a transient miss like this self-heals quickly instead of sitting wrong for a month.

## v1.3.3

### Extension

- **Site icons missing after cloud sync** — Accounts pulled or merged in from another device via cloud sync didn't trigger icon resolution, so a new account added on one browser showed a letter avatar on your other browsers until the popup was closed and reopened. Sync now sweeps for accounts missing an icon and fetches them in the background right after a pull/merge, same as manual save and import already did.

## v1.3.2

### Extension

- **Site icons missing after import** — Accounts added via the import picker (Google Authenticator migration or an encrypted backup restore) never triggered icon resolution, unlike the manual account editor's save flow. Backup-restored accounts that already carry a URL now get their favicon fetched immediately instead of waiting for the next popup open; Google Authenticator imports still show a letter avatar until a URL is known (the migration format doesn't include one), same as before.

## v1.3.0

### Extension

- **Import from Google Authenticator** — A new "From Google Authenticator" row in Settings lets you migrate accounts from GA's "Transfer accounts" export. GA encodes selected accounts as one or more `otpauth-migration://` QR codes (protobuf-encoded, split across multiple QR images via `batch_id`/`batch_index`/`batch_size` when you export many accounts at once). The flow is screenshot-based to stay simple inside a popup (no camera permission, no extra window): screenshot each exported QR on your phone, select those images in the popup, and they're decoded fully client-side with the already-vendored `jsqr.js` (`googleAuthMigration.js` adds a minimal hand-rolled protobuf reader — no new dependency). Decoded accounts flow into the existing import-review picker (dedup against your vault, pick which to keep) exactly like a JSON backup import. HOTP entries (counter-based, not supported by this extension's TOTP-only `totp.js`) are detected and skipped with a note rather than silently dropped or breaking the import.
- **Settings redesigned as a drill-down list** — Export/Import and the new Google Authenticator import used to sit inline as buttons + always-visible instructions, cluttering the Settings tab. They're now list rows (icon, title, subtitle) that open a focused sub-screen with a back button, matching common list→detail settings patterns. Auto-fill email codes stays inline as a toggle row since it's a single on/off setting.

## v1.2.0

### Teams + shared OTP codes (Team Lite)

- **Team Lite plan** — Owner pays a subscription ($8/mo · $80/yr) for 5 seats of cloud sync plus shared codes; extra seats are a $2/seat/mo Stripe addon. Team is auto-created by the subscription webhook (1 team per owner). `has_personal_cloud` now persists Personal Cloud across a team downgrade. New env: `STRIPE_TEAM_LITE_MONTHLY_PRICE_ID`, `STRIPE_TEAM_LITE_ANNUAL_PRICE_ID`, `STRIPE_EXTRA_SEAT_PRICE_ID`, `APP_BASE_URL`.
- **Shared OTP codes with 2-of-2 encryption** — A member can share an individual TOTP code with specific teammates. The secret is encrypted with key `K`; per recipient the server keeps `K2 = K XOR K1` and an opaque `K1` wrapped to the recipient's ECDH P-256 public key. The live code is generated only when the recipient sends `K1` and the server reconstructs `K` momentarily — neither side can decrypt alone, and revoking a recipient orphans their `K1` instantly. Personal sync stays fully E2E.
- **Invites** — Invite by email (48h expiry) with Resend emails for existing and new users; new users auto-accept on first `sync-user`. Seat limit enforced.
- **Audit log** — Every team action (invite/accept/remove/leave, share/revoke, TOTP access) is recorded and shown in the dashboard.
- **Extension** — New `keys.js` (ECDH P-256 keypair; public key uploaded via `sync-user`) and `sharing.js`; a "Shared with you" section in the popup shows live shared codes (server-generated, auto-refresh), the team name in the sync panel, and a toast when a new code is shared with you. Share creation is also available from the extension (it has the decrypted vault).
- **Web dashboard** — `/dashboard/team` (members, invites, share modal, codes I share / shared with me, audit, leave), Team Lite checkout + extra-seat in Billing, `/teams/accept/:token` page, and a new `/security` page explaining the encryption model (linked from the footer). The web share modal asks for the recovery key to decrypt the vault in-browser (`web/src/lib/teamCrypto.ts`).
- **Backend tests** — 2-of-2 round-trip (reconstruct K → decrypt → TOTP matches a direct computation) and tamper-rejection.
- **Refinements** — Members/shares show email (persisted `users.email`, migration 0013) and the shared account's email (migration 0014) so two accounts on the same site are distinguishable. The audit log only records a code access on an explicit action (copy/autofill/refresh), not on passive display/auto-refresh. The extension gained a **Team** nav tab (members + invite for the owner) and a "↗ Share with team" button per vault account; shared codes now respect the hide/show (obfuscate) toggle and have a Copy button. Billing adds a prominent "Add a seat" panel (with a confirm step) and a **Stripe billing portal** button (`POST /billing/portal`) to cancel / change seats / download invoices; the Team Lite card has a monthly/yearly toggle. Billing is hidden for non-owner members.
- **Stable team keypair across devices** — The team ECDH keypair rides inside the E2E-encrypted sync vault, so all of a user's devices share one keypair (restored with the recovery key) and shares stay readable after switching device/profile. The server still only sees the public key + the opaque blob.
- **One team per user** — Joining or being invited to a second team is blocked (at invite time and accept time).
- **Recipient self-removal** — A recipient can remove their own access to a code shared with them.
- **Share notifications** — Recipients get an email when a code is shared with them; the owner can rename the team.
- **Sync robustness** — "Start fresh" now force-replaces the server blob (previously it failed trying to decrypt the old blob with the new key); a transient `serverHasData` error no longer mints a new key.

## v1.1.1

### Extension

- **Email OTP no longer fills an invented code** — The email-code scanner used to return the best-scored 4-8 digit run from the open webmail tab even when no OTP keyword was anywhere near it, so with a webmail tab open but no real OTP email it could fill a random distractor number (an order #, price, count). Fixes:
  1. **Keyword required** — `pickBestCode` now only accepts a number with an OTP keyword (`code`/`código`/`verification`/`OTP`/`PIN`…) within ~40 chars; if none qualifies it returns `null` and nothing is filled.
  2. **Length matches the page** — `getExpectedOtpLength()` reads how many digits the login field expects (split-input boxes / `maxlength` / `pattern`) and the scan looks for a code of exactly that length; the 10-min background cache is also length-validated before reuse.
  3. **Recency (best-effort)** — inbox rows with a machine-readable timestamp older than ~30 min are skipped, so a stale code left in the inbox isn't picked.
  Logic lives in `email-reader.js` and is mirrored in the `background.js` `executeScript` fallback. Tests added (no-keyword → null, expected-length selection, stale-row skip).

## v1.1.0

### Extension

- **2FA setup on Vercel (and similar sites) now works end-to-end** — Three fixes:
  1. **Overlay no longer dismisses the host modal** — Clicking an OTPilot overlay button used to bubble to `document`, triggering the page's "close on outside click" (Radix/Headless UI/Vercel), which closed the 2FA modal and **rotated the secret** → the saved code then failed verification. Overlays now `stopPropagation` on pointer/mouse/touch/click events (`makeOverlay`). This was the actual cause of "TOTP verification failed" on Vercel.
  2. **URL gate matches `authentication`** — `findPlainTextSecret`/`isEnrollmentPage` now match `/account/settings/authentication`, not just `authenticator` (`authenticat(?:or|ion)`).
  3. **Detection survives slow flows** — the `MutationObserver` now disconnects after 30s of **inactivity** (re-armed on DOM mutations and user interaction) instead of 30s after page load, so a 2FA modal opened a minute into a settings flow is still detected.
  Tests added for the `/authentication` plain-text path and for the overlay not dismissing a host modal. (Verified `totp.js` itself is correct — it matches an independent RFC 6238 reference exactly.)
- **Site icons** — Accounts now show the real favicon of their site instead of just a letter avatar (home chips, overflow list, vault rows). Icons are resolved per domain against the backend, deduplicated into one shared object per domain, and cached locally as a `data:` URL (`iconCache` in `chrome.storage.local`, **not** in the encrypted sync blob), so after the first fetch they render offline with no further downloads. On enrollment the extension captures the site domain + its declared `<link rel="icon">` as a hint. The backend fetches and re-encodes the icon server-side (never trusting client bytes), so the shared per-domain object can't be poisoned. Falls back to the letter avatar when no icon is found. Note: resolving icons sends account **domains** to the backend — disclosed in the privacy policy.
- **Account categories** — Accounts can now be tagged with a free-text category (Work, Personal, Finance…). A pill filter bar at the top of the home view and the vault narrows the list to one category or shows `All`; each category gets a deterministic color (derived from its label, so it's identical across devices without syncing a registry). Assign or create categories from the account editor's new **Category** picker (`+ New` to add one). Category dots appear on the home chips and as tags in the vault list. The selected filter is remembered per device (`categoryFilter` in `chrome.storage.local`). The category label rides inside each account object, so it's carried automatically by **cloud sync** (inside the encrypted blob — no `cloudSync.js` changes) and by **encrypted export/import** backups; older backups without a category import as uncategorized.
- **Email code auto-fill** — OTPilot now reads one-time codes from open webmail tabs (Gmail, Outlook, Yahoo Mail, Proton Mail, Fastmail, Zoho Mail) and fills them automatically when a login page requests an email OTP. Works passively (MutationObserver pushes new codes as they arrive) and on-demand (scans the inbox the moment a code is needed). If the webmail tab was open before the extension loaded, a `scripting.executeScript` fallback runs the scan inline without requiring a page refresh. Toggle in Settings; a brief toast confirms each fill.
- **Email codes in the message body** — The scan now reads the opened email's body, not just the inbox subject/snippet, so codes that only appear inside the message (e.g. in a styled box) are detected. Codes are chosen by proximity to OTP keywords (`code`, `código`, `verification`, `OTP`…) so distractor numbers (years, order refs) are skipped. Proton renders bodies in a sandboxed iframe the content script can't read, so it stays best-effort there (subject/snippet still work).
- **Email OTP hardening** — The `?otpilot_test_provider` test override is now gated to `localhost`, and the background SW validates that `emailOtpDetected` pushes come from a real webmail tab before caching a code — closing a path where a malicious page could poison the cached code. The email-OTP banner no longer re-appears after the user dismisses it for the same input.
- **Split OTP inputs** — `fillInputValue` now detects multi-box OTP fields (one digit per input, e.g. Spotify) and distributes the code digit-by-digit. Also switches to the native `HTMLInputElement` value setter so React-controlled inputs register the fill correctly.
- **E2E tests** — New Playwright tests for the email reader (per-provider inbox + opened-body scan, keyword proximity, empty inbox → null, split-input fill) and account categories (home filter bar, editor assignment + persistence).

### Web

- **Social links in the footer** — Added X ([@otpilotapp](https://x.com/otpilotapp)) and YouTube ([@otpilotapp](https://www.youtube.com/@otpilotapp)) icon links to the landing footer.
- **Crisp support chat** — Added live chat via Crisp across the web app. The widget loads on the landing page and dashboard (bubble in corner, closed by default). `/support` is a dedicated page that auto-opens the chat — this is the target for the extension's support link. On the dashboard the user's email and name are passed to Crisp automatically. On `/support`, if the user is logged in they are identified; anonymous users can chat freely. The chat closes when navigating away from `/support` so it doesn't persist open across other pages.

### Extension

- **Support link** — Added a `?` icon button in the popup header (alongside the `+` and lock buttons) that opens `otpilot.app/support` in a new tab, which auto-launches the Crisp chat.

### Web (continued)

- **Google Analytics 4** — Replaced Vercel Analytics with GA4 via `index.html`. DSN in `VITE_GA_ID`.
- **Sentry** — Error tracking via `@sentry/react`. Initialized in `main.tsx` when `VITE_SENTRY_DSN` is set.

### API

- **Transactional emails** — Welcome email on first account creation (free plan), sent once from `sync_user` (gated on the `users` INSERT actually inserting a row; the new-device notice is suppressed on the first device of a brand-new account to avoid a double email). Confirmation email when a user upgrades to **Personal** via the Stripe webhook (recipient taken from the checkout session). Both go through the shared `email::send` helper (Resend), no-op unless `SEND_EMAILS=true`. (Team Lite email deferred until that tier ships.)
- **Domain favicon service** (`POST /icons/resolve`) — Resolves a per-domain favicon, deduplicated into one shared object per domain. On a cache miss it fetches the icon server-side (page `<link rel=icon>` hint validated same-domain → `/favicon.ico`, with SSRF guards that reject private IPs), falling back to the registrable parent domain via the Public Suffix List (`psl` crate) when the exact host has no icon (e.g. `ap.www.namecheap.com` → `namecheap.com`), re-encodes it to a 64×64 PNG (`image` crate), and uploads it to a public S3/R2 bucket (`rust-s3`). Results (including a negative `none`) are cached in the new `domain_icons` table with a 30-day TTL. The endpoint is **public** so free / not-signed-in users also get icons; abuse is bounded by the SSRF guards, a 50-domain-per-request cap, negative caching, and a global concurrent-fetch semaphore. Feature is optional — disabled when the `S3_*` env vars are unset (`api/migrations/0008_create_domain_icons.sql`, `S3_ENDPOINT`/`S3_BUCKET`/`S3_ACCESS_KEY_ID`/`S3_SECRET_ACCESS_KEY`/`S3_REGION`/`S3_PUBLIC_BASE_URL`).
- **Sentry** — Error tracking via the `sentry` crate. Initialized in `main.rs` when `SENTRY_DSN` is set.

### Dev

- **Vite dev server fixed to port 5175** — Added `server: { port: 5175 }` to `vite.config.ts` so `npm run dev` always binds to the same port, matching the Supabase redirect URL whitelist and the extension's `config-dev.js`.

## v1.0.4

### Extension

- **Session expiry / sync stops working after a few days** — Fixed two related bugs in `supabase.js` that caused sync to silently break until the user manually logged out and back in:
  1. *Dead session not cleared*: when Supabase returned 400/401 on a token refresh (expired or revoked session), the old session was left in storage. `getSession()` kept returning a non-null value so the UI showed the user as logged in, but every sync call failed with "Not signed in" and the error was swallowed silently. Now a 400/401 from Supabase calls `clearSession()`, so the next popup open correctly shows the sign-in screen.
  2. *Concurrent refresh race*: the background service worker (polling every 5 min) and the popup each maintained separate in-memory caches of the session. If both detected a near-expired token at the same time, they both called `refreshToken()` with the same refresh token. Supabase's token-reuse detection would revoke the entire session on the second use. Fixed by routing all `getAccessToken()` calls from the popup through a new `getAccessToken` message handler in the background SW, making it the single point where token refreshes occur.

- **Clickjacking protection** — Added `X-Frame-Options: DENY` and `Content-Security-Policy: frame-ancestors 'none'` response headers via `vercel.json`. Also added `X-Content-Type-Options: nosniff` and `Referrer-Policy: strict-origin-when-cross-origin`. The login page could previously be embedded in a third-party iframe and used for UI redress attacks.

## v1.0.3

- **Canvas `willReadFrequently` warning** — Added `{ willReadFrequently: true }` to all three `getContext('2d')` calls that precede `getImageData` (jsQR fallback in `scanCanvas`, image redraw in `drawAndScan`, SVG-to-canvas in Pass 4). Eliminates the repeated browser console warning on pages with `<canvas>` elements (e.g. investing.com).

## v1.0.2

### API

- **Security: jsonwebtoken upgraded to 10.4.0** — resolves a type-confusion vulnerability (CVE pending) where a claim value with the wrong JSON type (e.g. `nbf` as a string instead of a number) would silently skip validation rather than reject the token.

### Extension

- **Auto-fill on localhost with port** — Fixed auto-fill not triggering for accounts whose URL pattern includes a port (e.g. `localhost:8000/`). `matchesPattern` was comparing `localhost:8000` against `location.hostname` which returns `localhost` without a port, causing the match to always fail. The port is now stripped from the pattern before comparison.

- **QR detection reliability** — Canvas fallback in `decodeQrFromImg` now loads a fresh copy of the image before drawing, avoiding a race condition where `naturalWidth=0` on data-URL images inside fixed-position modals caused the canvas to be blank. The canvas is also pre-filled with a white background before drawing, which is required for QR codes rendered on transparent backgrounds (inline SVG, some PNGs).
- **SVG QR pixel-perfect rendering** — The SVG-to-canvas pass now renders at an integer multiple of the SVG viewBox size instead of a fixed 400 px, ensuring QR modules align exactly to pixel boundaries and eliminating sub-pixel anti-aliasing that could prevent detection on Linux.
- **jsQR fallback decoder** — Bundled jsQR 1.4.0 as a content script. A new `scanCanvas()` helper tries `BarcodeDetector` first (native, fast), then falls back to jsQR (pure JS). This fixes QR detection on Linux where Playwright's Chromium does not include a working ZXing backend, making all 17 E2E tests pass on CI regardless of platform.

### E2E test suite

- **17 Playwright tests** running on every pull request via GitHub Actions (headed Chrome with `xvfb-run` on Linux):

  | Area | Test |
  |---|---|
  | Setup — anchor | Detects `otpauth://` in `<a>` tag → suggestion overlay appears |
  | Setup — anchor | No overlay when account already saved |
  | Setup — anchor | No overlay when no master password configured |
  | Setup — anchor | Dismiss overlay via "Not now" |
  | Setup — modal QR | Detects QR image dynamically injected into a modal |
  | Setup — SVG QR | Detects inline `<svg>` QR code (qrcode.react / Sentry pattern) |
  | Setup — plaintext | Detects base32 secret in a text node |
  | Setup — input secret | Detects base32 secret inside an `<input>` value |
  | Setup — enrollment | Code-reveal overlay appears after adding account on enrollment page |
  | Setup — enrollment | Auto-fill is suppressed on enrollment pages (guard works) |
  | Autofill | OTP input field is present and has correct attributes |
  | Autofill | Content script fills OTP field via extension message |
  | Autofill | Filled input gets `.filled` CSS class |

- **Test pages** (`extension/test/`) — dedicated HTML pages that simulate realistic 2FA flows: `qr-anchor.html`, `qr-img-modal.html`, `qr-img.html`, `qr-svg.html`, `2fa-plaintext.html`, `2fa-input-secret.html`, `enrollment.html`, `autofill.html`, `multi-alice.html`, `multi-bob.html`.

## v1.0.1

### Extension

- **Plain-text TOTP secret detection** — OTPilot now detects raw base32 secrets displayed as text on 2FA setup pages (e.g. Twitter/X's "Can't scan the QR code?" flow). When no `otpauth://` URI or decodable QR is found, the content script scans text nodes for 16–64 character base32 strings in pages with 2FA context keywords and offers to save the account via the suggestion overlay.
- **Secret in input fields** — Plain-text secret detection now also scans `<input>` values, not just text nodes. Fixes detection on sites like Sentry that display the authenticator secret inside a readonly text field rather than as visible page text.
- **Inline SVG QR scanning** — Added a fourth pass to `tryDecodeQrImages` that serializes inline `<svg>` elements to an offscreen canvas and runs `BarcodeDetector` on the result. Fixes QR detection on sites that render the QR code via React's `qrcode.react` (e.g. Sentry), which produces an inline SVG rather than an `<img>` or `<canvas>`.
- **QR detection CORS bypass** — QR image decoding now routes the image fetch through the background service worker when direct detection and same-origin fetch both fail, bypassing CORS restrictions on cross-origin QR images (e.g. Twitter, GitHub).
- **Canvas QR scanning** — Added a third pass to `tryDecodeQrImages` that scans `<canvas>` elements ≥ 80 px, covering sites that render the QR code to a canvas rather than an `<img>`.
- **Enrollment page auto-fill guard** — Auto-fill is now suppressed on 2FA setup/enrollment pages (detected by a visible base32 secret in any input field). Previously, auto-fill would trigger immediately after saving the new account, submit the confirmation form before Sentry/similar could accept it, and cause an infinite reload loop as each failed submission regenerated a new secret.
- **Code reveal overlay** — After saving a new account on an enrollment page, a floating overlay shows the current 6-digit TOTP code with a one-click Copy button. The user pastes it manually into the confirmation field, avoiding the race condition from auto-submission. The overlay dismisses automatically after 15 seconds or on copy.
- **Expanded OTP input selectors** — `findOTPInput` now matches `name*=token`, `name*=code` (excluding postal/zip/promo), `id*=token`, `id*=code`, `data-testid*=otp`, `data-testid*=token`, and Twitter's specific `data-testid="ocfEnterTextTextInput"`. Added a context-aware fallback: when the page heading contains code-entry text (e.g. "confirmation code"), the closest visible text/number/tel input in the relevant section is selected.
- **Dynamic auto-fill for SPAs** — The auto-fill observer now re-reads accounts from storage on every DOM mutation check instead of reading once at page load. This means accounts added mid-session via the suggestion overlay (e.g. saving Twitter while already on the settings page) trigger auto-fill immediately when the confirmation input appears, without a page reload. The 120-second observer timeout is also removed so auto-fill works throughout the full lifetime of the page.

## v1.0.0

### Smart sync

- **Merge-aware sync** — changes from two browsers that happened simultaneously are now merged instead of the slower one silently overwriting the faster one. If both devices edited the same account at the same time, both versions are preserved and one is marked `(conflict)` so you can decide later.
- **Deletion tracking** — deleting an account now propagates to all other devices correctly. Previously, the deleted account would reappear on the next sync from another browser.
- **Last-write-wins per account** — each account carries an `_updatedAt` timestamp. When two devices edited different accounts, both changes survive. When one edited an account sequentially after the other, the newest version wins cleanly.
- **Auto-sync on save** — any change (add, edit, delete) triggers a sync immediately after saving. Previously there was a 2-second delay that could cause changes to be lost if the popup was closed before the timer fired.
- **Background polling** — the extension polls the server every 5 minutes while the browser is open. If another device makes a change while the popup is closed, you see it as soon as you open it.
- **Full sync on popup open** — opening the popup now always runs a complete sync: pull if server is newer, push if local is newer, merge if both changed. Previously it could skip syncing when there were unsaved local changes.
- **Last synced time** — the sync panel now shows "Last synced 3m ago" instead of "Ready" when a prior sync exists.

### Device management

- **Device tracking** — each browser installation gets a stable device ID. Every sync records which device synced, the browser name, OS, and account count.
- **New device alert** — when a new browser syncs your vault for the first time, you receive an email notification.
- **Devices dashboard** — the web dashboard has a new Devices page listing all connected browsers, when they last synced, and their full sync history (up to 10 entries per device).
- **Disconnect** — send a disconnect command to any device from the dashboard. The next time that device syncs, it loses access to the sync key and stops syncing.
- **Remove** — like disconnect, but also wipes all local OTPilot data from that device (accounts, keys, settings) on next sync.
- **Self-disconnect on sign-out** — signing out of the extension now removes the device from the dashboard immediately, rather than leaving a stale "connected" entry until the server expires it.
- **Sync log auto-cleanup** — the database keeps only the last 10 sync log entries per device automatically via a PostgreSQL trigger.

### Account deletion

- **Delete account** — the Settings page now has a working "Delete account" flow. Clicking it expands a warning panel that lists exactly what is lost (all synced data, paid plan access), requires typing `DELETE` to confirm, then calls `DELETE /users/me` which removes all data from the database and deletes the Supabase auth user immediately.
- **No grace period** — deletion is permanent and instant. The warning explicitly states that lifetime plan access is lost with no refund.
- **Legal pages updated** — Privacy Policy and GDPR page now correctly state that data is deleted immediately upon account deletion, not "within 30 days".

### Other

- **Overflow counter** — the account bar overflow button now reads "2 more" instead of "+2", and shows a tooltip with the exact count.

- **Cloud sync** — accounts are encrypted end-to-end on the device and synced across all your browsers. A recovery key is generated on first use; the server never sees your secrets unencrypted.
- **Google sign-in** — sign in with Google directly from the extension popup to enable sync.
- **Personal plan** — one-time $15 upgrade via Stripe unlocks cloud sync. Plan status reflects immediately in the extension and dashboard after payment.
- **Web dashboard** — new `/dashboard` with plan overview, last sync time, and billing management.
- **Browser compatibility strip** — the landing page now detects your browser and shows the right install button. Firefox and Safari are shown as "coming soon" with a Chrome fallback.
- **CI/CD pipelines** — automated checks for the API (fmt, clippy, tests, Docker build) and web (type-check, build) on every pull request.

### E2E test suite

- **E2E test suite** — Playwright tests cover the popup UI (setup screen, OTP display, accounts view, search), content script setup detection (overlay appears/disappears correctly), and the autofill flow (OTP field filled and highlighted via extension message). Tests run automatically on every pull request via GitHub Actions (`xvfb-run` for headed Chrome on Linux).

## v0.0.5

- **Vault list redesign** — the Vault tab now renders accounts as a compact accordion list sorted alphabetically. Each row shows only the colored avatar, name, and email; clicking a row expands it to reveal the full edit form while collapsing any previously open row. A search bar at the top filters by name or email in real time, with a live account counter that updates as you type.
- **Scalable account switcher** — replaced the horizontal scrolling tab bar with a chip + overflow pattern. The first three accounts appear as compact chips (colored avatar circle + name); a `+N` button reveals the rest. The overflow panel includes a live search that filters all accounts by name or email, making navigation fast regardless of vault size.
- **Sticky footer** — the bottom nav and ko-fi footer are always anchored to the bottom of the popup; a minimum height prevents the popup from collapsing below the home view's natural size.
- **Selective export** — clicking Export now shows a picker with all vault accounts (all selected by default). Uncheck any you don't want included before entering the backup password.
- **Selective import with merge** — after decrypting a backup, a picker lists every account in the file. Accounts already in the vault are shown dimmed with an "already in vault" badge and cannot be selected; new accounts are pre-checked. Only the checked accounts are added, so existing vault entries are never overwritten or removed.

## v0.0.4
- **Email per account** — each account now stores an optional email address, editable in the account settings form. When a QR code is detected on a setup page with a label like `Acme:alice@acme.test`, the email is extracted and pre-filled automatically.
- **Email shown in multi-account picker** — the same-domain picker overlay now shows the email as secondary text under each account name, making it easy to tell apart accounts like `alice@acme.test` vs `bob@acme.test`.
- **Vault nav rename + account card identity** — the "Accounts" nav tab is now labelled "Vault". Account cards in the Vault view now show the account name and email (when set) as the card title instead of the generic "Account N" label.
- **Multi-account picker for same-domain pages** — When two or more accounts are configured for the same site (e.g. work and personal GitHub), OTPilot now shows a floating picker overlay listing all matching accounts instead of silently filling the first one. Each row has **Fill** (auto-fill the OTP into the page) and **Copy** (copy the code to clipboard) buttons. Single-account behavior is unchanged.
- **Fix: overlay re-appearing after dismiss** — Closing the "Save account?" overlay via X or "Not now" no longer causes it to reappear immediately. The dismissed secret is now remembered in memory for the duration of the page session.
- **QR detection in modals** — OTPilot now detects 2FA setup QR codes that appear inside dynamically-injected modal dialogs (e.g. ko-fi, and other SPAs that open a setup flow after page load). A MutationObserver watches for DOM changes and re-runs detection when new content is added.
- **Fallback QR image scan** — QR detection no longer relies on `alt`/`src` keywords (`qr`, `otp`, `mfa`, etc.). When the keyword-filtered pass finds nothing, OTPilot now scans all visible images ≥ 80 px as a fallback, catching QR codes served with generic filenames or alt text.
- **Image load awareness** — When a newly-injected image hasn't finished loading, OTPilot waits for its `load` event before scanning, preventing missed detections due to timing.
- **Auto-fill in modals** — Auto-fill now triggers when an OTP input is injected into a modal after page load, not only on initial page load.
- **Lock button icon** — Replaced the closed-padlock icon with a power button icon, which better conveys "end session" without the ambiguity of a locked/unlocked state.

## v0.0.3
- **Automatic 2FA setup detection** — OTPilot detects `otpauth://` URIs on 2FA setup pages and offers to save the account via a floating in-page overlay. Works with URI-based detection (anchor tags, DOM text) and QR code image decoding via the browser's native `BarcodeDetector` API. No manual secret entry required.
- **In-page overlays** — Account suggestion prompts and unlock prompts are now floating cards injected directly into the page, similar to password manager overlays.
- **Inline master password entry** — When locked on a configured auto-fill page, OTPilot shows a password field on the page. Enter your master password to unlock and fill in one step.
- **Session-aware suggestions** — If locked when a setup page is detected, the overlay combines unlock + add into a single "Unlock & Add" step.
- **Polished toast notifications** — Toast messages now slide in from the right with a colored left-border accent instead of a full colored background.
- **Accounts / Settings split** — Nav renamed to Accounts (account management) and Settings (backup & restore). Save navigates back to Home with confirmation.
- **Eye button** — Secret field toggle in account cards now uses SVG icons with eye/eye-off state.
- Popup UI polish and layout improvements
- Obfuscate toggle for OTP code display
- Ko-fi footer

## v0.0.2
- Fixed auto-fill on pages that load OTP fields dynamically
- Improved URL pattern matching to strip protocol and path correctly

## v0.0.1
- Initial release
- Auto-fill and auto-submit TOTP codes on configured URLs
- Multiple accounts with URL pattern matching (wildcard support)
- Master password lock with 24h / 30-day sessions
- Encrypted backup and restore (AES-GCM + PBKDF2)
