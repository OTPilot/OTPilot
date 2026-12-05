//! The newest `@otpilot/mcp` on npm, so an agent running an older one can be
//! told to restart its client (`@latest` only updates when it starts again).
//! Read every 6 hours; never blocks a request (None until the first answer).
use std::sync::RwLock;
use std::time::Duration;

static LATEST: RwLock<Option<String>> = RwLock::new(None);

/// The newest published version, if known.
pub fn get() -> Option<String> {
    LATEST.read().ok().and_then(|l| l.clone())
}

#[cfg(test)]
pub fn set(v: Option<&str>) {
    *LATEST.write().unwrap() = v.map(str::to_owned);
}

/// A plain `x.y.z`: anything else from the registry is ignored.
fn valid(v: &str) -> bool {
    let parts: Vec<&str> = v.split('.').collect();
    parts.len() == 3
        && parts
            .iter()
            .all(|p| !p.is_empty() && p.len() <= 5 && p.bytes().all(|b| b.is_ascii_digit()))
}

/// Whether `running` is older than `latest` (both `x.y.z`; unknown = no).
pub fn outdated(running: &str, latest: &str) -> bool {
    let parse = |v: &str| -> Option<Vec<u64>> {
        if !valid(v) {
            return None;
        }
        v.split('.').map(|p| p.parse().ok()).collect()
    };
    matches!((parse(running), parse(latest)), (Some(a), Some(b)) if a < b)
}

async fn read_capped(mut r: reqwest::Response, max: usize) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    while let Some(chunk) = r.chunk().await.map_err(|e| e.to_string())? {
        if out.len() + chunk.len() > max {
            return Err("answer too large".into());
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

pub fn spawn() {
    tokio::spawn(async {
        // The registry only: no redirect followed anywhere else.
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("http client");
        loop {
            match client
                .get("https://registry.npmjs.org/@otpilot/mcp/latest")
                .send()
                .await
                .and_then(|r| r.error_for_status())
            {
                // At most 256 KB read (the answer is a few KB).
                Ok(r) => match read_capped(r, 256 * 1024).await.and_then(|b| {
                    serde_json::from_slice::<serde_json::Value>(&b).map_err(|e| e.to_string())
                }) {
                    Ok(v) => {
                        if let Some(ver) = v
                            .get("version")
                            .and_then(|x| x.as_str())
                            .filter(|s| valid(s))
                        {
                            *LATEST.write().unwrap() = Some(ver.to_owned());
                        }
                    }
                    Err(e) => tracing::warn!("mcp_latest: bad registry answer: {e}"),
                },
                Err(e) => tracing::warn!("mcp_latest: registry unreachable: {e}"),
            }
            tokio::time::sleep(Duration::from_secs(6 * 3600)).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compares_versions_numerically() {
        assert!(outdated("0.3.5", "0.3.11"));
        assert!(outdated("0.2.9", "0.3.0"));
        assert!(!outdated("0.3.11", "0.3.11"));
        assert!(!outdated("0.4.0", "0.3.11"));
        assert!(!outdated("0.3.5-beta", "0.3.11"));
        assert!(!outdated("", "0.3.11"));
    }
}
