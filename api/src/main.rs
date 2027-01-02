mod db;
mod email;
mod error;
mod mcp_latest;
mod middleware;
mod report;
mod retention;
mod routes;
#[cfg(all(test, feature = "db-tests"))]
mod test_support;
mod trial;

use axum::{http::Method, Router};
use std::collections::HashMap;
use std::sync::Arc;
use tower_http::cors::{Any, CorsLayer};
use tower_http::trace::TraceLayer;
use tracing_subscriber::{layer::SubscriberExt, util::SubscriberInitExt};

#[derive(Clone)]
pub struct AppState {
    pub db: sqlx::PgPool,
    /// kid → DecodingKey, built from Supabase JWKS at startup
    pub jwt_keys: Arc<HashMap<String, jsonwebtoken::DecodingKey>>,
    pub stripe_secret_key: String,
    /// https://api.stripe.com (tests point it at a local stand-in).
    pub stripe_api_base: String,
    /// Supabase admin API base, normally `supabase_url` (tests: a stand-in).
    pub supabase_admin_base: String,
    pub stripe_webhook_secret: String,
    pub stripe_personal_monthly_price_id: String,
    pub stripe_personal_annual_price_id: String,
    /// Stripe coupon (50% off, once) the annual checkout applies while the
    /// post-trial offer is open (`trial::offer_until`). Empty: no offer.
    pub stripe_trial_offer_coupon_id: String,
    pub stripe_team_lite_monthly_price_id: String,
    pub stripe_team_lite_annual_price_id: String,
    pub stripe_extra_seat_price_id: String,
    pub app_base_url: String,
    pub success_url: String,
    pub cancel_url: String,
    pub resend_api_key: Option<String>,
    pub from_email: String,
    pub send_emails: bool,
    #[cfg(all(test, feature = "db-tests"))]
    pub agent_limit_mailbox: Option<tokio::sync::mpsc::UnboundedSender<(String, String)>>,
    #[cfg(all(test, feature = "db-tests"))]
    pub welcome_mailbox: Option<tokio::sync::mpsc::UnboundedSender<(String, String)>>,
    #[cfg(all(test, feature = "db-tests"))]
    pub recovery_mailbox: Option<tokio::sync::mpsc::UnboundedSender<(String, String)>>,
    /// The install / getting-started emails. With its receiver dropped, every
    /// one is refused, as by a full queue.
    #[cfg(all(test, feature = "db-tests"))]
    pub activation_mailbox: Option<tokio::sync::mpsc::UnboundedSender<(String, String)>>,
    /// New accounts start the Personal trial, and existing Free ones may
    /// (`PERSONAL_TRIAL`, off by default). Trials already running end and
    /// get their emails either way.
    pub trial_enabled: bool,
    /// The new-device email explains "Set up another computer"
    /// (`NEW_DEVICE_EMAIL_SETUP_CODE`, off by default). Only once the
    /// published extension has it.
    pub setup_code_email: bool,
    pub supabase_url: String,
    pub supabase_service_key: String,
    /// S3/R2 store for domain favicons. None when not configured (feature disabled).
    pub icons: Option<routes::icons::IconStore>,
    /// In-process rate limiter for sensitive endpoints (TOTP generation, invites).
    pub rate_limiter: Arc<middleware::rate_limit::RateLimiter>,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    dotenvy::dotenv().ok();

    let _sentry = std::env::var("SENTRY_DSN").ok().map(|dsn| {
        sentry::init((
            dsn,
            sentry::ClientOptions {
                release: sentry::release_name!(),
                // Errors only: no traces, no logs (info / warn lines name users
                // and teams), no request data (paths carry invite tokens).
                traces_sample_rate: 0.0,
                send_default_pii: false,
                enable_logs: false,
                before_send: Some(std::sync::Arc::new(report::scrub_event)),
                ..Default::default()
            },
        ))
    });

    tracing_subscriber::registry()
        .with(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "api=info,tower_http=info".into()),
        )
        .with(tracing_subscriber::fmt::layer())
        // tracing::error! (a db or internal error, an agent's tool error) → a
        // Sentry event, scrubbed (report.rs); nothing else is sent. Nothing
        // at all without SENTRY_DSN.
        .with(
            sentry::integrations::tracing::layer()
                .span_filter(|_| false)
                .event_filter(|md| match *md.level() {
                    tracing::Level::ERROR => sentry::integrations::tracing::EventFilter::Event,
                    _ => sentry::integrations::tracing::EventFilter::Ignore,
                }),
        )
        .init();

    let db = db::connect().await?;
    sqlx::migrate!("./migrations").run(&db).await?;

    // Finish any deletions where Supabase succeeded but the DB DELETE did not.
    let _ = sqlx::query("DELETE FROM users WHERE pending_deletion_at IS NOT NULL")
        .execute(&db)
        .await;

    let supabase_url = std::env::var("SUPABASE_URL").expect("SUPABASE_URL must be set");
    let jwks_url = format!("{}/auth/v1/.well-known/jwks.json", supabase_url);
    let jwks: jsonwebtoken::jwk::JwkSet = reqwest::get(&jwks_url).await?.json().await?;

    let mut jwt_keys = HashMap::new();
    for jwk in &jwks.keys {
        let kid = jwk.common.key_id.clone().unwrap_or_default();
        match jsonwebtoken::DecodingKey::from_jwk(jwk) {
            Ok(key) => {
                tracing::info!("loaded JWKS key kid={kid}");
                jwt_keys.insert(kid, key);
            }
            Err(e) => tracing::warn!("skipping JWKS key kid={kid}: {e}"),
        }
    }
    assert!(!jwt_keys.is_empty(), "no usable keys in Supabase JWKS");

    let stripe_secret_key =
        std::env::var("STRIPE_SECRET_KEY").expect("STRIPE_SECRET_KEY must be set");
    let stripe_webhook_secret =
        std::env::var("STRIPE_WEBHOOK_SECRET").expect("STRIPE_WEBHOOK_SECRET must be set");
    // Personal subscription prices (2.0). Optional so a deploy without them
    // still starts; checkout then answers 503 until they're set.
    let stripe_personal_monthly_price_id =
        std::env::var("STRIPE_PERSONAL_MONTHLY_PRICE_ID").unwrap_or_default();
    let stripe_personal_annual_price_id =
        std::env::var("STRIPE_PERSONAL_ANNUAL_PRICE_ID").unwrap_or_default();
    let stripe_trial_offer_coupon_id =
        std::env::var("STRIPE_TRIAL_OFFER_COUPON_ID").unwrap_or_default();
    // Team plan prices are optional (feature unconfigured → empty string).
    let stripe_team_lite_monthly_price_id =
        std::env::var("STRIPE_TEAM_LITE_MONTHLY_PRICE_ID").unwrap_or_default();
    let stripe_team_lite_annual_price_id =
        std::env::var("STRIPE_TEAM_LITE_ANNUAL_PRICE_ID").unwrap_or_default();
    let stripe_extra_seat_price_id =
        std::env::var("STRIPE_EXTRA_SEAT_PRICE_ID").unwrap_or_default();
    let app_base_url =
        std::env::var("APP_BASE_URL").unwrap_or_else(|_| "https://otpilot.app".into());
    let success_url = std::env::var("SUCCESS_URL")
        .unwrap_or_else(|_| "http://localhost:5173/dashboard?upgraded=1".into());
    let cancel_url =
        std::env::var("CANCEL_URL").unwrap_or_else(|_| "http://localhost:5173/dashboard".into());
    let resend_api_key = std::env::var("RESEND_API_KEY").ok();
    let from_email = std::env::var("FROM_EMAIL").unwrap_or_else(|_| "noreply@otpilot.app".into());
    let send_emails = std::env::var("SEND_EMAILS")
        .map(|v| v == "true" || v == "1")
        .unwrap_or(false);
    let trial_enabled = std::env::var("PERSONAL_TRIAL")
        .map(|v| v == "true" || v == "1")
        .unwrap_or(false);
    let setup_code_email = std::env::var("NEW_DEVICE_EMAIL_SETUP_CODE")
        .map(|v| v == "true" || v == "1")
        .unwrap_or(false);
    let supabase_service_key =
        std::env::var("SUPABASE_SERVICE_ROLE_KEY").expect("SUPABASE_SERVICE_ROLE_KEY must be set");

    let icons = routes::icons::IconStore::from_env();

    let state = AppState {
        db,
        jwt_keys: Arc::new(jwt_keys),
        stripe_secret_key,
        stripe_api_base: "https://api.stripe.com".into(),
        supabase_admin_base: supabase_url.clone(),
        stripe_webhook_secret,
        stripe_personal_monthly_price_id,
        stripe_personal_annual_price_id,
        stripe_trial_offer_coupon_id,
        stripe_team_lite_monthly_price_id,
        stripe_team_lite_annual_price_id,
        stripe_extra_seat_price_id,
        app_base_url,
        success_url,
        cancel_url,
        resend_api_key,
        from_email,
        send_emails,
        #[cfg(all(test, feature = "db-tests"))]
        agent_limit_mailbox: None,
        #[cfg(all(test, feature = "db-tests"))]
        welcome_mailbox: None,
        #[cfg(all(test, feature = "db-tests"))]
        recovery_mailbox: None,
        #[cfg(all(test, feature = "db-tests"))]
        activation_mailbox: None,
        trial_enabled,
        setup_code_email,
        supabase_url,
        supabase_service_key,
        icons,
        rate_limiter: Arc::new(middleware::rate_limit::RateLimiter::new()),
    };

    trial::spawn(state.clone());
    mcp_latest::spawn();
    retention::spawn(state.clone());

    let cors = cors();

    let app = Router::new()
        .merge(routes::auth::router())
        .merge(routes::accounts::router())
        .merge(routes::teams::router())
        .merge(routes::billing::router())
        .merge(routes::devices::router())
        .merge(routes::icons::router())
        .merge(routes::vault::router())
        .merge(routes::collections::router())
        .merge(routes::shares::router())
        .merge(routes::notifications::router())
        .merge(routes::feedback::router())
        .merge(routes::agents::router())
        .merge(routes::recovery::router())
        .merge(routes::transfer::router())
        .layer(cors)
        .layer(TraceLayer::new_for_http())
        .with_state(state);

    let port = std::env::var("PORT").unwrap_or_else(|_| "8082".to_string());
    let addr = format!("0.0.0.0:{port}");
    tracing::info!("listening on {addr}");

    let listener = tokio::net::TcpListener::bind(&addr).await?;
    axum::serve(listener, app).await?;
    Ok(())
}

/// The dashboard (another origin) calls the API from the browser: every
/// method a route uses has to be allowed here, PATCH included (renaming a
/// collection, changing a grant's role).
fn cors() -> CorsLayer {
    CorsLayer::new()
        .allow_methods([
            Method::GET,
            Method::POST,
            Method::PUT,
            Method::PATCH,
            Method::DELETE,
        ])
        .allow_headers(Any)
        .allow_origin(Any)
}

#[cfg(test)]
mod cors_tests {
    use axum::{body::Body, http::Request, routing::patch, Router};
    use tower::ServiceExt;

    #[tokio::test]
    async fn a_browser_may_send_patch() {
        let app = Router::new()
            .route("/x", patch(|| async { "ok" }))
            .layer(super::cors());
        let res = app
            .oneshot(
                Request::builder()
                    .method("OPTIONS")
                    .uri("/x")
                    .header("origin", "https://otpilot.app")
                    .header("access-control-request-method", "PATCH")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let allowed = res.headers()["access-control-allow-methods"]
            .to_str()
            .unwrap()
            .to_string();
        assert!(allowed.contains("PATCH"), "{allowed}");
    }
}
