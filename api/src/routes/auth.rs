use axum::{
    extract::State,
    http::StatusCode,
    routing::{delete, get, post},
    Json, Router,
};
use chrono::Utc;
use serde::{Deserialize, Serialize};

use crate::{
    error::{ApiError, Result},
    middleware::auth::AuthUser,
    AppState,
};

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/auth/sync-user", post(sync_user))
        .route("/users/me", delete(delete_user))
        .route("/users/me/deletion", get(deletion_preview))
}

#[derive(Serialize, sqlx::FromRow)]
struct SyncUserResponse {
    id: uuid::Uuid,
    plan: String,
    /// Has a Personal subscription of their own (also while on a team), so
    /// the dashboard can offer to manage it.
    personal_subscription: bool,
    created_at: chrono::DateTime<Utc>,
    last_sync_at: Option<chrono::DateTime<Utc>>,
    accounts_count: i32,
    /// What's saved in the cloud: their own live vault items (2.x), or for an
    /// account that only ever pushed the 1.x blob, its count.
    /// `accounts_count` misses 2.x logins without a 2FA code.
    saved_items: i64,
    syncs_this_month: i64,
    devices_count: i64,
    /// End of the Personal trial (also once it's over: it was used).
    trial_ends_at: Option<chrono::DateTime<Utc>>,
    /// In the trial now (plan is `personal` because of it).
    trial_active: bool,
    /// Can start one (`POST /billing/trial`).
    trial_available: bool,
    /// The post-trial offer (50% off the first year) is open until then;
    /// the annual checkout applies it.
    trial_offer_until: Option<chrono::DateTime<Utc>>,
    /// True when this call just created the users row (brand-new account).
    /// Used by the web to fire a `sign_up` analytics event exactly once.
    #[sqlx(default)]
    is_new_user: bool,
}

#[derive(Deserialize, Default)]
struct SyncUserRequest {
    #[serde(default)]
    device_id: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    os: Option<String>,
    #[serde(default)]
    browser: Option<String>,
    /// ECDH P-256 public key (SPKI base64) for team shared-code key wrapping.
    #[serde(default)]
    public_key: Option<String>,
}

/// Called by the extension after login to ensure a `users` row exists.
///
/// Runs in its own task: a client that disconnects drops the request, and
/// once the row is inserted no later call is a new account, so the welcome
/// email (and the trial, the invite) would be lost with it.
async fn sync_user(
    State(state): State<AppState>,
    auth: AuthUser,
    raw: axum::body::Bytes,
) -> Result<Json<SyncUserResponse>> {
    tokio::spawn(sync_user_task(state, auth, raw))
        .await
        .map_err(anyhow::Error::from)?
}

async fn sync_user_task(
    state: AppState,
    auth: AuthUser,
    raw: axum::body::Bytes,
) -> Result<Json<SyncUserResponse>> {
    let body: SyncUserRequest = serde_json::from_slice(&raw).unwrap_or_default();

    let insert = sqlx::query(
        r#"
        INSERT INTO users (id, plan, created_at)
        VALUES ($1, 'free', $2)
        ON CONFLICT (id) DO NOTHING
        "#,
    )
    .bind(auth.id)
    .bind(Utc::now())
    .execute(&state.db)
    .await?;

    // rows_affected == 1 means the row was just inserted → brand-new account.
    let is_new_user = insert.rows_affected() == 1;
    let mut trial_ends = None;
    if is_new_user {
        // New accounts start with the Personal trial.
        if state.trial_enabled {
            trial_ends = crate::trial::start(&state.db, auth.id).await?;
        }
    } else {
        // Seen as Free right when the trial ends, not at the next hourly pass.
        crate::trial::expire(&state.db, Some(auth.id)).await?;
    }

    // Persist the email (from the JWT) so team features can show it.
    if let Some(email) = auth.email.as_deref() {
        let _ = sqlx::query("UPDATE users SET email = $1 WHERE id = $2")
            .bind(email)
            .bind(auth.id)
            .execute(&state.db)
            .await;
    }

    // Store/refresh the user's public key (for team shared-code key wrapping).
    if let Some(pk) = body.public_key.as_deref() {
        let _ = sqlx::query("UPDATE users SET public_key = $1 WHERE id = $2")
            .bind(pk)
            .bind(auth.id)
            .execute(&state.db)
            .await;
    }

    // Auto-accept a pending team invite addressed to this user's email when
    // the account was created after it (signed up from the invite email) and
    // isn't in a team yet. An account that already existed accepts or
    // declines it in the extension or from the email link.
    if let Some(email) = auth.email.as_deref() {
        let already_member: bool =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM team_members WHERE user_id = $1)")
                .bind(auth.id)
                .fetch_one(&state.db)
                .await
                .unwrap_or(true);
        if !already_member {
            let token: Option<String> = sqlx::query_scalar(
                r#"
                SELECT token FROM pending_invites
                WHERE lower(email) = lower($1) AND accepted_at IS NULL AND expires_at > NOW()
                  AND created_at <= (SELECT created_at FROM users WHERE id = $2)
                ORDER BY created_at DESC LIMIT 1
                "#,
            )
            .bind(email)
            .bind(auth.id)
            .fetch_optional(&state.db)
            .await
            .unwrap_or(None);
            if let Some(token) = token {
                let _ =
                    crate::routes::teams::accept_invite_inner(&state.db, &token, auth.id, email)
                        .await;
            }
        }
    }

    // After the auto-accept: an invited account is welcomed as a member.
    if let (true, Some(email)) = (is_new_user, auth.email.as_deref()) {
        let in_team: bool =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM team_members WHERE user_id = $1)")
                .bind(auth.id)
                .fetch_one(&state.db)
                .await
                .unwrap_or(false);
        crate::email::send_welcome_email(
            &state,
            email,
            crate::email::Welcome {
                trial_ends,
                // A device id: the extension is who's signing up.
                extension: body.device_id.is_some(),
                in_team,
            },
        )
        .await;
    }

    let plan: String = sqlx::query_scalar("SELECT plan FROM users WHERE id = $1")
        .bind(auth.id)
        .fetch_one(&state.db)
        .await
        .unwrap_or_else(|_| "free".to_string());

    if let (Some(device_id), Some(name), Some(os), Some(browser)) = (
        body.device_id.as_deref(),
        body.name.as_deref(),
        body.os.as_deref(),
        body.browser.as_deref(),
    ) {
        let is_new: bool = sqlx::query_scalar(
            "SELECT NOT EXISTS(SELECT 1 FROM devices WHERE user_id = $1 AND device_id = $2)",
        )
        .bind(auth.id)
        .bind(device_id)
        .fetch_one(&state.db)
        .await
        .unwrap_or(false);

        let _ = sqlx::query(
            r#"
            INSERT INTO devices (user_id, device_id, name, os, browser)
            VALUES ($1, $2, $3, $4, $5)
            ON CONFLICT (user_id, device_id) DO UPDATE
            SET name = EXCLUDED.name, os = EXCLUDED.os, browser = EXCLUDED.browser,
                last_seen_at = NOW()
            "#,
        )
        .bind(auth.id)
        .bind(device_id)
        .bind(name)
        .bind(os)
        .bind(browser)
        .execute(&state.db)
        .await;

        // Skip on the first device of a brand-new account — that user just got
        // the welcome email; this notice is for new devices on existing accounts.
        if is_new && !is_new_user {
            if let Some(email) = auth.email.as_deref() {
                crate::email::send_new_device_email(
                    state.send_emails,
                    state.resend_api_key.as_deref(),
                    &state.from_email,
                    email,
                    name,
                    &plan,
                    state.setup_code_email,
                )
                .await;
            }
        }
    }

    let user = sqlx::query_as::<_, SyncUserResponse>(sqlx::AssertSqlSafe(format!(
        r#"
        SELECT
            u.id, u.plan, (u.personal_subscription_id IS NOT NULL) AS personal_subscription, u.created_at,
            (SELECT updated_at FROM accounts WHERE user_id = u.id) AS last_sync_at,
            COALESCE((
                SELECT accounts_count FROM sync_logs
                WHERE user_id = u.id ORDER BY created_at DESC LIMIT 1
            ), 0) AS accounts_count,
            CASE WHEN EXISTS (SELECT 1 FROM vault_items v WHERE v.owner_id = u.id)
                 THEN (SELECT COUNT(*) FROM vault_items v
                       WHERE v.owner_id = u.id AND v.deleted_at IS NULL)
                 ELSE COALESCE((
                     SELECT accounts_count FROM sync_logs
                     WHERE user_id = u.id ORDER BY created_at DESC LIMIT 1
                 ), 0)::bigint
            END AS saved_items,
            (SELECT COUNT(*) FROM sync_logs
             WHERE user_id = u.id
               AND created_at >= date_trunc('month', NOW())) AS syncs_this_month,
            (SELECT COUNT(*) FROM devices WHERE user_id = u.id) AS devices_count,
            u.trial_ends_at,
            (u.plan = 'personal' AND NOT u.has_personal_cloud AND COALESCE(u.trial_ends_at > NOW(), false)) AS trial_active,
            ($2 AND u.plan = 'free' AND u.trial_ends_at IS NULL AND NOT u.has_personal_cloud) AS trial_available,
            CASE WHEN $3 AND {offer} THEN u.trial_offer_sent_at + make_interval(days => {days}) END AS trial_offer_until
        FROM users u
        WHERE u.id = $1
        "#,
        offer = crate::trial::offer_open_sql("u"),
        days = crate::trial::OFFER_OPEN_DAYS,
    )))
    .bind(auth.id)
    .bind(state.trial_enabled)
    .bind(!state.stripe_trial_offer_coupon_id.is_empty() && !state.stripe_personal_annual_price_id.is_empty())
    .fetch_one(&state.db)
    .await?;

    Ok(Json(SyncUserResponse {
        is_new_user,
        ..user
    }))
}

#[derive(sqlx::FromRow)]
struct TeamRef {
    id: uuid::Uuid,
    name: String,
    stripe_subscription_id: Option<String>,
    members: i64,
}

/// What deleting the caller's account would do, for the confirmation
/// dialog: subscriptions cancelled now, the team they own dissolved (with how
/// many members), the team they'd leave.
async fn deletion_preview(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<serde_json::Value>> {
    let personal: Option<String> =
        sqlx::query_scalar("SELECT personal_subscription_id FROM users WHERE id = $1")
            .bind(auth.id)
            .fetch_optional(&state.db)
            .await?
            .flatten();
    let owned = owned_teams(&state.db, auth.id).await?;
    let member_of: Option<String> = sqlx::query_scalar(
        "SELECT t.name FROM teams t JOIN team_members m ON m.team_id = t.id
         WHERE m.user_id = $1 AND t.owner_id <> $1 LIMIT 1",
    )
    .bind(auth.id)
    .fetch_optional(&state.db)
    .await?;
    Ok(Json(serde_json::json!({
        "personal_subscription": personal.is_some(),
        "owned_teams": owned.iter().map(|t| serde_json::json!({
            "name": t.name, "members": t.members, "subscription": t.stripe_subscription_id.is_some(),
        })).collect::<Vec<_>>(),
        "member_of": member_of,
    })))
}

async fn owned_teams(db: &sqlx::PgPool, user: uuid::Uuid) -> Result<Vec<TeamRef>> {
    Ok(sqlx::query_as::<_, TeamRef>(
        "SELECT t.id, t.name, t.stripe_subscription_id,
                (SELECT COUNT(*) FROM team_members m WHERE m.team_id = t.id) AS members
         FROM teams t WHERE t.owner_id = $1",
    )
    .bind(user)
    .fetch_all(db)
    .await?)
}

/// Deletes the users row (cascades take the rest). If this fails, the
/// `pending_deletion_at` flag makes the startup cleanup finish it.
async fn delete_user_row(state: &AppState, user: uuid::Uuid) {
    if let Err(e) = sqlx::query("DELETE FROM users WHERE id = $1")
        .bind(user)
        .execute(&state.db)
        .await
    {
        tracing::error!("deleting user row {user}: {e}");
    }
}

/// Whether Supabase reports the auth user as gone (404). Any other answer,
/// or none, is "not known to be gone".
async fn supabase_user_gone(state: &AppState, user: uuid::Uuid) -> bool {
    let url = format!("{}/auth/v1/admin/users/{user}", state.supabase_admin_base);
    matches!(
        reqwest::Client::new()
            .get(&url)
            .header("apikey", &state.supabase_service_key)
            .bearer_auth(&state.supabase_service_key)
            .send()
            .await,
        Ok(r) if r.status() == reqwest::StatusCode::NOT_FOUND
    )
}

/// Steps 1–3 of `delete_user`: billing, then teams.
async fn prepare_deletion(state: &AppState, user: uuid::Uuid) -> Result<()> {
    let personal: Option<String> =
        sqlx::query_scalar("SELECT personal_subscription_id FROM users WHERE id = $1")
            .bind(user)
            .fetch_optional(&state.db)
            .await?
            .flatten();
    let owned = owned_teams(&state.db, user).await?;
    let mut cancelled: Vec<&str> = Vec::new();
    let failed = |what: &str, cancelled: &[&str]| {
        let done = if cancelled.is_empty() {
            String::new()
        } else {
            format!(" Already cancelled: {}.", cancelled.join(", "))
        };
        ApiError::ServiceUnavailable(format!(
            "Could not cancel {what}; your account was not deleted.{done} Try again in a moment."
        ))
    };
    if let Some(sub) = personal.as_deref() {
        crate::routes::billing::cancel_subscription_now(state, sub)
            .await
            .map_err(|_| failed("your Personal subscription", &cancelled))?;
        // Recorded right away (incl. the plan: Personal ends now, a team
        // plan stays), so a later failure leaves a consistent account.
        sqlx::query(
            "UPDATE users SET personal_subscription_id = NULL, has_personal_cloud = false,
             plan = CASE WHEN plan = 'personal' THEN 'free' ELSE plan END WHERE id = $1",
        )
        .bind(user)
        .execute(&state.db)
        .await?;
        cancelled.push("your Personal subscription");
    }
    // Each team: its subscription cancelled, then the team dissolved — never
    // a team left without its subscription if a later step fails.
    for team in &owned {
        if let Some(sub) = team.stripe_subscription_id.as_deref() {
            crate::routes::billing::cancel_subscription_now(state, sub)
                .await
                .map_err(|_| failed("the team subscription", &cancelled))?;
            cancelled.push("the team subscription");
        }
        crate::routes::teams::dissolve_team(&state.db, team.id).await?;
        tracing::info!(
            "team {} dissolved: its owner deleted their account",
            team.id
        );
    }
    let memberships: Vec<uuid::Uuid> =
        sqlx::query_scalar("SELECT team_id FROM team_members WHERE user_id = $1")
            .bind(user)
            .fetch_all(&state.db)
            .await?;
    for team_id in memberships {
        crate::routes::teams::remove_member_atomic(&state.db, team_id, user).await?;
    }
    Ok(())
}

/// Deletes the caller's account:
/// 0. `deletion_started_at` is set first: from then on no checkout or team
///    creation is accepted, and a checkout completing anyway cancels its
///    subscription (billing.rs webhook) — so nothing is missed below;
/// 1. every subscription they pay for is cancelled now in Stripe (Personal,
///    and the team's if they own one). Each one is recorded as cancelled as
///    soon as Stripe confirms, so if a later one fails the request stops,
///    says what was already cancelled, and a retry continues from there;
/// 2. a team they own is dissolved (members go back to Personal/Free and
///    lose its shared items; their own vaults are untouched);
/// 3. a team they belong to is left;
/// 4. the Supabase user and the database row are deleted (cascades take
///    their vault, devices, invites and shares — migration 0019).
async fn delete_user(State(state): State<AppState>, auth: AuthUser) -> Result<StatusCode> {
    sqlx::query("UPDATE users SET deletion_started_at = NOW() WHERE id = $1")
        .bind(auth.id)
        .execute(&state.db)
        .await?;
    match prepare_deletion(&state, auth.id).await {
        Ok(()) => {}
        Err(e) => {
            let _ = sqlx::query("UPDATE users SET deletion_started_at = NULL WHERE id = $1")
                .bind(auth.id)
                .execute(&state.db)
                .await;
            return Err(e);
        }
    }
    // Mark for deletion first. If the DELETE below fails after Supabase succeeds,
    // the flag survives and the startup cleanup in main() finishes the job.
    sqlx::query("UPDATE users SET pending_deletion_at = NOW() WHERE id = $1")
        .bind(auth.id)
        .execute(&state.db)
        .await?;

    let url = format!(
        "{}/auth/v1/admin/users/{}",
        state.supabase_admin_base, auth.id
    );
    let clear_flags = || async {
        let _ = sqlx::query(
            "UPDATE users SET pending_deletion_at = NULL, deletion_started_at = NULL WHERE id = $1",
        )
        .bind(auth.id)
        .execute(&state.db)
        .await;
    };
    let sb_res = match reqwest::Client::new()
        .delete(&url)
        .header("apikey", &state.supabase_service_key)
        .bearer_auth(&state.supabase_service_key)
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => {
            // No answer. The deletion may still have happened (the connection
            // dropped after Supabase deleted the user): ask. Gone → finish
            // deleting the row; still there (or unknown) → the account stays
            // usable and the deletion can be retried (a retry's 404 finishes).
            if supabase_user_gone(&state, auth.id).await {
                delete_user_row(&state, auth.id).await;
                return Ok(StatusCode::NO_CONTENT);
            }
            clear_flags().await;
            return Err(anyhow::anyhow!("Supabase request failed: {e}").into());
        }
    };

    // 404: the Supabase user is already gone (an earlier attempt deleted it
    // but didn't get to the row) — finish the job.
    if !sb_res.status().is_success() && sb_res.status() != reqwest::StatusCode::NOT_FOUND {
        // Supabase deletion failed — clear the flag so the user can retry.
        let _ = sqlx::query(
            "UPDATE users SET pending_deletion_at = NULL, deletion_started_at = NULL WHERE id = $1",
        )
        .bind(auth.id)
        .execute(&state.db)
        .await;
        let status = sb_res.status();
        return Err(anyhow::anyhow!("Supabase deletion returned {status}").into());
    }

    // Supabase user is gone — remove DB row (CASCADE handles the rest).
    delete_user_row(&state, auth.id).await;

    Ok(StatusCode::NO_CONTENT)
}

#[cfg(all(test, feature = "db-tests"))]
mod db_tests {
    use super::*;
    use crate::test_support::{call, call_with_email, create_user, test_db, test_state, TestDb};
    use axum::http::Method;
    use std::sync::{Arc, Mutex};
    use uuid::Uuid;

    /// A local stand-in for Stripe (DELETE /v1/subscriptions/:id; ids
    /// starting with `sub_fail` answer 500) and Supabase's admin API
    /// (DELETE /auth/v1/admin/users/:id). Returns its base URL and the
    /// requests it received.
    async fn stand_in() -> (String, Arc<Mutex<Vec<String>>>) {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let log = seen.clone();
        let app = Router::new().fallback(move |req: axum::extract::Request| {
            let log = log.clone();
            async move {
                let path = req.uri().path().to_string();
                log.lock()
                    .unwrap()
                    .push(format!("{} {}", req.method(), path));
                if path.contains("/sub_fail") {
                    StatusCode::INTERNAL_SERVER_ERROR
                } else {
                    StatusCode::OK
                }
            }
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (base, seen)
    }

    async fn app() -> (Router, sqlx::PgPool, TestDb, Arc<Mutex<Vec<String>>>) {
        let db = test_db().await;
        let pool = db.pool.clone();
        let (base, seen) = stand_in().await;
        let mut state = test_state(pool.clone());
        state.stripe_secret_key = "sk_test".into();
        state.stripe_api_base = base.clone();
        state.supabase_admin_base = base;
        (router().with_state(state), pool, db, seen)
    }

    async fn exists(db: &sqlx::PgPool, sql: &str, id: Uuid) -> bool {
        sqlx::query_scalar::<_, bool>(sqlx::AssertSqlSafe(format!("SELECT EXISTS({sql})")))
            .bind(id)
            .fetch_one(db)
            .await
            .unwrap()
    }

    /// A team owned by `owner` (subscription `sub`) with `member`; the owner
    /// shared a code with the member and invited someone.
    async fn team(db: &sqlx::PgPool, owner: Uuid, member: Uuid, sub: &str) -> Uuid {
        let t: Uuid = sqlx::query_scalar(
            "INSERT INTO teams (name, owner_id, stripe_subscription_id) VALUES ('Acme', $1, $2) RETURNING id",
        )
        .bind(owner)
        .bind(sub)
        .fetch_one(db)
        .await
        .unwrap();
        for (u, role) in [(owner, "owner"), (member, "member")] {
            sqlx::query("INSERT INTO team_members (team_id, user_id, role) VALUES ($1, $2, $3)")
                .bind(t)
                .bind(u)
                .bind(role)
                .execute(db)
                .await
                .unwrap();
        }
        let code: Uuid = sqlx::query_scalar(
            "INSERT INTO shared_codes (owner_id, team_id, account_name, encrypted_secret, sharing_key_iv)
             VALUES ($1, $2, 'GitHub', 'x', 'y') RETURNING id",
        )
        .bind(owner).bind(t).fetch_one(db).await.unwrap();
        sqlx::query("INSERT INTO share_access (shared_code_id, user_id) VALUES ($1, $2)")
            .bind(code)
            .bind(member)
            .execute(db)
            .await
            .unwrap();
        sqlx::query("INSERT INTO pending_invites (email, team_id, invited_by, token) VALUES ('new@x.com', $1, $2, $3)")
            .bind(t).bind(owner).bind(Uuid::new_v4().to_string()).execute(db).await.unwrap();
        t
    }

    #[tokio::test]
    async fn the_owner_deleting_their_account_cancels_billing_and_dissolves_the_team() {
        let (app, db, _g, seen) = app().await;
        let (owner, member) = (
            create_user(&db, "team_lite").await,
            create_user(&db, "team_lite").await,
        );
        sqlx::query("UPDATE users SET has_personal_cloud = true, personal_subscription_id = 'sub_personal' WHERE id = $1")
            .bind(owner).execute(&db).await.unwrap();
        let t = team(&db, owner, member, "sub_team").await;

        let (_, preview) = call(&app, owner, Method::GET, "/users/me/deletion", None).await;
        assert_eq!(preview["personal_subscription"], true);
        assert_eq!(preview["owned_teams"][0]["name"], "Acme");
        assert_eq!(preview["owned_teams"][0]["members"], 2);

        let (s, _) = call(&app, owner, Method::DELETE, "/users/me", None).await;
        assert_eq!(s, StatusCode::NO_CONTENT);
        let calls = seen.lock().unwrap().clone();
        assert!(
            calls.contains(&"DELETE /v1/subscriptions/sub_personal".to_string()),
            "{calls:?}"
        );
        assert!(
            calls.contains(&"DELETE /v1/subscriptions/sub_team".to_string()),
            "{calls:?}"
        );
        assert!(
            calls.contains(&format!("DELETE /auth/v1/admin/users/{owner}")),
            "{calls:?}"
        );

        assert!(!exists(&db, "SELECT 1 FROM users WHERE id = $1", owner).await);
        assert!(!exists(&db, "SELECT 1 FROM teams WHERE id = $1", t).await);
        let plan: String = sqlx::query_scalar("SELECT plan FROM users WHERE id = $1")
            .bind(member)
            .fetch_one(&db)
            .await
            .unwrap();
        assert_eq!(plan, "free");
        assert!(!exists(&db, "SELECT 1 FROM share_access WHERE user_id = $1", member).await);
    }

    #[tokio::test]
    async fn a_member_deleting_their_account_leaves_the_team_which_carries_on() {
        let (app, db, _g, seen) = app().await;
        let (owner, member) = (
            create_user(&db, "team_lite").await,
            create_user(&db, "team_lite").await,
        );
        let t = team(&db, owner, member, "sub_team").await;
        // The member shared a code of their own with the owner.
        let theirs: Uuid = sqlx::query_scalar(
            "INSERT INTO shared_codes (owner_id, team_id, account_name, encrypted_secret, sharing_key_iv)
             VALUES ($1, $2, 'AWS', 'x', 'y') RETURNING id",
        )
        .bind(member)
        .bind(t)
        .fetch_one(&db)
        .await
        .unwrap();
        sqlx::query("INSERT INTO share_access (shared_code_id, user_id) VALUES ($1, $2)")
            .bind(theirs)
            .bind(owner)
            .execute(&db)
            .await
            .unwrap();
        let (s, _) = call(&app, member, Method::DELETE, "/users/me", None).await;
        assert_eq!(s, StatusCode::NO_CONTENT);
        assert!(!seen
            .lock()
            .unwrap()
            .iter()
            .any(|c| c.contains("/v1/subscriptions/")));
        assert!(!exists(&db, "SELECT 1 FROM users WHERE id = $1", member).await);
        assert!(exists(&db, "SELECT 1 FROM teams WHERE id = $1", t).await);
        assert!(exists(&db, "SELECT 1 FROM shared_codes WHERE team_id = $1", t).await);
        // The code they shared went with them (and the owner's access to it).
        assert!(!exists(&db, "SELECT 1 FROM shared_codes WHERE id = $1", theirs).await);
    }

    #[tokio::test]
    async fn if_stripe_cannot_cancel_nothing_is_deleted() {
        let (app, db, _g, seen) = app().await;
        let (owner, member) = (
            create_user(&db, "team_lite").await,
            create_user(&db, "team_lite").await,
        );
        let t = team(&db, owner, member, "sub_fail_team").await;
        let (s, _) = call(&app, owner, Method::DELETE, "/users/me", None).await;
        assert_eq!(s, StatusCode::SERVICE_UNAVAILABLE);
        assert!(!seen
            .lock()
            .unwrap()
            .iter()
            .any(|c| c.contains("/auth/v1/admin/users/")));
        assert!(exists(&db, "SELECT 1 FROM users WHERE id = $1 AND pending_deletion_at IS NULL AND deletion_started_at IS NULL", owner).await);
        assert!(exists(&db, "SELECT 1 FROM teams WHERE id = $1", t).await);
    }

    #[tokio::test]
    async fn a_second_cancellation_failing_says_what_was_cancelled_and_a_retry_continues() {
        let (app, db, _g, seen) = app().await;
        let (owner, member) = (
            create_user(&db, "team_lite").await,
            create_user(&db, "team_lite").await,
        );
        sqlx::query("UPDATE users SET has_personal_cloud = true, personal_subscription_id = 'sub_personal' WHERE id = $1")
            .bind(owner).execute(&db).await.unwrap();
        let t = team(&db, owner, member, "sub_fail_team").await;

        let (s, body) = call(&app, owner, Method::DELETE, "/users/me", None).await;
        assert_eq!(s, StatusCode::SERVICE_UNAVAILABLE);
        let msg = body["error"].as_str().unwrap();
        assert!(
            msg.contains("Could not cancel the team subscription"),
            "{msg}"
        );
        assert!(
            msg.contains("Already cancelled: your Personal subscription"),
            "{msg}"
        );
        // Personal is recorded as cancelled; the team is untouched; the
        // account can still be used and deleted again.
        assert!(exists(&db, "SELECT 1 FROM users WHERE id = $1 AND personal_subscription_id IS NULL AND deletion_started_at IS NULL", owner).await);
        // Personal ended now: no longer on Personal (the team plan stays).
        let plan: String = sqlx::query_scalar("SELECT plan FROM users WHERE id = $1")
            .bind(owner)
            .fetch_one(&db)
            .await
            .unwrap();
        assert_eq!(plan, "team_lite");
        assert!(
            exists(
                &db,
                "SELECT 1 FROM teams WHERE id = $1 AND stripe_subscription_id = 'sub_fail_team'",
                t
            )
            .await
        );

        // Stripe works again: the retry only cancels what's left.
        sqlx::query("UPDATE teams SET stripe_subscription_id = 'sub_team_ok' WHERE id = $1")
            .bind(t)
            .execute(&db)
            .await
            .unwrap();
        seen.lock().unwrap().clear();
        let (s, _) = call(&app, owner, Method::DELETE, "/users/me", None).await;
        assert_eq!(s, StatusCode::NO_CONTENT);
        let calls = seen.lock().unwrap().clone();
        assert!(
            calls.contains(&"DELETE /v1/subscriptions/sub_team_ok".to_string()),
            "{calls:?}"
        );
        assert!(
            !calls.iter().any(|c| c.contains("sub_personal")),
            "{calls:?}"
        );
        assert!(!exists(&db, "SELECT 1 FROM users WHERE id = $1", owner).await);
    }

    #[tokio::test]
    async fn without_a_stripe_key_a_paid_account_is_not_deleted() {
        let db = test_db().await;
        let (base, _) = stand_in().await;
        let mut state = test_state(db.pool.clone());
        state.stripe_api_base = base.clone();
        state.supabase_admin_base = base; // stripe_secret_key stays empty
        let app = router().with_state(state);
        let user = create_user(&db.pool, "personal").await;
        sqlx::query("UPDATE users SET personal_subscription_id = 'sub_personal' WHERE id = $1")
            .bind(user)
            .execute(&db.pool)
            .await
            .unwrap();
        let (s, _) = call(&app, user, Method::DELETE, "/users/me", None).await;
        assert_eq!(s, StatusCode::SERVICE_UNAVAILABLE);
        assert!(
            exists(
                &db.pool,
                "SELECT 1 FROM users WHERE id = $1 AND personal_subscription_id = 'sub_personal'",
                user
            )
            .await
        );
    }

    #[tokio::test]
    async fn personal_cancelled_then_supabase_unreachable_leaves_a_usable_free_account() {
        let db = test_db().await;
        let (base, seen) = stand_in().await;
        let mut state = test_state(db.pool.clone());
        state.stripe_secret_key = "sk_test".into();
        state.stripe_api_base = base;
        // Supabase unreachable.
        state.supabase_admin_base = "http://127.0.0.1:9".into();
        let app = router().with_state(state);
        let user = create_user(&db.pool, "personal").await;
        sqlx::query("UPDATE users SET has_personal_cloud = true, personal_subscription_id = 'sub_personal' WHERE id = $1")
            .bind(user).execute(&db.pool).await.unwrap();
        let (s, _) = call(&app, user, Method::DELETE, "/users/me", None).await;
        assert_eq!(s, StatusCode::INTERNAL_SERVER_ERROR);
        assert!(seen
            .lock()
            .unwrap()
            .contains(&"DELETE /v1/subscriptions/sub_personal".to_string()));
        // Still there, on Free (Personal really ended), and not stuck as
        // "being deleted": it can buy again or retry the deletion.
        assert!(
            exists(
                &db.pool,
                "SELECT 1 FROM users WHERE id = $1 AND plan = 'free'
            AND deletion_started_at IS NULL AND pending_deletion_at IS NULL",
                user
            )
            .await
        );
    }

    /// A Supabase that deletes the user but drops the connection before
    /// answering (the DELETE gets no response), then reports it gone (404).
    async fn supabase_losing_the_answer() -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            loop {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut buf = [0u8; 2048];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                if buf[..n].starts_with(b"GET") {
                    let _ = sock
                        .write_all(b"HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\nconnection: close\r\n\r\n")
                        .await;
                }
                // DELETE: dropped without a response.
            }
        });
        base
    }

    #[tokio::test]
    async fn a_lost_supabase_answer_after_the_user_was_deleted_still_removes_the_data() {
        let db = test_db().await;
        let mut state = test_state(db.pool.clone());
        state.supabase_admin_base = supabase_losing_the_answer().await;
        let app = router().with_state(state);
        let user = create_user(&db.pool, "free").await;
        let (s, _) = call(&app, user, Method::DELETE, "/users/me", None).await;
        assert_eq!(s, StatusCode::NO_CONTENT);
        assert!(!exists(&db.pool, "SELECT 1 FROM users WHERE id = $1", user).await);
    }

    fn trial_app(db: &sqlx::PgPool) -> Router {
        let mut state = test_state(db.clone());
        state.trial_enabled = true;
        router()
            .merge(crate::routes::billing::router())
            .with_state(state)
    }

    #[tokio::test]
    async fn a_new_account_starts_the_trial_once() {
        let db = test_db().await;
        let app = trial_app(&db.pool);
        let user = Uuid::new_v4();
        let (s, body) = call(&app, user, Method::POST, "/auth/sync-user", None).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(body["plan"], "personal");
        assert_eq!(body["trial_active"], true);
        assert_eq!(body["trial_available"], false);
        assert!(body["trial_ends_at"].is_string());

        // Asking again changes nothing.
        let (s, _) = call(&app, user, Method::POST, "/billing/trial", None).await;
        assert_eq!(s, StatusCode::BAD_REQUEST);

        // Over: the next sync-user sees Free right away.
        sqlx::query("UPDATE users SET trial_ends_at = NOW() - interval '1 minute' WHERE id = $1")
            .bind(user)
            .execute(&db.pool)
            .await
            .unwrap();
        let (_, body) = call(&app, user, Method::POST, "/auth/sync-user", None).await;
        assert_eq!(body["plan"], "free");
        assert_eq!(body["trial_active"], false);
        assert_eq!(body["trial_available"], false);
    }

    #[tokio::test]
    async fn an_existing_free_account_can_start_the_trial() {
        let db = test_db().await;
        let app = trial_app(&db.pool);
        let user = create_user(&db.pool, "free").await;
        let (_, body) = call(&app, user, Method::POST, "/auth/sync-user", None).await;
        assert_eq!(
            (body["plan"].as_str(), body["trial_available"].as_bool()),
            (Some("free"), Some(true))
        );

        let (s, body) = call(&app, user, Method::POST, "/billing/trial", None).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(body["plan"], "personal");
        let (_, body) = call(&app, user, Method::POST, "/auth/sync-user", None).await;
        assert_eq!(body["trial_active"], true);
    }

    #[tokio::test]
    async fn sync_user_is_new_user_true_first_time_false_second() {
        let db = test_db().await;
        let app = router()
            .merge(crate::routes::billing::router())
            .with_state(test_state(db.pool.clone()));
        let user = Uuid::new_v4();
        // First call: row is inserted → is_new_user true.
        let (s, body) = call(&app, user, Method::POST, "/auth/sync-user", None).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(
            body["is_new_user"], true,
            "first sync-user call must report is_new_user: true"
        );
        // Second call: row already exists → is_new_user false.
        let (_, body2) = call(&app, user, Method::POST, "/auth/sync-user", None).await;
        assert_eq!(
            body2["is_new_user"], false,
            "subsequent sync-user calls must report is_new_user: false"
        );
    }

    #[tokio::test]
    async fn sync_user_says_whether_anything_is_saved_in_the_cloud() {
        let db = test_db().await;
        let app = router().with_state(test_state(db.pool.clone()));
        let (user, other) = (
            create_user(&db.pool, "personal").await,
            create_user(&db.pool, "personal").await,
        );
        let saved = |who| {
            let app = app.clone();
            async move {
                let (s, body) = call(&app, who, Method::POST, "/auth/sync-user", None).await;
                assert_eq!(s, StatusCode::OK);
                body["saved_items"].as_i64().expect("saved_items")
            }
        };
        assert_eq!(saved(user).await, 0);

        // A 2.x vault item of their own; nobody else's.
        let item = Uuid::new_v4();
        sqlx::query("INSERT INTO vault_items (id, owner_id, encrypted_item) VALUES ($1, $2, 'x')")
            .bind(item)
            .bind(user)
            .execute(&db.pool)
            .await
            .unwrap();
        assert_eq!(saved(user).await, 1);
        assert_eq!(saved(other).await, 0);

        // Deleted: only the tombstone is left.
        sqlx::query("UPDATE vault_items SET deleted_at = NOW(), encrypted_item = '' WHERE id = $1")
            .bind(item)
            .execute(&db.pool)
            .await
            .unwrap();
        assert_eq!(saved(user).await, 0);

        // A 1.x client, which has no vault items: the count of its last push.
        for count in [2, 0] {
            sqlx::query(
                "INSERT INTO sync_logs (user_id, device_id, action, accounts_count, created_at)
                 VALUES ($1, 'd', 'push', $2, clock_timestamp())",
            )
            .bind(other)
            .bind(count)
            .execute(&db.pool)
            .await
            .unwrap();
            assert_eq!(saved(other).await, count);
        }
    }

    #[tokio::test]
    async fn the_welcome_email_knows_where_the_signup_came_from() {
        let db = test_db().await;
        let (mailbox, mut sent) = tokio::sync::mpsc::unbounded_channel();
        let mut state = test_state(db.pool.clone());
        state.welcome_mailbox = Some(mailbox);
        let app = router().with_state(state);
        let sign_up = |email: &'static str, body: Option<serde_json::Value>| {
            let app = app.clone();
            async move {
                let user = Uuid::new_v4();
                let (s, _) = call_with_email(
                    &app,
                    user,
                    Some(email),
                    Method::POST,
                    "/auth/sync-user",
                    body,
                )
                .await;
                assert_eq!(s, StatusCode::OK);
                user
            }
        };

        sign_up("ana@acme.example", None).await;
        let (_, text) = sent.try_recv().unwrap();
        assert!(text.contains("Add OTPilot to Chrome"));
        assert!(text.contains("add a team later"));

        let device = serde_json::json!({
            "device_id": "d1", "name": "Chrome", "os": "macOS", "browser": "Chrome"
        });
        sign_up("leo@acme.example", Some(device)).await;
        let (_, text) = sent.try_recv().unwrap();
        assert!(!text.contains("Add OTPilot to Chrome"));

        // Invited before signing up: welcomed once the invite is accepted.
        let owner = create_user(&db.pool, "team_lite").await;
        let team: Uuid = sqlx::query_scalar(
            "INSERT INTO teams (name, owner_id) VALUES ('Acme', $1) RETURNING id",
        )
        .bind(owner)
        .fetch_one(&db.pool)
        .await
        .unwrap();
        sqlx::query(
            // Sent before the account exists, by the database's clock too: a
            // Postgres in a VM can be a few ms ahead of this process.
            "INSERT INTO pending_invites (email, team_id, invited_by, token, created_at) VALUES ('eva@acme.example', $1, $2, 't1', NOW() - INTERVAL '1 minute')",
        )
        .bind(team)
        .bind(owner)
        .execute(&db.pool)
        .await
        .unwrap();
        sign_up("eva@acme.example", None).await;
        let (to, text) = sent.try_recv().unwrap();
        assert_eq!(to, "eva@acme.example");
        assert!(!text.contains("add a team later"));
        assert!(sent.try_recv().is_err());
    }

    fn signup_request(user: Uuid, email: &str) -> axum::http::Request<axum::body::Body> {
        axum::http::Request::post("/auth/sync-user")
            .header(
                "authorization",
                format!(
                    "Bearer {}",
                    crate::test_support::token_with_email(user, Some(email))
                ),
            )
            .body(axum::body::Body::empty())
            .unwrap()
    }

    #[tokio::test]
    async fn the_welcome_email_goes_out_even_if_the_client_disconnects() {
        use tower::ServiceExt;
        let db = test_db().await;
        let (mailbox, mut sent) = tokio::sync::mpsc::unbounded_channel();
        let mut state = test_state(db.pool.clone());
        state.welcome_mailbox = Some(mailbox);
        let app = router().with_state(state);
        let user = Uuid::new_v4();
        // Holds the request right after it creates the row (the invite lookup).
        let mut lock = db.pool.begin().await.unwrap();
        sqlx::query("LOCK TABLE team_members IN ACCESS EXCLUSIVE MODE")
            .execute(&mut *lock)
            .await
            .unwrap();
        let request = tokio::spawn(
            app.clone()
                .oneshot(signup_request(user, "ana@acme.example")),
        );
        crate::test_support::wait_for_lock_waits(&db.pool, 1).await;
        // The connection drops: hyper drops the request's future.
        request.abort();
        assert!(request.await.unwrap_err().is_cancelled());
        lock.rollback().await.unwrap();

        let (to, _) = tokio::time::timeout(std::time::Duration::from_secs(5), sent.recv())
            .await
            .expect("no welcome email")
            .unwrap();
        assert_eq!(to, "ana@acme.example");
        // Once: signing in again sends nothing.
        let (s, _) = call_with_email(
            &app,
            user,
            Some("ana@acme.example"),
            Method::POST,
            "/auth/sync-user",
            None,
        )
        .await;
        assert_eq!(s, StatusCode::OK);
        assert!(sent.try_recv().is_err());
    }

    #[tokio::test]
    async fn one_welcome_email_for_simultaneous_requests_and_none_for_old_accounts() {
        let db = test_db().await;
        let (mailbox, mut sent) = tokio::sync::mpsc::unbounded_channel();
        let mut state = test_state(db.pool.clone());
        state.welcome_mailbox = Some(mailbox);
        let app = router().with_state(state);
        let user = Uuid::new_v4();
        let sign_in = |user, email| {
            call_with_email(
                &app,
                user,
                Some(email),
                Method::POST,
                "/auth/sync-user",
                None,
            )
        };
        let answers = tokio::join!(
            sign_in(user, "leo@acme.example"),
            sign_in(user, "leo@acme.example"),
            sign_in(user, "leo@acme.example"),
            sign_in(user, "leo@acme.example"),
        );
        for (status, _) in [answers.0, answers.1, answers.2, answers.3] {
            assert_eq!(status, StatusCode::OK);
        }
        assert_eq!(sent.try_recv().unwrap().0, "leo@acme.example");
        assert!(sent.try_recv().is_err());

        let old = create_user(&db.pool, "free").await;
        sign_in(old, "eva@acme.example").await;
        assert!(sent.try_recv().is_err());
    }

    #[tokio::test]
    async fn an_invite_accepted_at_signup_is_audited_once() {
        let db = test_db().await;
        let app = router().with_state(test_state(db.pool.clone()));
        let owner = create_user(&db.pool, "team_lite").await;
        let team: Uuid = sqlx::query_scalar(
            "INSERT INTO teams (name, owner_id) VALUES ('Acme', $1) RETURNING id",
        )
        .bind(owner)
        .fetch_one(&db.pool)
        .await
        .unwrap();
        sqlx::query(
            // Sent before the account exists, by the database's clock too: a
            // Postgres in a VM can be a few ms ahead of this process.
            "INSERT INTO pending_invites (email, team_id, invited_by, token, created_at) VALUES ('eva@acme.example', $1, $2, 't1', NOW() - INTERVAL '1 minute')",
        )
        .bind(team)
        .bind(owner)
        .execute(&db.pool)
        .await
        .unwrap();
        let user = Uuid::new_v4();
        for _ in 0..2 {
            call_with_email(
                &app,
                user,
                Some("eva@acme.example"),
                Method::POST,
                "/auth/sync-user",
                None,
            )
            .await;
        }
        let entries: Vec<(Uuid, Uuid, Option<Uuid>, serde_json::Value)> = sqlx::query_as(
            "SELECT team_id, actor_id, target_id, metadata FROM audit_logs WHERE action = 'accept'",
        )
        .fetch_all(&db.pool)
        .await
        .unwrap();
        assert_eq!(
            entries,
            vec![(team, user, Some(user), serde_json::json!({}))]
        );
    }

    #[tokio::test]
    async fn without_the_flag_there_is_no_trial() {
        let db = test_db().await;
        let app = router()
            .merge(crate::routes::billing::router())
            .with_state(test_state(db.pool.clone()));
        let user = Uuid::new_v4();
        let (_, body) = call(&app, user, Method::POST, "/auth/sync-user", None).await;
        assert_eq!(body["plan"], "free");
        assert_eq!(body["trial_available"], false);
        let (s, _) = call(&app, user, Method::POST, "/billing/trial", None).await;
        assert_eq!(s, StatusCode::NOT_FOUND);
        let (_, body) = call(&app, user, Method::GET, "/billing/trial", None).await;
        assert_eq!(body["enabled"], false);
        let (_, body) = call(
            &trial_app(&db.pool),
            user,
            Method::GET,
            "/billing/trial",
            None,
        )
        .await;
        assert_eq!(body["enabled"], true);
        assert_eq!(body["days"], 30);
    }
}
