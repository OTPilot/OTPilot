//! Opt-in recovery with the master password: the account's vault key wrapped
//! with it, as the extension made it (`VaultCrypto.wrapVaultKey`). The server
//! only stores, returns and deletes that ciphertext.

use axum::{
    extract::{DefaultBodyLimit, Query, State},
    http::{header::RETRY_AFTER, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use chrono::{DateTime, Duration, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::{
    email::{send_recovery_email, RecoveryEvent},
    error::{ApiError, Result},
    middleware::auth::AuthUser,
    routes::accounts::require_cloud_plan,
    AppState,
};

/// Downloads in a day by one sign-in, and by the whole account. A sign-in's
/// limit is well under the account's, so a stolen session can't keep the owner
/// (who signs in again) from recovering.
const PER_SESSION: i64 = 5;
const PER_ACCOUNT: i64 = 20;
/// Publications an hour. Removals are never limited: they store nothing new.
const PUTS_PER_HOUR: u32 = 10;
/// The same notice isn't emailed twice within this.
const MAIL_DEDUPE: std::time::Duration = std::time::Duration::from_secs(600);
const HOUR: std::time::Duration = std::time::Duration::from_secs(3600);
const MAX_BODY: usize = 2 * 1024;
/// The extension's PBKDF2 cost, and the most it accepts.
const MIN_ITERATIONS: u32 = 600_000;
const MAX_ITERATIONS: u32 = 5_000_000;

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/recovery-copy",
            get(status)
                .put(save)
                .delete(remove)
                .layer(DefaultBodyLimit::max(MAX_BODY)),
        )
        .route(
            "/recovery-copy/download",
            post(download).layer(DefaultBodyLimit::max(MAX_BODY)),
        )
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub(crate) struct Wrapped {
    v: u32,
    kdf: String,
    iterations: u32,
    salt: String,
    iv: String,
    ct: String,
}

impl Wrapped {
    pub(crate) fn valid(&self) -> bool {
        let bytes = |s: &str, n: usize| STANDARD.decode(s).is_ok_and(|b| b.len() == n);
        self.v == 1
            && self.kdf == "PBKDF2-SHA256"
            && (MIN_ITERATIONS..=MAX_ITERATIONS).contains(&self.iterations)
            && bytes(&self.salt, 16)
            && bytes(&self.iv, 12)
            // 32 key bytes + the GCM tag.
            && bytes(&self.ct, 48)
    }
}

#[derive(sqlx::FromRow, Default)]
struct Row {
    revision: i64,
    copy_id: Option<Uuid>,
    wrapped: Option<String>,
    device_name: Option<String>,
    set_at: Option<DateTime<Utc>>,
}

impl Row {
    /// What anyone signed in may ask: never the copy.
    fn status(&self) -> Value {
        json!({
            "exists": self.copy_id.is_some(),
            "copy_id": self.copy_id,
            "revision": self.revision,
            "device_name": self.device_name,
            "set_at": self.set_at,
        })
    }
}

const COLUMNS: &str = "revision, copy_id, wrapped, device_name, set_at";

fn select() -> String {
    format!("SELECT {COLUMNS} FROM key_recovery WHERE user_id = $1")
}

pub(crate) fn device_name(name: &str) -> Result<&str> {
    let name = name.trim();
    if name.is_empty() || name.chars().count() > 100 || name.chars().any(char::is_control) {
        return Err(ApiError::BadRequest("invalid device name".into()));
    }
    Ok(name)
}

/// Emails the notice unless the same one (`about`) just went out. Never holds
/// up or refuses what caused it.
async fn notify(
    state: &AppState,
    auth: &AuthUser,
    event: RecoveryEvent,
    device: Option<&str>,
    about: &str,
) {
    let Some(to) = auth.email.as_deref() else {
        return;
    };
    let key = format!("recovery-mail:{}:{event:?}:{about}", auth.id);
    if state.rate_limiter.check(&key, 1, MAIL_DEDUPE) {
        send_recovery_email(state, to, event, device).await;
    }
}

async fn status(State(state): State<AppState>, auth: AuthUser) -> Result<Json<Value>> {
    let row = sqlx::query_as::<_, Row>(sqlx::AssertSqlSafe(select()))
        .bind(auth.id)
        .fetch_optional(&state.db)
        .await?
        .unwrap_or_default();
    Ok(Json(row.status()))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Save {
    /// One per publication: never reused, never with other content.
    copy_id: Uuid,
    /// What the client saw when its user confirmed: any change since (another
    /// browser, a removal) refuses this one.
    base_revision: i64,
    wrapped: Wrapped,
    device_name: String,
}

async fn save(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<Save>,
) -> Result<Response> {
    require_cloud_plan(&state, auth.id).await?;
    if !body.wrapped.valid() {
        return Err(ApiError::BadRequest("invalid recovery copy".into()));
    }
    let name = device_name(&body.device_name)?;
    let wrapped = serde_json::to_string(&body.wrapped).map_err(anyhow::Error::from)?;

    let mut tx = state.db.begin().await?;
    sqlx::query("INSERT INTO key_recovery (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING")
        .bind(auth.id)
        .execute(&mut *tx)
        .await?;
    let row = sqlx::query_as::<_, Row>(sqlx::AssertSqlSafe(format!("{} FOR UPDATE", select())))
        .bind(auth.id)
        .fetch_one(&mut *tx)
        .await?;
    let conflict = |row: &Row| (StatusCode::CONFLICT, Json(row.status())).into_response();
    // The same publication again (its answer was lost): nothing to do or say.
    // An id never takes another content.
    if row.copy_id == Some(body.copy_id) {
        return Ok(if row.wrapped.as_deref() == Some(wrapped.as_str()) {
            Json(row.status()).into_response()
        } else {
            conflict(&row)
        });
    }
    if row.revision != body.base_revision {
        return Ok(conflict(&row));
    }
    if !state
        .rate_limiter
        .check(&format!("recovery-put:{}", auth.id), PUTS_PER_HOUR, HOUR)
    {
        return Err(ApiError::TooManyRequests);
    }
    let saved = sqlx::query_as::<_, Row>(sqlx::AssertSqlSafe(format!(
        "UPDATE key_recovery
         SET revision = revision + 1, copy_id = $2, wrapped = $3, device_name = $4, set_at = NOW()
         WHERE user_id = $1
         RETURNING {COLUMNS}"
    )))
    .bind(auth.id)
    .bind(body.copy_id)
    .bind(&wrapped)
    .bind(name)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;

    let event = if row.copy_id.is_some() {
        RecoveryEvent::Replaced
    } else {
        RecoveryEvent::On
    };
    notify(&state, &auth, event, Some(name), name).await;
    Ok(Json(saved.status()).into_response())
}

#[derive(Deserialize)]
struct Remove {
    copy_id: Uuid,
}

/// Deletes the copy only if `copy_id` is the one kept. Either way the revision
/// goes up, so an upload still on its way (that copy's, or any prepared
/// before) is refused.
async fn remove(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(query): Query<Remove>,
) -> Result<Json<Value>> {
    let mut tx = state.db.begin().await?;
    sqlx::query(
        "INSERT INTO key_recovery (user_id) SELECT id FROM users WHERE id = $1
         ON CONFLICT (user_id) DO NOTHING",
    )
    .bind(auth.id)
    .execute(&mut *tx)
    .await?;
    let Some(row) =
        sqlx::query_as::<_, Row>(sqlx::AssertSqlSafe(format!("{} FOR UPDATE", select())))
            .bind(auth.id)
            .fetch_optional(&mut *tx)
            .await?
    else {
        return Ok(Json(Row::default().status()));
    };
    let current = row.copy_id == Some(query.copy_id);
    let after = sqlx::query_as::<_, Row>(sqlx::AssertSqlSafe(format!(
        "UPDATE key_recovery
         SET revision = revision + 1,
             copy_id = CASE WHEN $2 THEN NULL ELSE copy_id END,
             wrapped = CASE WHEN $2 THEN NULL ELSE wrapped END,
             device_name = CASE WHEN $2 THEN NULL ELSE device_name END,
             set_at = CASE WHEN $2 THEN NULL ELSE set_at END
         WHERE user_id = $1
         RETURNING {COLUMNS}"
    )))
    .bind(auth.id)
    .bind(current)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;

    if current {
        notify(
            &state,
            &auth,
            RecoveryEvent::Off,
            None,
            &query.copy_id.to_string(),
        )
        .await;
    }
    Ok(Json(after.status()))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Download {
    device_name: String,
}

async fn download(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<Download>,
) -> Result<Response> {
    require_cloud_plan(&state, auth.id).await?;
    let requester = device_name(&body.device_name)?;
    // From the verified token; without one only the account's limit applies.
    let session = auth.session_id.as_deref();

    let mut tx = state.db.begin().await?;
    // The row lock makes one account's downloads count one at a time.
    let row = sqlx::query_as::<_, Row>(sqlx::AssertSqlSafe(format!("{} FOR UPDATE", select())))
        .bind(auth.id)
        .fetch_optional(&mut *tx)
        .await?
        .unwrap_or_default();
    let (Some(copy_id), Some(wrapped)) = (row.copy_id, row.wrapped.as_deref()) else {
        return Err(ApiError::NotFound);
    };
    sqlx::query(
        "DELETE FROM key_recovery_downloads
         WHERE user_id = $1 AND at <= NOW() - INTERVAL '24 hours'",
    )
    .bind(auth.id)
    .execute(&mut *tx)
    .await?;
    let (total, mine, oldest, my_oldest): (i64, i64, Option<DateTime<Utc>>, Option<DateTime<Utc>>) =
        sqlx::query_as(
            "SELECT COUNT(*), COUNT(*) FILTER (WHERE session_id = $2),
                MIN(at), MIN(at) FILTER (WHERE session_id = $2)
         FROM key_recovery_downloads WHERE user_id = $1",
        )
        .bind(auth.id)
        .bind(session)
        .fetch_one(&mut *tx)
        .await?;
    let full = if mine >= PER_SESSION {
        my_oldest
    } else if total >= PER_ACCOUNT {
        oldest
    } else {
        None
    };
    // A refused request isn't counted: it can't keep the window from ending.
    if let Some(since) = full {
        let wait = (since + Duration::hours(24) - Utc::now())
            .num_seconds()
            .max(1);
        return Ok((
            StatusCode::TOO_MANY_REQUESTS,
            [(RETRY_AFTER, wait.to_string())],
            Json(json!({ "error": "too many requests" })),
        )
            .into_response());
    }
    let copy: Wrapped = serde_json::from_str(wrapped).map_err(anyhow::Error::from)?;
    sqlx::query("INSERT INTO key_recovery_downloads (user_id, session_id) VALUES ($1, $2)")
        .bind(auth.id)
        .bind(session)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;

    notify(
        &state,
        &auth,
        RecoveryEvent::Downloaded,
        Some(requester),
        session.unwrap_or(requester),
    )
    .await;
    Ok(Json(json!({
        "copy_id": copy_id,
        "device_name": row.device_name,
        "wrapped": copy,
    }))
    .into_response())
}

#[cfg(all(test, feature = "db-tests"))]
mod tests {
    use super::*;
    use crate::test_support::*;
    use axum::{body::Body, http::Method, http::Request};
    use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver};
    use tower::ServiceExt;

    fn wrapped() -> Value {
        json!({
            "v": 1, "kdf": "PBKDF2-SHA256", "iterations": 600000,
            "salt": STANDARD.encode([1u8; 16]),
            "iv": STANDARD.encode([2u8; 12]),
            "ct": STANDARD.encode([3u8; 48]),
        })
    }

    fn upload(copy: Uuid, base: i64) -> Value {
        json!({ "copy_id": copy, "base_revision": base,
                "wrapped": wrapped(), "device_name": "Chrome 140 · macOS" })
    }

    struct Ctx {
        db: TestDb,
        app: Router,
        mail: UnboundedReceiver<(String, String)>,
    }

    async fn ctx() -> Ctx {
        let db = test_db().await;
        let (tx, mail) = unbounded_channel();
        let mut state = test_state(db.pool.clone());
        state.recovery_mailbox = Some(tx);
        let app = router().with_state(state);
        Ctx { db, app, mail }
    }

    const EMAIL: Option<&str> = Some("ana@acme.io");

    async fn req(
        c: &Ctx,
        user: Uuid,
        method: Method,
        uri: &str,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        call_with_email(&c.app, user, EMAIL, method, uri, body).await
    }

    fn mails(c: &mut Ctx) -> Vec<String> {
        std::iter::from_fn(|| c.mail.try_recv().ok())
            .map(|(to, text)| {
                assert_eq!(to, "ana@acme.io");
                for secret in ["AQEBAQ", "AgICAg", "AwMDAw"] {
                    assert!(!text.contains(secret), "{text}");
                }
                text.lines().next().unwrap().to_string()
            })
            .collect()
    }

    async fn download_as(c: &Ctx, user: Uuid, session: &str) -> (StatusCode, Option<String>) {
        let token = token_with_session(user, session);
        let request = Request::builder()
            .method(Method::POST)
            .uri("/recovery-copy/download")
            .header("authorization", format!("Bearer {token}"))
            .header("content-type", "application/json")
            .body(Body::from(
                json!({ "device_name": "Edge · Windows" }).to_string(),
            ))
            .unwrap();
        let res = c.app.clone().oneshot(request).await.unwrap();
        let retry = res
            .headers()
            .get("retry-after")
            .map(|h| h.to_str().unwrap().to_string());
        (res.status(), retry)
    }

    #[tokio::test]
    async fn a_copy_is_saved_read_and_removed_by_its_owner_only() {
        let mut c = ctx().await;
        let user = create_user(&c.db.pool, "personal").await;
        let other = create_user(&c.db.pool, "personal").await;
        let copy = Uuid::new_v4();

        let (status, body) = req(
            &c,
            user,
            Method::PUT,
            "/recovery-copy",
            Some(upload(copy, 0)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let (_, state) = req(&c, user, Method::GET, "/recovery-copy", None).await;
        assert_eq!(state["exists"], true);
        assert_eq!(state["copy_id"], copy.to_string());
        assert_eq!(state["device_name"], "Chrome 140 · macOS");
        assert!(state.get("wrapped").is_none(), "{state}");

        // Someone else sees, downloads and removes nothing of it.
        let (_, theirs) = req(&c, other, Method::GET, "/recovery-copy", None).await;
        assert_eq!(theirs["exists"], false);
        assert_eq!(download_as(&c, other, "s").await.0, StatusCode::NOT_FOUND);
        let uri = format!("/recovery-copy?copy_id={copy}");
        req(&c, other, Method::DELETE, &uri, None).await;
        let (_, state) = req(&c, user, Method::GET, "/recovery-copy", None).await;
        assert_eq!(state["exists"], true);

        let (status, got) = req(
            &c,
            user,
            Method::POST,
            "/recovery-copy/download",
            Some(json!({ "device_name": "Edge · Windows" })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{got}");
        assert_eq!(got["wrapped"], wrapped());

        // Which copy has to be said.
        let (status, _) = req(&c, user, Method::DELETE, "/recovery-copy", None).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        let (_, after) = req(&c, user, Method::DELETE, &uri, None).await;
        assert_eq!(after["exists"], false);
        assert_eq!(after["revision"], 2);
        assert_eq!(download_as(&c, user, "s").await.0, StatusCode::NOT_FOUND);
        // Removing it again deletes and says nothing, but moves the revision on.
        let (_, again) = req(&c, user, Method::DELETE, &uri, None).await;
        assert_eq!(again["revision"], 3);
        assert_eq!(
            mails(&mut c),
            [
                "OTPilot: a master password recovery copy was saved",
                "OTPilot: your recovery copy was downloaded",
                "OTPilot: your recovery copy was deleted",
            ]
        );
    }

    #[tokio::test]
    async fn a_late_or_repeated_request_never_brings_a_copy_back() {
        let mut c = ctx().await;
        let user = create_user(&c.db.pool, "personal").await;
        let ids: Vec<Uuid> = (0..5).map(|_| Uuid::new_v4()).collect();
        let put = |b| req(&c, user, Method::PUT, "/recovery-copy", Some(b));
        let del = |id: Uuid| {
            let uri = format!("/recovery-copy?copy_id={id}");
            let c = &c;
            async move { call_with_email(&c.app, user, EMAIL, Method::DELETE, &uri, None).await }
        };

        assert_eq!(put(upload(ids[0], 0)).await.0, StatusCode::OK);
        // Sent again, its answer lost.
        assert_eq!(put(upload(ids[0], 0)).await.0, StatusCode::OK);
        // The same id with another content.
        let mut other = upload(ids[0], 1);
        other["wrapped"]["iterations"] = json!(700_000);
        assert_eq!(put(other).await.0, StatusCode::CONFLICT);
        // Another device that didn't see the first one.
        let (status, body) = put(upload(ids[1], 0)).await;
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(body["copy_id"], ids[0].to_string());
        assert_eq!(put(upload(ids[1], 1)).await.0, StatusCode::OK);
        // Turning the first off late leaves the second.
        assert_eq!(del(ids[0]).await.1["copy_id"], ids[1].to_string());
        assert_eq!(del(ids[1]).await.1["revision"], 4);
        // Neither a retry nor a delayed upload brings one back.
        assert_eq!(put(upload(ids[1], 1)).await.0, StatusCode::CONFLICT);
        assert_eq!(put(upload(ids[2], 2)).await.0, StatusCode::CONFLICT);
        assert_eq!(put(upload(ids[2], 3)).await.0, StatusCode::CONFLICT);
        // Cancelled while on its way: refused when it arrives.
        assert_eq!(del(ids[3]).await.1["revision"], 5);
        assert_eq!(put(upload(ids[3], 4)).await.0, StatusCode::CONFLICT);
        assert_eq!(put(upload(ids[4], 5)).await.0, StatusCode::OK);
        // (The same notice from the same browser isn't sent twice.)
        assert_eq!(
            mails(&mut c),
            [
                "OTPilot: a master password recovery copy was saved",
                "OTPilot: your recovery copy was replaced",
                "OTPilot: your recovery copy was deleted",
            ]
        );
    }

    /// Cancelled before the account ever had a row: the upload arriving late
    /// still finds the revision moved.
    #[tokio::test]
    async fn a_removal_before_any_copy_refuses_the_upload_on_its_way() {
        let c = ctx().await;
        let user = create_user(&c.db.pool, "personal").await;
        let copy = Uuid::new_v4();
        let uri = format!("/recovery-copy?copy_id={copy}");
        let (status, after) = req(&c, user, Method::DELETE, &uri, None).await;
        assert_eq!(
            (status, after["revision"].clone()),
            (StatusCode::OK, json!(1))
        );
        let (status, _) = req(
            &c,
            user,
            Method::PUT,
            "/recovery-copy",
            Some(upload(copy, 0)),
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT);
        let (_, state) = req(&c, user, Method::GET, "/recovery-copy", None).await;
        assert_eq!(state["exists"], false);
    }

    #[tokio::test]
    async fn publishing_is_limited_but_turning_off_never_is() {
        let c = ctx().await;
        let user = create_user(&c.db.pool, "personal").await;
        let mut last = Uuid::new_v4();
        for revision in 0..i64::from(PUTS_PER_HOUR) {
            last = Uuid::new_v4();
            let body = Some(upload(last, revision));
            let (status, _) = req(&c, user, Method::PUT, "/recovery-copy", body).await;
            assert_eq!(status, StatusCode::OK);
        }
        let body = Some(upload(Uuid::new_v4(), i64::from(PUTS_PER_HOUR)));
        let (status, _) = req(&c, user, Method::PUT, "/recovery-copy", body).await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
        // Removals, of any id, never run out; they leave nothing behind.
        for _ in 0..100 {
            let uri = format!("/recovery-copy?copy_id={}", Uuid::new_v4());
            assert_eq!(
                req(&c, user, Method::DELETE, &uri, None).await.0,
                StatusCode::OK
            );
        }
        let rows: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM key_recovery")
            .fetch_one(&c.db.pool)
            .await
            .unwrap();
        assert_eq!(rows, 1);
        let uri = format!("/recovery-copy?copy_id={last}");
        let (status, after) = req(&c, user, Method::DELETE, &uri, None).await;
        assert_eq!(
            (status, after["exists"].clone()),
            (StatusCode::OK, json!(false))
        );
    }

    #[tokio::test]
    async fn only_a_well_formed_copy_is_stored() {
        let c = ctx().await;
        let user = create_user(&c.db.pool, "personal").await;
        for (field, value) in [
            ("v", json!(2)),
            ("kdf", json!("PBKDF2-SHA1")),
            ("iterations", json!(599_999)),
            ("iterations", json!(5_000_001)),
            ("salt", json!(STANDARD.encode([1u8; 8]))),
            ("iv", json!("not base64!")),
            ("ct", json!(STANDARD.encode([3u8; 32]))),
            ("password", json!("x")),
        ] {
            let mut body = upload(Uuid::new_v4(), 0);
            body["wrapped"][field] = value;
            let (status, _) = req(&c, user, Method::PUT, "/recovery-copy", Some(body)).await;
            assert!(status.is_client_error(), "{field}: {status}");
        }
        for name in ["", "a\nb", &"x".repeat(101)] {
            let mut body = upload(Uuid::new_v4(), 0);
            body["device_name"] = json!(name);
            let (status, _) = req(&c, user, Method::PUT, "/recovery-copy", Some(body)).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{name:?}");
        }
        let mut big = upload(Uuid::new_v4(), 0);
        big["device_name"] = json!("x".repeat(4000));
        let (status, _) = req(&c, user, Method::PUT, "/recovery-copy", Some(big)).await;
        assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
        let (_, state) = req(&c, user, Method::GET, "/recovery-copy", None).await;
        assert_eq!(state["exists"], false);
    }

    #[tokio::test]
    async fn downloads_are_limited_by_sign_in_and_account_for_a_day() {
        let mut c = ctx().await;
        let user = create_user(&c.db.pool, "personal").await;
        req(
            &c,
            user,
            Method::PUT,
            "/recovery-copy",
            Some(upload(Uuid::new_v4(), 0)),
        )
        .await;
        for _ in 0..PER_SESSION {
            assert_eq!(download_as(&c, user, "stolen").await.0, StatusCode::OK);
        }
        let (status, retry) = download_as(&c, user, "stolen").await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
        assert!(retry.unwrap().parse::<i64>().unwrap() > 80_000);
        // The owner, signed in again, still gets it.
        assert_eq!(download_as(&c, user, "owner").await.0, StatusCode::OK);
        // Up to the account's limit.
        for session in ["a", "b"] {
            for _ in 0..PER_SESSION {
                assert_eq!(download_as(&c, user, session).await.0, StatusCode::OK);
            }
        }
        for _ in 0..4 {
            assert_eq!(download_as(&c, user, "owner").await.0, StatusCode::OK);
        }
        assert_eq!(
            download_as(&c, user, "new").await.0,
            StatusCode::TOO_MANY_REQUESTS
        );
        // Refused ones don't count: a day after the served ones it opens again.
        sqlx::query("UPDATE key_recovery_downloads SET at = at - INTERVAL '25 hours'")
            .execute(&c.db.pool)
            .await
            .unwrap();
        assert_eq!(download_as(&c, user, "stolen").await.0, StatusCode::OK);
        // One notice per sign-in, not per download.
        assert_eq!(mails(&mut c).len(), 1 + 4);
    }

    #[tokio::test]
    async fn downloads_at_once_never_pass_the_limit() {
        let c = ctx().await;
        let user = create_user(&c.db.pool, "personal").await;
        let body = Some(upload(Uuid::new_v4(), 0));
        req(&c, user, Method::PUT, "/recovery-copy", body).await;
        let mut calls = tokio::task::JoinSet::new();
        for _ in 0..PER_SESSION + 4 {
            let app = c.app.clone();
            calls.spawn(async move {
                let request = Request::builder()
                    .method(Method::POST)
                    .uri("/recovery-copy/download")
                    .header(
                        "authorization",
                        format!("Bearer {}", token_with_session(user, "one")),
                    )
                    .header("content-type", "application/json")
                    .body(Body::from(json!({ "device_name": "Edge" }).to_string()))
                    .unwrap();
                app.oneshot(request).await.unwrap().status()
            });
        }
        let ok = calls
            .join_all()
            .await
            .into_iter()
            .filter(|s| *s == StatusCode::OK)
            .count();
        assert_eq!(ok as i64, PER_SESSION);
    }

    #[tokio::test]
    async fn a_token_without_a_session_has_only_the_account_limit() {
        let c = ctx().await;
        let user = create_user(&c.db.pool, "personal").await;
        let body = Some(upload(Uuid::new_v4(), 0));
        req(&c, user, Method::PUT, "/recovery-copy", body).await;
        let ask = || Some(json!({ "device_name": "Edge" }));
        for _ in 0..PER_ACCOUNT {
            let (status, _) = req(&c, user, Method::POST, "/recovery-copy/download", ask()).await;
            assert_eq!(status, StatusCode::OK);
        }
        let (status, _) = req(&c, user, Method::POST, "/recovery-copy/download", ask()).await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    }

    #[tokio::test]
    async fn free_can_see_and_remove_but_not_save_or_download() {
        let c = ctx().await;
        let user = create_user(&c.db.pool, "personal").await;
        let copy = Uuid::new_v4();
        req(
            &c,
            user,
            Method::PUT,
            "/recovery-copy",
            Some(upload(copy, 0)),
        )
        .await;
        sqlx::query("UPDATE users SET plan = 'free' WHERE id = $1")
            .bind(user)
            .execute(&c.db.pool)
            .await
            .unwrap();
        assert_eq!(download_as(&c, user, "s").await.0, StatusCode::FORBIDDEN);
        let (status, _) = req(
            &c,
            user,
            Method::PUT,
            "/recovery-copy",
            Some(upload(Uuid::new_v4(), 1)),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let (_, state) = req(&c, user, Method::GET, "/recovery-copy", None).await;
        assert_eq!(state["exists"], true);
        let uri = format!("/recovery-copy?copy_id={copy}");
        let (status, after) = req(&c, user, Method::DELETE, &uri, None).await;
        assert_eq!(
            (status, after["exists"].clone()),
            (StatusCode::OK, json!(false))
        );
    }

    #[tokio::test]
    async fn deleting_the_account_takes_the_copy() {
        let c = ctx().await;
        let user = create_user(&c.db.pool, "personal").await;
        req(
            &c,
            user,
            Method::PUT,
            "/recovery-copy",
            Some(upload(Uuid::new_v4(), 0)),
        )
        .await;
        download_as(&c, user, "s").await;
        sqlx::query("DELETE FROM users WHERE id = $1")
            .bind(user)
            .execute(&c.db.pool)
            .await
            .unwrap();
        let left: i64 = sqlx::query_scalar(
            "SELECT (SELECT COUNT(*) FROM key_recovery) + (SELECT COUNT(*) FROM key_recovery_downloads)",
        )
        .fetch_one(&c.db.pool)
        .await
        .unwrap();
        assert_eq!(left, 0);
    }
}
