//! Setting up another computer with a one-time code: the account's vault key
//! wrapped with a key the extension derives from the code it shows
//! (`VaultCrypto.wrapVaultKey`). The code never gets here; the server only
//! keeps that ciphertext for ten minutes.

use axum::{
    extract::{DefaultBodyLimit, Path, Query, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{post, put},
    Json, Router,
};
use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::{json, Value};
use uuid::Uuid;

use crate::{
    email::{send_recovery_email, RecoveryEvent},
    error::{ApiError, Result},
    middleware::auth::AuthUser,
    routes::{
        accounts::require_cloud_plan,
        recovery::{device_name, Wrapped},
    },
    AppState,
};

/// How long a code works, set here: the client has no say.
const TTL_MINUTES: i32 = 10;
/// New transfers and downloads an hour: by one sign-in and, well above it, by
/// the whole account, so a stolen session can't use up the owner's.
const PUTS_PER_SESSION: u32 = 5;
const PUTS_PER_ACCOUNT: u32 = 20;
const DOWNLOADS_PER_SESSION: u32 = 10;
const DOWNLOADS_PER_ACCOUNT: u32 = 30;
const HOUR: std::time::Duration = std::time::Duration::from_secs(3600);
/// The download notice isn't emailed twice to the same sign-in within this.
const MAIL_DEDUPE: std::time::Duration = std::time::Duration::from_secs(600);
const MAX_BODY: usize = 2 * 1024;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/key-transfers/download", post(download))
        .route("/key-transfers/{id}", put(save).get(status).delete(remove))
        .layer(DefaultBodyLimit::max(MAX_BODY))
}

#[derive(sqlx::FromRow)]
struct Row {
    id: Uuid,
    wrapped: Option<String>,
    session_id: Option<String>,
    expires_at: DateTime<Utc>,
    downloaded_at: Option<DateTime<Utc>>,
    done_at: Option<DateTime<Utc>>,
    finished_by: Option<String>,
}

impl Row {
    /// What the account may ask: never the wrapped key.
    fn status(&self) -> Value {
        let state = if self.done_at.is_some() {
            "done"
        } else if self.downloaded_at.is_some() {
            "downloaded"
        } else {
            "waiting"
        };
        json!({
            "state": state,
            "expires_at": self.expires_at,
            "finished_by": self.finished_by,
        })
    }
}

const COLUMNS: &str = "id, wrapped, session_id, expires_at, downloaded_at, done_at, finished_by";

/// The account's transfer. An expired one doesn't exist, and goes now.
async fn current(state: &AppState, user: Uuid) -> Result<Option<Row>> {
    sqlx::query("DELETE FROM key_transfers WHERE user_id = $1 AND expires_at <= NOW()")
        .bind(user)
        .execute(&state.db)
        .await?;
    Ok(sqlx::query_as::<_, Row>(sqlx::AssertSqlSafe(format!(
        "SELECT {COLUMNS} FROM key_transfers WHERE user_id = $1 AND expires_at > NOW()"
    )))
    .bind(user)
    .fetch_optional(&state.db)
    .await?)
}

/// Counts for the sign-in first, and for the account only if that passes.
/// Without a sign-in id only the account's limit applies. In memory, in fixed
/// windows that end on their own.
fn limit(state: &AppState, auth: &AuthUser, what: &str, session: u32, account: u32) -> Result<()> {
    let limiter = &state.rate_limiter;
    let by_session = auth
        .session_id
        .as_deref()
        .is_none_or(|s| limiter.check(&format!("transfer-{what}:{}:{s}", auth.id), session, HOUR));
    if by_session && limiter.check(&format!("transfer-{what}:{}", auth.id), account, HOUR) {
        Ok(())
    } else {
        Err(ApiError::TooManyRequests)
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Save {
    wrapped: Wrapped,
    device_name: String,
}

/// Replaces the account's transfer with this one.
async fn save(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<Uuid>,
    Json(body): Json<Save>,
) -> Result<Response> {
    require_cloud_plan(&state, auth.id).await?;
    if !body.wrapped.valid() {
        return Err(ApiError::BadRequest("invalid transfer".into()));
    }
    let name = device_name(&body.device_name)?;
    let wrapped = serde_json::to_string(&body.wrapped).map_err(anyhow::Error::from)?;

    // The same one again (its answer was lost) doesn't get more time; an id
    // never takes another content, nor comes back once it's done.
    let again = |row: Row| {
        if row.wrapped.as_deref() == Some(wrapped.as_str()) {
            Json(row.status()).into_response()
        } else {
            (StatusCode::CONFLICT, Json(row.status())).into_response()
        }
    };
    if let Some(row) = current(&state, auth.id).await?.filter(|r| r.id == id) {
        return Ok(again(row));
    }
    limit(&state, &auth, "put", PUTS_PER_SESSION, PUTS_PER_ACCOUNT)?;
    let saved = sqlx::query_as::<_, Row>(sqlx::AssertSqlSafe(format!(
        "INSERT INTO key_transfers (user_id, id, wrapped, session_id, device_name, expires_at)
         VALUES ($1, $2, $3, $4, $5, NOW() + make_interval(mins => $6))
         ON CONFLICT (user_id) DO UPDATE
         SET id = EXCLUDED.id, wrapped = EXCLUDED.wrapped, session_id = EXCLUDED.session_id,
             device_name = EXCLUDED.device_name, expires_at = EXCLUDED.expires_at,
             downloaded_at = NULL, done_at = NULL, finished_by = NULL
         WHERE key_transfers.id <> EXCLUDED.id OR key_transfers.expires_at <= NOW()
         RETURNING {COLUMNS}"
    )))
    .bind(auth.id)
    .bind(id)
    .bind(&wrapped)
    .bind(auth.session_id.as_deref())
    .bind(name)
    .bind(TTL_MINUTES)
    .fetch_optional(&state.db)
    .await?;
    match saved {
        Some(row) => Ok(Json(row.status()).into_response()),
        // The same one, sent twice at once.
        None => current(&state, auth.id)
            .await?
            .map(again)
            .ok_or(ApiError::NotFound),
    }
}

/// How the transfer this sign-in made is going. Another sign-in's, also one put
/// under the same id, is not found: it can never pass for this one, done or not.
async fn status(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<Uuid>,
) -> Result<Json<Value>> {
    require_cloud_plan(&state, auth.id).await?;
    let row = current(&state, auth.id)
        .await?
        .filter(|r| r.id == id && r.session_id == auth.session_id)
        .ok_or(ApiError::NotFound)?;
    Ok(Json(row.status()))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Download {
    device_name: String,
}

/// The wrapped key, as often as asked until it expires or is done.
async fn download(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<Download>,
) -> Result<Json<Value>> {
    require_cloud_plan(&state, auth.id).await?;
    let requester = device_name(&body.device_name)?;
    if current(&state, auth.id)
        .await?
        .is_none_or(|r| r.wrapped.is_none())
    {
        return Err(ApiError::NotFound);
    }
    limit(
        &state,
        &auth,
        "download",
        DOWNLOADS_PER_SESSION,
        DOWNLOADS_PER_ACCOUNT,
    )?;
    let (id, wrapped): (Uuid, String) = sqlx::query_as(
        "UPDATE key_transfers
         SET downloaded_at = COALESCE(downloaded_at, NOW()), finished_by = $2
         WHERE user_id = $1 AND expires_at > NOW() AND wrapped IS NOT NULL
         RETURNING id, wrapped",
    )
    .bind(auth.id)
    .bind(requester)
    .fetch_optional(&state.db)
    .await?
    .ok_or(ApiError::NotFound)?;
    let wrapped: Wrapped = serde_json::from_str(&wrapped).map_err(anyhow::Error::from)?;

    if let Some(to) = auth.email.as_deref() {
        let about = auth.session_id.as_deref().unwrap_or(requester);
        let key = format!("transfer-mail:{}:{about}", auth.id);
        if state.rate_limiter.check(&key, 1, MAIL_DEDUPE) {
            send_recovery_email(&state, to, RecoveryEvent::Transfer, Some(requester)).await;
        }
    }
    Ok(Json(json!({ "id": id, "wrapped": wrapped })))
}

#[derive(Deserialize)]
struct Remove {
    reason: Option<String>,
}

/// Cancel: the transfer goes. `?reason=done`: the other computer is set up, so
/// the wrapped key goes and the row only says so until it expires. Any plan,
/// never limited: it stores nothing new.
async fn remove(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<Uuid>,
    Query(query): Query<Remove>,
) -> Result<StatusCode> {
    let sql = match query.reason.as_deref() {
        None => "DELETE FROM key_transfers WHERE user_id = $1 AND id = $2",
        // Only one that was downloaded can have set up anything.
        Some("done") => {
            "UPDATE key_transfers SET wrapped = NULL, done_at = COALESCE(done_at, NOW())
             WHERE user_id = $1 AND id = $2 AND downloaded_at IS NOT NULL AND expires_at > NOW()"
        }
        Some(_) => return Err(ApiError::BadRequest("invalid reason".into())),
    };
    sqlx::query(sql)
        .bind(auth.id)
        .bind(id)
        .execute(&state.db)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(all(test, feature = "db-tests"))]
mod tests {
    use super::*;
    use crate::test_support::*;
    use axum::{body::Body, http::Method, http::Request};
    use base64::{engine::general_purpose::STANDARD, Engine};
    use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver};
    use tower::ServiceExt;

    fn wrapped(byte: u8) -> Value {
        json!({
            "v": 1, "kdf": "PBKDF2-SHA256", "iterations": 600000,
            "salt": STANDARD.encode([1u8; 16]),
            "iv": STANDARD.encode([2u8; 12]),
            "ct": STANDARD.encode([byte; 48]),
        })
    }

    fn upload(byte: u8) -> Value {
        json!({ "wrapped": wrapped(byte), "device_name": "Chrome 140 · macOS" })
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

    /// A request of one sign-in.
    async fn req(
        c: &Ctx,
        user: Uuid,
        session: &str,
        method: Method,
        uri: &str,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let request = Request::builder()
            .method(method)
            .uri(uri)
            .header(
                "authorization",
                format!("Bearer {}", token_with_session(user, session)),
            )
            .header("content-type", "application/json")
            .body(body.map_or_else(Body::empty, |b| Body::from(b.to_string())))
            .unwrap();
        let res = c.app.clone().oneshot(request).await.unwrap();
        let status = res.status();
        let bytes = axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .unwrap();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }

    fn uri(id: Uuid) -> String {
        format!("/key-transfers/{id}")
    }

    async fn put_as(c: &Ctx, user: Uuid, session: &str, id: Uuid, byte: u8) -> (StatusCode, Value) {
        req(c, user, session, Method::PUT, &uri(id), Some(upload(byte))).await
    }

    async fn get_as(c: &Ctx, user: Uuid, session: &str, id: Uuid) -> (StatusCode, Value) {
        req(c, user, session, Method::GET, &uri(id), None).await
    }

    async fn download_as(c: &Ctx, user: Uuid, session: &str) -> (StatusCode, Value) {
        let body = Some(json!({ "device_name": "Edge · Windows" }));
        req(
            c,
            user,
            session,
            Method::POST,
            "/key-transfers/download",
            body,
        )
        .await
    }

    async fn delete_as(c: &Ctx, user: Uuid, session: &str, uri: &str) -> StatusCode {
        req(c, user, session, Method::DELETE, uri, None).await.0
    }

    async fn expire(c: &Ctx) {
        sqlx::query("UPDATE key_transfers SET expires_at = NOW() - INTERVAL '1 second'")
            .execute(&c.db.pool)
            .await
            .unwrap();
    }

    async fn rows(c: &Ctx) -> i64 {
        sqlx::query_scalar("SELECT COUNT(*) FROM key_transfers")
            .fetch_one(&c.db.pool)
            .await
            .unwrap()
    }

    fn mails(c: &mut Ctx) -> Vec<String> {
        std::iter::from_fn(|| c.mail.try_recv().ok())
            .map(|(to, text)| {
                assert_eq!(to, "ana@acme.io");
                for secret in ["AQEBAQ", "AgICAg", "AwMDAw"] {
                    assert!(!text.contains(secret), "{text}");
                }
                text
            })
            .collect()
    }

    #[tokio::test]
    async fn a_transfer_is_downloaded_again_and_then_done() {
        let mut c = ctx().await;
        let user = create_user(&c.db.pool, "personal").await;
        let id = Uuid::new_v4();

        let (status, body) = put_as(&c, user, "a", id, 3).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let expires: DateTime<Utc> = body["expires_at"].as_str().unwrap().parse().unwrap();
        let left = (expires - Utc::now()).num_seconds();
        assert!((590..=600).contains(&left), "{left}");

        let (_, seen) = get_as(&c, user, "a", id).await;
        assert_eq!(seen["state"], "waiting");
        assert!(seen.get("wrapped").is_none(), "{seen}");
        // Nothing is done before a download.
        let done = format!("{}?reason=done", uri(id));
        assert_eq!(
            delete_as(&c, user, "n", &done).await,
            StatusCode::NO_CONTENT
        );
        assert_eq!(get_as(&c, user, "a", id).await.1["state"], "waiting");

        for _ in 0..2 {
            let (status, got) = download_as(&c, user, "n").await;
            assert_eq!(status, StatusCode::OK, "{got}");
            assert_eq!(got["id"], id.to_string());
            assert_eq!(got["wrapped"], wrapped(3));
        }
        let (_, seen) = get_as(&c, user, "a", id).await;
        assert_eq!(seen["state"], "downloaded");
        assert_eq!(seen["finished_by"], "Edge · Windows");

        delete_as(&c, user, "n", &done).await;
        let (_, seen) = get_as(&c, user, "a", id).await;
        assert_eq!(seen["state"], "done");
        assert_eq!(seen.as_object().unwrap().len(), 3, "{seen}");
        assert_eq!(download_as(&c, user, "n").await.0, StatusCode::NOT_FOUND);
        let kept: Option<String> = sqlx::query_scalar("SELECT wrapped FROM key_transfers")
            .fetch_one(&c.db.pool)
            .await
            .unwrap();
        assert_eq!(kept, None);
        // Its upload arriving again doesn't bring it back.
        assert_eq!(put_as(&c, user, "a", id, 3).await.0, StatusCode::CONFLICT);

        // One notice for both downloads of that sign-in.
        let sent = mails(&mut c);
        assert_eq!(sent.len(), 1, "{sent:?}");
        assert!(sent[0].contains("A computer started setting up with your account"));
        assert!(sent[0].contains("Edge · Windows"));
        assert!(sent[0].contains("can't be opened without the code"));
    }

    #[tokio::test]
    async fn only_the_owner_reaches_it() {
        let c = ctx().await;
        let user = create_user(&c.db.pool, "personal").await;
        let other = create_user(&c.db.pool, "personal").await;
        let id = Uuid::new_v4();
        put_as(&c, user, "a", id, 3).await;

        assert_eq!(get_as(&c, other, "a", id).await.0, StatusCode::NOT_FOUND);
        assert_eq!(download_as(&c, other, "a").await.0, StatusCode::NOT_FOUND);
        delete_as(&c, other, "a", &uri(id)).await;
        delete_as(&c, other, "a", &format!("{}?reason=done", uri(id))).await;
        // Their own under the same id is another one.
        put_as(&c, other, "a", id, 9).await;
        assert_eq!(download_as(&c, user, "n").await.1["wrapped"], wrapped(3));
        assert_eq!(get_as(&c, user, "a", id).await.1["state"], "downloaded");
    }

    #[tokio::test]
    async fn a_new_one_replaces_it_and_the_same_one_gets_no_more_time() {
        let c = ctx().await;
        let user = create_user(&c.db.pool, "personal").await;
        let (first, second) = (Uuid::new_v4(), Uuid::new_v4());
        put_as(&c, user, "a", first, 3).await;
        sqlx::query("UPDATE key_transfers SET expires_at = NOW() + INTERVAL '1 minute'")
            .execute(&c.db.pool)
            .await
            .unwrap();
        let (status, again) = put_as(&c, user, "a", first, 3).await;
        assert_eq!(status, StatusCode::OK);
        let expires: DateTime<Utc> = again["expires_at"].as_str().unwrap().parse().unwrap();
        assert!((expires - Utc::now()).num_seconds() <= 60);
        assert_eq!(
            put_as(&c, user, "a", first, 9).await.0,
            StatusCode::CONFLICT
        );

        download_as(&c, user, "n").await;
        put_as(&c, user, "a", second, 4).await;
        assert_eq!(get_as(&c, user, "a", first).await.0, StatusCode::NOT_FOUND);
        assert_eq!(get_as(&c, user, "a", second).await.1["state"], "waiting");
        // Cancel and done of the old one leave the new one.
        delete_as(&c, user, "a", &uri(first)).await;
        delete_as(&c, user, "n", &format!("{}?reason=done", uri(first))).await;
        assert_eq!(download_as(&c, user, "n").await.1["wrapped"], wrapped(4));
        assert_eq!(
            delete_as(&c, user, "a", &uri(second)).await,
            StatusCode::NO_CONTENT
        );
        assert_eq!(rows(&c).await, 0);
    }

    #[tokio::test]
    async fn another_sign_in_s_wrapped_key_never_passes_for_done() {
        let c = ctx().await;
        let user = create_user(&c.db.pool, "personal").await;
        let id = Uuid::new_v4();
        put_as(&c, user, "a", id, 3).await;
        // Removed and put again under the same id, then "set up".
        delete_as(&c, user, "stolen", &uri(id)).await;
        assert_eq!(put_as(&c, user, "stolen", id, 9).await.0, StatusCode::OK);
        download_as(&c, user, "stolen").await;
        delete_as(&c, user, "stolen", &format!("{}?reason=done", uri(id))).await;
        assert_eq!(get_as(&c, user, "a", id).await.0, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn an_expired_one_does_not_exist() {
        let c = ctx().await;
        let user = create_user(&c.db.pool, "personal").await;
        let id = Uuid::new_v4();
        for check in 0..3 {
            put_as(&c, user, "a", id, 3).await;
            expire(&c).await;
            let status = match check {
                0 => get_as(&c, user, "a", id).await.0,
                1 => download_as(&c, user, "n").await.0,
                _ => {
                    delete_as(&c, user, "n", &format!("{}?reason=done", uri(id))).await;
                    get_as(&c, user, "a", id).await.0
                }
            };
            assert_eq!(status, StatusCode::NOT_FOUND, "{check}");
            assert_eq!(rows(&c).await, 0, "{check}");
        }
        // And the daily job takes the ones nobody reads.
        put_as(&c, user, "a", id, 3).await;
        crate::retention::run(&c.db.pool).await.unwrap();
        assert_eq!(rows(&c).await, 1);
        expire(&c).await;
        crate::retention::run(&c.db.pool).await.unwrap();
        assert_eq!(rows(&c).await, 0);
    }

    #[tokio::test]
    async fn one_sign_in_cannot_use_up_the_account_s_limits() {
        let c = ctx().await;
        let user = create_user(&c.db.pool, "personal").await;
        let put = |s: &'static str| put_as(&c, user, s, Uuid::new_v4(), 3);
        for _ in 0..PUTS_PER_SESSION {
            assert_eq!(put("stolen").await.0, StatusCode::OK);
        }
        // Refused ones don't count for the account.
        for _ in 0..30 {
            assert_eq!(put("stolen").await.0, StatusCode::TOO_MANY_REQUESTS);
        }
        for s in ["b", "c", "d"] {
            for _ in 0..PUTS_PER_SESSION {
                assert_eq!(put(s).await.0, StatusCode::OK, "{s}");
            }
        }
        assert_eq!(put("e").await.0, StatusCode::TOO_MANY_REQUESTS);

        sqlx::query("DELETE FROM key_transfers")
            .execute(&c.db.pool)
            .await
            .unwrap();
        // With the account's puts used up, seeded straight in.
        sqlx::query(
            "INSERT INTO key_transfers (user_id, id, wrapped, device_name, expires_at)
             VALUES ($1, $2, $3, 'x', NOW() + INTERVAL '10 minutes')",
        )
        .bind(user)
        .bind(Uuid::new_v4())
        .bind(wrapped(3).to_string())
        .execute(&c.db.pool)
        .await
        .unwrap();
        for _ in 0..DOWNLOADS_PER_SESSION {
            assert_eq!(download_as(&c, user, "stolen").await.0, StatusCode::OK);
        }
        for _ in 0..40 {
            assert_eq!(
                download_as(&c, user, "stolen").await.0,
                StatusCode::TOO_MANY_REQUESTS
            );
        }
        for s in ["b", "c"] {
            for _ in 0..DOWNLOADS_PER_SESSION {
                assert_eq!(download_as(&c, user, s).await.0, StatusCode::OK, "{s}");
            }
        }
        assert_eq!(
            download_as(&c, user, "d").await.0,
            StatusCode::TOO_MANY_REQUESTS
        );
        // Cancel never runs out.
        for _ in 0..50 {
            let status = delete_as(&c, user, "stolen", &uri(Uuid::new_v4())).await;
            assert_eq!(status, StatusCode::NO_CONTENT);
        }
    }

    #[tokio::test]
    async fn a_token_without_a_session_has_only_the_account_limit() {
        let c = ctx().await;
        let user = create_user(&c.db.pool, "personal").await;
        for _ in 0..PUTS_PER_ACCOUNT {
            let (status, _) = call(
                &c.app,
                user,
                Method::PUT,
                &uri(Uuid::new_v4()),
                Some(upload(3)),
            )
            .await;
            assert_eq!(status, StatusCode::OK);
        }
        let (status, _) = call(
            &c.app,
            user,
            Method::PUT,
            &uri(Uuid::new_v4()),
            Some(upload(3)),
        )
        .await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    }

    #[tokio::test]
    async fn only_a_well_formed_one_is_stored() {
        let c = ctx().await;
        let user = create_user(&c.db.pool, "personal").await;
        for (field, value) in [
            ("v", json!(2)),
            ("iterations", json!(599_999)),
            ("ct", json!(STANDARD.encode([3u8; 32]))),
            ("code", json!("x")),
        ] {
            let mut body = upload(3);
            body["wrapped"][field] = value;
            let at = uri(Uuid::new_v4());
            let (status, _) = req(&c, user, "a", Method::PUT, &at, Some(body)).await;
            assert!(status.is_client_error(), "{field}: {status}");
        }
        for (name, expected) in [
            ("a\nb".to_string(), StatusCode::BAD_REQUEST),
            ("x".repeat(101), StatusCode::BAD_REQUEST),
            ("x".repeat(4000), StatusCode::PAYLOAD_TOO_LARGE),
        ] {
            let mut body = upload(3);
            body["device_name"] = json!(name);
            let at = uri(Uuid::new_v4());
            let (status, _) = req(&c, user, "a", Method::PUT, &at, Some(body)).await;
            assert_eq!(status, expected);
        }
        let at = format!("{}?reason=other", uri(Uuid::new_v4()));
        assert_eq!(delete_as(&c, user, "a", &at).await, StatusCode::BAD_REQUEST);
        assert_eq!(rows(&c).await, 0);
    }

    #[tokio::test]
    async fn free_can_only_cancel() {
        let c = ctx().await;
        let user = create_user(&c.db.pool, "personal").await;
        let id = Uuid::new_v4();
        put_as(&c, user, "a", id, 3).await;
        sqlx::query("UPDATE users SET plan = 'free' WHERE id = $1")
            .bind(user)
            .execute(&c.db.pool)
            .await
            .unwrap();
        assert_eq!(
            put_as(&c, user, "a", Uuid::new_v4(), 3).await.0,
            StatusCode::FORBIDDEN
        );
        assert_eq!(get_as(&c, user, "a", id).await.0, StatusCode::FORBIDDEN);
        assert_eq!(download_as(&c, user, "n").await.0, StatusCode::FORBIDDEN);
        assert_eq!(
            delete_as(&c, user, "a", &uri(id)).await,
            StatusCode::NO_CONTENT
        );
        assert_eq!(rows(&c).await, 0);
    }

    #[tokio::test]
    async fn deleting_the_account_takes_the_transfer() {
        let c = ctx().await;
        let user = create_user(&c.db.pool, "personal").await;
        put_as(&c, user, "a", Uuid::new_v4(), 3).await;
        sqlx::query("DELETE FROM users WHERE id = $1")
            .bind(user)
            .execute(&c.db.pool)
            .await
            .unwrap();
        assert_eq!(rows(&c).await, 0);
    }
}
