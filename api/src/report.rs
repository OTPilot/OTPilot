//! What may reach Sentry: error reports with nothing that identifies a user
//! or carries their data. Every event goes through `scrub_event`; text from
//! a client (an agent's tool error) through `scrub` first as well.
use regex::Regex;
use std::sync::LazyLock;

static RULES: LazyLock<Vec<(Regex, &'static str)>> = LazyLock::new(|| {
    vec![
        // Quoted text: account names, field names, typed values.
        (Regex::new(r#""[^"\n]{0,200}"|“[^”\n]{0,200}”|'[^'\n]{1,200}'"#).unwrap(), "\"…\""),
        (Regex::new(r"[a-z][a-z0-9+.-]*://\S+").unwrap(), "<url>"),
        (Regex::new(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}").unwrap(), "<email>"),
        (Regex::new(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}").unwrap(), "<id>"),
        (Regex::new(r"otpa_[A-Za-z0-9_-]+").unwrap(), "<token>"),

        (Regex::new(r"(?:[A-Za-z]:\\|/)(?:[^\s/\\]+[/\\])+[^\s/\\]*").unwrap(), "<path>"),
        (Regex::new(r"\b(?:[a-z0-9-]+\.)+(?:com|net|org|io|app|dev|co|gov|edu|ai|me|so|sh|xyz|cloud|[a-z]{2})\b").unwrap(), "<host>"),
        // Long digit runs: codes, phone numbers, card numbers.
        (Regex::new(r"\d{6,}").unwrap(), "<n>"),
    ]
});

/// Text with what could identify someone or carry their data replaced, cut to 300.
pub fn scrub(text: &str) -> String {
    // Quoted text, URLs and emails first (RULES[..3]), then prefixed ids,
    // then the rest (ids, tokens, paths, hosts, long numbers).
    let mut out = text.to_string();
    for (re, with) in RULES.iter().take(3) {
        out = re.replace_all(&out, *with).into_owned();
    }
    // Prefixed ids and keys, after the emails: Stripe's always (sub_, cus_,
    // cs_, pi_, whsec_…); any other prefix only with a digit in it, so a
    // table or constraint name (agent_usage_daily) stays readable.
    static PREFIXED: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\b([a-z]{2,8})_[A-Za-z0-9_]{8,}\b").unwrap());
    const STRIPE: [&str; 20] = [
        "acct", "ba", "card", "ch", "cs", "cus", "evt", "in", "ii", "pi", "pm", "po", "price",
        "prod", "re", "seti", "si", "sub", "txn", "whsec",
    ];
    out = PREFIXED
        .replace_all(&out, |c: &regex::Captures| {
            let p = &c[1];
            let stripe = STRIPE.contains(&p)
                || p.starts_with("sk")
                || p.starts_with("rk")
                || p.starts_with("pk");
            if stripe || c[0].bytes().any(|b| b.is_ascii_digit()) {
                "<ref>".to_string()
            } else {
                c[0].to_string()
            }
        })
        .into_owned();
    for (re, with) in RULES.iter().skip(3) {
        out = re.replace_all(&out, *with).into_owned();
    }
    out.chars().take(300).collect()
}

/// Kinds of agent errors Sentry may see: a fixed set, so nothing a client
/// writes reaches it (anything else is `other`).
const ERROR_KINDS: [&str; 18] = [
    "TimeoutError",
    "TypeError",
    "RangeError",
    "ReferenceError",
    "SyntaxError",
    "NoSessionDir",
    "browserType.launch",
    "page.goto",
    "page.waitForURL",
    "locator.fill",
    "locator.click",
    "locator.press",
    "ENOENT",
    "EACCES",
    "EPERM",
    "ECONNREFUSED",
    "ENOTFOUND",
    "ETIMEDOUT",
];

/// The kind of an agent's error, for Sentry: one of `ERROR_KINDS` found at
/// the start of the text (or a system code anywhere in it), else `other`.
pub fn error_kind(detail: &str) -> &'static str {
    let d = detail.trim_start();
    ERROR_KINDS
        .iter()
        .find(|k| d.starts_with(**k) && !d[k.len()..].starts_with(|c: char| c.is_alphanumeric()))
        .or_else(|| {
            ERROR_KINDS
                .iter()
                .filter(|k| k.starts_with('E') && k.chars().all(|c| c.is_ascii_uppercase()))
                .find(|k| {
                    d.split(|c: char| !c.is_ascii_alphanumeric())
                        .any(|w| w == **k)
                })
        })
        .copied()
        .unwrap_or("other")
}

/// Events sent per hour, whatever raised them: the plan's quota is never spent
/// by one runaway error.
const EVENTS_PER_HOUR: u32 = 100;
static BUDGET: std::sync::Mutex<Option<(std::time::Instant, u32)>> = std::sync::Mutex::new(None);

fn within_budget() -> bool {
    let now = std::time::Instant::now();
    let mut b = BUDGET.lock().unwrap_or_else(|p| p.into_inner());
    let (start, n) = b.get_or_insert((now, 0));
    if now.duration_since(*start) > std::time::Duration::from_secs(3600) {
        *start = now;
        *n = 0;
    }
    *n += 1;
    *n <= EVENTS_PER_HOUR
}

/// Contexts that describe the server, kept.
const KEEP_CONTEXTS: [&str; 3] = ["os", "rust", "runtime"];

/// `before_send`: a new event built from allowed fields only — its id, time,
/// level, release, environment, the server's contexts, the message and the
/// exceptions' type, scrubbed value and stack (code locations) — within the
/// hourly budget. Request, user, server name, extras, tags, breadcrumbs,
/// mechanism data and tracing fields never go.
pub fn scrub_event(
    event: sentry::protocol::Event<'static>,
) -> Option<sentry::protocol::Event<'static>> {
    use sentry::protocol::{Event, Exception, LogEntry, Values};
    if !within_budget() {
        return None;
    }
    let mut contexts = event.contexts.clone();
    contexts.retain(|k, _| KEEP_CONTEXTS.contains(&k.as_str()));
    Some(Event {
        event_id: event.event_id,
        timestamp: event.timestamp,
        level: event.level,
        platform: event.platform,
        release: event.release,
        environment: event.environment,
        sdk: event.sdk,
        contexts,
        message: event.message.as_deref().map(scrub),
        logentry: event.logentry.map(|l| LogEntry {
            message: scrub(&l.message),
            params: vec![],
        }),
        exception: Values {
            values: event
                .exception
                .values
                .into_iter()
                .map(|e| Exception {
                    ty: e.ty,
                    value: e.value.as_deref().map(scrub),
                    stacktrace: e.stacktrace,
                    ..Default::default()
                })
                .collect(),
        },
        ..Default::default()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scrub_removes_what_identifies_someone() {
        let s = scrub(
            r#"deleting user row 3f2c1a9e-1b2c-4d5e-8f90-123456789abc: invite https://otpilot.app/accept/abc?x=1 for ana@acme.io at /Users/corey/x "Bank" daeqe970qhaua.cloudfront.net 4111111111111111 otpa_secret123"#,
        );
        for gone in [
            "3f2c1a9e",
            "otpilot.app/accept",
            "ana@acme.io",
            "/Users/corey",
            "Bank",
            "cloudfront",
            "4111",
            "otpa_secret",
        ] {
            assert!(!s.contains(gone), "{gone} left in {s}");
        }
        assert!(s.starts_with("deleting user row <id>"));
        let stripe = scrub("cancel subscription sub_1QwErTyUiOp123 for cus_ABCdef12345678: No such session cs_test_a1B2c3D4e5");
        for gone in ["sub_1Q", "cus_AB", "cs_test"] {
            assert!(!stripe.contains(gone), "{gone} left in {stripe}");
        }
        assert_eq!(
            scrub("duplicate key in agent_usage_daily"),
            "duplicate key in agent_usage_daily"
        );
        assert_eq!(
            scrub("No such customer cus_AbCdEfGhIjKlMn"),
            "No such customer <ref>"
        );
        assert_eq!(
            scrub("from jane.doe+tag_sample1@company.museum"),
            "from <email>"
        );
        assert_eq!(
            scrub("browserType.launch: Executable doesn't exist"),
            "browserType.launch: Executable doesn't exist"
        );
    }

    #[test]
    fn an_agent_error_reaches_sentry_as_its_kind_only() {
        assert_eq!(
            error_kind("TimeoutError: locator.fill: Timeout 10000ms"),
            "TimeoutError"
        );
        assert_eq!(
            error_kind("browserType.launch: Executable doesn't exist at <path>"),
            "browserType.launch"
        );
        assert_eq!(error_kind("spawn <path> ENOENT"), "ENOENT");
        assert_eq!(error_kind("Bank Of Somewhere password hunter2"), "other");
        // A word a client made up never reaches Sentry.
        assert_eq!(error_kind("MySecretPasswordError: boom"), "other");
        assert_eq!(error_kind("TimeoutErrorX: boom"), "other");
    }

    #[test]
    fn the_event_sent_holds_no_request_fields_or_identifiers() {
        use sentry::protocol::{Context, Event, Map, Request};
        let mut contexts = Map::new();
        let mut fields = Map::new();
        fields.insert("mcp".to_string(), serde_json::json!("ana@acme.io"));
        contexts.insert("Rust Tracing Fields".to_string(), Context::Other(fields));
        contexts.insert("os".to_string(), Context::Other(Map::new()));
        let mut extra = Map::new();
        extra.insert(
            "user".to_string(),
            serde_json::json!("3f2c1a9e-1b2c-4d5e-8f90-123456789abc"),
        );
        let event = Event {
            message: Some(
                "deleting user row 3f2c1a9e-1b2c-4d5e-8f90-123456789abc for ana@acme.io".into(),
            ),
            request: Some(Request {
                url: "https://api.otpilot.app/teams/accept/tok123".parse().ok(),
                ..Default::default()
            }),
            contexts,
            extra,
            ..Default::default()
        };
        let sent = serde_json::to_string(&scrub_event(event).unwrap()).unwrap();
        for gone in [
            "ana@acme.io",
            "3f2c1a9e",
            "tok123",
            "Rust Tracing Fields",
            "accept",
        ] {
            assert!(!sent.contains(gone), "{gone} in {sent}");
        }
        assert!(sent.contains("deleting user row <id>"));
    }
}
