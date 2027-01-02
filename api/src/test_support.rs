//! Helpers for DB-backed integration tests (`--features db-tests`).
//!
//! Each test gets its own freshly created database with every migration
//! applied, and requests go through the real router and the real `AuthUser`
//! extractor, using tokens signed with a fixed test key.

use std::{collections::HashMap, sync::Arc};

use axum::{
    body::{to_bytes, Body},
    http::{Method, Request, StatusCode},
    Router,
};
use jsonwebtoken::{encode, Algorithm, DecodingKey, EncodingKey, Header};
use serde_json::{json, Value};
use sqlx::{postgres::PgConnectOptions, Executor, PgPool};
use tower::ServiceExt;
use uuid::Uuid;

use crate::AppState;

const SUPABASE_URL: &str = "https://test.supabase.local";
const KID: &str = "test-key";
// Test-only ES256 keypair (never used outside tests).
const PRIVATE_PEM: &str = "-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgqzagUnLjxpDZyd88
zgU77hz553DekKBfVKVdJUhOTrGhRANCAAQbuDqKsGRa2UkUGymBcGfOl8s3YUw7
tEJDB0m5sgtCKuATgtOlpDvfZ70PaUqcXW3o248/QUxNQr6v61aEcCC9
-----END PRIVATE KEY-----";
const PUBLIC_PEM: &str = "-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEG7g6irBkWtlJFBspgXBnzpfLN2FM
O7RCQwdJubILQirgE4LTpaQ732e9D2lKnF1t6NuPP0FMTUK+r+tWhHAgvQ==
-----END PUBLIC KEY-----";

/// A fresh database on the DATABASE_URL server with every migration applied.
/// Dropped when this guard goes out of scope — also when the test panics,
/// since Drop runs during unwinding.
pub struct TestDb {
    pub pool: PgPool,
    name: String,
    admin: PgConnectOptions,
}

impl Drop for TestDb {
    fn drop(&mut self) {
        let (name, admin) = (self.name.clone(), self.admin.clone());
        // Drop can't await, and the test's runtime may be shutting down: use a
        // short-lived runtime on its own thread. FORCE ends the test's pool
        // connections (Postgres 13+).
        let _ = std::thread::spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            rt.block_on(async {
                if let Ok(pool) = PgPool::connect_with(admin).await {
                    let _ = pool
                        .execute(sqlx::AssertSqlSafe(format!(
                            "DROP DATABASE IF EXISTS {name} WITH (FORCE)"
                        )))
                        .await;
                }
            });
        })
        .join();
    }
}

pub async fn test_db() -> TestDb {
    let url = std::env::var("DATABASE_URL").expect("db-tests need DATABASE_URL");
    // Parse once and only swap the database name, keeping any query settings
    // (sslmode, a socket `host=…`, …) for both connections.
    let admin: PgConnectOptions = url.parse().expect("valid DATABASE_URL");
    let name = format!("otpilot_test_{}", Uuid::new_v4().simple());
    let server = PgPool::connect_with(admin.clone())
        .await
        .expect("connect to test server");
    server
        .execute(sqlx::AssertSqlSafe(format!("CREATE DATABASE {name}")))
        .await
        .expect("create test database");
    server.close().await;
    let pool = PgPool::connect_with(admin.clone().database(&name))
        .await
        .expect("connect to test database");
    sqlx::migrate!("./migrations")
        .run(&pool)
        .await
        .expect("migrate");
    TestDb { pool, name, admin }
}

pub fn test_state(db: PgPool) -> AppState {
    let mut jwt_keys = HashMap::new();
    jwt_keys.insert(
        KID.to_string(),
        DecodingKey::from_ec_pem(PUBLIC_PEM.as_bytes()).unwrap(),
    );
    AppState {
        db,
        jwt_keys: Arc::new(jwt_keys),
        stripe_secret_key: String::new(),
        // Unreachable unless a test points them at its own stand-in.
        stripe_api_base: "http://127.0.0.1:9".into(),
        supabase_admin_base: "http://127.0.0.1:9".into(),
        stripe_webhook_secret: String::new(),
        stripe_personal_monthly_price_id: "price_personal_monthly".into(),
        stripe_personal_annual_price_id: "price_personal_annual".into(),
        stripe_trial_offer_coupon_id: String::new(),
        stripe_team_lite_monthly_price_id: String::new(),
        stripe_team_lite_annual_price_id: String::new(),
        stripe_extra_seat_price_id: String::new(),
        app_base_url: String::new(),
        success_url: String::new(),
        cancel_url: String::new(),
        resend_api_key: None,
        from_email: String::new(),
        send_emails: false,
        agent_limit_mailbox: None,
        welcome_mailbox: None,
        recovery_mailbox: None,
        activation_mailbox: None,
        trial_enabled: false,
        setup_code_email: false,
        supabase_url: SUPABASE_URL.to_string(),
        supabase_service_key: String::new(),
        icons: None,
        rate_limiter: Arc::new(crate::middleware::rate_limit::RateLimiter::new()),
    }
}

/// A users row with the given plan; returns its id.
pub async fn create_user(db: &PgPool, plan: &str) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query("INSERT INTO users (id, plan) VALUES ($1, $2)")
        .bind(id)
        .bind(plan)
        .execute(db)
        .await
        .unwrap();
    id
}

/// A token that also carries an `email` claim (invitations match by email).
pub fn token_with_email(user: Uuid, email: Option<&str>) -> String {
    token(user, email, None)
}

/// A token of one sign-in (`session_id`).
pub fn token_with_session(user: Uuid, session: &str) -> String {
    token(user, Some("ana@acme.io"), Some(session))
}

fn token(user: Uuid, email: Option<&str>, session: Option<&str>) -> String {
    let mut header = Header::new(Algorithm::ES256);
    header.kid = Some(KID.into());
    let mut claims = json!({
        "sub": user.to_string(),
        "aud": "authenticated",
        "iss": format!("{SUPABASE_URL}/auth/v1"),
        "exp": chrono::Utc::now().timestamp() + 3600,
    });
    if let Some(email) = email {
        claims["email"] = json!(email);
    }
    if let Some(session) = session {
        claims["session_id"] = json!(session);
    }
    encode(
        &header,
        &claims,
        &EncodingKey::from_ec_pem(PRIVATE_PEM.as_bytes()).unwrap(),
    )
    .unwrap()
}

/// Sends one request through the router as `user`; returns status + JSON body
/// (Null when the body isn't JSON).
pub async fn call(
    app: &Router,
    user: Uuid,
    method: Method,
    uri: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    call_with_email(app, user, None, method, uri, body).await
}

/// `call`, signed in with an email address.
pub async fn call_with_email(
    app: &Router,
    user: Uuid,
    email: Option<&str>,
    method: Method,
    uri: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let req = Request::builder()
        .method(method)
        .uri(uri)
        .header(
            "authorization",
            format!("Bearer {}", token_with_email(user, email)),
        )
        .header("content-type", "application/json")
        .body(body.map_or_else(Body::empty, |b| Body::from(b.to_string())))
        .unwrap();
    let res = app.clone().oneshot(req).await.unwrap();
    let status = res.status();
    let bytes = to_bytes(res.into_body(), usize::MAX).await.unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

/// Waits (up to 5 s) until `n` sessions on this test's database are blocked on
/// a lock: a race test advances the competing transaction only once the
/// request under test is really waiting, not after a guessed sleep.
pub async fn wait_for_lock_waits(db: &PgPool, n: i64) {
    for _ in 0..100 {
        let waiting: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM pg_stat_activity
             WHERE datname = current_database() AND wait_event_type = 'Lock'",
        )
        .fetch_one(db)
        .await
        .unwrap();
        if waiting >= n {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    panic!("no session started waiting on a lock");
}
