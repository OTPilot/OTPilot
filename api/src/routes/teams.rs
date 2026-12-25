//! Teams + shared OTP codes (Team Lite).
//!
//! Shared codes use a 2-of-2 key split: the secret is encrypted client-side with
//! a key K; per recipient the server stores K2 (server_share) and an opaque
//! K1-wrapped-to-the-recipient blob (encrypted_user_share). To produce a live
//! TOTP the recipient sends K1, the server reconstructs K = K1 XOR K2, decrypts
//! the secret, generates the code, and discards K.
//!
//! Trust model — be precise about what the split does and does not protect:
//!   * Protects against an **at-rest database compromise**: a dump contains the
//!     ciphertext, K2 and K1-wrapped-to-pubkey, but NOT the recipient's private
//!     key (that lives only in the E2E sync vault), so K1 — and therefore K —
//!     can't be recovered from the database alone.
//!   * Does NOT protect against a **malicious/compromised server at runtime**: the
//!     server reconstructs K and sees the plaintext secret on every generate_totp,
//!     and it distributes recipients' public keys with no out-of-band fingerprint
//!     check, so it could substitute a key it controls. The runtime server is a
//!     trusted party by design. (Unlike personal sync, which is fully E2E.)

use axum::{
    extract::{Path, Query, State},
    routing::{delete, get, post},
    Json, Router,
};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::Duration;
use uuid::Uuid;

use crate::{
    error::{ApiError, Result},
    middleware::auth::AuthUser,
    routes::agents::{agent_copies_at_risk, revoke_lost_agent_copies, SharedScope},
    AppState,
};

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/teams", post(create_team).get(get_my_team))
        .route(
            "/teams/{id}",
            get(get_team).patch(rename_team).delete(delete_team),
        )
        .route("/teams/{id}/invite", post(invite_member))
        .route("/teams/{id}/invites/{invite_id}", delete(cancel_invite))
        .route(
            "/teams/{id}/invites/{invite_id}/resend",
            post(resend_invite),
        )
        .route("/teams/accept/{token}", post(accept_invite))
        .route("/teams/decline/{token}", post(decline_invite))
        .route("/teams/{id}/leave", delete(leave_team))
        .route("/teams/{id}/members/{uid}", delete(remove_member))
        .route("/teams/{id}/audit", get(get_audit))
        .route(
            "/teams/{id}/codes",
            post(share_code).get(list_shared_with_me),
        )
        .route("/teams/{id}/codes/mine", get(list_my_shares))
        .route("/teams/{id}/codes/{cid}", delete(revoke_code))
        .route(
            "/teams/{id}/codes/{cid}/access/{uid}",
            delete(revoke_access),
        )
        .route(
            "/teams/{id}/codes/{cid}/collections/{coll}",
            delete(revoke_collection),
        )
        .route("/teams/{id}/codes/{cid}/totp", post(generate_totp))
}

// ── Plan helpers ──────────────────────────────────────────────────────────────

#[derive(sqlx::FromRow)]
struct PlanRow {
    plan: String,
}

async fn user_plan(db: &sqlx::PgPool, user_id: Uuid) -> Result<String> {
    let row = sqlx::query_as::<_, PlanRow>("SELECT plan FROM users WHERE id = $1")
        .bind(user_id)
        .fetch_optional(db)
        .await?
        .ok_or(ApiError::Unauthorized)?;
    Ok(row.plan)
}

fn is_team_plan(plan: &str) -> bool {
    matches!(plan, "team_lite" | "team_pro")
}

/// Atomically downgrades every member and deletes the team in one transaction, so
/// there's no window where the team is gone but members are still on `team_lite`.
pub(crate) async fn dissolve_team(db: &sqlx::PgPool, team_id: Uuid) -> Result<()> {
    let mut tx = db.begin().await?;
    // The team lock first (before the users rows, as remove_member_atomic):
    // share and collection writes and agents::put_grant of this team's items
    // wait, so none lands between the list below and the deletion.
    crate::routes::collections::lock_team(&mut tx, team_id).await?;
    let at_risk = agent_copies_at_risk(&mut tx, SharedScope::Team(team_id)).await?;
    sqlx::query(
        "UPDATE users SET plan = CASE WHEN has_personal_cloud OR trial_ends_at > NOW() THEN 'personal' ELSE 'free' END \
         WHERE id IN (SELECT user_id FROM team_members WHERE team_id = $1)",
    )
    .bind(team_id)
    .execute(&mut *tx)
    .await?;
    sqlx::query("DELETE FROM teams WHERE id = $1")
        .bind(team_id)
        .execute(&mut *tx)
        .await?;
    // Its shares and collections went with it: so do the members' agents'
    // copies of them (after the users rows, as agents::put_grant locks them).
    revoke_lost_agent_copies(&mut tx, at_risk).await?;
    tx.commit().await?;
    Ok(())
}

async fn audit(
    db: &sqlx::PgPool,
    team_id: Uuid,
    actor_id: Uuid,
    action: &str,
    target_id: Option<Uuid>,
    metadata: Value,
) {
    // Audit logging is accountability-critical, so surface failures rather than
    // dropping them silently — a missing entry is a security-relevant gap.
    if let Err(e) = sqlx::query(
        "INSERT INTO audit_logs (team_id, actor_id, action, target_id, metadata) VALUES ($1,$2,$3,$4,$5)",
    )
    .bind(team_id)
    .bind(actor_id)
    .bind(action)
    .bind(target_id)
    .bind(metadata)
    .execute(db)
    .await
    {
        tracing::error!("audit log insert failed (team={team_id} action={action}): {e}");
    }
}

/// Records a throttled "totp_view" audit entry for a *passive* code fetch (initial
/// display / auto-refresh). At most one row per (actor, code) per 10 minutes so the
/// activity log isn't flooded by the 30s auto-refresh, while still showing that a
/// recipient is actively viewing a shared code. Explicit actions (copy/autofill/
/// refresh) are audited separately and always.
async fn audit_totp_view_throttled(
    db: &sqlx::PgPool,
    team_id: Uuid,
    actor_id: Uuid,
    code_id: Uuid,
) {
    let res = sqlx::query(
        r#"
        INSERT INTO audit_logs (team_id, actor_id, action, target_id, metadata)
        SELECT $1, $2, 'totp_view', $3, '{}'::jsonb
        WHERE NOT EXISTS (
            SELECT 1 FROM audit_logs
            WHERE team_id = $1 AND actor_id = $2 AND action = 'totp_view' AND target_id = $3
              AND created_at > NOW() - INTERVAL '10 minutes'
        )
        "#,
    )
    .bind(team_id)
    .bind(actor_id)
    .bind(code_id)
    .execute(db)
    .await;
    if let Err(e) = res {
        tracing::error!("audit totp_view insert failed (team={team_id}): {e}");
    }
}

// ── Input validation helpers ────────────────────────────────────────────────────

const MAX_NAME_LEN: usize = 200;
const MAX_EMAIL_LEN: usize = 320; // RFC 5321 max addr length
const MAX_SECRET_BLOB_LEN: usize = 4096; // base64 ciphertext / share material
const MAX_RECIPIENTS: usize = 50;

/// Best-effort email shape check (server-side gate; not a full RFC validator).
fn valid_email(s: &str) -> bool {
    let s = s.trim();
    if s.is_empty() || s.len() > MAX_EMAIL_LEN {
        return false;
    }
    match s.split_once('@') {
        Some((local, domain)) => {
            !local.is_empty()
                && domain.contains('.')
                && !domain.starts_with('.')
                && !domain.ends_with('.')
                && !s.contains(char::is_whitespace)
        }
        None => false,
    }
}

/// Rejects an over-long free-text field.
fn check_len(value: &str, max: usize, field: &str) -> Result<()> {
    if value.len() > max {
        return Err(ApiError::BadRequest(format!("{field}_too_long")));
    }
    Ok(())
}

// ── Membership / team lookup ────────────────────────────────────────────────────

#[derive(sqlx::FromRow, Serialize)]
pub(crate) struct TeamRow {
    id: Uuid,
    name: String,
    owner_id: Uuid,
    seat_limit: i32,
    stripe_subscription_id: Option<String>,
}

/// Returns the team the user owns or belongs to (1 team per owner model).
async fn find_user_team(db: &sqlx::PgPool, user_id: Uuid) -> Result<Option<TeamRow>> {
    let row = sqlx::query_as::<_, TeamRow>(
        r#"
        SELECT t.id, t.name, t.owner_id, t.seat_limit, t.stripe_subscription_id
        FROM teams t
        JOIN team_members m ON m.team_id = t.id
        WHERE m.user_id = $1
        LIMIT 1
        "#,
    )
    .bind(user_id)
    .fetch_optional(db)
    .await?;
    Ok(row)
}

async fn require_member(db: &sqlx::PgPool, team_id: Uuid, user_id: Uuid) -> Result<()> {
    let ok: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM team_members WHERE team_id = $1 AND user_id = $2)",
    )
    .bind(team_id)
    .bind(user_id)
    .fetch_one(db)
    .await?;
    if ok {
        Ok(())
    } else {
        Err(ApiError::Forbidden)
    }
}

async fn require_owner(db: &sqlx::PgPool, team_id: Uuid, user_id: Uuid) -> Result<()> {
    let owner: Option<Uuid> = sqlx::query_scalar("SELECT owner_id FROM teams WHERE id = $1")
        .bind(team_id)
        .fetch_optional(db)
        .await?;
    match owner {
        Some(o) if o == user_id => Ok(()),
        Some(_) => Err(ApiError::Forbidden),
        None => Err(ApiError::NotFound),
    }
}

/// Atomically removes `user_id` from `team_id`: deletes their membership, revokes
/// any codes shared TO them in this team (orphaning their wrapped K1 so they can't
/// reconstruct K even with a cached cid), and downgrades their plan — all in one
/// transaction so a partial failure can't leave them on `team_lite` with no team.
/// Returns the number of membership rows deleted (0 if they weren't a member).
pub(crate) async fn remove_member_atomic(
    db: &sqlx::PgPool,
    team_id: Uuid,
    user_id: Uuid,
) -> Result<u64> {
    let mut tx = db.begin().await?;
    // Same lock as collection membership changes: nobody can be added to a
    // collection of this team between this removal and its cleanup.
    crate::routes::collections::lock_team(&mut tx, team_id).await?;
    let deleted = sqlx::query("DELETE FROM team_members WHERE team_id = $1 AND user_id = $2")
        .bind(team_id)
        .bind(user_id)
        .execute(&mut *tx)
        .await?
        .rows_affected();
    if deleted == 0 {
        return Ok(0); // tx dropped without commit → nothing changed
    }
    let at_risk = agent_copies_at_risk(&mut tx, SharedScope::Team(team_id)).await?;
    // Their team collections go too (only the shared items; their own vault
    // stays). The collection_member_removed trigger deletes collections left
    // without members and promotes a member where no manager is left.
    // Those collections are locked first, in id order (see
    // collections::lock_for_removal).
    sqlx::query(
        "SELECT c.id FROM collections c JOIN collection_members m ON m.collection_id = c.id
         WHERE m.user_id = $1 AND c.team_id = $2 ORDER BY c.id FOR UPDATE OF c",
    )
    .bind(user_id)
    .bind(team_id)
    .fetch_all(&mut *tx)
    .await?;
    sqlx::query(
        "DELETE FROM collection_members WHERE user_id = $1
         AND collection_id IN (SELECT id FROM collections WHERE team_id = $2)",
    )
    .bind(user_id)
    .bind(team_id)
    .execute(&mut *tx)
    .await?;
    // 2.0 shares: what they shared in this team, and their grants to others'.
    sqlx::query("DELETE FROM shares WHERE owner_id = $1 AND team_id = $2")
        .bind(user_id)
        .bind(team_id)
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "DELETE FROM share_grants WHERE user_id = $1
         AND share_id IN (SELECT id FROM shares WHERE team_id = $2)",
    )
    .bind(user_id)
    .bind(team_id)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        r#"
        DELETE FROM share_access
        WHERE user_id = $1
          AND shared_code_id IN (SELECT id FROM shared_codes WHERE team_id = $2)
        "#,
    )
    .bind(user_id)
    .bind(team_id)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "UPDATE users SET plan = CASE WHEN has_personal_cloud OR trial_ends_at > NOW() THEN 'personal' ELSE 'free' END WHERE id = $1",
    )
    .bind(user_id)
    .execute(&mut *tx)
    .await?;
    // Last (after the users row, as agents::put_grant locks it first): the
    // agents' copies of what they no longer open, and teammates' of the
    // shares they owned.
    revoke_lost_agent_copies(&mut tx, at_risk).await?;
    tx.commit().await?;
    Ok(deleted)
}

// ── Team CRUD ───────────────────────────────────────────────────────────────────

#[derive(Deserialize)]
struct CreateTeamRequest {
    #[serde(default)]
    name: Option<String>,
}

/// Idempotent: if the user already has a team, returns it. Requires a team plan
/// (set by the Stripe team-subscription webhook). Primarily a dev/manual path —
/// in production the team is auto-created by the webhook.
async fn create_team(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<CreateTeamRequest>,
) -> Result<Json<Value>> {
    if let Some(existing) = find_user_team(&state.db, auth.id).await? {
        return Ok(Json(team_json(&existing, auth.id)));
    }
    let plan = user_plan(&state.db, auth.id).await?;
    if !is_team_plan(&plan) {
        return Err(ApiError::Forbidden);
    }
    let name = body.name.unwrap_or_else(|| "My Team".to_string());
    check_len(name.trim(), MAX_NAME_LEN, "name")?;
    // The user row stays locked until the team exists: an account deletion
    // starting meanwhile (it sets deletion_started_at on this row) waits, and
    // then finds the team among the ones it dissolves.
    let mut tx = state.db.begin().await?;
    let deleting: bool = sqlx::query_scalar(
        "SELECT deletion_started_at IS NOT NULL FROM users WHERE id = $1 FOR UPDATE",
    )
    .bind(auth.id)
    .fetch_one(&mut *tx)
    .await?;
    if deleting {
        return Err(ApiError::Forbidden); // the account is being deleted
    }
    let team = create_team_row(&mut tx, auth.id, name.trim(), None).await?;
    tx.commit().await?;
    Ok(Json(json!(team)))
}

/// Creates a team + adds the owner as a member. Shared by create_team and the
/// billing webhook. Caller is responsible for the "1 team per owner" check.
pub(crate) async fn create_team_row(
    db: &mut sqlx::PgConnection,
    owner_id: Uuid,
    name: &str,
    stripe_subscription_id: Option<&str>,
) -> Result<TeamRow> {
    let team = sqlx::query_as::<_, TeamRow>(
        r#"
        INSERT INTO teams (name, owner_id, stripe_subscription_id)
        VALUES ($1, $2, $3)
        RETURNING id, name, owner_id, seat_limit, stripe_subscription_id
        "#,
    )
    .bind(name)
    .bind(owner_id)
    .bind(stripe_subscription_id)
    .fetch_one(&mut *db)
    .await?;

    sqlx::query(
        "INSERT INTO team_members (team_id, user_id, role) VALUES ($1, $2, 'owner') ON CONFLICT DO NOTHING",
    )
    .bind(team.id)
    .bind(owner_id)
    .execute(&mut *db)
    .await?;

    Ok(team)
}

#[derive(sqlx::FromRow, Serialize)]
struct MemberRow {
    user_id: Uuid,
    email: Option<String>,
    role: String,
    joined_at: chrono::DateTime<chrono::Utc>,
    /// Recipient's ECDH public key, needed to wrap a shared-code user share to them.
    public_key: Option<String>,
}

async fn get_my_team(State(state): State<AppState>, auth: AuthUser) -> Result<Json<Value>> {
    match find_user_team(&state.db, auth.id).await? {
        Some(t) => Ok(Json(team_json(&t, auth.id))),
        None => Ok(Json(json!(null))),
    }
}

/// The team as its owner sees it, or — for a member — without the billing
/// details (seats, subscription): those are the owner's business.
fn team_json(t: &TeamRow, viewer: Uuid) -> Value {
    if t.owner_id == viewer {
        json!(t)
    } else {
        json!({ "id": t.id, "name": t.name, "owner_id": t.owner_id })
    }
}

/// The teammates a member (not the owner) may see: the owner, themselves and
/// whoever they share something with — the members of their collections,
/// whoever they share an item or a live 2FA code with, and whoever shares one
/// with them (directly or through one of their collections). The rest of the
/// team stays hidden: being added to one collection doesn't reveal everyone.
const VISIBLE_TEAMMATES: &str = r#"
    SELECT m.user_id, u.email, m.role, m.joined_at, u.public_key
    FROM team_members m JOIN users u ON u.id = m.user_id
    WHERE m.team_id = $1 AND (
      m.user_id = $2 OR m.role = 'owner' OR m.user_id IN (
        SELECT cm2.user_id FROM collection_members cm1
          JOIN collections c ON c.id = cm1.collection_id AND c.team_id = $1
          JOIN collection_members cm2 ON cm2.collection_id = cm1.collection_id
         WHERE cm1.user_id = $2
        UNION
        SELECT g.user_id FROM shares s JOIN share_grants g ON g.share_id = s.id
         WHERE s.team_id = $1 AND s.owner_id = $2 AND g.user_id IS NOT NULL
        UNION
        SELECT s.owner_id FROM shares s JOIN share_grants g ON g.share_id = s.id
         WHERE s.team_id = $1 AND (g.user_id = $2 OR g.collection_id IN
               (SELECT collection_id FROM collection_members WHERE user_id = $2))
        UNION
        SELECT sa.user_id FROM shared_codes sc JOIN share_access sa ON sa.shared_code_id = sc.id
         WHERE sc.team_id = $1 AND sc.owner_id = $2 AND sc.active AND sa.revoked_at IS NULL
        UNION
        SELECT sc.owner_id FROM shared_codes sc JOIN share_access sa ON sa.shared_code_id = sc.id
         WHERE sc.team_id = $1 AND sa.user_id = $2 AND sc.active AND sa.revoked_at IS NULL
        UNION
        SELECT sc.owner_id FROM shared_codes sc
          JOIN shared_code_collections scc ON scc.shared_code_id = sc.id
          JOIN collection_members cm ON cm.collection_id = scc.collection_id AND cm.user_id = $2
         WHERE sc.team_id = $1 AND sc.active
      )
    )
    ORDER BY m.joined_at
"#;

async fn get_team(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<Uuid>,
) -> Result<Json<Value>> {
    require_member(&state.db, id, auth.id).await?;
    let team = sqlx::query_as::<_, TeamRow>(
        "SELECT id, name, owner_id, seat_limit, stripe_subscription_id FROM teams WHERE id = $1",
    )
    .bind(id)
    .fetch_optional(&state.db)
    .await?
    .ok_or(ApiError::NotFound)?;

    // A member sees only the teammates they share something with (and the
    // owner); seats and invitations are the owner's.
    if team.owner_id != auth.id {
        let members = sqlx::query_as::<_, MemberRow>(VISIBLE_TEAMMATES)
            .bind(id)
            .bind(auth.id)
            .fetch_all(&state.db)
            .await?;
        return Ok(Json(json!({
            "team": team_json(&team, auth.id),
            "members": members,
        })));
    }

    let members = sqlx::query_as::<_, MemberRow>(
        r#"
        SELECT m.user_id, u.email, m.role, m.joined_at, u.public_key
        FROM team_members m JOIN users u ON u.id = m.user_id
        WHERE m.team_id = $1 ORDER BY m.joined_at
        "#,
    )
    .bind(id)
    .fetch_all(&state.db)
    .await?;

    let used_seats: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM team_members WHERE team_id = $1")
            .bind(id)
            .fetch_one(&state.db)
            .await?;

    // The invitations still waiting (they hold a seat).
    let invites = sqlx::query_as::<_, InviteRow>(
        r#"
        SELECT id, email, created_at, expires_at FROM pending_invites
        WHERE team_id = $1 AND accepted_at IS NULL AND expires_at > NOW()
        ORDER BY created_at
        "#,
    )
    .bind(id)
    .fetch_all(&state.db)
    .await?;

    Ok(Json(json!({
        "team": team,
        "members": members,
        "used_seats": used_seats,
        "invites": invites,
    })))
}

#[derive(sqlx::FromRow, Serialize)]
struct InviteRow {
    id: Uuid,
    email: String,
    created_at: chrono::DateTime<chrono::Utc>,
    expires_at: chrono::DateTime<chrono::Utc>,
}

#[derive(Deserialize)]
struct RenameRequest {
    name: String,
}

async fn rename_team(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<Uuid>,
    Json(body): Json<RenameRequest>,
) -> Result<Json<Value>> {
    require_owner(&state.db, id, auth.id).await?;
    let name = body.name.trim();
    if name.is_empty() {
        return Err(ApiError::BadRequest("name_required".into()));
    }
    check_len(name, MAX_NAME_LEN, "name")?;
    sqlx::query("UPDATE teams SET name = $1 WHERE id = $2")
        .bind(name)
        .bind(id)
        .execute(&state.db)
        .await?;
    Ok(Json(json!({ "ok": true })))
}

async fn delete_team(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<Uuid>,
) -> Result<Json<Value>> {
    require_owner(&state.db, id, auth.id).await?;
    dissolve_team(&state.db, id).await?;
    Ok(Json(json!({ "ok": true })))
}

// ── Members / invites ───────────────────────────────────────────────────────────

#[derive(Deserialize)]
struct InviteRequest {
    email: String,
}

async fn invite_member(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<Uuid>,
    Json(body): Json<InviteRequest>,
) -> Result<Json<Value>> {
    require_owner(&state.db, id, auth.id).await?;

    // Rate-limit invites per owner: re-inviting after expiry would otherwise let
    // an owner use our domain/Resend to email-bomb arbitrary addresses.
    if !state.rate_limiter.check(
        &format!("invite:{}", auth.id),
        20,
        Duration::from_secs(3600),
    ) {
        return Err(ApiError::TooManyRequests);
    }

    let email = body.email.trim().to_lowercase();
    if !valid_email(&email) {
        return Err(ApiError::BadRequest("invalid_email".into()));
    }

    // If a user with this email already belongs to another team, reject up front
    // (a user can be in at most one team). Accept-time also guards against races.
    let already_in_team: bool = sqlx::query_scalar(
        r#"
        SELECT EXISTS(
          SELECT 1 FROM team_members tm JOIN users u ON u.id = tm.user_id
          WHERE lower(u.email) = $1 AND tm.team_id <> $2
        )
        "#,
    )
    .bind(&email)
    .bind(id)
    .fetch_one(&state.db)
    .await
    .unwrap_or(false);
    if already_in_team {
        return Err(ApiError::BadRequest("user_already_in_team".into()));
    }

    // Lock the team row so the seat check + invite insert are atomic against
    // concurrent invites/accepts — otherwise the seat_limit can be overrun (TOCTOU).
    let mut tx = state.db.begin().await?;
    let team = sqlx::query_as::<_, TeamRow>(
        "SELECT id, name, owner_id, seat_limit, stripe_subscription_id FROM teams WHERE id = $1 FOR UPDATE",
    )
    .bind(id)
    .fetch_one(&mut *tx)
    .await?;

    // Seats: current members + outstanding (unexpired, unaccepted) invites.
    let used: i64 = sqlx::query_scalar(
        r#"
        SELECT (SELECT COUNT(*) FROM team_members WHERE team_id = $1)
             + (SELECT COUNT(*) FROM pending_invites
                WHERE team_id = $1 AND accepted_at IS NULL AND expires_at > NOW())
        "#,
    )
    .bind(id)
    .fetch_one(&mut *tx)
    .await?;
    if used >= team.seat_limit as i64 {
        return Err(ApiError::BadRequest("seat_limit_reached".into()));
    }

    let token = Uuid::new_v4().simple().to_string();
    sqlx::query(
        "INSERT INTO pending_invites (email, team_id, invited_by, token) VALUES ($1,$2,$3,$4)",
    )
    .bind(&email)
    .bind(id)
    .bind(auth.id)
    .bind(&token)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;

    let accept_url = format!("{}/teams/accept/{}", state.app_base_url, token);
    let exists: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM users WHERE email = $1)")
        .bind(&email)
        .fetch_one(&state.db)
        .await
        .unwrap_or(false);
    crate::email::send_team_invite_email(
        state.send_emails,
        state.resend_api_key.as_deref(),
        &state.from_email,
        &email,
        auth.email.as_deref().unwrap_or("A teammate"),
        &team.name,
        &accept_url,
        exists,
    )
    .await;

    audit(
        &state.db,
        id,
        auth.id,
        "invite",
        None,
        json!({ "email": email }),
    )
    .await;
    Ok(Json(json!({ "ok": true })))
}

async fn accept_invite(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(token): Path<String>,
) -> Result<Json<Value>> {
    let email = auth.email.clone().unwrap_or_default().to_lowercase();
    // Opening the link again (another computer, after signing up from it):
    // already done, nothing to repeat.
    let ok = |team_id: Uuid| Ok(Json(json!({ "ok": true, "team_id": team_id })));
    if let Some(team_id) = already_joined(&state.db, &token, auth.id, &email).await? {
        return ok(team_id);
    }
    // Accept any matching, unexpired, unaccepted invite for this user's email.
    let team_id = match accept_invite_inner(&state.db, &token, auth.id, &email).await {
        Ok(team_id) => team_id,
        // Accepted by another request meanwhile.
        Err(e) => match already_joined(&state.db, &token, auth.id, &email).await? {
            Some(team_id) => return ok(team_id),
            None => return Err(e),
        },
    };
    ok(team_id)
}

/// The team of an invite this user already accepted and is still in.
async fn already_joined(
    db: &sqlx::PgPool,
    token: &str,
    user_id: Uuid,
    email: &str,
) -> Result<Option<Uuid>> {
    Ok(sqlx::query_scalar(
        "SELECT i.team_id FROM pending_invites i
         JOIN team_members m ON m.team_id = i.team_id AND m.user_id = $2
         WHERE i.token = $1 AND i.accepted_at IS NOT NULL AND lower(i.email) = lower($3)",
    )
    .bind(token)
    .bind(user_id)
    .bind(email)
    .fetch_optional(db)
    .await?)
}

/// The invitee turns an invitation down (from the extension): it's deleted,
/// which also frees its seat.
async fn decline_invite(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(token): Path<String>,
) -> Result<Json<Value>> {
    let email = auth.email.clone().unwrap_or_default();
    let team_id: Option<Uuid> = sqlx::query_scalar(
        "DELETE FROM pending_invites
         WHERE token = $1 AND lower(email) = lower($2) AND accepted_at IS NULL
         RETURNING team_id",
    )
    .bind(&token)
    .bind(&email)
    .fetch_optional(&state.db)
    .await?;
    let team_id = team_id.ok_or(ApiError::NotFound)?;
    audit(
        &state.db,
        team_id,
        auth.id,
        "decline",
        Some(auth.id),
        json!({ "email": email.to_lowercase() }),
    )
    .await;
    Ok(Json(json!({ "ok": true })))
}

/// The owner withdraws an invitation still waiting (frees its seat; its link
/// stops working). An accepted or unknown one is 404.
async fn cancel_invite(
    State(state): State<AppState>,
    auth: AuthUser,
    Path((id, invite_id)): Path<(Uuid, Uuid)>,
) -> Result<Json<Value>> {
    require_owner(&state.db, id, auth.id).await?;
    let email: Option<String> = sqlx::query_scalar(
        "DELETE FROM pending_invites
         WHERE id = $1 AND team_id = $2 AND accepted_at IS NULL
         RETURNING email",
    )
    .bind(invite_id)
    .bind(id)
    .fetch_optional(&state.db)
    .await?;
    let email = email.ok_or(ApiError::NotFound)?;
    audit(
        &state.db,
        id,
        auth.id,
        "cancel_invite",
        None,
        json!({ "email": email }),
    )
    .await;
    Ok(Json(json!({ "ok": true })))
}

/// The owner sends an invitation again: same link, 48 hours from now (an
/// expired one too, if a seat is free for it). Rate-limited with invites.
async fn resend_invite(
    State(state): State<AppState>,
    auth: AuthUser,
    Path((id, invite_id)): Path<(Uuid, Uuid)>,
) -> Result<Json<Value>> {
    require_owner(&state.db, id, auth.id).await?;
    if !state.rate_limiter.check(
        &format!("invite:{}", auth.id),
        20,
        Duration::from_secs(3600),
    ) {
        return Err(ApiError::TooManyRequests);
    }

    // Same lock as invite_member: renewing an expired invite takes a seat again.
    let mut tx = state.db.begin().await?;
    let team = sqlx::query_as::<_, TeamRow>(
        "SELECT id, name, owner_id, seat_limit, stripe_subscription_id FROM teams WHERE id = $1 FOR UPDATE",
    )
    .bind(id)
    .fetch_one(&mut *tx)
    .await?;
    #[derive(sqlx::FromRow)]
    struct Inv {
        email: String,
        token: String,
        live: bool,
    }
    let inv = sqlx::query_as::<_, Inv>(
        "SELECT email, token, expires_at > NOW() AS live FROM pending_invites
         WHERE id = $1 AND team_id = $2 AND accepted_at IS NULL",
    )
    .bind(invite_id)
    .bind(id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(ApiError::NotFound)?;
    if !inv.live {
        let used: i64 = sqlx::query_scalar(
            r#"
            SELECT (SELECT COUNT(*) FROM team_members WHERE team_id = $1)
                 + (SELECT COUNT(*) FROM pending_invites
                    WHERE team_id = $1 AND accepted_at IS NULL AND expires_at > NOW())
            "#,
        )
        .bind(id)
        .fetch_one(&mut *tx)
        .await?;
        if used >= team.seat_limit as i64 {
            return Err(ApiError::BadRequest("seat_limit_reached".into()));
        }
    }
    sqlx::query(
        "UPDATE pending_invites SET expires_at = NOW() + INTERVAL '48 hours' WHERE id = $1",
    )
    .bind(invite_id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;

    let accept_url = format!("{}/teams/accept/{}", state.app_base_url, inv.token);
    let exists: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM users WHERE email = $1)")
        .bind(&inv.email)
        .fetch_one(&state.db)
        .await
        .unwrap_or(false);
    crate::email::send_team_invite_email(
        state.send_emails,
        state.resend_api_key.as_deref(),
        &state.from_email,
        &inv.email,
        auth.email.as_deref().unwrap_or("A teammate"),
        &team.name,
        &accept_url,
        exists,
    )
    .await;
    audit(
        &state.db,
        id,
        auth.id,
        "resend_invite",
        None,
        json!({ "email": inv.email }),
    )
    .await;
    Ok(Json(json!({ "ok": true })))
}

/// Shared with the auth.rs auto-accept path. Validates token + email, enforces
/// seats, inserts membership, sets plan = team_lite. Returns the team id.
pub(crate) async fn accept_invite_inner(
    db: &sqlx::PgPool,
    token: &str,
    user_id: Uuid,
    email: &str,
) -> Result<Uuid> {
    #[derive(sqlx::FromRow)]
    struct Inv {
        team_id: Uuid,
        invite_email: String,
    }
    let inv = sqlx::query_as::<_, Inv>(
        r#"
        SELECT team_id, email AS invite_email FROM pending_invites
        WHERE token = $1 AND accepted_at IS NULL AND expires_at > NOW()
        "#,
    )
    .bind(token)
    .fetch_optional(db)
    .await?
    .ok_or_else(|| ApiError::BadRequest("invite invalid or expired".into()))?;

    if inv.invite_email.to_lowercase() != email.to_lowercase() {
        return Err(ApiError::Forbidden);
    }

    // Lock the team row so the seat check + membership insert are atomic against
    // concurrent accepts/invites — otherwise the seat_limit can be overrun (TOCTOU).
    let mut tx = db.begin().await?;
    let limit: i32 = sqlx::query_scalar("SELECT seat_limit FROM teams WHERE id = $1 FOR UPDATE")
        .bind(inv.team_id)
        .fetch_one(&mut *tx)
        .await?;
    // Then the invite itself (team first, like every other team change): a
    // decline deleting it either happened before — gone — or waits for this
    // accept and then finds it accepted.
    let still_open: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM pending_invites
           WHERE token = $1 AND accepted_at IS NULL AND expires_at > NOW() FOR UPDATE)",
    )
    .bind(token)
    .fetch_one(&mut *tx)
    .await?;
    if !still_open {
        return Err(ApiError::BadRequest("invite invalid or expired".into()));
    }

    // A user can belong to at most one team. Block joining a second one (joining
    // the same team again is a no-op below).
    let other_team: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM team_members WHERE user_id = $1 AND team_id <> $2)",
    )
    .bind(user_id)
    .bind(inv.team_id)
    .fetch_one(&mut *tx)
    .await?;
    if other_team {
        return Err(ApiError::BadRequest("already_in_team".into()));
    }

    let used: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM team_members WHERE team_id = $1")
        .bind(inv.team_id)
        .fetch_one(&mut *tx)
        .await?;
    if used >= limit as i64 {
        return Err(ApiError::BadRequest("seat_limit_reached".into()));
    }

    // ON CONFLICT (team_id, user_id) swallows only a same-team re-accept. A
    // different-team insert instead violates the UNIQUE(user_id) backstop (a
    // distinct constraint), which surfaces here as a unique violation even under
    // a concurrent-accept race — map it to a clean "already_in_team".
    let res = sqlx::query(
        "INSERT INTO team_members (team_id, user_id, role) VALUES ($1,$2,'member') ON CONFLICT (team_id, user_id) DO NOTHING",
    )
    .bind(inv.team_id)
    .bind(user_id)
    .execute(&mut *tx)
    .await;
    if let Err(e) = res {
        if e.as_database_error()
            .is_some_and(|d| d.is_unique_violation())
        {
            return Err(ApiError::BadRequest("already_in_team".into()));
        }
        return Err(e.into());
    }
    sqlx::query("UPDATE pending_invites SET accepted_at = NOW() WHERE token = $1")
        .bind(token)
        .execute(&mut *tx)
        .await?;
    sqlx::query("UPDATE users SET plan = 'team_lite' WHERE id = $1")
        .bind(user_id)
        .execute(&mut *tx)
        .await?;
    // Here so both ways in (the link, and sign-up in `sync-user`) leave it.
    sqlx::query(
        "INSERT INTO audit_logs (team_id, actor_id, action, target_id, metadata)
         VALUES ($1, $2, 'accept', $2, '{}'::jsonb)",
    )
    .bind(inv.team_id)
    .bind(user_id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(inv.team_id)
}

async fn leave_team(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<Uuid>,
) -> Result<Json<Value>> {
    require_member(&state.db, id, auth.id).await?;
    // The owner can't leave; they must delete the team.
    if require_owner(&state.db, id, auth.id).await.is_ok() {
        return Err(ApiError::BadRequest(
            "owner cannot leave; delete the team".into(),
        ));
    }
    // Delete membership + revoke received shares + downgrade, atomically.
    remove_member_atomic(&state.db, id, auth.id).await?;
    audit(&state.db, id, auth.id, "leave", Some(auth.id), json!({})).await;
    Ok(Json(json!({ "ok": true })))
}

async fn remove_member(
    State(state): State<AppState>,
    auth: AuthUser,
    Path((id, uid)): Path<(Uuid, Uuid)>,
) -> Result<Json<Value>> {
    require_owner(&state.db, id, auth.id).await?;
    if uid == auth.id {
        return Err(ApiError::BadRequest(
            "owner cannot remove themselves".into(),
        ));
    }
    // Delete membership + revoke received shares + downgrade, atomically. Only
    // downgrade if the target was actually a member of THIS team (deleted > 0) —
    // otherwise an owner who knows another user's UUID could force-downgrade an
    // arbitrary user (who may be in a different team or on a personal plan).
    let deleted = remove_member_atomic(&state.db, id, uid).await?;
    if deleted == 0 {
        return Err(ApiError::NotFound);
    }
    audit(
        &state.db,
        id,
        auth.id,
        "remove_member",
        Some(uid),
        json!({}),
    )
    .await;
    Ok(Json(json!({ "ok": true })))
}

// ── Audit log ───────────────────────────────────────────────────────────────────

#[derive(sqlx::FromRow, Serialize)]
struct AuditRow {
    id: Uuid,
    actor_email: Option<String>,
    action: String,
    metadata: Option<Value>,
    created_at: chrono::DateTime<chrono::Utc>,
}

#[derive(Deserialize)]
struct AuditParams {
    /// Paged (`{ items, more }`) when given; without it, the last 200 as a
    /// plain list (what a dashboard from before paging expects).
    limit: Option<i64>,
    /// The `id` of the last entry already shown: the page goes on after it.
    before: Option<Uuid>,
}

async fn get_audit(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<Uuid>,
    Query(params): Query<AuditParams>,
) -> Result<Json<Value>> {
    require_owner(&state.db, id, auth.id).await?;
    let limit = params.limit.map(|l| l.clamp(1, 100)).unwrap_or(200);
    // Newest first, ties broken by id; `before` continues after that entry
    // (one of another team's, or gone, gives an empty page).
    let mut rows = sqlx::query_as::<_, AuditRow>(
        r#"
        SELECT a.id, u.email AS actor_email, a.action, a.metadata, a.created_at
        FROM audit_logs a LEFT JOIN users u ON u.id = a.actor_id
        WHERE a.team_id = $1
          AND ($2::UUID IS NULL OR (a.created_at, a.id) < (
                SELECT b.created_at, b.id FROM audit_logs b WHERE b.id = $2 AND b.team_id = $1))
        ORDER BY a.created_at DESC, a.id DESC LIMIT $3
        "#,
    )
    .bind(id)
    .bind(params.before)
    .bind(limit + 1)
    .fetch_all(&state.db)
    .await?;
    let more = rows.len() as i64 > limit;
    rows.truncate(limit as usize);
    if params.limit.is_none() {
        return Ok(Json(json!(rows)));
    }
    Ok(Json(json!({ "items": rows, "more": more })))
}

// ── Shared codes ────────────────────────────────────────────────────────────────

#[derive(Deserialize)]
struct Recipient {
    user_id: Uuid,
    server_share: String,         // K2, base64 (32 bytes)
    encrypted_user_share: String, // K1 wrapped to recipient pubkey, opaque
}

/// A collection getting the code: K1 encrypted under the collection key (its
/// members, present and future, open it); K2 stays here.
#[derive(Deserialize)]
struct CollectionRecipient {
    collection_id: Uuid,
    server_share: String,               // K2, base64 (32 bytes)
    encrypted_collection_share: String, // K1 under the collection key, opaque
}

#[derive(Deserialize)]
struct ShareCodeRequest {
    account_name: String,
    #[serde(default)]
    account_email: Option<String>,
    encrypted_secret: String, // AES-GCM(secret, K), base64
    iv: String,               // base64 (12 bytes)
    #[serde(default)]
    recipients: Vec<Recipient>,
    #[serde(default)]
    collections: Vec<CollectionRecipient>,
}

async fn share_code(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<Uuid>,
    Json(body): Json<ShareCodeRequest>,
) -> Result<Json<Value>> {
    require_member(&state.db, id, auth.id).await?;

    // Validate sizes/shapes before persisting — guards against DB bloat and
    // malformed share material.
    let account_name = body.account_name.trim();
    if account_name.is_empty() {
        return Err(ApiError::BadRequest("account_name_required".into()));
    }
    check_len(account_name, MAX_NAME_LEN, "account_name")?;
    if let Some(email) = body.account_email.as_deref() {
        check_len(email, MAX_EMAIL_LEN, "account_email")?;
    }
    check_len(
        &body.encrypted_secret,
        MAX_SECRET_BLOB_LEN,
        "encrypted_secret",
    )?;
    check_len(&body.iv, 64, "iv")?;
    if body.recipients.is_empty() && body.collections.is_empty() {
        return Err(ApiError::BadRequest("recipients_required".into()));
    }
    if body.recipients.len() + body.collections.len() > MAX_RECIPIENTS {
        return Err(ApiError::BadRequest("too_many_recipients".into()));
    }
    for c in &body.collections {
        check_len(&c.server_share, 64, "server_share")?;
        check_len(
            &c.encrypted_collection_share,
            MAX_SECRET_BLOB_LEN,
            "encrypted_collection_share",
        )?;
    }
    for r in &body.recipients {
        check_len(&r.server_share, 64, "server_share")?;
        check_len(
            &r.encrypted_user_share,
            MAX_SECRET_BLOB_LEN,
            "encrypted_user_share",
        )?;
    }

    // Persist the code + every recipient atomically: if any recipient isn't a
    // member (or an insert fails), the whole thing rolls back — no orphaned or
    // partially-shared code row is left behind.
    let mut tx = state.db.begin().await?;
    let code_id: Uuid = sqlx::query_scalar(
        r#"
        INSERT INTO shared_codes (owner_id, team_id, account_name, account_email, encrypted_secret, sharing_key_iv)
        VALUES ($1,$2,$3,$4,$5,$6) RETURNING id
        "#,
    )
    .bind(auth.id)
    .bind(id)
    .bind(account_name)
    .bind(&body.account_email)
    .bind(&body.encrypted_secret)
    .bind(&body.iv)
    .fetch_one(&mut *tx)
    .await?;

    for r in &body.recipients {
        // Recipients must be members of this team.
        let is_member: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM team_members WHERE team_id = $1 AND user_id = $2)",
        )
        .bind(id)
        .bind(r.user_id)
        .fetch_one(&mut *tx)
        .await?;
        if !is_member {
            return Err(ApiError::Forbidden); // tx dropped here → rollback
        }
        sqlx::query(
            r#"
            INSERT INTO share_access (shared_code_id, user_id, server_share, encrypted_user_share)
            VALUES ($1,$2,$3,$4)
            "#,
        )
        .bind(code_id)
        .bind(r.user_id)
        .bind(&r.server_share)
        .bind(&r.encrypted_user_share)
        .execute(&mut *tx)
        .await?;
    }
    for c in &body.collections {
        // A collection of this team the sharer can add to (edit / manage),
        // like an item share's collection grant.
        let role: Option<String> = sqlx::query_scalar(
            "SELECT m.role FROM collections c
             JOIN collection_members m ON m.collection_id = c.id AND m.user_id = $3
             WHERE c.id = $1 AND c.team_id = $2",
        )
        .bind(c.collection_id)
        .bind(id)
        .bind(auth.id)
        .fetch_optional(&mut *tx)
        .await?;
        match role.as_deref() {
            Some("manage" | "edit") => {}
            Some(_) => return Err(ApiError::Forbidden),
            None => return Err(ApiError::NotFound),
        }
        sqlx::query(
            r#"
            INSERT INTO shared_code_collections (shared_code_id, collection_id, server_share, encrypted_collection_share)
            VALUES ($1,$2,$3,$4)
            "#,
        )
        .bind(code_id)
        .bind(c.collection_id)
        .bind(&c.server_share)
        .bind(&c.encrypted_collection_share)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;

    // Post-commit: notify recipients by email + record the audit entry. (Kept out
    // of the transaction so a slow/failed email never rolls back the share.)
    let sharer = auth.email.as_deref().unwrap_or("A teammate");
    for r in &body.recipients {
        let to: Option<String> = sqlx::query_scalar("SELECT email FROM users WHERE id = $1")
            .bind(r.user_id)
            .fetch_optional(&state.db)
            .await
            .ok()
            .flatten();
        if let Some(to) = to {
            crate::email::send_shared_code_email(
                state.send_emails,
                state.resend_api_key.as_deref(),
                &state.from_email,
                &to,
                sharer,
                account_name,
            )
            .await;
        }
    }

    audit(
        &state.db,
        id,
        auth.id,
        "share",
        Some(code_id),
        json!({ "account_name": account_name, "recipients": body.recipients.len(), "collections": body.collections.len() }),
    )
    .await;
    Ok(Json(json!({ "id": code_id })))
}

/// A code shared with me: directly (`encrypted_user_share`, K1 wrapped to my
/// key) or through a collection I'm in (`collection_id` +
/// `encrypted_collection_share`, K1 under that collection's key). A code
/// reaching me both ways is listed once per way.
#[derive(sqlx::FromRow, Serialize)]
struct SharedWithMeRow {
    id: Uuid,
    account_name: String,
    account_email: Option<String>,
    owner_email: Option<String>,
    encrypted_user_share: Option<String>,
    collection_id: Option<Uuid>,
    encrypted_collection_share: Option<String>,
}

async fn list_shared_with_me(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<Uuid>,
) -> Result<Json<Value>> {
    require_member(&state.db, id, auth.id).await?;
    let rows = sqlx::query_as::<_, SharedWithMeRow>(
        r#"
        SELECT id, account_name, account_email, owner_email, encrypted_user_share,
               collection_id, encrypted_collection_share
        FROM (
          SELECT c.id, c.account_name, c.account_email, u.email AS owner_email,
                 sa.encrypted_user_share, NULL::uuid AS collection_id,
                 NULL::text AS encrypted_collection_share, c.created_at
          FROM share_access sa
          JOIN shared_codes c ON c.id = sa.shared_code_id
          JOIN users u ON u.id = c.owner_id
          WHERE c.team_id = $1 AND sa.user_id = $2 AND sa.revoked_at IS NULL AND c.active
          UNION ALL
          SELECT c.id, c.account_name, c.account_email, u.email,
                 NULL, scc.collection_id, scc.encrypted_collection_share, c.created_at
          FROM shared_code_collections scc
          JOIN shared_codes c ON c.id = scc.shared_code_id
          JOIN collection_members m ON m.collection_id = scc.collection_id AND m.user_id = $2
          JOIN users u ON u.id = c.owner_id
          WHERE c.team_id = $1 AND c.active AND c.owner_id <> $2
        ) rows
        ORDER BY created_at DESC, collection_id NULLS FIRST
        "#,
    )
    .bind(id)
    .bind(auth.id)
    .fetch_all(&state.db)
    .await?;
    Ok(Json(json!(rows)))
}

#[derive(sqlx::FromRow, Serialize)]
struct MyShareRow {
    id: Uuid,
    account_name: String,
    account_email: Option<String>,
    recipients: i64,
    /// Who has it (the extension lists and revokes each one).
    recipient_ids: Vec<Uuid>,
    /// The collections getting it (their members, present and future).
    collection_ids: Vec<Uuid>,
}

async fn list_my_shares(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<Uuid>,
) -> Result<Json<Value>> {
    require_member(&state.db, id, auth.id).await?;
    let rows = sqlx::query_as::<_, MyShareRow>(
        r#"
        SELECT c.id, c.account_name, c.account_email,
               (SELECT COUNT(*) FROM share_access sa WHERE sa.shared_code_id = c.id AND sa.revoked_at IS NULL) AS recipients,
               ARRAY(SELECT sa.user_id FROM share_access sa
                     WHERE sa.shared_code_id = c.id AND sa.revoked_at IS NULL
                     ORDER BY sa.user_id) AS recipient_ids,
               ARRAY(SELECT scc.collection_id FROM shared_code_collections scc
                     WHERE scc.shared_code_id = c.id
                     ORDER BY scc.collection_id) AS collection_ids
        FROM shared_codes c
        WHERE c.team_id = $1 AND c.owner_id = $2 AND c.active
        ORDER BY c.created_at DESC
        "#,
    )
    .bind(id)
    .bind(auth.id)
    .fetch_all(&state.db)
    .await?;
    Ok(Json(json!(rows)))
}

async fn revoke_code(
    State(state): State<AppState>,
    auth: AuthUser,
    Path((id, cid)): Path<(Uuid, Uuid)>,
) -> Result<Json<Value>> {
    let owner: Option<Uuid> =
        sqlx::query_scalar("SELECT owner_id FROM shared_codes WHERE id = $1 AND team_id = $2")
            .bind(cid)
            .bind(id)
            .fetch_optional(&state.db)
            .await?;
    match owner {
        Some(o) if o == auth.id => {}
        Some(_) => return Err(ApiError::Forbidden),
        None => return Err(ApiError::NotFound),
    }
    sqlx::query("DELETE FROM shared_codes WHERE id = $1")
        .bind(cid)
        .execute(&state.db)
        .await?;
    audit(&state.db, id, auth.id, "revoke_code", Some(cid), json!({})).await;
    Ok(Json(json!({ "ok": true })))
}

async fn revoke_access(
    State(state): State<AppState>,
    auth: AuthUser,
    Path((id, cid, uid)): Path<(Uuid, Uuid, Uuid)>,
) -> Result<Json<Value>> {
    let owner: Option<Uuid> =
        sqlx::query_scalar("SELECT owner_id FROM shared_codes WHERE id = $1 AND team_id = $2")
            .bind(cid)
            .bind(id)
            .fetch_optional(&state.db)
            .await?;
    // The code owner can revoke anyone; a recipient can remove their own access.
    match owner {
        Some(o) if o == auth.id || uid == auth.id => {}
        Some(_) => return Err(ApiError::Forbidden),
        None => return Err(ApiError::NotFound),
    }
    // Deleting the share_access row orphans the recipient's K1 (no K2 → can't reconstruct K).
    sqlx::query("DELETE FROM share_access WHERE shared_code_id = $1 AND user_id = $2")
        .bind(cid)
        .bind(uid)
        .execute(&state.db)
        .await?;
    audit(
        &state.db,
        id,
        auth.id,
        "revoke_access",
        Some(uid),
        json!({ "code_id": cid }),
    )
    .await;
    Ok(Json(json!({ "ok": true })))
}

/// The owner stops sharing a code with a collection (its members lose it;
/// the other recipients keep it).
async fn revoke_collection(
    State(state): State<AppState>,
    auth: AuthUser,
    Path((id, cid, coll)): Path<(Uuid, Uuid, Uuid)>,
) -> Result<Json<Value>> {
    let owner: Option<Uuid> =
        sqlx::query_scalar("SELECT owner_id FROM shared_codes WHERE id = $1 AND team_id = $2")
            .bind(cid)
            .bind(id)
            .fetch_optional(&state.db)
            .await?;
    match owner {
        Some(o) if o == auth.id => {}
        Some(_) => return Err(ApiError::Forbidden),
        None => return Err(ApiError::NotFound),
    }
    let removed = sqlx::query(
        "DELETE FROM shared_code_collections WHERE shared_code_id = $1 AND collection_id = $2",
    )
    .bind(cid)
    .bind(coll)
    .execute(&state.db)
    .await?
    .rows_affected();
    if removed == 0 {
        return Err(ApiError::NotFound);
    }
    audit(
        &state.db,
        id,
        auth.id,
        "revoke_collection",
        Some(cid),
        json!({ "collection_id": coll }),
    )
    .await;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
struct TotpRequest {
    user_share: String, // K1, base64 (32 bytes)
    /// Why the code was fetched. Only an explicit user action (copy/autofill/
    /// refresh) is audited — passive display/auto-refresh sends nothing.
    #[serde(default)]
    reason: Option<String>,
    /// Through this collection (its K2): the requester must be a member now.
    #[serde(default)]
    collection_id: Option<Uuid>,
}

async fn generate_totp(
    State(state): State<AppState>,
    auth: AuthUser,
    Path((id, cid)): Path<(Uuid, Uuid)>,
    Json(body): Json<TotpRequest>,
) -> Result<Json<Value>> {
    // Rate-limit code generation per requester (covers the 30s auto-refresh of
    // every shared row while still bounding runaway/abusive generation).
    if !state
        .rate_limiter
        .check(&format!("totp:{}", auth.id), 120, Duration::from_secs(60))
    {
        return Err(ApiError::TooManyRequests);
    }

    // Must still be a member of the team — share_access alone isn't enough, or a
    // removed/departed member could keep generating live codes with a cached cid.
    require_member(&state.db, id, auth.id).await?;

    // The requester must have an active share_access row for this code.
    #[derive(sqlx::FromRow)]
    struct Access {
        server_share: String,
        encrypted_secret: String,
        sharing_key_iv: String,
    }
    let acc = match body.collection_id {
        // Through a collection: a member of it right now.
        Some(coll) => {
            sqlx::query_as::<_, Access>(
                r#"
            SELECT scc.server_share, c.encrypted_secret, c.sharing_key_iv
            FROM shared_code_collections scc
            JOIN shared_codes c ON c.id = scc.shared_code_id
            JOIN collection_members m ON m.collection_id = scc.collection_id AND m.user_id = $2
            WHERE scc.shared_code_id = $1 AND scc.collection_id = $4 AND c.team_id = $3 AND c.active
            "#,
            )
            .bind(cid)
            .bind(auth.id)
            .bind(id)
            .bind(coll)
            .fetch_optional(&state.db)
            .await?
        }
        None => {
            sqlx::query_as::<_, Access>(
                r#"
            SELECT sa.server_share, c.encrypted_secret, c.sharing_key_iv
            FROM share_access sa JOIN shared_codes c ON c.id = sa.shared_code_id
            WHERE sa.shared_code_id = $1 AND sa.user_id = $2 AND c.team_id = $3
              AND sa.revoked_at IS NULL AND c.active
            "#,
            )
            .bind(cid)
            .bind(auth.id)
            .bind(id)
            .fetch_optional(&state.db)
            .await?
        }
    }
    .ok_or(ApiError::Forbidden)?;

    let code = reconstruct_and_totp(
        &body.user_share,
        &acc.server_share,
        &acc.encrypted_secret,
        &acc.sharing_key_iv,
    )?;

    // Explicit user actions (copy/autofill/refresh) are always audited. Passive
    // display / 30s auto-refresh is audited too but throttled to one entry per
    // 10 min per (viewer, code), so accessing a shared code is never invisible to
    // the owner while the activity log isn't flooded by auto-refresh.
    match body.reason.as_deref() {
        Some(reason @ ("copy" | "autofill" | "refresh")) => {
            audit(
                &state.db,
                id,
                auth.id,
                "totp_access",
                Some(cid),
                json!({ "reason": reason }),
            )
            .await;
        }
        _ => audit_totp_view_throttled(&state.db, id, auth.id, cid).await,
    }
    Ok(Json(json!({ "code": code })))
}

/// Reconstructs K = K1 XOR K2, AES-GCM-decrypts the TOTP secret, generates the
/// current code, and lets K/secret drop out of scope immediately.
fn reconstruct_and_totp(
    k1_b64: &str,
    k2_b64: &str,
    encrypted_secret_b64: &str,
    iv_b64: &str,
) -> Result<String> {
    use aes_gcm::{aead::Aead, Aes256Gcm, KeyInit, Nonce};
    use totp_rs::{Algorithm, Secret, TOTP};

    let bad = |_| ApiError::BadRequest("invalid share material".into());
    let k1 = B64.decode(k1_b64).map_err(bad)?;
    let k2 = B64.decode(k2_b64).map_err(bad)?;
    if k1.len() != 32 || k2.len() != 32 {
        return Err(ApiError::BadRequest("invalid key share length".into()));
    }
    let k: Vec<u8> = k1.iter().zip(k2.iter()).map(|(a, b)| a ^ b).collect();

    let ct = B64.decode(encrypted_secret_b64).map_err(bad)?;
    let iv = B64.decode(iv_b64).map_err(bad)?;
    if iv.len() != 12 {
        return Err(ApiError::BadRequest("invalid iv length".into()));
    }
    let cipher = Aes256Gcm::new_from_slice(&k)
        .map_err(|_| ApiError::BadRequest("invalid key length".into()))?;
    let plain = cipher
        .decrypt(Nonce::from_slice(&iv), ct.as_ref())
        .map_err(|_| ApiError::BadRequest("decrypt failed".into()))?;
    let secret_str =
        String::from_utf8(plain).map_err(|_| ApiError::BadRequest("invalid secret".into()))?;

    let secret_bytes = Secret::Encoded(secret_str)
        .to_bytes()
        .map_err(|_| ApiError::BadRequest("invalid base32 secret".into()))?;
    // new_unchecked: many real TOTP secrets are 80-bit (16 base32 chars, e.g.
    // Google) which TOTP::new rejects under the RFC 128-bit minimum. They work
    // fine in practice, so skip that length check.
    let totp = TOTP::new_unchecked(Algorithm::SHA1, 6, 1, 30, secret_bytes);
    totp.generate_current()
        .map_err(|e| ApiError::Internal(anyhow::anyhow!("totp gen: {e}")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use aes_gcm::{aead::Aead, Aes256Gcm, KeyInit, Nonce};
    use totp_rs::{Algorithm, Secret, TOTP};

    #[test]
    fn two_of_two_roundtrip_matches_direct_totp() {
        let secret = "JBSWY3DPEHPK3PXP"; // base32 TOTP secret
        let k: [u8; 32] = [7u8; 32];
        let k1: [u8; 32] = [3u8; 32];
        let k2: Vec<u8> = k.iter().zip(k1.iter()).map(|(a, b)| a ^ b).collect();
        let iv = [9u8; 12];

        let cipher = Aes256Gcm::new_from_slice(&k).unwrap();
        let ct = cipher
            .encrypt(Nonce::from_slice(&iv), secret.as_bytes())
            .unwrap();

        let code = reconstruct_and_totp(
            &B64.encode(k1),
            &B64.encode(&k2),
            &B64.encode(&ct),
            &B64.encode(iv),
        )
        .unwrap();

        // Must equal a TOTP generated directly from the secret.
        let bytes = Secret::Encoded(secret.to_string()).to_bytes().unwrap();
        let expected = TOTP::new_unchecked(Algorithm::SHA1, 6, 1, 30, bytes)
            .generate_current()
            .unwrap();
        assert_eq!(code, expected);
        assert_eq!(code.len(), 6);
    }

    #[test]
    fn wrong_share_fails_to_decrypt() {
        let secret = "JBSWY3DPEHPK3PXP";
        let k: [u8; 32] = [7u8; 32];
        let k1: [u8; 32] = [3u8; 32];
        let k2: Vec<u8> = k.iter().zip(k1.iter()).map(|(a, b)| a ^ b).collect();
        let iv = [9u8; 12];
        let cipher = Aes256Gcm::new_from_slice(&k).unwrap();
        let ct = cipher
            .encrypt(Nonce::from_slice(&iv), secret.as_bytes())
            .unwrap();

        // Tamper K1 → reconstructed K is wrong → decrypt must fail.
        let bad_k1 = [4u8; 32];
        let res = reconstruct_and_totp(
            &B64.encode(bad_k1),
            &B64.encode(&k2),
            &B64.encode(&ct),
            &B64.encode(iv),
        );
        assert!(res.is_err());
    }

    #[test]
    fn valid_email_accepts_and_rejects() {
        assert!(valid_email("user@example.com"));
        assert!(valid_email("a.b+tag@sub.example.co"));
        assert!(!valid_email("noatsign.com"));
        assert!(!valid_email("user@nodot"));
        assert!(!valid_email("user@.com"));
        assert!(!valid_email("user@example.")); // trailing dot in domain
        assert!(!valid_email("has space@example.com"));
        assert!(!valid_email(""));
        assert!(!valid_email(&format!("{}@example.com", "a".repeat(400))));
    }

    #[test]
    fn check_len_enforces_cap() {
        assert!(check_len("short", 10, "f").is_ok());
        assert!(check_len("waytoolong", 5, "f").is_err());
    }
}

#[cfg(all(test, feature = "db-tests"))]
mod db_tests {
    use super::*;
    use crate::test_support::{call, call_with_email, create_user, test_db, test_state, TestDb};
    use axum::http::{Method, StatusCode};

    async fn app() -> (Router, sqlx::PgPool, TestDb) {
        let db = test_db().await;
        let pool = db.pool.clone();
        let app = router().with_state(test_state(pool.clone()));
        (app, pool, db)
    }

    #[tokio::test]
    async fn accepting_an_invite_again_is_ok_only_while_still_that_member() {
        let (app, db, _g) = app().await;
        let owner = create_user(&db, "team_lite").await;
        let member = create_user(&db, "free").await;
        // Two seats: the accepted member fills the team.
        let t = team(&db, owner, &[], 2).await;
        sqlx::query(
            "INSERT INTO pending_invites (email, team_id, invited_by, token) VALUES ('ana@acme.example', $1, $2, 'tok')",
        )
        .bind(t)
        .bind(owner)
        .execute(&db)
        .await
        .unwrap();
        let accept = |user: Uuid, email: &'static str| {
            let app = app.clone();
            async move {
                call_with_email(
                    &app,
                    user,
                    Some(email),
                    Method::POST,
                    "/teams/accept/tok",
                    None,
                )
                .await
            }
        };
        let accepts = || async {
            sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM audit_logs WHERE action = 'accept'")
                .fetch_one(&db)
                .await
                .unwrap()
        };

        for _ in 0..2 {
            let (s, body) = accept(member, "ana@acme.example").await;
            assert_eq!(s, StatusCode::OK);
            assert_eq!(body["team_id"], t.to_string());
        }
        assert_eq!(accepts().await, 1);
        // Also once the link expired.
        sqlx::query("UPDATE pending_invites SET expires_at = NOW() - interval '1 day'")
            .execute(&db)
            .await
            .unwrap();
        assert_eq!(accept(member, "Ana@acme.example").await.0, StatusCode::OK);

        // Someone else, or another address: as before.
        let other = create_user(&db, "free").await;
        for (who, email) in [(other, "ana@acme.example"), (member, "leo@acme.example")] {
            assert_eq!(accept(who, email).await.0, StatusCode::BAD_REQUEST);
        }
        // Removed since: the old link doesn't bring them back.
        sqlx::query("DELETE FROM team_members WHERE user_id = $1")
            .bind(member)
            .execute(&db)
            .await
            .unwrap();
        assert_eq!(
            accept(member, "ana@acme.example").await.0,
            StatusCode::BAD_REQUEST
        );
        assert_eq!(accepts().await, 1);
    }

    async fn team(db: &sqlx::PgPool, owner: Uuid, members: &[Uuid], seats: i32) -> Uuid {
        let id: Uuid = sqlx::query_scalar(
            "INSERT INTO teams (name, owner_id, seat_limit) VALUES ('Acme', $1, $2) RETURNING id",
        )
        .bind(owner)
        .bind(seats)
        .fetch_one(db)
        .await
        .unwrap();
        for (u, role) in
            std::iter::once((owner, "owner")).chain(members.iter().map(|m| (*m, "member")))
        {
            sqlx::query("INSERT INTO team_members (team_id, user_id, role) VALUES ($1, $2, $3)")
                .bind(id)
                .bind(u)
                .bind(role)
                .execute(db)
                .await
                .unwrap();
        }
        id
    }

    async fn invite(app: &Router, owner: Uuid, t: Uuid, email: &str) -> StatusCode {
        call_with_email(
            app,
            owner,
            Some("owner@acme.io"),
            Method::POST,
            &format!("/teams/{t}/invite"),
            Some(json!({ "email": email })),
        )
        .await
        .0
    }

    #[tokio::test]
    async fn the_owner_sees_pending_invites_and_can_cancel_or_resend_them() {
        let (app, db, _g) = app().await;
        let (owner, ana) = (
            create_user(&db, "team_lite").await,
            create_user(&db, "team_lite").await,
        );
        let t = team(&db, owner, &[ana], 3).await;
        assert_eq!(
            invite(&app, owner, t, "Lucia@Acme.io").await,
            StatusCode::OK
        );

        let (s, b) = call(&app, owner, Method::GET, &format!("/teams/{t}"), None).await;
        assert_eq!(s, StatusCode::OK);
        let invites = b["invites"].as_array().unwrap().clone();
        assert_eq!(invites.len(), 1);
        assert_eq!(invites[0]["email"], "lucia@acme.io");
        assert!(invites[0]["expires_at"].is_string() && invites[0]["created_at"].is_string());
        let iid = invites[0]["id"].as_str().unwrap().to_string();

        // A member doesn't see them, nor cancel or resend them.
        let (_, b) = call(&app, ana, Method::GET, &format!("/teams/{t}"), None).await;
        assert!(b.get("invites").is_none());
        let (s, _) = call(
            &app,
            ana,
            Method::DELETE,
            &format!("/teams/{t}/invites/{iid}"),
            None,
        )
        .await;
        assert_eq!(s, StatusCode::FORBIDDEN);
        let (s, _) = call(
            &app,
            ana,
            Method::POST,
            &format!("/teams/{t}/invites/{iid}/resend"),
            None,
        )
        .await;
        assert_eq!(s, StatusCode::FORBIDDEN);

        // Resending renews it for 48 hours, same link; an expired one too.
        sqlx::query(
            "UPDATE pending_invites SET expires_at = NOW() - INTERVAL '1 hour' WHERE id = $1::uuid",
        )
        .bind(&iid)
        .execute(&db)
        .await
        .unwrap();
        let token_before: String =
            sqlx::query_scalar("SELECT token FROM pending_invites WHERE id = $1::uuid")
                .bind(&iid)
                .fetch_one(&db)
                .await
                .unwrap();
        let (s, _) = call(
            &app,
            owner,
            Method::POST,
            &format!("/teams/{t}/invites/{iid}/resend"),
            None,
        )
        .await;
        assert_eq!(s, StatusCode::OK);
        let (token, hours): (String, f64) = sqlx::query_as(
            "SELECT token, EXTRACT(EPOCH FROM expires_at - NOW())::float8 / 3600 FROM pending_invites WHERE id = $1::uuid",
        )
        .bind(&iid)
        .fetch_one(&db)
        .await
        .unwrap();
        assert_eq!(token, token_before);
        assert!(hours > 47.0 && hours <= 48.0);

        // Cancelling frees the seat; again (or an unknown id) is 404.
        let (s, _) = call(
            &app,
            owner,
            Method::DELETE,
            &format!("/teams/{t}/invites/{iid}"),
            None,
        )
        .await;
        assert_eq!(s, StatusCode::OK);
        let (_, b) = call(&app, owner, Method::GET, &format!("/teams/{t}"), None).await;
        assert_eq!(b["invites"], json!([]));
        let (s, _) = call(
            &app,
            owner,
            Method::DELETE,
            &format!("/teams/{t}/invites/{iid}"),
            None,
        )
        .await;
        assert_eq!(s, StatusCode::NOT_FOUND);
        let (s, _) = call(
            &app,
            owner,
            Method::POST,
            &format!("/teams/{t}/invites/{iid}/resend"),
            None,
        )
        .await;
        assert_eq!(s, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn resending_an_expired_invite_needs_a_free_seat() {
        let (app, db, _g) = app().await;
        let owner = create_user(&db, "team_lite").await;
        let t = team(&db, owner, &[], 2).await;
        assert_eq!(invite(&app, owner, t, "a@acme.io").await, StatusCode::OK);
        sqlx::query("UPDATE pending_invites SET expires_at = NOW() - INTERVAL '1 hour'")
            .execute(&db)
            .await
            .unwrap();
        // Its seat went to someone else meanwhile.
        assert_eq!(invite(&app, owner, t, "b@acme.io").await, StatusCode::OK);
        let expired: Uuid =
            sqlx::query_scalar("SELECT id FROM pending_invites WHERE email = 'a@acme.io'")
                .fetch_one(&db)
                .await
                .unwrap();
        let (s, b) = call(
            &app,
            owner,
            Method::POST,
            &format!("/teams/{t}/invites/{expired}/resend"),
            None,
        )
        .await;
        assert_eq!(s, StatusCode::BAD_REQUEST);
        assert_eq!(b["error"], "seat_limit_reached");
    }

    #[tokio::test]
    async fn my_shared_codes_list_who_has_them() {
        let (app, db, _g) = app().await;
        let (owner, ana, bo) = (
            create_user(&db, "team_lite").await,
            create_user(&db, "team_lite").await,
            create_user(&db, "team_lite").await,
        );
        let t = team(&db, owner, &[ana, bo], 5).await;
        let k = B64.encode([0u8; 32]);
        let (s, _) = call(
            &app,
            owner,
            Method::POST,
            &format!("/teams/{t}/codes"),
            Some(json!({
                "account_name": "GitHub", "encrypted_secret": B64.encode([1u8; 32]), "iv": B64.encode([2u8; 12]),
                "recipients": [
                    { "user_id": ana, "server_share": k, "encrypted_user_share": "w" },
                    { "user_id": bo, "server_share": k, "encrypted_user_share": "w" },
                ],
            })),
        )
        .await;
        assert_eq!(s, StatusCode::OK);
        let (_, b) = call(
            &app,
            owner,
            Method::GET,
            &format!("/teams/{t}/codes/mine"),
            None,
        )
        .await;
        let mut want = vec![ana.to_string(), bo.to_string()];
        want.sort();
        assert_eq!(b[0]["recipients"], 2);
        assert_eq!(b[0]["recipient_ids"], json!(want));

        // One recipient revoked: only the other is listed.
        let cid = b[0]["id"].as_str().unwrap().to_string();
        let (s, _) = call(
            &app,
            owner,
            Method::DELETE,
            &format!("/teams/{t}/codes/{cid}/access/{ana}"),
            None,
        )
        .await;
        assert_eq!(s, StatusCode::OK);
        let (_, b) = call(
            &app,
            owner,
            Method::GET,
            &format!("/teams/{t}/codes/mine"),
            None,
        )
        .await;
        assert_eq!(b[0]["recipient_ids"], json!([bo.to_string()]));
    }
    async fn collection(db: &sqlx::PgPool, team: Uuid, members: &[(Uuid, &str)]) -> Uuid {
        let cid = Uuid::new_v4();
        sqlx::query("INSERT INTO collections (id, team_id, encrypted_name) VALUES ($1, $2, 'n')")
            .bind(cid)
            .bind(team)
            .execute(db)
            .await
            .unwrap();
        for (u, role) in members {
            add_to_collection(db, cid, *u, role).await;
        }
        cid
    }

    async fn add_to_collection(db: &sqlx::PgPool, cid: Uuid, user: Uuid, role: &str) {
        sqlx::query("INSERT INTO collection_members (collection_id, user_id, role, wrapped_key) VALUES ($1, $2, $3, 'ck')")
            .bind(cid)
            .bind(user)
            .bind(role)
            .execute(db)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn a_member_sees_only_the_owner_and_the_teammates_they_share_with() {
        let (app, db, _g) = app().await;
        let (owner, ana, bo, cy, dan, eve) = (
            create_user(&db, "team_lite").await,
            create_user(&db, "team_lite").await,
            create_user(&db, "team_lite").await,
            create_user(&db, "team_lite").await,
            create_user(&db, "team_lite").await,
            create_user(&db, "team_lite").await,
        );
        let t = team(&db, owner, &[ana, bo, cy, dan, eve], 10).await;
        // Ana shares a collection with Bo; Cy shares an item with her; she
        // shares a live code with Dan. Eve shares nothing with her.
        collection(&db, t, &[(ana, "view"), (bo, "manage")]).await;
        let share = Uuid::new_v4();
        sqlx::query("INSERT INTO shares (id, team_id, owner_id, item_id, whole, encrypted_item) VALUES ($1, $2, $3, $4, true, 'x')")
            .bind(share).bind(t).bind(cy).bind(Uuid::new_v4())
            .execute(&db).await.unwrap();
        sqlx::query("INSERT INTO share_grants (share_id, user_id, role, wrapped_key) VALUES ($1, $2, 'view', 'k')")
            .bind(share).bind(ana)
            .execute(&db).await.unwrap();
        let code: Uuid = sqlx::query_scalar("INSERT INTO shared_codes (owner_id, team_id, account_name, encrypted_secret, sharing_key_iv) VALUES ($1, $2, 'n', 's', 'iv') RETURNING id")
            .bind(ana).bind(t)
            .fetch_one(&db).await.unwrap();
        sqlx::query("INSERT INTO share_access (shared_code_id, user_id) VALUES ($1, $2)")
            .bind(code)
            .bind(dan)
            .execute(&db)
            .await
            .unwrap();

        let ids = |b: &Value| -> std::collections::HashSet<String> {
            b["members"]
                .as_array()
                .unwrap()
                .iter()
                .map(|m| m["user_id"].as_str().unwrap().to_string())
                .collect()
        };
        let (s, b) = call(&app, ana, Method::GET, &format!("/teams/{t}"), None).await;
        assert_eq!(s, StatusCode::OK);
        let want: std::collections::HashSet<String> = [owner, ana, bo, cy, dan]
            .iter()
            .map(|u| u.to_string())
            .collect();
        assert_eq!(ids(&b), want);
        // No seats, subscription or invitations for a member.
        assert!(b.get("used_seats").is_none() && b.get("invites").is_none());
        assert!(
            b["team"].get("seat_limit").is_none()
                && b["team"].get("stripe_subscription_id").is_none()
        );
        let (_, mine) = call(&app, ana, Method::GET, "/teams", None).await;
        assert!(mine.get("seat_limit").is_none() && mine["name"] == "Acme");
        // POST /teams answers a member with their team, without billing too.
        let (_, posted) = call(&app, ana, Method::POST, "/teams", Some(json!({}))).await;
        assert!(
            posted.get("seat_limit").is_none() && posted.get("stripe_subscription_id").is_none()
        );
        assert_eq!(posted["name"], "Acme");

        // Eve shares nothing: she sees the owner and herself only.
        let (_, b) = call(&app, eve, Method::GET, &format!("/teams/{t}"), None).await;
        let want: std::collections::HashSet<String> =
            [owner, eve].iter().map(|u| u.to_string()).collect();
        assert_eq!(ids(&b), want);

        // The owner sees everyone, with the seats.
        let (_, b) = call(&app, owner, Method::GET, &format!("/teams/{t}"), None).await;
        assert_eq!(ids(&b).len(), 6);
        assert_eq!(b["used_seats"], 6);
        assert_eq!(b["team"]["seat_limit"], 10);
    }

    /// A real 2-of-2 payload for `secret`: (encrypted_secret, iv, K1, K2), base64.
    fn split(secret: &str) -> (String, String, String, String) {
        use aes_gcm::{aead::Aead, Aes256Gcm, KeyInit, Nonce};
        let (k, k1, iv) = ([7u8; 32], [3u8; 32], [9u8; 12]);
        let k2: Vec<u8> = k.iter().zip(k1.iter()).map(|(a, b)| a ^ b).collect();
        let ct = Aes256Gcm::new_from_slice(&k)
            .unwrap()
            .encrypt(Nonce::from_slice(&iv), secret.as_bytes())
            .unwrap();
        (
            B64.encode(ct),
            B64.encode(iv),
            B64.encode(k1),
            B64.encode(k2),
        )
    }

    #[tokio::test]
    async fn live_codes_shared_with_a_collection_reach_its_members_now_and_later_and_stop_with_them(
    ) {
        let (app, db, _g) = app().await;
        let (owner, ana, bo, cy) = (
            create_user(&db, "team_lite").await,
            create_user(&db, "team_lite").await,
            create_user(&db, "team_lite").await,
            create_user(&db, "team_lite").await,
        );
        let t = team(&db, owner, &[ana, bo, cy], 5).await;
        let coll = collection(&db, t, &[(owner, "edit"), (ana, "view")]).await;
        let viewer_only = collection(&db, t, &[(owner, "view"), (bo, "view")]).await;
        let (ct, iv, k1, k2) = split("JBSWY3DPEHPK3PXP");
        let share = |c: Uuid| {
            json!({
                "account_name": "GitHub", "encrypted_secret": ct, "iv": iv,
                "collections": [{ "collection_id": c, "server_share": k2, "encrypted_collection_share": "k1-under-collection-key" }],
            })
        };
        // A collection the sharer can only view: refused.
        let (s, _) = call(
            &app,
            owner,
            Method::POST,
            &format!("/teams/{t}/codes"),
            Some(share(viewer_only)),
        )
        .await;
        assert_eq!(s, StatusCode::FORBIDDEN);
        let (s, b) = call(
            &app,
            owner,
            Method::POST,
            &format!("/teams/{t}/codes"),
            Some(share(coll)),
        )
        .await;
        assert_eq!(s, StatusCode::OK);
        let code = b["id"].as_str().unwrap().to_string();

        let (_, mine) = call(
            &app,
            owner,
            Method::GET,
            &format!("/teams/{t}/codes/mine"),
            None,
        )
        .await;
        assert_eq!(mine[0]["collection_ids"], json!([coll.to_string()]));
        assert_eq!(mine[0]["recipient_ids"], json!([]));

        // A member lists it through the collection, and gets codes with its K1.
        let (_, rows) = call(&app, ana, Method::GET, &format!("/teams/{t}/codes"), None).await;
        assert_eq!(rows.as_array().unwrap().len(), 1);
        assert_eq!(rows[0]["collection_id"], json!(coll.to_string()));
        assert_eq!(
            rows[0]["encrypted_collection_share"],
            "k1-under-collection-key"
        );
        assert!(rows[0]["encrypted_user_share"].is_null());
        let totp = |u: Uuid, via: Option<Uuid>| {
            let app = app.clone();
            let k1 = k1.clone();
            let code = code.clone();
            async move {
                call(
                    &app,
                    u,
                    Method::POST,
                    &format!("/teams/{t}/codes/{code}/totp"),
                    Some(json!({ "user_share": k1, "collection_id": via })),
                )
                .await
            }
        };
        let (s, b) = totp(ana, Some(coll)).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(b["code"].as_str().unwrap().len(), 6);
        // Not a member (or not through it): nothing, even with K1.
        assert_eq!(totp(bo, Some(coll)).await.0, StatusCode::FORBIDDEN);
        assert_eq!(totp(ana, None).await.0, StatusCode::FORBIDDEN);
        let (_, rows) = call(&app, bo, Method::GET, &format!("/teams/{t}/codes"), None).await;
        assert_eq!(rows, json!([]));
        // The owner doesn't list their own code.
        let (_, rows) = call(&app, owner, Method::GET, &format!("/teams/{t}/codes"), None).await;
        assert_eq!(rows, json!([]));

        // Someone added later gets it with nothing re-shared.
        add_to_collection(&db, coll, cy, "view").await;
        assert_eq!(totp(cy, Some(coll)).await.0, StatusCode::OK);
        // Removed from the collection: no more codes.
        sqlx::query("DELETE FROM collection_members WHERE collection_id = $1 AND user_id = $2")
            .bind(coll)
            .bind(ana)
            .execute(&db)
            .await
            .unwrap();
        assert_eq!(totp(ana, Some(coll)).await.0, StatusCode::FORBIDDEN);

        // Only the owner stops it; then nobody gets codes through it.
        let path = format!("/teams/{t}/codes/{code}/collections/{coll}");
        assert_eq!(
            call(&app, cy, Method::DELETE, &path, None).await.0,
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            call(&app, owner, Method::DELETE, &path, None).await.0,
            StatusCode::OK
        );
        assert_eq!(
            call(&app, owner, Method::DELETE, &path, None).await.0,
            StatusCode::NOT_FOUND
        );
        assert_eq!(totp(cy, Some(coll)).await.0, StatusCode::FORBIDDEN);
        let (_, mine) = call(
            &app,
            owner,
            Method::GET,
            &format!("/teams/{t}/codes/mine"),
            None,
        )
        .await;
        assert_eq!(mine[0]["collection_ids"], json!([]));
    }

    #[tokio::test]
    async fn a_code_needs_someone_to_share_it_with() {
        let (app, db, _g) = app().await;
        let owner = create_user(&db, "team_lite").await;
        let t = team(&db, owner, &[], 5).await;
        let (s, b) = call(
            &app,
            owner,
            Method::POST,
            &format!("/teams/{t}/codes"),
            Some(json!({ "account_name": "GitHub", "encrypted_secret": "x", "iv": "y" })),
        )
        .await;
        assert_eq!(s, StatusCode::BAD_REQUEST);
        assert_eq!(b["error"], "recipients_required");
    }
}
