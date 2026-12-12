use axum::{
    body::Bytes,
    extract::State,
    http::HeaderMap,
    routing::{get, post},
    Json, Router,
};
use hmac::{Hmac, Mac};
use serde_json::{json, Value};
use sha2::Sha256;

use crate::{
    error::{ApiError, Result},
    middleware::auth::AuthUser,
    AppState,
};

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/billing/checkout", post(create_checkout))
        .route("/billing/checkout/team", post(create_team_checkout))
        .route("/billing/trial", get(trial_offer).post(start_trial))
        .route("/billing/extra-seat", post(add_extra_seat))
        .route("/billing/portal", post(billing_portal))
        .route("/billing/webhook", post(webhook))
}

/// The Stripe customer to attach a checkout to: the user's existing one (so
/// the billing portal shows all their subscriptions), else a new one from the
/// email.
async fn customer_params<'a>(
    db: &sqlx::PgPool,
    user: uuid::Uuid,
    email: &'a str,
    customer: &'a mut Option<String>,
) -> Result<Vec<(&'static str, &'a str)>> {
    *customer = sqlx::query_scalar::<_, Option<String>>(
        "SELECT stripe_customer_id FROM users WHERE id = $1",
    )
    .bind(user)
    .fetch_optional(db)
    .await?
    .flatten()
    .filter(|c| !c.is_empty());
    Ok(match customer.as_deref() {
        Some(c) => vec![("customer", c)],
        None if !email.is_empty() => vec![("customer_email", email)],
        None => vec![],
    })
}

/// Cancels a subscription right away, without a refund. Ok when Stripe
/// confirms it or no longer has it (already cancelled), and when Stripe isn't
/// configured (development). Used by account deletion, which must not leave
/// a subscription charging a deleted account.
pub(crate) async fn cancel_subscription_now(state: &AppState, sub_id: &str) -> Result<()> {
    if sub_id.is_empty() {
        return Ok(());
    }
    if state.stripe_secret_key.is_empty() {
        // A real subscription can't be left charging because the key is
        // missing: fail, so the caller stops.
        return Err(ApiError::ServiceUnavailable(
            "Stripe is not configured; the subscription can't be cancelled".into(),
        ));
    }
    let res = reqwest::Client::new()
        .delete(format!(
            "{}/v1/subscriptions/{sub_id}",
            state.stripe_api_base
        ))
        .basic_auth(&state.stripe_secret_key, Some(""))
        .send()
        .await
        .map_err(|e| ApiError::Internal(anyhow::anyhow!("Stripe: {e}")))?;
    match res.status() {
        s if s.is_success() || s == reqwest::StatusCode::NOT_FOUND => {
            tracing::info!("canceled subscription {sub_id}");
            Ok(())
        }
        s => Err(ApiError::Internal(anyhow::anyhow!(
            "Stripe cancel {sub_id}: {s}"
        ))),
    }
}

/// Cancels a subscription the webhook must not keep (a duplicate, or one
/// bought by an account being deleted). An error when Stripe can't confirm
/// it: the webhook then answers with an error, so Stripe retries the event
/// and the cancellation with it, instead of the subscription staying active.
async fn cancel_subscription(state: &AppState, sub_id: &str) -> Result<()> {
    if state.stripe_secret_key.is_empty() {
        return Ok(()); // development without Stripe: nothing was charged
    }
    cancel_subscription_now(state, sub_id).await
}

/// Serializes the webhook's work on one subscription (completion and
/// cancellation), for the rest of the transaction.
async fn lock_subscription(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    sub_id: &str,
) -> Result<()> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext('stripe_subscription'), hashtext($1))")
        .bind(sub_id)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

/// Seats included in the base Team Lite subscription (owner + 4).
const BASE_SEATS: i32 = 5;

// ── Checkout ───────────────────────────────────────────────────────────────────

#[derive(sqlx::FromRow)]
struct CheckoutUserRow {
    plan: String,
    has_personal_cloud: bool,
    trial_ends_at: Option<chrono::DateTime<chrono::Utc>>,
}

/// Stripe Checkout refuses a `trial_end` less than 48 hours away; with less
/// left than this the first charge is simply now.
const MIN_TRIAL_CARRY_HOURS: i64 = 49;

/// Personal subscription checkout ($3/mo or $30/yr; the first year at 50% off
/// while the post-trial offer is open). Body `{ "annual": bool }`.
/// Returns the Stripe Checkout URL.
async fn create_checkout(
    State(state): State<AppState>,
    auth: AuthUser,
    body: axum::body::Bytes,
) -> Result<Json<Value>> {
    let annual = serde_json::from_slice::<Value>(&body)
        .ok()
        .and_then(|v| v["annual"].as_bool())
        .unwrap_or(false);

    let user = sqlx::query_as::<_, CheckoutUserRow>(
        "SELECT plan, has_personal_cloud, trial_ends_at FROM users WHERE id = $1 AND deletion_started_at IS NULL",
    )
    .bind(auth.id)
    .fetch_optional(&state.db)
    .await?
    .ok_or(ApiError::Forbidden)?; // missing, or being deleted

    // Personal without the entitlement, after a trial, is that trial:
    // subscribing is the point. Without one it's paid some other way.
    let paid_personal =
        user.plan == "personal" && (user.has_personal_cloud || user.trial_ends_at.is_none());
    if paid_personal
        || user.has_personal_cloud
        || matches!(user.plan.as_str(), "team_lite" | "team_pro")
    {
        return Err(ApiError::BadRequest("Already on a paid plan".into()));
    }

    let price = if annual {
        state.stripe_personal_annual_price_id.as_str()
    } else {
        state.stripe_personal_monthly_price_id.as_str()
    };
    if price.is_empty() {
        return Err(ApiError::ServiceUnavailable(
            "Personal plan is not configured".into(),
        ));
    }

    let client = reqwest::Client::new();
    let user_id = auth.id.to_string();
    let email = auth.email.unwrap_or_default();
    // Append {CHECKOUT_SESSION_ID} so the web can read the session id on return
    // and fire a deduplicated purchase event.
    let personal_success_url = append_session_id(&state.success_url);
    let mut params = vec![
        ("mode", "subscription"),
        ("success_url", personal_success_url.as_str()),
        ("cancel_url", state.cancel_url.as_str()),
        ("line_items[0][price]", price),
        ("line_items[0][quantity]", "1"),
        ("client_reference_id", user_id.as_str()),
        // Tells the webhook this subscription is Personal, not Team Lite.
        ("metadata[plan]", "personal"),
        ("subscription_data[metadata][plan]", "personal"),
    ];
    // Subscribing during the trial keeps its remaining days: the first
    // charge comes when it would have ended.
    let trial_end = trial_carry_over(user.trial_ends_at, chrono::Utc::now());
    if let Some(end) = trial_end.as_deref() {
        params.push(("subscription_data[trial_end]", end));
    }
    // The post-trial offer (its email): 50% off the first year, annual only.
    // Decided here, never by the client.
    if annual
        && !state.stripe_trial_offer_coupon_id.is_empty()
        && crate::trial::offer_until(&state.db, auth.id)
            .await?
            .is_some()
    {
        params.push((
            "discounts[0][coupon]",
            state.stripe_trial_offer_coupon_id.as_str(),
        ));
    }
    let mut customer = None;
    params.extend(customer_params(&state.db, auth.id, &email, &mut customer).await?);
    params.push(("automatic_tax[enabled]", "true"));

    let res = client
        .post(format!("{}/v1/checkout/sessions", state.stripe_api_base))
        .basic_auth(&state.stripe_secret_key, Some(""))
        .form(&params)
        .send()
        .await
        .map_err(|e| ApiError::Internal(e.into()))?;

    if !res.status().is_success() {
        let body = res.text().await.unwrap_or_default();
        return Err(ApiError::Internal(anyhow::anyhow!("Stripe: {body}")));
    }

    let session: Value = res.json().await.map_err(|e| ApiError::Internal(e.into()))?;
    let url = session["url"]
        .as_str()
        .ok_or_else(|| ApiError::Internal(anyhow::anyhow!("No URL in Stripe response")))?;
    let session_id = session["id"].as_str().unwrap_or("");
    // Server-side value: 0 when the trial carries over (first charge deferred).
    let trial_carries = trial_carry_over(user.trial_ends_at, chrono::Utc::now()).is_some();
    let personal_prices = [
        (state.stripe_personal_monthly_price_id.as_str(), 3u32),
        (state.stripe_personal_annual_price_id.as_str(), 30),
    ];
    let offer_active = annual
        && !state.stripe_trial_offer_coupon_id.is_empty()
        && crate::trial::offer_until(&state.db, auth.id).await.ok().flatten().is_some();
    let nominal = if annual { if offer_active { 15 } else { 30 } } else { 3 };
    let _ = personal_prices; // kept for doc
    let value: u32 = if trial_carries { 0 } else { nominal };

    Ok(Json(json!({ "url": url, "session_id": session_id, "value": value })))
}

/// The Stripe `trial_end` (unix seconds) carrying a running trial over to a
/// new subscription, when enough of it is left.
fn trial_carry_over(
    trial_ends_at: Option<chrono::DateTime<chrono::Utc>>,
    now: chrono::DateTime<chrono::Utc>,
) -> Option<String> {
    trial_ends_at
        .filter(|end| *end - now >= chrono::Duration::hours(MIN_TRIAL_CARRY_HOURS))
        .map(|end| end.timestamp().to_string())
}

/// **Public**: whether the Personal trial is on, so the extension can offer
/// it before the user has an account.
async fn trial_offer(State(state): State<AppState>) -> Json<Value> {
    Json(json!({ "enabled": state.trial_enabled, "days": crate::trial::TRIAL_DAYS }))
}

/// Starts the caller's 30-day Personal trial (`trial::start`): Free accounts
/// that never had one. Answers its end.
async fn start_trial(State(state): State<AppState>, auth: AuthUser) -> Result<Json<Value>> {
    if !state.trial_enabled {
        return Err(ApiError::NotFound);
    }
    let Some(ends) = crate::trial::start(&state.db, auth.id).await? else {
        return Err(ApiError::BadRequest(
            "No trial available for this account".into(),
        ));
    };
    tracing::info!("user {} started the Personal trial", auth.id);
    if let Some(email) = auth.email.as_deref() {
        crate::email::send_trial_started_email(
            state.send_emails,
            state.resend_api_key.as_deref(),
            &state.from_email,
            email,
            ends,
        )
        .await;
    }
    Ok(Json(json!({ "plan": "personal", "trial_ends_at": ends })))
}

/// Team Lite subscription checkout. Body `{ "annual": bool }`.
async fn create_team_checkout(
    State(state): State<AppState>,
    auth: AuthUser,
    body: axum::body::Bytes,
) -> Result<Json<Value>> {
    let annual = serde_json::from_slice::<Value>(&body)
        .ok()
        .and_then(|v| v["annual"].as_bool())
        .unwrap_or(false);

    let plan = sqlx::query_scalar::<_, String>(
        "SELECT plan FROM users WHERE id = $1 AND deletion_started_at IS NULL",
    )
    .bind(auth.id)
    .fetch_optional(&state.db)
    .await?
    .ok_or(ApiError::Forbidden)?; // missing, or being deleted
    if matches!(plan.as_str(), "team_lite" | "team_pro") {
        return Err(ApiError::BadRequest("Already on a team plan".into()));
    }

    let price = if annual {
        state.stripe_team_lite_annual_price_id.as_str()
    } else {
        state.stripe_team_lite_monthly_price_id.as_str()
    };
    let client = reqwest::Client::new();
    let user_id = auth.id.to_string();
    let email = auth.email.unwrap_or_default();
    let team_success_url = append_session_id(&state.success_url);
    let mut params = vec![
        ("mode", "subscription"),
        ("success_url", team_success_url.as_str()),
        ("cancel_url", state.cancel_url.as_str()),
        ("line_items[0][price]", price),
        ("line_items[0][quantity]", "1"),
        ("client_reference_id", user_id.as_str()),
        ("metadata[plan]", "team_lite"),
        ("subscription_data[metadata][plan]", "team_lite"),
        ("automatic_tax[enabled]", "true"),
    ];
    let mut customer = None;
    params.extend(customer_params(&state.db, auth.id, &email, &mut customer).await?);

    let res = client
        .post("https://api.stripe.com/v1/checkout/sessions")
        .basic_auth(&state.stripe_secret_key, Some(""))
        .form(&params)
        .send()
        .await
        .map_err(|e| ApiError::Internal(e.into()))?;
    if !res.status().is_success() {
        let body = res.text().await.unwrap_or_default();
        return Err(ApiError::Internal(anyhow::anyhow!("Stripe: {body}")));
    }
    let session: Value = res.json().await.map_err(|e| ApiError::Internal(e.into()))?;
    let url = session["url"]
        .as_str()
        .ok_or_else(|| ApiError::Internal(anyhow::anyhow!("No URL in Stripe response")))?;
    let session_id = session["id"].as_str().unwrap_or("");
    let team_value: u32 = if annual { 80 } else { 8 };
    Ok(Json(json!({ "url": url, "session_id": session_id, "value": team_value })))
}

/// Adds one extra seat to the owner's Team Lite subscription (Stripe addon item).
/// seat_limit is reconciled by the `customer.subscription.updated` webhook.
async fn add_extra_seat(State(state): State<AppState>, auth: AuthUser) -> Result<Json<Value>> {
    let sub_id: Option<String> =
        sqlx::query_scalar("SELECT stripe_subscription_id FROM teams WHERE owner_id = $1")
            .bind(auth.id)
            .fetch_optional(&state.db)
            .await?
            .flatten();
    let sub_id =
        sub_id.ok_or_else(|| ApiError::BadRequest("no active team subscription".into()))?;

    let client = reqwest::Client::new();
    // Find an existing extra-seat item to bump, else create one.
    let sub: Value = client
        .get(format!("https://api.stripe.com/v1/subscriptions/{sub_id}"))
        .basic_auth(&state.stripe_secret_key, Some(""))
        .send()
        .await
        .map_err(|e| ApiError::Internal(e.into()))?
        .json()
        .await
        .map_err(|e| ApiError::Internal(e.into()))?;

    let extra_price = state.stripe_extra_seat_price_id.as_str();
    let existing = sub["items"]["data"].as_array().and_then(|items| {
        items
            .iter()
            .find(|it| it["price"]["id"].as_str() == Some(extra_price))
    });

    let resp = if let Some(item) = existing {
        let item_id = item["id"].as_str().unwrap_or_default();
        let qty = item["quantity"].as_i64().unwrap_or(0) + 1;
        let qty_s = qty.to_string();
        client
            .post(format!(
                "https://api.stripe.com/v1/subscription_items/{item_id}"
            ))
            .basic_auth(&state.stripe_secret_key, Some(""))
            .form(&[("quantity", qty_s.as_str())])
            .send()
            .await
    } else {
        client
            .post("https://api.stripe.com/v1/subscription_items")
            .basic_auth(&state.stripe_secret_key, Some(""))
            .form(&[
                ("subscription", sub_id.as_str()),
                ("price", extra_price),
                ("quantity", "1"),
            ])
            .send()
            .await
    }
    .map_err(|e| ApiError::Internal(e.into()))?;

    if !resp.status().is_success() {
        let b = resp.text().await.unwrap_or_default();
        return Err(ApiError::Internal(anyhow::anyhow!("Stripe: {b}")));
    }
    // Optimistic bump; the subscription.updated webhook reconciles the exact count.
    sqlx::query("UPDATE teams SET seat_limit = seat_limit + 1 WHERE owner_id = $1")
        .bind(auth.id)
        .execute(&state.db)
        .await?;
    Ok(Json(json!({ "ok": true })))
}

/// Stripe Billing Portal session — lets the user manage/cancel their subscription
/// and download invoices.
async fn billing_portal(State(state): State<AppState>, auth: AuthUser) -> Result<Json<Value>> {
    let customer_id: Option<String> =
        sqlx::query_scalar("SELECT stripe_customer_id FROM users WHERE id = $1")
            .bind(auth.id)
            .fetch_optional(&state.db)
            .await?
            .flatten();
    let customer_id =
        customer_id.ok_or_else(|| ApiError::BadRequest("no billing account yet".into()))?;

    let res = reqwest::Client::new()
        .post("https://api.stripe.com/v1/billing_portal/sessions")
        .basic_auth(&state.stripe_secret_key, Some(""))
        .form(&[
            ("customer", customer_id.as_str()),
            ("return_url", state.cancel_url.as_str()),
        ])
        .send()
        .await
        .map_err(|e| ApiError::Internal(e.into()))?;
    if !res.status().is_success() {
        let b = res.text().await.unwrap_or_default();
        return Err(ApiError::Internal(anyhow::anyhow!("Stripe: {b}")));
    }
    let session: Value = res.json().await.map_err(|e| ApiError::Internal(e.into()))?;
    let url = session["url"]
        .as_str()
        .ok_or_else(|| ApiError::Internal(anyhow::anyhow!("No portal URL")))?;
    Ok(Json(json!({ "url": url })))
}

// ── Webhook ────────────────────────────────────────────────────────────────────

/// Stripe calls this when a payment completes.
/// Verifies the signature then upgrades the user's plan on `checkout.session.completed`.
async fn webhook(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>> {
    let sig = headers
        .get("stripe-signature")
        .and_then(|v| v.to_str().ok())
        .ok_or(ApiError::Unauthorized)?;

    verify_signature(&body, sig, &state.stripe_webhook_secret)?;

    let event: Value =
        serde_json::from_slice(&body).map_err(|_| ApiError::BadRequest("invalid JSON".into()))?;

    let event_type = event["type"].as_str().unwrap_or("");
    let obj = &event["data"]["object"];

    match event_type {
        "checkout.session.completed" => {
            let user_id_str = obj["client_reference_id"]
                .as_str()
                .ok_or_else(|| ApiError::BadRequest("missing client_reference_id".into()))?;
            let user_id = uuid::Uuid::parse_str(user_id_str)
                .map_err(|_| ApiError::BadRequest("invalid user id".into()))?;
            let customer_id = obj["customer"].as_str().unwrap_or("");
            let email = obj["customer_details"]["email"]
                .as_str()
                .or_else(|| obj["customer_email"].as_str())
                .unwrap_or("")
                .to_string();

            let is_subscription = obj["mode"].as_str() == Some("subscription");
            let sub_id = obj["subscription"].as_str().unwrap_or("");
            // The end check and the grant run in one transaction, holding the
            // subscription's lock (a cancellation takes it too) and, from the
            // grant on, the user's row (an account deletion starts by updating
            // it): a cancellation or a deletion either happens entirely before
            // — and is seen here — or after, and then sees what was granted.
            let mut tx = state.db.begin().await?;
            if is_subscription {
                lock_subscription(&mut tx, sub_id).await?;
                // Webhooks can arrive out of order: a subscription already
                // reported as ended grants nothing.
                let ended: bool = sqlx::query_scalar(
                    "SELECT EXISTS(SELECT 1 FROM stripe_ended_subscriptions WHERE subscription_id = $1)",
                )
                .bind(sub_id)
                .fetch_one(&mut *tx)
                .await?;
                if ended {
                    tracing::warn!("checkout completed for already-ended subscription {sub_id}");
                    return Ok(Json(json!({ "received": true })));
                }
            }
            let personal_sub =
                is_subscription && obj["metadata"]["plan"].as_str() == Some("personal");
            if personal_sub {
                // Personal subscription. A team plan, if any, stays the
                // effective plan; has_personal_cloud is what leaving or
                // losing the team falls back to. Only one Personal
                // subscription per user: a second checkout completing (two
                // tabs) keeps the first, and the new one is canceled.
                let granted = sqlx::query(
                    "UPDATE users SET plan = CASE WHEN plan IN ('team_lite', 'team_pro') THEN plan ELSE 'personal' END, \
                     has_personal_cloud = true, personal_subscription_id = NULLIF($1, ''), stripe_customer_id = $2, \
                     subscribed_at = COALESCE(subscribed_at, NOW()) \
                     WHERE id = $3 AND deletion_started_at IS NULL
                       AND (personal_subscription_id IS NULL OR personal_subscription_id = $1)",
                )
                .bind(sub_id)
                .bind(customer_id)
                .bind(user_id)
                .execute(&mut *tx)
                .await?;
                if granted.rows_affected() == 0 {
                    drop(tx);
                    tracing::warn!(
                        "user {user_id} already has a Personal subscription (or is being deleted); canceling {sub_id}"
                    );
                    cancel_subscription(&state, sub_id).await?;
                    return Ok(Json(json!({ "received": true })));
                }
                tx.commit().await?;
                tracing::info!("user {user_id} subscribed to personal");
                if !email.is_empty() {
                    crate::email::send_personal_subscription_email(
                        state.send_emails,
                        state.resend_api_key.as_deref(),
                        &state.from_email,
                        &email,
                    )
                    .await;
                }
            } else if is_subscription {
                // Team Lite: upgrade + auto-create the team (1 per owner).
                // An account being deleted (or gone) gets nothing: the new
                // subscription is cancelled instead of left charging.
                let granted = sqlx::query(
                    "UPDATE users SET plan = 'team_lite', stripe_customer_id = $1,
                         subscribed_at = COALESCE(subscribed_at, NOW())
                     WHERE id = $2 AND deletion_started_at IS NULL",
                )
                .bind(customer_id)
                .bind(user_id)
                .execute(&mut *tx)
                .await?;
                if granted.rows_affected() == 0 {
                    drop(tx);
                    tracing::warn!("team checkout for a deleted/deleting account {user_id}; canceling {sub_id}");
                    cancel_subscription(&state, sub_id).await?;
                    return Ok(Json(json!({ "received": true })));
                }

                // Created before the user row is released, so a deletion
                // starting now finds this team (and its subscription).
                let has_team: bool =
                    sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM teams WHERE owner_id = $1)")
                        .bind(user_id)
                        .fetch_one(&mut *tx)
                        .await?;
                if !has_team {
                    let default_name = email
                        .split('@')
                        .next()
                        .filter(|s| !s.is_empty())
                        .map(|s| format!("{s}'s Team"))
                        .unwrap_or_else(|| "My Team".to_string());
                    crate::routes::teams::create_team_row(
                        &mut tx,
                        user_id,
                        &default_name,
                        Some(sub_id),
                    )
                    .await?;
                }
                tx.commit().await?;
                tracing::info!("upgraded user {user_id} to team_lite");
            } else {
                // Personal Cloud one-time purchase (1.x; a session created
                // before 2.0 can still complete): set plan + the flag.
                drop(tx);
                sqlx::query(
                    "UPDATE users SET plan = 'personal', has_personal_cloud = true, stripe_customer_id = $1, \
                     subscribed_at = COALESCE(subscribed_at, NOW()) WHERE id = $2",
                )
                .bind(customer_id)
                .bind(user_id)
                .execute(&state.db)
                .await?;
                tracing::info!("upgraded user {user_id} to personal plan");
                if !email.is_empty() {
                    crate::email::send_personal_upgrade_email(
                        state.send_emails,
                        state.resend_api_key.as_deref(),
                        &state.from_email,
                        &email,
                    )
                    .await;
                }
            }
        }
        "customer.subscription.deleted" => {
            // Team subscription canceled → downgrade everyone + dissolve the team.
            let sub_id = obj["id"].as_str().unwrap_or("");
            // Remembered, so a checkout completion arriving late grants
            // nothing — under the subscription's lock: a completion running
            // now has either granted (and committed) already, revoked below,
            // or will see this row.
            let mut tx = state.db.begin().await?;
            lock_subscription(&mut tx, sub_id).await?;
            sqlx::query(
                "INSERT INTO stripe_ended_subscriptions (subscription_id) VALUES ($1) ON CONFLICT DO NOTHING",
            )
            .bind(sub_id)
            .execute(&mut *tx)
            .await?;
            tx.commit().await?;
            let team: Option<(uuid::Uuid,)> =
                sqlx::query_as("SELECT id FROM teams WHERE stripe_subscription_id = $1")
                    .bind(sub_id)
                    .fetch_optional(&state.db)
                    .await?;
            if let Some((team_id,)) = team {
                // Atomic: downgrade all members + delete the team in one transaction.
                crate::routes::teams::dissolve_team(&state.db, team_id).await?;
                tracing::info!("team {team_id} dissolved on subscription cancel");
            } else {
                // Personal subscription ended: back to Free (a team plan, if
                // any, stays; it no longer falls back to Personal), or to the
                // trial when one is still running.
                let ended = sqlx::query(
                    "UPDATE users SET has_personal_cloud = false, personal_subscription_id = NULL, \
                     plan = CASE WHEN plan = 'personal' AND NOT COALESCE(trial_ends_at > NOW(), false) \
                     THEN 'free' ELSE plan END \
                     WHERE personal_subscription_id = $1",
                )
                .bind(sub_id)
                .execute(&state.db)
                .await?;
                if ended.rows_affected() > 0 {
                    tracing::info!("personal subscription {sub_id} ended");
                }
            }
        }
        "customer.subscription.updated" => {
            // Reconcile seat_limit = base + extra-seat item quantity.
            let sub_id = obj["id"].as_str().unwrap_or("");
            let extra: i64 = obj["items"]["data"]
                .as_array()
                .map(|items| {
                    items
                        .iter()
                        .filter(|it| {
                            it["price"]["id"].as_str()
                                == Some(state.stripe_extra_seat_price_id.as_str())
                        })
                        .map(|it| it["quantity"].as_i64().unwrap_or(0))
                        .sum()
                })
                .unwrap_or(0);
            let seat_limit = BASE_SEATS as i64 + extra;
            sqlx::query("UPDATE teams SET seat_limit = $1 WHERE stripe_subscription_id = $2")
                .bind(seat_limit as i32)
                .bind(sub_id)
                .execute(&state.db)
                .await?;
        }
        _ => {}
    }

    Ok(Json(json!({ "received": true })))
}

// ── Stripe signature verification ──────────────────────────────────────────────

fn verify_signature(payload: &[u8], sig_header: &str, secret: &str) -> Result<()> {
    let mut timestamp: Option<&str> = None;
    let mut signatures: Vec<&str> = Vec::new();

    for part in sig_header.split(',') {
        if let Some(t) = part.strip_prefix("t=") {
            timestamp = Some(t);
        } else if let Some(v1) = part.strip_prefix("v1=") {
            signatures.push(v1);
        }
    }

    let timestamp =
        timestamp.ok_or_else(|| ApiError::BadRequest("missing t= in stripe-signature".into()))?;

    // Reject events older than 5 minutes (replay attack prevention).
    let ts: i64 = timestamp
        .parse()
        .map_err(|_| ApiError::BadRequest("invalid timestamp".into()))?;
    if (chrono::Utc::now().timestamp() - ts).abs() > 300 {
        return Err(ApiError::Unauthorized);
    }

    // signed_payload = "<timestamp>.<raw_body>"
    let mut signed = timestamp.as_bytes().to_vec();
    signed.push(b'.');
    signed.extend_from_slice(payload);

    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes())
        .map_err(|_| ApiError::Internal(anyhow::anyhow!("hmac init failed")))?;
    mac.update(&signed);
    let computed = hex_encode(&mac.finalize().into_bytes());

    if signatures.iter().any(|s| *s == computed) {
        Ok(())
    } else {
        Err(ApiError::Unauthorized)
    }
}

fn hex_encode(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Append `session_id={CHECKOUT_SESSION_ID}` to the query string of `url`
/// so the web can read the Stripe session id on return and fire a deduplicated
/// `purchase` analytics event.
/// - Does not duplicate if `session_id` is already a parameter.
/// - Inserts before the fragment (`#`), if any.
fn append_session_id(url: &str) -> String {
    // Split off any fragment before touching the query.
    let (base_and_query, fragment) = if let Some(i) = url.find('#') {
        (&url[..i], &url[i..])
    } else {
        (url, "")
    };
    // Split base from existing query string.
    let (base, query) = if let Some(i) = base_and_query.find('?') {
        (&base_and_query[..i], &base_and_query[i + 1..])
    } else {
        (base_and_query, "")
    };
    // Parse the query string and check using the key name, not a substring.
    let already_set = query
        .split('&')
        .filter_map(|pair| pair.split_once('='))
        .any(|(k, _)| k == "session_id");
    if already_set {
        return url.to_string();
    }
    let sep = if query.is_empty() { '?' } else { '&' };
    let query_part = if query.is_empty() {
        String::new()
    } else {
        format!("?{query}")
    };
    format!("{base}{query_part}{sep}session_id={{CHECKOUT_SESSION_ID}}{fragment}")
}

#[cfg(all(test, feature = "db-tests"))]
mod db_tests {
    use super::*;
    use crate::test_support::{call, create_user, test_db, test_state, TestDb};
    use axum::{
        body::Body,
        http::{Method, Request, StatusCode},
    };
    use std::sync::{Arc, Mutex};
    use tower::ServiceExt;
    use uuid::Uuid;

    const SECRET: &str = "whsec_test";

    async fn app() -> (Router, sqlx::PgPool, TestDb) {
        let db = test_db().await;
        let pool = db.pool.clone();
        let mut state = test_state(pool.clone());
        state.stripe_webhook_secret = SECRET.into();
        (router().with_state(state), pool, db)
    }

    /// Posts a Stripe event signed like Stripe does.
    async fn send_event(app: &Router, event: Value) -> StatusCode {
        let body = event.to_string();
        let ts = chrono::Utc::now().timestamp().to_string();
        let mut mac = Hmac::<Sha256>::new_from_slice(SECRET.as_bytes()).unwrap();
        mac.update(format!("{ts}.{body}").as_bytes());
        let sig = hex_encode(&mac.finalize().into_bytes());
        let req = Request::builder()
            .method(Method::POST)
            .uri("/billing/webhook")
            .header("stripe-signature", format!("t={ts},v1={sig}"))
            .header("content-type", "application/json")
            .body(Body::from(body))
            .unwrap();
        app.clone().oneshot(req).await.unwrap().status()
    }

    fn completed(user: Uuid, plan: &str, sub: &str) -> Value {
        json!({ "type": "checkout.session.completed", "data": { "object": {
            "client_reference_id": user.to_string(), "customer": "cus_1", "mode": "subscription",
            "subscription": sub, "metadata": { "plan": plan }, "customer_details": { "email": "" },
        } } })
    }

    fn deleted(sub: &str) -> Value {
        json!({ "type": "customer.subscription.deleted", "data": { "object": { "id": sub } } })
    }

    async fn row(db: &sqlx::PgPool, user: Uuid) -> (String, bool, Option<String>) {
        sqlx::query_as(
            "SELECT plan, has_personal_cloud, personal_subscription_id FROM users WHERE id = $1",
        )
        .bind(user)
        .fetch_one(db)
        .await
        .unwrap()
    }

    #[tokio::test]
    async fn a_subscription_ending_during_the_trial_goes_back_to_the_trial() {
        let (app, db, _guard) = app().await;
        let user = create_user(&db, "free").await;
        crate::trial::start(&db, user).await.unwrap();
        assert_eq!(
            send_event(&app, completed(user, "personal", "sub_t")).await,
            StatusCode::OK
        );
        assert_eq!(
            row(&db, user).await,
            ("personal".into(), true, Some("sub_t".into()))
        );
        assert_eq!(send_event(&app, deleted("sub_t")).await, StatusCode::OK);
        assert_eq!(row(&db, user).await, ("personal".into(), false, None));
    }

    #[tokio::test]
    async fn a_team_ending_during_the_trial_goes_back_to_the_trial() {
        let (app, db, _guard) = app().await;
        let owner = create_user(&db, "free").await;
        crate::trial::start(&db, owner).await.unwrap();
        assert_eq!(
            send_event(&app, completed(owner, "team_lite", "sub_team_t")).await,
            StatusCode::OK
        );
        assert_eq!(row(&db, owner).await.0, "team_lite");
        assert_eq!(
            send_event(&app, deleted("sub_team_t")).await,
            StatusCode::OK
        );
        assert_eq!(row(&db, owner).await, ("personal".into(), false, None));
    }

    #[tokio::test]
    async fn personal_subscription_starts_and_ends() {
        let (app, db, _guard) = app().await;
        let user = create_user(&db, "free").await;

        assert_eq!(
            send_event(&app, completed(user, "personal", "sub_p1")).await,
            StatusCode::OK
        );
        assert_eq!(
            row(&db, user).await,
            ("personal".into(), true, Some("sub_p1".into()))
        );

        // Another subscription ending changes nothing.
        assert_eq!(send_event(&app, deleted("sub_other")).await, StatusCode::OK);
        assert_eq!(row(&db, user).await.0, "personal");

        assert_eq!(send_event(&app, deleted("sub_p1")).await, StatusCode::OK);
        assert_eq!(row(&db, user).await, ("free".into(), false, None));
    }

    #[tokio::test]
    async fn a_team_member_with_personal_falls_back_to_it_when_the_team_ends() {
        let (app, db, _guard) = app().await;
        let owner = create_user(&db, "free").await;
        assert_eq!(
            send_event(&app, completed(owner, "team_lite", "sub_team")).await,
            StatusCode::OK
        );
        assert_eq!(row(&db, owner).await.0, "team_lite");

        // Personal bought while on the team: the team plan stays effective.
        assert_eq!(
            send_event(&app, completed(owner, "personal", "sub_p2")).await,
            StatusCode::OK
        );
        assert_eq!(
            row(&db, owner).await,
            ("team_lite".into(), true, Some("sub_p2".into()))
        );

        // The team subscription ends: back to Personal, not Free.
        assert_eq!(send_event(&app, deleted("sub_team")).await, StatusCode::OK);
        assert_eq!(row(&db, owner).await.0, "personal");

        // Then Personal ends too.
        assert_eq!(send_event(&app, deleted("sub_p2")).await, StatusCode::OK);
        assert_eq!(row(&db, owner).await, ("free".into(), false, None));
    }

    #[tokio::test]
    async fn personal_ending_while_on_a_team_keeps_the_team_plan() {
        let (app, db, _guard) = app().await;
        let user = create_user(&db, "free").await;
        send_event(&app, completed(user, "team_lite", "sub_team2")).await;
        send_event(&app, completed(user, "personal", "sub_p3")).await;
        send_event(&app, deleted("sub_p3")).await;
        assert_eq!(row(&db, user).await, ("team_lite".into(), false, None));
    }

    #[tokio::test]
    async fn a_completion_arriving_after_the_cancellation_grants_nothing() {
        let (app, db, _guard) = app().await;
        let user = create_user(&db, "free").await;
        assert_eq!(send_event(&app, deleted("sub_gone")).await, StatusCode::OK);
        assert_eq!(
            send_event(&app, completed(user, "personal", "sub_gone")).await,
            StatusCode::OK
        );
        assert_eq!(row(&db, user).await, ("free".into(), false, None));
        // Same for a team subscription: no plan, no team.
        assert_eq!(
            send_event(&app, deleted("sub_team_gone")).await,
            StatusCode::OK
        );
        assert_eq!(
            send_event(&app, completed(user, "team_lite", "sub_team_gone")).await,
            StatusCode::OK
        );
        assert_eq!(row(&db, user).await.0, "free");
        let teams: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM teams WHERE owner_id = $1")
            .bind(user)
            .fetch_one(&db)
            .await
            .unwrap();
        assert_eq!(teams, 0);
    }

    #[tokio::test]
    async fn a_second_personal_subscription_does_not_replace_the_first() {
        let (app, db, _guard) = app().await;
        let user = create_user(&db, "free").await;
        send_event(&app, completed(user, "personal", "sub_first")).await;
        send_event(&app, completed(user, "personal", "sub_second")).await;
        assert_eq!(
            row(&db, user).await,
            ("personal".into(), true, Some("sub_first".into()))
        );
        // The same completion delivered twice is fine.
        send_event(&app, completed(user, "personal", "sub_first")).await;
        assert_eq!(row(&db, user).await.2, Some("sub_first".into()));
    }

    #[tokio::test]
    async fn checkouts_reuse_the_users_stripe_customer() {
        let db = test_db().await;
        let user = create_user(&db.pool, "personal").await;
        let mut customer = None;
        let p = customer_params(&db.pool, user, "me@x.com", &mut customer)
            .await
            .unwrap();
        assert_eq!(p, vec![("customer_email", "me@x.com")]);
        sqlx::query("UPDATE users SET stripe_customer_id = 'cus_9' WHERE id = $1")
            .bind(user)
            .execute(&db.pool)
            .await
            .unwrap();
        let mut customer = None;
        let p = customer_params(&db.pool, user, "me@x.com", &mut customer)
            .await
            .unwrap();
        assert_eq!(p, vec![("customer", "cus_9")]);
    }

    #[tokio::test]
    async fn checkout_answers_503_until_the_personal_prices_are_set() {
        let db = test_db().await;
        let mut state = test_state(db.pool.clone());
        state.stripe_personal_monthly_price_id = String::new();
        let app = router().with_state(state);
        let user = create_user(&db.pool, "free").await;
        let (s, _) = call(
            &app,
            user,
            Method::POST,
            "/billing/checkout",
            Some(json!({ "annual": false })),
        )
        .await;
        assert_eq!(s, StatusCode::SERVICE_UNAVAILABLE);

        let paid = create_user(&db.pool, "personal").await;
        let (s, _) = call(
            &app,
            paid,
            Method::POST,
            "/billing/checkout",
            Some(json!({ "annual": true })),
        )
        .await;
        assert_eq!(s, StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn an_account_being_deleted_cannot_check_out_and_a_late_completion_grants_nothing() {
        let (app, db, _guard) = app().await;
        let user = create_user(&db, "free").await;
        sqlx::query("UPDATE users SET deletion_started_at = NOW() WHERE id = $1")
            .bind(user)
            .execute(&db)
            .await
            .unwrap();
        let (s, _) = call(
            &app,
            user,
            Method::POST,
            "/billing/checkout",
            Some(json!({ "annual": false })),
        )
        .await;
        assert_eq!(s, StatusCode::FORBIDDEN);
        let (s, _) = call(
            &app,
            user,
            Method::POST,
            "/billing/checkout/team",
            Some(json!({ "annual": false })),
        )
        .await;
        assert_eq!(s, StatusCode::FORBIDDEN);

        // A checkout opened before the deletion completes now: not granted.
        send_event(&app, completed(user, "personal", "sub_late")).await;
        send_event(&app, completed(user, "team_lite", "sub_late_team")).await;
        assert_eq!(row(&db, user).await, ("free".into(), false, None));
        let teams: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM teams WHERE owner_id = $1")
            .bind(user)
            .fetch_one(&db)
            .await
            .unwrap();
        assert_eq!(teams, 0);
    }
    #[tokio::test]
    async fn a_completion_waits_for_a_cancellation_of_the_same_subscription() {
        let (app, db, _guard) = app().await;
        let user = create_user(&db, "free").await;
        // A cancellation in progress: holds the subscription's lock, its
        // "ended" row not yet committed.
        let mut cancel = db.begin().await.unwrap();
        sqlx::query("SELECT pg_advisory_xact_lock(hashtext('stripe_subscription'), hashtext($1))")
            .bind("sub_race")
            .execute(&mut *cancel)
            .await
            .unwrap();
        let completing = tokio::spawn({
            let app = app.clone();
            async move { send_event(&app, completed(user, "personal", "sub_race")).await }
        });
        crate::test_support::wait_for_lock_waits(&db, 1).await;
        sqlx::query("INSERT INTO stripe_ended_subscriptions (subscription_id) VALUES ('sub_race')")
            .execute(&mut *cancel)
            .await
            .unwrap();
        cancel.commit().await.unwrap();
        assert_eq!(completing.await.unwrap(), StatusCode::OK);
        assert_eq!(row(&db, user).await, ("free".into(), false, None));
    }

    #[tokio::test]
    async fn an_account_deletion_starting_mid_completion_waits_until_the_team_exists() {
        let (app, db, _guard) = app().await;
        let user = create_user(&db, "free").await;
        // Hold the team creation, so the completion stops between its plan
        // update and the new team.
        let mut hold = db.begin().await.unwrap();
        sqlx::query("LOCK TABLE teams IN SHARE MODE")
            .execute(&mut *hold)
            .await
            .unwrap();
        let completing = tokio::spawn({
            let app = app.clone();
            async move { send_event(&app, completed(user, "team_lite", "sub_t")).await }
        });
        crate::test_support::wait_for_lock_waits(&db, 1).await;
        // The deletion's first step can't get in before the team exists.
        let mut deletion = db.begin().await.unwrap();
        sqlx::query("SET LOCAL lock_timeout = '200ms'")
            .execute(&mut *deletion)
            .await
            .unwrap();
        let started = sqlx::query("UPDATE users SET deletion_started_at = NOW() WHERE id = $1")
            .bind(user)
            .execute(&mut *deletion)
            .await;
        assert!(
            started.is_err(),
            "deletion started while the team was being created"
        );
        drop(deletion);
        hold.commit().await.unwrap();
        assert_eq!(completing.await.unwrap(), StatusCode::OK);
        let team_sub: Option<String> =
            sqlx::query_scalar("SELECT stripe_subscription_id FROM teams WHERE owner_id = $1")
                .bind(user)
                .fetch_one(&db)
                .await
                .unwrap();
        assert_eq!(team_sub.as_deref(), Some("sub_t"));
    }

    #[tokio::test]
    async fn a_duplicate_subscription_stripe_could_not_cancel_is_retried() {
        let db = test_db().await;
        let pool = db.pool.clone();
        let mut state = test_state(pool.clone());
        state.stripe_webhook_secret = SECRET.into();
        state.stripe_secret_key = "sk_test".into(); // Stripe unreachable (port 9)
        let app = router().with_state(state);
        let user = create_user(&pool, "free").await;
        assert_eq!(
            send_event(&app, completed(user, "personal", "sub_1")).await,
            StatusCode::OK
        );
        // The second one must be cancelled; Stripe doesn't answer: not
        // acknowledged, so Stripe sends the event again.
        assert_ne!(
            send_event(&app, completed(user, "personal", "sub_2")).await,
            StatusCode::OK
        );
        assert_eq!(row(&pool, user).await.2.as_deref(), Some("sub_1"));
    }

    /// A Stripe stand-in answering every Checkout session with a URL; keeps
    /// the form fields of each request.
    async fn checkout_stand_in() -> (String, Arc<Mutex<Vec<Vec<(String, String)>>>>) {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let log = seen.clone();
        let app = Router::new().fallback(move |body: axum::body::Bytes| {
            let log = log.clone();
            async move {
                let query = String::from_utf8_lossy(&body);
                let fields: Vec<(String, String)> =
                    reqwest::Url::parse(&format!("http://x/?{query}"))
                        .unwrap()
                        .query_pairs()
                        .into_owned()
                        .collect();
                log.lock().unwrap().push(fields);
                Json(json!({ "url": "https://checkout.example/s" }))
            }
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (base, seen)
    }

    /// Opens a Personal checkout; the coupon Stripe was asked for, if any.
    async fn coupon_of(
        app: &Router,
        seen: &Mutex<Vec<Vec<(String, String)>>>,
        user: Uuid,
        annual: bool,
    ) -> Option<String> {
        let (s, _) = call(
            app,
            user,
            Method::POST,
            "/billing/checkout",
            Some(json!({ "annual": annual })),
        )
        .await;
        assert_eq!(s, StatusCode::OK);
        let fields = seen.lock().unwrap().pop().expect("sent to Stripe");
        let price = if annual {
            "price_personal_annual"
        } else {
            "price_personal_monthly"
        };
        assert!(fields.contains(&("line_items[0][price]".into(), price.into())));
        fields
            .into_iter()
            .find(|(k, _)| k == "discounts[0][coupon]")
            .map(|(_, v)| v)
    }

    async fn offer_sent_days_ago(db: &sqlx::PgPool, user: Uuid, days: i32) {
        sqlx::query(
            "UPDATE users SET trial_ends_at = NOW() - interval '30 days',
                              trial_offer_sent_at = NOW() - make_interval(days => $2)
             WHERE id = $1",
        )
        .bind(user)
        .bind(days)
        .execute(db)
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn the_annual_checkout_applies_the_offer_only_while_it_is_open() {
        let db = test_db().await;
        let (base, seen) = checkout_stand_in().await;
        let mut state = test_state(db.pool.clone());
        state.stripe_api_base = base;
        state.stripe_trial_offer_coupon_id = "trial-offer-50".into();
        let app = router().with_state(state.clone());

        let user = create_user(&db.pool, "free").await;
        offer_sent_days_ago(&db.pool, user, 1).await;
        assert_eq!(
            coupon_of(&app, &seen, user, true).await.as_deref(),
            Some("trial-offer-50")
        );
        // Monthly: never.
        assert_eq!(coupon_of(&app, &seen, user, false).await, None);

        // No email sent, or its week over: nothing.
        let none = create_user(&db.pool, "free").await;
        assert_eq!(coupon_of(&app, &seen, none, true).await, None);
        offer_sent_days_ago(&db.pool, user, crate::trial::OFFER_OPEN_DAYS + 1).await;
        assert_eq!(coupon_of(&app, &seen, user, true).await, None);

        // No coupon configured: nothing, even with the offer open.
        offer_sent_days_ago(&db.pool, user, 1).await;
        let mut plain = state.clone();
        plain.stripe_trial_offer_coupon_id = String::new();
        let plain = router().with_state(plain);
        assert_eq!(coupon_of(&plain, &seen, user, true).await, None);
    }

    #[tokio::test]
    async fn a_subscription_cancelled_during_the_offer_does_not_reopen_it() {
        let (base, seen) = checkout_stand_in().await;
        let (_, pool, _guard) = app().await;
        let mut state = test_state(pool.clone());
        state.stripe_webhook_secret = SECRET.into();
        state.stripe_api_base = base;
        state.stripe_trial_offer_coupon_id = "trial-offer-50".into();
        let app = router().with_state(state);

        let user = create_user(&pool, "free").await;
        offer_sent_days_ago(&pool, user, 1).await;
        assert!(coupon_of(&app, &seen, user, true).await.is_some());
        // Subscribed with it, then cancelled at once: Free again.
        send_event(&app, completed(user, "personal", "sub_offer")).await;
        send_event(&app, deleted("sub_offer")).await;
        assert_eq!(row(&pool, user).await, ("free".into(), false, None));
        assert_eq!(coupon_of(&app, &seen, user, true).await, None);
        assert!(crate::trial::offer_until(&pool, user)
            .await
            .unwrap()
            .is_none());
    }
}

#[cfg(test)]
mod trial_tests {
    use super::*;

    #[test]
    fn the_remaining_trial_carries_over_only_when_stripe_accepts_it() {
        let now = chrono::Utc::now();
        let end = now + chrono::Duration::days(12);
        assert_eq!(
            trial_carry_over(Some(end), now),
            Some(end.timestamp().to_string())
        );
        assert_eq!(
            trial_carry_over(Some(now + chrono::Duration::hours(30)), now),
            None
        );
        assert_eq!(
            trial_carry_over(Some(now - chrono::Duration::days(1)), now),
            None
        );
        assert_eq!(trial_carry_over(None, now), None);
    }
}
