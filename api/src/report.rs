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
    let mut out = text.to_string();
    for (re, with) in RULES.iter() {
        out = re.replace_all(&out, *with).into_owned();
    }
    out.chars().take(300).collect()
}

/// The kind of an agent's error, for Sentry: its first word when it names an
/// error class or a browser call (`TimeoutError`, `browserType.launch`), else
/// a system code in it (`ENOENT`), else `other`. Never the rest of the text.
pub fn error_kind(detail: &str) -> String {
    static KIND: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(?:[A-Z][A-Za-z]{2,40}Error|[a-z][A-Za-z]{1,30}\.[a-z][A-Za-z]{1,30})\b")
            .unwrap()
    });
    static CODE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\bE[A-Z]{2,15}\b").unwrap());
    let d = detail.trim_start();
    KIND.find(d)
        .or_else(|| CODE.find(d))
        .map(|m| m.as_str().to_string())
        .unwrap_or_else(|| "other".into())
}

/// Contexts that describe the server, kept; anything else (the tracing
/// fields of an event, which can hold request data) dropped.
const KEEP_CONTEXTS: [&str; 3] = ["os", "rust", "runtime"];

/// `before_send`, an allowlist: the message and exception texts scrubbed,
/// server contexts kept; no request, user, server name, extras, tags or
/// breadcrumbs.
pub fn scrub_event(
    mut event: sentry::protocol::Event<'static>,
) -> Option<sentry::protocol::Event<'static>> {
    event.request = None;
    event.user = None;
    event.server_name = None;
    event.extra.clear();
    event.tags.clear();
    event.breadcrumbs.values.clear();
    event
        .contexts
        .retain(|k, _| KEEP_CONTEXTS.contains(&k.as_str()));
    if let Some(m) = event.message.as_mut() {
        *m = scrub(m);
    }
    if let Some(l) = event.logentry.as_mut() {
        l.message = scrub(&l.message);
        l.params.clear();
    }
    for e in event.exception.values.iter_mut() {
        if let Some(v) = e.value.as_mut() {
            *v = scrub(v);
        }
    }
    Some(event)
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
