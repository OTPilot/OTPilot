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

/// `before_send`: the message, exception texts and string extras scrubbed;
/// no request, user, server name or breadcrumbs' data.
pub fn scrub_event(
    mut event: sentry::protocol::Event<'static>,
) -> Option<sentry::protocol::Event<'static>> {
    event.request = None;
    event.user = None;
    event.server_name = None;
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
    for v in event.extra.values_mut() {
        if let Some(s) = v.as_str() {
            *v = serde_json::Value::String(scrub(s));
        }
    }
    for b in event.breadcrumbs.values.iter_mut() {
        if let Some(m) = b.message.as_mut() {
            *m = scrub(m);
        }
        b.data.clear();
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
}
