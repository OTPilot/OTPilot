//! Transactional emails, sent through Resend.
//!
//! Every email shares one layout (`Mail::html`, the "code tile" design: logo,
//! a white card with the message, the key facts in a monospace tile like a
//! 2FA code, one button). Each email only fills in a `Mail`; the plain-text
//! version (`Mail::text`) goes along for clients that don't render HTML.

use chrono::{DateTime, Utc};
use std::{
    sync::{Arc, OnceLock},
    time::Duration,
};
use tokio::sync::{mpsc, Semaphore};

const SITE: &str = "https://otpilot.app";
const STORE_URL: &str =
    "https://chromewebstore.google.com/detail/otpilot/mbfpjhjhcmgcchnnnnjcdblkbjifgjpk";

/// What one email says; the layout is the same for all of them.
#[derive(Default)]
struct Mail {
    subject: String,
    /// Small label above the title.
    eyebrow: &'static str,
    title: String,
    paras: Vec<String>,
    /// Steps after the paragraphs: a bold lead, its text, and an optional
    /// picture (a path on the site, its alt text).
    steps: Vec<Step>,
    /// The steps go under the button, for emails with one thing to do first.
    cta_first: bool,
    /// Key facts shown in the code tile (label, value).
    details: Vec<(&'static str, String)>,
    cta: (&'static str, String),
    /// Small print under the button.
    footnote: Option<String>,
    /// A last line with a link: (text, link label, url).
    aside: Option<(&'static str, &'static str, String)>,
}

/// One step of a how-to email.
struct Step {
    lead: &'static str,
    text: String,
    /// (path on the site, alt text, width in px: at most the picture's own).
    image: Option<(&'static str, &'static str, u32)>,
}

/// Escapes text for HTML (every value that comes from a user goes through it).
fn esc(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(c),
        }
    }
    out
}

const FONT: &str = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const MONO: &str = "ui-monospace,SFMono-Regular,Menlo,Consolas,monospace";

impl Mail {
    fn html(&self) -> String {
        let paras: String = self
            .paras
            .iter()
            .map(|p| {
                format!(
                    r#"<p style="margin:0 0 14px;font:15px/1.6 {FONT};color:#475569;">{}</p>"#,
                    esc(p)
                )
            })
            .collect();
        let steps: String = self
            .steps
            .iter()
            .map(|st| {
                let image = st
                    .image
                    .map(|(path, alt, width)| {
                        format!(
                            r#"<img src="{SITE}{path}" width="{width}" alt="{alt}" style="display:block;width:100%;max-width:{width}px;height:auto;margin:10px 0 0;border:1px solid #e2e8f0;border-radius:10px;">"#,
                            path = esc(path),
                            alt = esc(alt),
                        )
                    })
                    .unwrap_or_default();
                format!(
                    r#"<div style="margin:0 0 22px;"><p style="margin:0;font:15px/1.6 {FONT};color:#475569;"><strong style="color:#0f172a;">{lead}</strong> {text}</p>{image}</div>"#,
                    lead = esc(st.lead),
                    text = esc(&st.text),
                )
            })
            .collect();
        let tile = if self.details.is_empty() {
            String::new()
        } else {
            let rows: String = self
                .details
                .iter()
                .enumerate()
                .map(|(i, (k, v))| {
                    format!(
                        r#"<p style="margin:{top} 0 0;font:11px {MONO};letter-spacing:.1em;text-transform:uppercase;color:#64748b;">{k}</p><p style="margin:2px 0 0;font:500 16px {MONO};color:#7dd3fc;word-break:break-word;">{v}</p>"#,
                        top = if i == 0 { "0" } else { "12px" },
                        k = esc(k),
                        v = esc(v),
                    )
                })
                .collect();
            format!(
                r#"<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:8px 0 24px;background:#0f172a;border-radius:10px;"><tr><td style="padding:18px 20px;">{rows}</td></tr></table>"#
            )
        };
        let small = |text: String| {
            format!(r#"<p style="margin:16px 0 0;font:13px/1.55 {FONT};color:#64748b;">{text}</p>"#)
        };
        let footnote = self
            .footnote
            .as_deref()
            .map(|f| small(esc(f)))
            .unwrap_or_default();
        let aside = self
            .aside
            .as_ref()
            .map(|(text, link, url)| {
                small(format!(
                    r#"{} <a href="{}" style="color:#0284c7;">{}</a>"#,
                    esc(text),
                    esc(url),
                    esc(link)
                ))
            })
            .unwrap_or_default();
        let footer_link = |url: &str, label: &str| {
            format!(
                r#"<a href="{SITE}{url}" style="color:#94a3b8;text-decoration:underline;">{label}</a>"#
            )
        };
        let button = format!(
            r#"<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="background:#0284c7;border-radius:8px;"><a href="{url}" style="display:block;padding:13px 20px;font:600 15px {FONT};color:#ffffff;text-decoration:none;">{label}</a></td></tr></table>"#,
            url = esc(&self.cta.1),
            label = esc(self.cta.0),
        );
        let body = if self.cta_first {
            format!(r#"{paras}{tile}{button}<div style="margin-top:24px;">{steps}</div>"#)
        } else {
            format!("{paras}{steps}{tile}\n{button}")
        };
        format!(
            r#"<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light only"><title>{subject}</title></head>
<body style="margin:0;padding:0;background:#f1f5f9;-webkit-text-size-adjust:100%;">
<div style="display:none;max-height:0;overflow:hidden;">{preheader}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f1f5f9;"><tr><td align="center" style="padding:32px 12px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:540px;">
<tr><td align="center" style="padding-bottom:20px;"><img src="{SITE}/logo.png" width="40" height="40" alt="OTPilot" style="border:0;display:block;"></td></tr>
<tr><td style="background:#ffffff;border:1px solid #e2e8f0;border-radius:14px;padding:32px 30px;">
<p style="margin:0 0 10px;font:500 12px {MONO};color:#0284c7;">— {eyebrow}</p>
<h1 style="margin:0 0 16px;font:700 22px/1.3 {FONT};color:#0f172a;">{title}</h1>
{body}
{footnote}{aside}
</td></tr>
<tr><td align="center" style="padding:20px 10px 0;font:12px/1.7 {FONT};color:#94a3b8;">OTPilot · 2FA codes and passwords in your browser<br>Questions? Reply to this email.<br>{home} · {settings} · {privacy}</td></tr>
</table></td></tr></table></body></html>"#,
            subject = esc(&self.subject),
            preheader = esc(self.paras.first().map(String::as_str).unwrap_or("")),
            eyebrow = esc(&self.eyebrow.to_lowercase()),
            title = esc(&self.title),
            home = footer_link("", "otpilot.app"),
            settings = footer_link("/dashboard/settings", "Account settings"),
            privacy = footer_link("/privacy", "Privacy"),
        )
    }

    fn text(&self) -> String {
        let mut out = format!("{}\n\n", self.title);
        for p in &self.paras {
            out.push_str(p);
            out.push_str("\n\n");
        }
        let steps: String = self
            .steps
            .iter()
            .map(|st| format!("{}\n\n", format!("{} {}", st.lead, st.text).trim_end()))
            .collect();
        if !self.cta_first {
            out.push_str(&steps);
        }
        for (k, v) in &self.details {
            out.push_str(&format!("{k}: {v}\n"));
        }
        if !self.details.is_empty() {
            out.push('\n');
        }
        out.push_str(&format!("{}: {}\n\n", self.cta.0, self.cta.1));
        if self.cta_first {
            out.push_str(&steps);
        }
        if let Some(f) = &self.footnote {
            out.push_str(f);
            out.push_str("\n\n");
        }
        if let Some((text, link, url)) = &self.aside {
            out.push_str(&format!("{text} {link}: {url}\n\n"));
        }
        out.push_str("Questions? Just reply to this email.\n— OTPilot");
        out
    }
}

/// Emails being sent at once, at most.
const MAX_SENDING: usize = 8;
/// Emails waiting their turn, at most. Past that (Resend down or very slow)
/// new ones are dropped with a warning rather than piling up in memory.
const MAX_WAITING: usize = 500;

struct Outgoing {
    key: String,
    body: serde_json::Value,
}

/// The queue to the sender task, started on first use: it takes one email at
/// a time off a bounded channel and sends up to `MAX_SENDING` at once.
fn outbox() -> &'static mpsc::Sender<Outgoing> {
    static OUTBOX: OnceLock<mpsc::Sender<Outgoing>> = OnceLock::new();
    OUTBOX.get_or_init(|| {
        let (tx, mut rx) = mpsc::channel::<Outgoing>(MAX_WAITING);
        tokio::spawn(async move {
            let client = reqwest::Client::new();
            let sending = Arc::new(Semaphore::new(MAX_SENDING));
            while let Some(mail) = rx.recv().await {
                let Ok(turn) = sending.clone().acquire_owned().await else {
                    return;
                };
                let client = client.clone();
                tokio::spawn(async move {
                    let sent = client
                        .post("https://api.resend.com/emails")
                        .bearer_auth(mail.key)
                        .timeout(Duration::from_secs(20))
                        .json(&mail.body)
                        .send()
                        .await;
                    if let Err(e) = sent {
                        tracing::warn!("[email] not sent: {e}");
                    }
                    drop(turn);
                });
            }
        });
        tx
    })
}

/// Queues one email for Resend: the request that caused it doesn't wait for
/// delivery. No-op when disabled or unconfigured. False only when the queue
/// was full and the email was dropped (a caller that claimed it can retry).
async fn send(enabled: bool, api_key: Option<&str>, from: &str, to: &str, mail: Mail) -> bool {
    if !enabled {
        tracing::debug!(
            "[email] not sent (SEND_EMAILS is off) — subject: {}",
            mail.subject
        );
        return true;
    }
    let Some(key) = api_key else {
        tracing::warn!("SEND_EMAILS=true but RESEND_API_KEY is not set — email skipped");
        return true;
    };
    let outgoing = Outgoing {
        key: key.to_string(),
        body: serde_json::json!({
            "from": from,
            "to":   [to],
            "subject": mail.subject,
            "html": mail.html(),
            "text": mail.text(),
        }),
    };
    if outbox().try_send(outgoing).is_err() {
        tracing::warn!("[email] queue full — dropped: {}", mail.subject);
        return false;
    }
    true
}

/// Team invitation. `recipient_has_account` picks the copy: existing users get a
/// direct accept link (and the invite shows in their extension); new users are
/// told to install the extension and sign up with this email (the invite is
/// accepted on their first sign-in).
#[allow(clippy::too_many_arguments)]
pub async fn send_team_invite_email(
    enabled: bool,
    api_key: Option<&str>,
    from: &str,
    to: &str,
    inviter: &str,
    team_name: &str,
    accept_url: &str,
    recipient_has_account: bool,
) {
    let details = vec![
        ("Team", team_name.to_string()),
        ("Invited by", inviter.to_string()),
        ("Expires", "in 48 hours".to_string()),
    ];
    let mail = if recipient_has_account {
        Mail {
            subject: format!("{inviter} invited you to \"{team_name}\" on OTPilot"),
            eyebrow: "Team invitation",
            title: format!("{inviter} invited you to {team_name}"),
            paras: vec![
                "Join the team to get the 2FA codes, logins and collections your teammates share with you, right in the extension.".into(),
                "You can also accept it from the OTPilot extension: the invitation is waiting there.".into(),
            ],
            details,
            cta: ("Accept invitation", accept_url.to_string()),
            ..Default::default()
        }
    } else {
        Mail {
            subject: "You've been invited to OTPilot".into(),
            eyebrow: "Team invitation",
            title: format!("{inviter} invited you to {team_name}"),
            paras: vec![
                "Install the OTPilot extension and create your account with this email address. The invitation is accepted when you sign in.".into(),
            ],
            details,
            cta: ("Get OTPilot", SITE.to_string()),
            ..Default::default()
        }
    };
    send(enabled, api_key, from, to, mail).await;
}

/// Notifies a recipient that a teammate shared a TOTP code with them (Team Lite).
pub async fn send_shared_code_email(
    enabled: bool,
    api_key: Option<&str>,
    from: &str,
    to: &str,
    sharer: &str,
    account_name: &str,
) {
    let mail = Mail {
        subject: format!("{sharer} shared a code with you on OTPilot"),
        eyebrow: "Shared with you",
        title: format!("{sharer} shared a 2FA code with you"),
        paras: vec![
            "Open the OTPilot extension. The code appears under \"Shared with you\" and refreshes every 30 seconds.".into(),
        ],
        details: vec![("Account", account_name.to_string())],
        cta: ("Open team", format!("{SITE}/dashboard/team")),
        ..Default::default()
    };
    send(enabled, api_key, from, to, mail).await;
}

fn role_label(role: &str) -> &'static str {
    match role {
        "manage" => "Can manage",
        "edit" => "Can edit",
        _ => "View only",
    }
}

/// A teammate added the recipient to a team collection. The collection's name
/// is encrypted end to end, so the email can't say which one.
pub async fn send_collection_added_email(
    enabled: bool,
    api_key: Option<&str>,
    from: &str,
    to: &str,
    adder: &str,
    team_name: &str,
    role: &str,
) {
    let mail = Mail {
        subject: format!("{adder} added you to a collection on OTPilot"),
        eyebrow: "Team collection",
        title: format!("{adder} added you to a shared collection"),
        paras: vec![
            "Open the OTPilot extension and go to the Team tab to see it. Its items show in your vault, tagged with the collection.".into(),
            "Collections are end-to-end encrypted, so its name only shows in the extension.".into(),
        ],
        details: vec![("Team", team_name.to_string()), ("Your role", role_label(role).to_string())],
        cta: ("Open team", format!("{SITE}/dashboard/team")),
        ..Default::default()
    };
    send(enabled, api_key, from, to, mail).await;
}

/// A teammate shared one of their items with the recipient directly. The
/// item is encrypted end to end, so the email can't say which one.
pub async fn send_item_shared_email(
    enabled: bool,
    api_key: Option<&str>,
    from: &str,
    to: &str,
    sharer: &str,
    team_name: &str,
    role: &str,
) {
    let mail = Mail {
        subject: format!("{sharer} shared an item with you on OTPilot"),
        eyebrow: "Shared with you",
        title: format!("{sharer} shared an item with you"),
        paras: vec![
            format!("It shows in your OTPilot vault as \"Shared · {sharer}\", and it fills in like your own logins."),
            "Shared items are end-to-end encrypted, so what was shared only shows in the extension.".into(),
        ],
        details: vec![("Team", team_name.to_string()), ("Access", role_label(role).to_string())],
        cta: ("Open team", format!("{SITE}/dashboard/team")),
        ..Default::default()
    };
    send(enabled, api_key, from, to, mail).await;
}

/// What the welcome email knows about the new account.
#[derive(Default)]
pub struct Welcome {
    /// It started with the Personal trial: the welcome then says so (one
    /// email, not a welcome plus a trial one).
    pub trial_ends: Option<DateTime<Utc>>,
    /// Signed up in the extension, so it has nothing to install.
    pub extension: bool,
    /// Signed up from a team invitation, already accepted.
    pub in_team: bool,
}

/// A new account.
pub async fn send_welcome_email(state: &crate::AppState, to: &str, about: Welcome) {
    let mail = welcome(about);
    #[cfg(all(test, feature = "db-tests"))]
    if let Some(mailbox) = &state.welcome_mailbox {
        mailbox.send((to.to_string(), mail.text())).unwrap();
        return;
    }
    send(
        state.send_emails,
        state.resend_api_key.as_deref(),
        &state.from_email,
        to,
        mail,
    )
    .await;
}

/// The three steps to get going, the same as on the dashboard.
fn setup_steps() -> Vec<Step> {
    let step = |lead, text: &str| Step {
        lead,
        text: text.into(),
        image: None,
    };
    vec![
        step("1. Add OTPilot to Chrome or Edge.", ""),
        step("2. Open it and sign in with this email.", ""),
        step(
            "3. Save your first login.",
            "Import your passwords, or sign in to any site and press Save.",
        ),
    ]
}

fn welcome(about: Welcome) -> Mail {
    let mut small = Vec::new();
    // Someone in a team has the team's plan: nothing about a trial.
    if !about.in_team {
        if let Some(ends) = about.trial_ends {
            small.push(format!(
                "You have Personal free until {}. No card.",
                long_date(ends)
            ));
            small.push(TRIAL_AFTER.to_string());
        }
        small.push("Working with others? You can add a team later.".to_string());
    }
    let mut steps = setup_steps();
    let (intro, cta) = if about.extension {
        // Only the step left, without its number.
        steps.drain(..2);
        steps[0].lead = "Save your first login.";
        (
            "Your account is ready and OTPilot is in your browser. One thing left:",
            ("Open your dashboard", format!("{SITE}/dashboard")),
        )
    } else {
        (
            "Your account is ready. OTPilot lives in your browser, so start there:",
            ("Add OTPilot to Chrome", STORE_URL.into()),
        )
    };
    Mail {
        subject: "Two minutes and your first login is saved".into(),
        eyebrow: "Welcome",
        title: "Two minutes and your first login is saved".into(),
        paras: vec![intro.into()],
        cta,
        cta_first: true,
        steps,
        footnote: (!small.is_empty()).then(|| small.join(" ")),
        ..Default::default()
    }
}

/// What happens when a trial ends, said in every trial email.
const TRIAL_AFTER: &str = "When the trial ends you go back to Free. Everything you saved is kept.";

fn long_date(at: DateTime<Utc>) -> String {
    at.format("%B %-d, %Y").to_string()
}

fn trial_details(ends: DateTime<Utc>) -> Vec<(&'static str, String)> {
    vec![
        ("Plan", "Personal (trial)".into()),
        ("Ends", long_date(ends)),
        ("Card", "None needed".into()),
    ]
}

/// An existing account started the Personal trial (from the extension or
/// the dashboard).
pub async fn send_trial_started_email(
    enabled: bool,
    api_key: Option<&str>,
    from: &str,
    to: &str,
    ends: DateTime<Utc>,
) {
    let mail = Mail {
        subject: "Sync is on: 30 days of Personal, free".into(),
        eyebrow: "Personal trial",
        title: "Your 30 days of sync start now".into(),
        paras: vec![
            "Your vault is encrypted on your device before it's uploaded, so we can't read it.".into(),
            "Install OTPilot in another browser and sign in with this email to get your codes there too.".into(),
        ],
        details: trial_details(ends),
        cta: ("Get OTPilot for another browser", STORE_URL.to_string()),
        footnote: Some(TRIAL_AFTER.into()),
        ..Default::default()
    };
    send(enabled, api_key, from, to, mail).await;
}

/// Whole days left until `ends`, rounded up (a trial ending in 48 h 30 min
/// has 3 days left).
fn days_left(ends: DateTime<Utc>, now: DateTime<Utc>) -> i64 {
    ((ends - now).num_minutes() + 1439).div_euclid(1440).max(1)
}

/// `trial::REMINDER_DAYS` before the trial ends.
pub async fn send_trial_reminder_email(
    enabled: bool,
    api_key: Option<&str>,
    from: &str,
    to: &str,
    ends: DateTime<Utc>,
) -> bool {
    send(enabled, api_key, from, to, trial_reminder(ends, Utc::now())).await
}

/// What Free changes, sync and AI agents alike: an email that says only sync
/// stops misleads whoever uses agents. The same for everyone: it never says
/// what their account holds or how much they use it.
fn trial_reminder(ends: DateTime<Utc>, now: DateTime<Utc>) -> Mail {
    let days = days_left(ends, now);
    let when = if days == 1 {
        "tomorrow".to_string()
    } else {
        format!("in {days} days")
    };
    let date = long_date(ends);
    let limit = crate::routes::agents::FREE_AGENT_USES;
    let (free_days, personal_days) = (crate::retention::FREE_DAYS, crate::retention::PERSONAL_DAYS);
    Mail {
        subject: format!("Your OTPilot trial ends {when}"),
        eyebrow: "Trial ending",
        title: format!("Your trial ends {when}"),
        paras: vec![
            format!("On {date} your account goes back to Free. Everything you saved stays on your devices, and filling passwords and 2FA codes keeps working."),
            format!("On Free, sync between your browsers pauses, AI agents get {limit} uses a month, and agent activity is kept for {free_days} days instead of {personal_days}."),
            "With Personal you keep sync on every browser and unlimited agent uses.".into(),
        ],
        details: vec![
            ("Trial ends", date),
            ("Personal", "$3/month or $30/year".into()),
        ],
        cta: ("Keep Personal", format!("{SITE}/dashboard/billing")),
        aside: Some(("Paying yearly?", "Two months free", format!("{SITE}/dashboard/billing"))),
        ..Default::default()
    }
}

/// The trial ended (the user is on Free again).
pub async fn send_trial_ended_email(
    enabled: bool,
    api_key: Option<&str>,
    from: &str,
    to: &str,
) -> bool {
    send(enabled, api_key, from, to, trial_ended()).await
}

fn trial_ended() -> Mail {
    let paras = vec![
        "Your trial ended and your account is back on Free. Everything stays on each device, with no limit on items, and your codes keep working. They just don't sync between browsers anymore.".to_string(),
        "On Free, AI agents get 1 agent and 10 uses a month.".to_string(),
        "Personal is $3 a month or $30 a year, for sync across your browsers and unlimited agent uses.".to_string(),
    ];
    let details = vec![
        ("Plan", "Free".to_string()),
        ("Sync", "Paused".into()),
        ("AI agents", "1 agent · 10 uses a month".into()),
    ];
    Mail {
        subject: "Your OTPilot trial ended".into(),
        eyebrow: "Trial ended",
        title: "Sync is paused".into(),
        paras,
        details,
        cta: ("Subscribe to Personal", format!("{SITE}/dashboard/billing")),
        footnote: Some(
            "Changes you make now stay on the device where you make them, until you subscribe."
                .into(),
        ),
        ..Default::default()
    }
}

/// Sent after a Free account spends its last use for the month.
pub async fn send_agent_limit_email(
    state: &crate::AppState,
    to: &str,
    renews_on: chrono::NaiveDate,
    billing_url: String,
    trial: bool,
) {
    let mail = agent_limit(renews_on, billing_url, trial);
    #[cfg(all(test, feature = "db-tests"))]
    if let Some(mailbox) = &state.agent_limit_mailbox {
        mailbox.send((to.to_string(), mail.text())).unwrap();
        return;
    }
    send(
        state.send_emails,
        state.resend_api_key.as_deref(),
        &state.from_email,
        to,
        mail,
    )
    .await;
}

/// `trial`: the account can still start the Personal trial, so it's offered
/// instead of the upgrade (`billing_url` has the button for both).
fn agent_limit(renews_on: chrono::NaiveDate, billing_url: String, trial: bool) -> Mail {
    let limit = crate::routes::agents::FREE_AGENT_USES;
    let days = crate::trial::TRIAL_DAYS;
    // A hard space: the day never wraps onto a line of its own.
    let until = renews_on.format("%B\u{a0}%-d").to_string();
    let title = format!("Your AI agents are paused until {until}");
    let unchanged = "Nothing else changes: your vault, autofill and 2FA codes keep working.";
    let (offer, cta, footnote) = if trial {
        (
            format!("Try Personal free for {days} days, no card needed: no limit for your agents, and your vault syncs between your browsers. They can go on as soon as you start it."),
            "Start my free trial",
            format!("{unchanged} After the trial, Personal is $3 a month or $30 a year, only if you subscribe."),
        )
    } else {
        (
            "With Personal they keep going, with no limit, and your vault syncs between your browsers. It's $3 a month or $30 a year.".into(),
            "Upgrade to Personal",
            unchanged.into(),
        )
    };
    Mail {
        subject: title.replace('\u{a0}', " "),
        eyebrow: "Free plan",
        title,
        paras: vec![
            format!("They used the {limit} uses Free includes each month, so they can't sign in or run commands with your accounts until then."),
            offer,
        ],
        details: vec![
            ("Uses this month", format!("{limit} of {limit}")),
            ("Back on", renews_on.format("%B %-d, %Y").to_string()),
        ],
        cta: (cta, billing_url),
        footnote: Some(footnote),
        ..Default::default()
    }
}

/// `trial::OFFER_AFTER_DAYS` after a trial ended unsubscribed: 50% off the
/// first year (the Stripe coupon the annual checkout applies until `until`).
pub async fn send_trial_offer_email(
    enabled: bool,
    api_key: Option<&str>,
    from: &str,
    to: &str,
    until: DateTime<Utc>,
) -> bool {
    send(enabled, api_key, from, to, trial_offer(until)).await
}

fn trial_offer(until: DateTime<Utc>) -> Mail {
    let date = long_date(until);
    Mail {
        subject: "Half price on your first year of OTPilot Personal".into(),
        eyebrow: "An offer for you",
        title: "A year of Personal for $15".into(),
        paras: vec![
            "Your trial ended a week ago. If sync across your browsers or unlimited AI agent uses were useful, your first year of Personal is half price.".into(),
            format!("The discount is applied for you when you choose yearly on the billing page, until {date}. No code to enter."),
        ],
        details: vec![
            ("First year", "$15 (instead of $30)".into()),
            ("Then", "$30/year · cancel anytime".into()),
            ("Until", date),
        ],
        cta: ("Get 50% off", format!("{SITE}/dashboard/billing?offer=1")),
        footnote: Some(format!("Staying on Free is fine too: everything you saved keeps working on each device, with {} AI agent uses a month.", crate::routes::agents::FREE_AGENT_USES)),
        ..Default::default()
    }
}

/// Getting started, sent once from 3 days after signing up to someone with at
/// most one item (without the extension, a day after): how to add a login, a 2FA code, import, and connect an AI
/// agent. Never says what their vault holds. `extension`: whether a device of
/// theirs ever signed in (else it's only about installing it); `trial_until`:
/// the Personal trial's end, while it runs.
pub async fn send_getting_started_email(
    state: &crate::AppState,
    to: &str,
    extension: bool,
    trial_until: Option<DateTime<Utc>>,
) -> bool {
    let mail = getting_started(extension, trial_until);
    #[cfg(all(test, feature = "db-tests"))]
    if let Some(mailbox) = &state.activation_mailbox {
        return mailbox.send((to.to_string(), mail.text())).is_ok();
    }
    send(
        state.send_emails,
        state.resend_api_key.as_deref(),
        &state.from_email,
        to,
        mail,
    )
    .await
}

/// No device ever signed in: only how to get the extension, in the same
/// order as the welcome, without the rest of the tour.
fn getting_started_install(trial_until: Option<DateTime<Utc>>) -> Mail {
    let mut footnote =
        "If anything isn't clear, just reply: I read every email. — Alberto".to_string();
    if let Some(until) = trial_until {
        footnote = format!(
            "Your Personal trial runs until {}. {footnote}",
            long_date(until)
        );
    }
    Mail {
        subject: "Add OTPilot to Chrome to get started".into(),
        eyebrow: "Getting started",
        title: "Start by adding OTPilot to Chrome".into(),
        paras: vec![
            "I'm Alberto, I build OTPilot. It works inside your browser, so that's the first step."
                .into(),
        ],
        cta: ("Add OTPilot to Chrome", STORE_URL.into()),
        cta_first: true,
        steps: setup_steps(),
        footnote: Some(footnote),
        // We can't know whether they removed it: only offer it.
        aside: Some(("Removed it?", "Install it again", STORE_URL.into())),
        ..Default::default()
    }
}

fn getting_started(extension: bool, trial_until: Option<DateTime<Utc>>) -> Mail {
    if !extension {
        return getting_started_install(trial_until);
    }
    let paras =
        vec!["I'm Alberto, I build OTPilot. Here are the quickest ways to get going.".to_string()];
    let steps = vec![
        Step {
            lead: "Add your first login.",
            text: "Sign in to any site as usual: OTPilot offers to save the login, and fills it next time.".into(),
            image: Some(("/email/login.png", "OTPilot offering to save a login after signing in", 480)),
        },
        Step {
            lead: "Add a 2FA code.",
            text: "When a site shows you a 2FA QR code (GitHub, Google, Stripe…), OTPilot spots it and offers to save it. From then on it fills the code when you sign in, no phone needed.".into(),
            image: Some(("/email/2fa.png", "OTPilot filling a 2FA code on a sign-in page", 480)),
        },
        Step {
            lead: "Bring everything at once.",
            text: "Export a CSV from your current password manager (Chrome, Bitwarden, 1Password, LastPass, Dashlane…) and import it in OTPilot: Settings → From a password manager.".into(),
            image: None,
        },
        Step {
            lead: "Let your AI agents sign in.",
            text: "Using Claude, Codex or Cursor? OTPilot lets them sign in to your accounts, 2FA included, without handing them the password or the code. You approve each agent and each account. Tell your agent: \"Set up OTPilot by following otpilot.app/agent-setup/prompt.md\".".into(),
            image: Some(("/email/agents.png", "OTPilot asking you to allow Claude Code to sign in to an account", 374)),
        },
    ];
    let details = trial_until
        .map(|until| {
            vec![
                ("Personal trial until", long_date(until)),
                ("Includes", "Sync across your devices".into()),
            ]
        })
        .unwrap_or_default();
    Mail {
        subject: "Getting started with OTPilot: your first login, 2FA code and AI agent".into(),
        eyebrow: "Getting started",
        title: "Your first login, 2FA code and AI agent".into(),
        paras,
        steps,
        details,
        cta: (
            "Connect an AI agent",
            format!("{SITE}/2fa-for-ai-agents#setup"),
        ),
        footnote: Some("If anything isn't clear, just reply: I read every email. — Alberto".into()),
        ..Default::default()
    }
}

/// Sent when a user subscribes to the Personal (cloud sync) plan.
pub async fn send_personal_subscription_email(
    enabled: bool,
    api_key: Option<&str>,
    from: &str,
    to: &str,
) {
    let mail = Mail {
        subject: "You're on OTPilot Personal".into(),
        eyebrow: "Personal plan",
        title: "Thanks for subscribing to Personal".into(),
        paras: vec![
            "Your vault now syncs across all your devices, end-to-end encrypted, with no limit on passwords and notes. Sign in to the extension on any browser and it follows you.".into(),
            "Your subscription renews automatically. You can cancel anytime from the billing page.".into(),
        ],
        cta: ("Manage your devices", format!("{SITE}/dashboard/devices")),
        aside: Some((
            "Receipts and cancellation are on the billing page.",
            "Billing",
            format!("{SITE}/dashboard/billing"),
        )),
        ..Default::default()
    };
    send(enabled, api_key, from, to, mail).await;
}

/// 1.x one-time purchase (a checkout started before 2.0 can still complete).
pub async fn send_personal_upgrade_email(
    enabled: bool,
    api_key: Option<&str>,
    from: &str,
    to: &str,
) {
    let mail = Mail {
        subject: "You're on OTPilot Personal".into(),
        eyebrow: "Personal plan",
        title: "Thanks for upgrading to Personal".into(),
        paras: vec![
            "Your vault now syncs across all your devices, end-to-end encrypted. Sign in to the extension on any browser and it follows you.".into(),
            "It's a one-time payment: nothing recurring.".into(),
        ],
        cta: ("Manage your devices", format!("{SITE}/dashboard/devices")),
        aside: Some((
            "Your receipt is on the billing page.",
            "Billing",
            format!("{SITE}/dashboard/billing"),
        )),
        ..Default::default()
    };
    send(enabled, api_key, from, to, mail).await;
}

/// What happened to the master password recovery copy.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum RecoveryEvent {
    On,
    Replaced,
    Off,
    Downloaded,
    /// Another computer asked for the one-time-code transfer of the vault key.
    Transfer,
}

/// A security notice about the recovery copy. Never carries a secret;
/// `device` is the browser's own description of itself.
pub async fn send_recovery_email(
    state: &crate::AppState,
    to: &str,
    event: RecoveryEvent,
    device: Option<&str>,
) {
    let mail = recovery(event, device);
    #[cfg(all(test, feature = "db-tests"))]
    if let Some(mailbox) = &state.recovery_mailbox {
        mailbox
            .send((to.to_string(), format!("{}\n{}", mail.subject, mail.text())))
            .unwrap();
        return;
    }
    send(
        state.send_emails,
        state.resend_api_key.as_deref(),
        &state.from_email,
        to,
        mail,
    )
    .await;
}

fn recovery(event: RecoveryEvent, device: Option<&str>) -> Mail {
    let (title, paras): (&str, Vec<&str>) = match event {
        RecoveryEvent::On => (
            "A master password recovery copy was saved",
            vec![
                "OTPilot now keeps a copy of your vault key, encrypted with your master password, to recover your synced vault with your account and that password. Your master password is never sent to us.",
                "Anyone who gets the copy can try passwords against it. A long password used nowhere else lowers that risk; it doesn't remove it.",
            ],
        ),
        RecoveryEvent::Replaced => (
            "Your recovery copy was replaced",
            vec![
                "Master password recovery now uses the master password of the browser below, as it was when this copy was saved.",
            ],
        ),
        RecoveryEvent::Off => (
            "Your recovery copy was deleted",
            vec![
                "The copy of your vault key kept for master password recovery was deleted. That doesn't affect a copy someone already downloaded.",
            ],
        ),
        RecoveryEvent::Downloaded => (
            "Your recovery copy was downloaded",
            vec![
                "Someone signed in to your account downloaded the encrypted copy of your vault key, to recover it with your master password.",
                "It can't be opened without that password, but passwords can be tried against it offline.",
                "If this wasn't you: secure your email account, disconnect devices you don't know, change your master password to one you use nowhere else, and change your important passwords. None of this cancels a copy already downloaded.",
            ],
        ),
        RecoveryEvent::Transfer => (
            "A computer started setting up with your account",
            vec![
                "Someone signed in to your account started setting up a computer with a one-time code.",
                "It can't be opened without the code. If this wasn't you: secure your email account and disconnect devices you don't know.",
                "If you gave the code to anyone, they can open your vault: change your important passwords now. Cancelling the code or disconnecting devices doesn't undo that.",
            ],
        ),
    };
    Mail {
        subject: format!("OTPilot: {}", title.to_lowercase()),
        eyebrow: "Security notice",
        title: title.into(),
        paras: paras.into_iter().map(String::from).collect(),
        details: device
            .map(|d| vec![("Browser", d.to_string())])
            .unwrap_or_default(),
        cta: ("Review your devices", format!("{SITE}/dashboard/devices")),
        // The transfer notice already says it in full.
        footnote: (event != RecoveryEvent::Transfer).then(|| {
            "If this wasn't you, secure your email account and disconnect devices you don't know."
                .into()
        }),
        ..Default::default()
    }
}

/// Sent when a new device connects to an existing account (security notice).
pub async fn send_new_device_email(
    enabled: bool,
    api_key: Option<&str>,
    from: &str,
    to: &str,
    device_name: &str,
    plan: &str,
    setup_code: bool,
) {
    send(
        enabled,
        api_key,
        from,
        to,
        new_device(device_name, plan, setup_code),
    )
    .await;
}

/// It goes out when the browser registers, before anyone enters the recovery
/// key there: it never says the vault synced. No key is ever in it (the server
/// doesn't have one).
fn new_device(device_name: &str, plan: &str, setup_code: bool) -> Mail {
    if plan == "free" {
        Mail {
            subject: "A new device connected to your OTPilot account".into(),
            eyebrow: "Security notice",
            title: "A new browser connected to your account".into(),
            paras: vec![
                "With the Personal plan your vault syncs across all your devices, end-to-end encrypted, for $3/month or $30/year.".into(),
            ],
            details: vec![("Device", device_name.to_string())],
            cta: ("See plans", format!("{SITE}/dashboard/billing")),
            footnote: Some("If this wasn't you, review your devices from the dashboard.".into()),
            ..Default::default()
        }
    } else {
        Mail {
            subject: "New device connected to OTPilot".into(),
            eyebrow: "Security notice",
            title: "A new device connected to your account".into(),
            paras: vec![
                if setup_code {
                    "If your saved logins don't show up in that browser, there is one step left. On a computer where OTPilot already works, open OTPilot → Sync → Set up another computer. In the new browser, open Sync, type the code it shows, enter that browser's master password and choose Set up. Only type a code you're reading on your own computer.".into()
                } else {
                    "If your saved logins don't show up in that browser, there is one step left. On a device where OTPilot already works, open OTPilot → Sync → Show recovery key. In the new browser, open Sync, paste the key, enter that browser's master password and choose Restore accounts.".into()
                },
                if setup_code {
                    "Don't see that button? Update OTPilot there, or open Sync → Show recovery key, then choose Use your recovery key in the new browser, paste it and choose Restore accounts.".into()
                } else {
                    "Don't have the other device with you? Use the recovery key you saved, or your Emergency Kit. If you turned on recovery with your master password, Sync also offers that.".into()
                },
                if setup_code {
                    "Don't have the other computer with you? Use the recovery key you saved, or your Emergency Kit. If you turned on recovery with your master password, Sync also offers that. OTPilot doesn't have your recovery key and can't recover it. We will never ask you for it or for a setup code.".into()
                } else {
                    "OTPilot doesn't have your recovery key and can't recover it. We will never ask you for it by email.".into()
                },
            ],
            details: vec![("Device", device_name.to_string())],
            cta: ("Review your devices", format!("{SITE}/dashboard/devices")),
            footnote: Some(
                "If this wasn't you, disconnect the device and change your master password.".into(),
            ),
            ..Default::default()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> Mail {
        Mail {
            subject: "Hi <there>".into(),
            eyebrow: "Team invitation",
            title: "Eve <script> invited you".into(),
            paras: vec!["One & two".into()],
            details: vec![("Team", "\"Acme\" <ops>".into())],
            cta: (
                "Accept invitation",
                "https://otpilot.app/teams/accept/abc?x=1&y=2".into(),
            ),
            ..Default::default()
        }
    }

    #[test]
    fn new_device_with_sync_explains_the_recovery_key_step() {
        for plan in ["personal", "team_lite", "team_pro"] {
            let mail = new_device("Chrome on <Mac>", plan, false);
            for body in [mail.text(), mail.html()] {
                assert!(!body.contains("synced your"), "{body}");
                // Off: nothing about a button the published extension lacks.
                assert!(!body.contains("Set up another computer"), "{body}");
                assert!(!body.contains("setup code"), "{body}");
                for said in [
                    "Sync → Show recovery key",
                    "Restore accounts",
                    "master password",
                    "Emergency Kit",
                    "have your recovery key",
                    "never ask you for it by email",
                    "wasn",
                ] {
                    assert!(body.contains(said), "{said}: {body}");
                }
            }
            assert!(mail.html().contains("Chrome on &lt;Mac&gt;"));
        }
    }

    #[test]
    fn new_device_with_the_setup_code_gives_those_steps_first() {
        let text = new_device("Chrome on Mac", "personal", true).text();
        let code = text.find("Sync → Set up another computer").unwrap();
        assert!(code < text.find("Show recovery key").unwrap(), "{text}");
        for said in [
            "reading on your own computer",
            "Use your recovery key",
            "Emergency Kit",
            "or for a setup code",
        ] {
            assert!(text.contains(said), "{said}: {text}");
        }
    }

    #[test]
    fn new_device_on_free_promises_no_sync_steps() {
        let mail = new_device("Chrome on Mac", "free", true);
        for body in [mail.text(), mail.html()] {
            assert!(body.contains("With the Personal plan"), "{body}");
            assert!(body.contains("review your devices"), "{body}");
            assert!(!body.contains("recovery key"), "{body}");
        }
    }

    #[test]
    fn getting_started_mockup() {
        let Ok(dir) = std::env::var("MOCKUP_DIR") else {
            return;
        };
        let until = chrono::Utc::now() + chrono::Duration::days(27);
        std::fs::write(
            format!("{dir}/with-extension.html"),
            getting_started(true, Some(until)).html(),
        )
        .unwrap();
        std::fs::write(
            format!("{dir}/no-extension.html"),
            getting_started(false, Some(until)).html(),
        )
        .unwrap();
        std::fs::write(
            format!("{dir}/with-extension.txt"),
            getting_started(true, None).text(),
        )
        .unwrap();
    }

    #[test]
    fn the_limit_email_says_when_uses_come_back_in_both_variants() {
        let renews = chrono::NaiveDate::from_ymd_opt(2027, 1, 1).unwrap();
        let billing = format!("{SITE}/dashboard/billing");
        for (trial, name, cta) in [
            (false, "agent-limit", "Upgrade to Personal"),
            (true, "agent-limit-trial", "Start my free trial"),
        ] {
            let mail = agent_limit(renews, billing.clone(), trial);
            assert_eq!(mail.subject, "Your AI agents are paused until January 1");
            assert_eq!(mail.title, "Your AI agents are paused until January\u{a0}1");
            let (html, text) = (mail.html(), mail.text());
            for body in [&html, &text] {
                assert!(body.contains("January 1, 2027"));
                assert!(body.contains("10 of 10"));
                assert!(body.contains(cta));
                assert!(body.contains(&billing));
                assert!(body.contains("keep working."));
                assert_eq!(body.contains("trial"), trial, "{body}");
            }
            if let Ok(dir) = std::env::var("MOCKUP_DIR") {
                std::fs::write(format!("{dir}/{name}.html"), html).unwrap();
                std::fs::write(format!("{dir}/{name}.txt"), text).unwrap();
            }
        }
    }

    #[test]
    fn getting_started_never_mentions_a_count_and_picks_its_button() {
        let with = getting_started(true, None);
        assert!(with.cta.1.ends_with("/2fa-for-ai-agents#setup"));
        assert!(with.details.is_empty());
        let until = DateTime::parse_from_rfc3339("2026-12-27T00:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let trial = getting_started(true, Some(until));
        assert!(trial
            .details
            .iter()
            .any(|(k, v)| *k == "Personal trial until" && v.contains("December 27, 2026")));
        for mail in [&with, &trial] {
            let said = mail
                .paras
                .iter()
                .chain(mail.steps.iter().map(|st| &st.text))
                .chain(mail.details.iter().map(|(_, v)| v));
            assert!(said
                .clone()
                .all(|t| !t.contains("0 item") && !t.contains("1 item") && !t.contains("empty")));
            assert!(mail.html().contains("/email/login.png"));
            assert!(mail.html().contains("max-width:374px"));
        }
        assert!(with.text().contains("Add your first login."));
    }

    #[test]
    fn getting_started_without_the_extension_is_only_about_installing_it() {
        let until = DateTime::parse_from_rfc3339("2026-12-27T00:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let mail = getting_started(false, Some(until));
        assert!(mail.cta.1.contains("chromewebstore.google.com"));
        assert_eq!(mail.steps.len(), 3);
        assert!(mail.details.is_empty());
        assert!(!mail.html().contains("/email/"));
        assert!(!mail.text().contains("AI agent"));
        assert!(mail.text().contains("until December 27, 2026"));
        for body in [mail.text(), mail.html()] {
            assert!(body.contains("Removed it?") && body.contains("Install it again"));
        }
        assert!(!getting_started(true, None).text().contains("Removed it?"));
        assert!(!getting_started(false, None).text().contains("trial"));
    }

    #[test]
    fn the_welcome_email_asks_for_one_thing_then_the_three_steps() {
        let until = DateTime::parse_from_rfc3339("2027-01-23T12:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let mail = welcome(Welcome {
            trial_ends: Some(until),
            ..Default::default()
        });
        assert_eq!(mail.subject, "Two minutes and your first login is saved");
        for body in [mail.html(), mail.text()] {
            let at = |part: &str| {
                body.find(part)
                    .unwrap_or_else(|| panic!("missing {part}: {body}"))
            };
            // Button, the steps in order, the trial last.
            let order = [
                at(STORE_URL),
                at("1. Add OTPilot to Chrome or Edge."),
                at("2. Open it and sign in with this email."),
                at("3. Save your first login."),
                at("free until January 23, 2027"),
            ];
            assert!(order.is_sorted(), "{order:?}");
            assert!(!body.contains("Your dashboard"));
        }
        let free = welcome(Welcome::default()).text();
        assert!(!free.contains("trial") && !free.contains("free until"));
        assert!(free.contains("You can add a team later."));
        if let Ok(dir) = std::env::var("MOCKUP_DIR") {
            std::fs::write(format!("{dir}/welcome.html"), mail.html()).unwrap();
            std::fs::write(
                format!("{dir}/getting-started-install.html"),
                getting_started(false, Some(until)).html(),
            )
            .unwrap();
        }
    }

    #[test]
    fn the_welcome_email_from_the_extension_has_nothing_to_install() {
        let mail = welcome(Welcome {
            extension: true,
            ..Default::default()
        });
        assert_eq!(mail.steps.len(), 1);
        assert!(mail.cta.1.ends_with("/dashboard"));
        for body in [mail.html(), mail.text()] {
            assert!(body.contains("Save your first login."));
            assert!(!body.contains("Add OTPilot to") && !body.contains(STORE_URL));
            assert!(!body.contains("sign in with this email") && !body.contains("3. "));
        }
    }

    #[test]
    fn the_welcome_email_to_an_invited_member_talks_of_no_team_later_or_free() {
        let text = welcome(Welcome {
            trial_ends: Some(Utc::now()),
            in_team: true,
            ..Default::default()
        })
        .text();
        assert!(!text.contains("Personal free until"));
        assert!(!text.contains("add a team later"));
        assert!(!text.contains("back to Free"));
        assert!(text.contains("Add OTPilot to Chrome"));
        assert!(welcome(Welcome {
            in_team: true,
            ..Default::default()
        })
        .footnote
        .is_none());
    }

    #[test]
    fn html_escapes_every_value() {
        let html = sample().html();
        assert!(!html.contains("<script>"));
        assert!(html.contains("Eve &lt;script&gt; invited you"));
        assert!(html.contains("&quot;Acme&quot; &lt;ops&gt;"));
        assert!(html.contains("One &amp; two"));
        assert!(html.contains("accept/abc?x=1&amp;y=2"));
        assert!(html.contains("— team invitation"));
    }

    #[test]
    fn days_left_rounds_up() {
        let now = Utc::now();
        assert_eq!(days_left(now + chrono::Duration::hours(50), now), 3);
        assert_eq!(days_left(now + chrono::Duration::hours(72), now), 3);
        assert_eq!(days_left(now + chrono::Duration::hours(5), now), 1);
        assert_eq!(
            days_left(now + chrono::Duration::minutes(48 * 60 + 30), now),
            3
        );
        assert_eq!(
            days_left(now + chrono::Duration::minutes(24 * 60 + 30), now),
            2
        );
    }

    #[test]
    fn the_offer_links_to_billing_and_says_until_when() {
        let until = DateTime::parse_from_rfc3339("2026-03-09T12:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let mail = trial_offer(until);
        assert!(mail.cta.1.ends_with("/dashboard/billing?offer=1"));
        assert!(mail.paras[1].contains("March 9, 2026"));
        assert!(mail.html().contains("$15 (instead of $30)"));
    }

    #[test]
    fn the_reminder_says_everything_free_changes_and_nothing_about_the_vault() {
        let now = Utc::now();
        let mail = trial_reminder(now + chrono::Duration::hours(71), now);
        assert_eq!(mail.subject, "Your OTPilot trial ends in 3 days");
        let text = mail.text();
        assert!(text.contains("sync between your browsers pauses"));
        assert!(text.contains("AI agents get 10 uses a month"));
        assert!(text.contains("kept for 7 days instead of 30"));
        assert!(text.contains("unlimited agent uses"));
        assert!(!text.contains("Only sync"));
        assert!(!text.contains("items") && !text.contains("Synced"));

        let tomorrow = trial_reminder(now + chrono::Duration::hours(20), now);
        assert_eq!(tomorrow.title, "Your trial ends tomorrow");
    }

    #[test]
    fn the_ended_email_has_no_item_limit() {
        let mail = trial_ended();
        assert!(mail.paras[0].contains("no limit on items"));
        assert!(mail.paras[1].contains("10 uses a month"));
        assert!(mail.paras[2].contains("$3 a month or $30 a year"));
        assert!(!mail.details.iter().any(|(k, _)| *k == "Items"));
        assert!(!mail.paras.iter().any(|p| p.contains("50")));
    }

    #[test]
    fn text_carries_the_details_and_the_link() {
        let text = sample().text();
        assert!(text.starts_with("Eve <script> invited you\n\nOne & two\n\n"));
        assert!(text.contains("Team: \"Acme\" <ops>\n"));
        assert!(text.contains("Accept invitation: https://otpilot.app/teams/accept/abc?x=1&y=2"));
    }

    #[test]
    fn recovery_notices_promise_nothing_and_carry_the_advice() {
        use RecoveryEvent::*;
        for event in [On, Replaced, Off, Downloaded, Transfer] {
            let mail = recovery(event, Some("Chrome on <Mac>"));
            for body in [mail.text(), mail.html()] {
                assert!(!body.contains("Start fresh"), "{body}");
                assert!(body.contains("secure your email account"), "{body}");
            }
            assert!(mail.html().contains("Chrome on &lt;Mac&gt;"));
        }
        let transfer = recovery(Transfer, None).text();
        for said in [
            "If you gave the code to anyone",
            "they can open your vault",
            "change your important passwords now",
            "doesn't undo that",
        ] {
            assert!(transfer.contains(said), "{said}: {transfer}");
        }
        let downloaded = recovery(Downloaded, None).text();
        for said in [
            "disconnect devices",
            "change your master password",
            "important passwords",
            "already downloaded",
        ] {
            assert!(downloaded.contains(said), "{said}");
        }
    }
}
