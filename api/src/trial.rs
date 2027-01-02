//! Free trial of Personal: 30 days of sync, no card.
//!
//! While it runs the user's `plan` is `'personal'` with `has_personal_cloud =
//! false` and no `personal_subscription_id`, so everything that reads the plan
//! (sync gating, limits) treats them as Personal without knowing about trials.
//! `trial_ends_at` is never cleared: it also records that the trial was used
//! (one per account). Subscribing during the trial sets `has_personal_cloud`,
//! which ends the trial as far as this module is concerned (no expiry, no
//! emails); the checkout carries the remaining days over as a Stripe trial.
//!
//! `spawn` runs `tick` every hour: expire ended trials, then send the
//! reminder (`REMINDER_DAYS` before the end), the "trial ended" email and,
//! `OFFER_AFTER_DAYS` after the end, one offer of 50% off the first year
//! (only with `STRIPE_TRIAL_OFFER_COUPON_ID` set; `offer_open` says whether
//! the checkout applies it). The same pass sends two emails to new accounts,
//! once each: `INSTALL_AFTER_DAYS` after signing up, how to install the
//! extension, to one with no device and nothing saved; `ACTIVATION_AFTER_DAYS`
//! after, getting started, to one with at most one vault item whose first
//! device is `ACTIVATION_DEVICE_HOURS` old (later if it connects later). One
//! with no device by then gets the install email instead, unless it already
//! had it.
//! Each email is claimed by setting its column in the same UPDATE that picks
//! the users, so two API instances never send one twice; one the email queue
//! drops (full) is released for the next run. `sync-user` also
//! expires the caller's trial on the spot (`expire`), so a client sees Free
//! right at the end rather than up to an hour later.

use std::time::Duration;

use chrono::{DateTime, Utc};
use sqlx::PgPool;
use uuid::Uuid;

use crate::{error::Result, AppState};

pub const TRIAL_DAYS: i32 = 30;
/// How many days before the end the reminder email goes out.
pub const REMINDER_DAYS: i32 = 3;
/// A trial that ended longer ago than this gets no "trial ended" email (the
/// user was on a team then, and has left it since).
const ENDED_EMAIL_DAYS: i32 = 7;
/// Days after the end of a trial the discount offer goes out.
pub const OFFER_AFTER_DAYS: i32 = 7;
/// A trial that ended longer ago than this gets no offer (sent late, or
/// the user was on a team then).
const OFFER_LATEST_DAYS: i32 = 14;
/// How long the offer stays open after its email.
pub const OFFER_OPEN_DAYS: i32 = 7;
/// Days after signing up the install email goes out, once, to an account with
/// no device and nothing saved; until `INSTALL_LATEST_DAYS`.
const INSTALL_AFTER_DAYS: i32 = 1;
/// Short of `ACTIVATION_AFTER_DAYS` on purpose: a whole day with neither
/// email, so a late claim, or an older instance still running during a
/// deploy, can't send the install one twice. Missed here (an outage), it
/// goes at `ACTIVATION_AFTER_DAYS`.
const INSTALL_LATEST_DAYS: i32 = 2;
/// Days after signing up the getting-started email goes out, once, to an
/// account with at most `ACTIVATION_MAX_ITEMS` vault items (never one with
/// more).
pub const ACTIVATION_AFTER_DAYS: i32 = 3;
/// How long ago a device must have first signed in, so the tour doesn't land
/// right on top of the install.
const ACTIVATION_DEVICE_HOURS: i32 = 24;
const ACTIVATION_MAX_ITEMS: i64 = 1;
/// An account older than this gets no getting-started email (the feature
/// shipped after they signed up, or they were being deleted).
const ACTIVATION_LATEST_DAYS: i32 = 10;
const TICK: Duration = Duration::from_secs(3600);

/// Who the offer is still open to: its email went out less than
/// `OFFER_OPEN_DAYS` ago and they're Free and never paid (`subscribed_at`:
/// a subscription cancelled since doesn't reopen it). A SQL condition on
/// the `users` row named `t` (binds nothing).
pub fn offer_open_sql(t: &str) -> String {
    format!(
        "({t}.plan = 'free' AND NOT {t}.has_personal_cloud AND {t}.subscribed_at IS NULL
          AND {t}.trial_offer_sent_at > NOW() - make_interval(days => {OFFER_OPEN_DAYS}))"
    )
}

/// When the caller's offer closes, while it's open.
pub async fn offer_until(db: &PgPool, user: Uuid) -> Result<Option<DateTime<Utc>>> {
    Ok(sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "SELECT users.trial_offer_sent_at + make_interval(days => {OFFER_OPEN_DAYS})
         FROM users WHERE id = $1 AND {}",
        offer_open_sql("users")
    )))
    .bind(user)
    .fetch_optional(db)
    .await?)
}

/// Starts the caller's trial when they can still have one (Free, never had
/// one, never entitled to Personal, not being deleted). Returns its end, or
/// None when nothing started.
pub async fn start(db: &PgPool, user: Uuid) -> Result<Option<DateTime<Utc>>> {
    Ok(sqlx::query_scalar(
        "UPDATE users SET plan = 'personal', trial_ends_at = NOW() + make_interval(days => $2)
         WHERE id = $1 AND plan = 'free' AND trial_ends_at IS NULL
           AND NOT has_personal_cloud AND deletion_started_at IS NULL
         RETURNING trial_ends_at",
    )
    .bind(user)
    .bind(TRIAL_DAYS)
    .fetch_optional(db)
    .await?)
}

/// Moves ended trials back to Free: one user's, or everyone's (`None`).
pub async fn expire(db: &PgPool, user: Option<Uuid>) -> Result<u64> {
    Ok(sqlx::query(
        "UPDATE users SET plan = 'free'
         WHERE plan = 'personal' AND NOT has_personal_cloud AND personal_subscription_id IS NULL
           AND trial_ends_at <= NOW() AND ($1::uuid IS NULL OR id = $1)",
    )
    .bind(user)
    .execute(db)
    .await?
    .rows_affected())
}

/// Starts the hourly job (first run right away).
pub fn spawn(state: AppState) {
    tokio::spawn(async move {
        let mut every = tokio::time::interval(TICK);
        loop {
            every.tick().await;
            if let Err(e) = tick(&state).await {
                tracing::warn!("[trial] {e:?}");
            }
        }
    });
}

/// A user the getting-started email is due for. The item count and whether
/// a device ever signed in are read in the claiming UPDATE itself.
#[derive(sqlx::FromRow)]
struct ActivationDue {
    id: Uuid,
    email: String,
    /// A device of theirs signed in to the extension at least once.
    extension: bool,
    /// The Personal trial's end, while it still runs.
    trial_ends_at: Option<DateTime<Utc>>,
}

/// A user an email is due for, as claimed by the UPDATE itself.
#[derive(sqlx::FromRow)]
struct Due {
    id: Uuid,
    email: String,
    trial_ends_at: DateTime<Utc>,
}

/// Un-claims emails the queue dropped, so the next run sends them.
async fn release(db: &PgPool, column: &'static str, ids: &[Uuid]) -> Result<()> {
    if !ids.is_empty() {
        tracing::warn!(
            "[trial] {} {column} email(s) dropped, retrying next run",
            ids.len()
        );
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "UPDATE users SET {column} = NULL WHERE id = ANY($1)"
        )))
        .bind(ids)
        .execute(db)
        .await?;
    }
    Ok(())
}

/// One pass: expire, then the reminder and "ended" emails due now.
pub async fn tick(state: &AppState) -> Result<()> {
    let expired = expire(&state.db, None).await?;
    if expired > 0 {
        tracing::info!("[trial] {expired} trial(s) ended");
    }

    let reminders = sqlx::query_as::<_, Due>(
        "UPDATE users SET trial_reminder_sent_at = NOW()
         WHERE plan = 'personal' AND NOT has_personal_cloud
           AND trial_ends_at > NOW() AND trial_ends_at <= NOW() + make_interval(days => $1)
           AND trial_reminder_sent_at IS NULL AND email IS NOT NULL AND deletion_started_at IS NULL
         RETURNING id, email, trial_ends_at",
    )
    .bind(REMINDER_DAYS)
    .fetch_all(&state.db)
    .await?;
    let mut dropped = Vec::new();
    for due in reminders {
        let queued = crate::email::send_trial_reminder_email(
            state.send_emails,
            state.resend_api_key.as_deref(),
            &state.from_email,
            &due.email,
            due.trial_ends_at,
        )
        .await;
        if !queued {
            dropped.push(due.id);
        }
    }
    release(&state.db, "trial_reminder_sent_at", &dropped).await?;

    let ended = sqlx::query_as::<_, Due>(
        "UPDATE users SET trial_ended_sent_at = NOW()
         WHERE plan = 'free' AND NOT has_personal_cloud
           AND trial_ends_at <= NOW() AND trial_ends_at > NOW() - make_interval(days => $1)
           AND trial_ended_sent_at IS NULL AND email IS NOT NULL AND deletion_started_at IS NULL
         RETURNING id, email, trial_ends_at",
    )
    .bind(ENDED_EMAIL_DAYS)
    .fetch_all(&state.db)
    .await?;
    let mut dropped = Vec::new();
    for due in ended {
        let queued = crate::email::send_trial_ended_email(
            state.send_emails,
            state.resend_api_key.as_deref(),
            &state.from_email,
            &due.email,
        )
        .await;
        if !queued {
            dropped.push(due.id);
        }
    }
    release(&state.db, "trial_ended_sent_at", &dropped).await?;

    // The offer: only when the checkout can apply it. Its own guard, so it
    // never skips the getting-started email below.
    if !state.stripe_trial_offer_coupon_id.is_empty()
        && !state.stripe_personal_annual_price_id.is_empty()
    {
        send_offers(state).await?;
    }

    install_nudge(state).await?;
    activation(state).await?;
    Ok(())
}

/// The 50% offer, a week after a trial ended unpaid.
async fn send_offers(state: &AppState) -> Result<()> {
    let offers = sqlx::query_as::<_, (Uuid, String, DateTime<Utc>)>(
        "UPDATE users SET trial_offer_sent_at = NOW()
         WHERE plan = 'free' AND NOT has_personal_cloud AND subscribed_at IS NULL
           AND trial_ended_sent_at IS NOT NULL
           AND trial_ends_at <= NOW() - make_interval(days => $1)
           AND trial_ends_at > NOW() - make_interval(days => $2)
           AND trial_offer_sent_at IS NULL AND email IS NOT NULL AND deletion_started_at IS NULL
         RETURNING id, email, NOW() + make_interval(days => $3)",
    )
    .bind(OFFER_AFTER_DAYS)
    .bind(OFFER_LATEST_DAYS)
    .bind(OFFER_OPEN_DAYS)
    .fetch_all(&state.db)
    .await?;
    let mut dropped = Vec::new();
    for (id, email, until) in offers {
        let queued = crate::email::send_trial_offer_email(
            state.send_emails,
            state.resend_api_key.as_deref(),
            &state.from_email,
            &email,
            until,
        )
        .await;
        if !queued {
            dropped.push(id);
        }
    }
    release(&state.db, "trial_offer_sent_at", &dropped).await
}

/// The install email, a day after signing up: to an account with no device,
/// no vault item (a deleted one counts: they've used it) and no 1.x blob.
async fn install_nudge(state: &AppState) -> Result<()> {
    let due = sqlx::query_as::<_, ActivationDue>(
        "UPDATE users SET install_sent_at = NOW()
         WHERE created_at <= NOW() - make_interval(days => $1)
           AND created_at > NOW() - make_interval(days => $2)
           AND install_sent_at IS NULL AND activation_sent_at IS NULL
           AND email IS NOT NULL AND deletion_started_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM devices d WHERE d.user_id = users.id)
           AND NOT EXISTS (SELECT 1 FROM vault_items v WHERE v.owner_id = users.id)
           AND NOT EXISTS (SELECT 1 FROM accounts a WHERE a.user_id = users.id)
         RETURNING id, email, false AS extension,
           CASE WHEN plan = 'personal' AND NOT has_personal_cloud
                     AND trial_ends_at > NOW() THEN trial_ends_at END AS trial_ends_at",
    )
    .bind(INSTALL_AFTER_DAYS)
    .bind(INSTALL_LATEST_DAYS)
    .fetch_all(&state.db)
    .await?;
    send_activation(state, "install_sent_at", due).await
}

/// The getting-started email: once, from 3 days after signing up, to an
/// account with at most one vault item. Never says how many they have — the
/// count only decides who gets it. A device row means the extension signed
/// in: with one, it waits until the first is a day old; with none, it's the
/// install email, unless `install_nudge` already sent that.
/// A vault synced only through the 1.x `accounts` blob can't be counted,
/// so it gets no email rather than one about a first login.
async fn activation(state: &AppState) -> Result<()> {
    let due = sqlx::query_as::<_, ActivationDue>(
        "UPDATE users SET activation_sent_at = NOW()
         WHERE created_at <= NOW() - make_interval(days => $1)
           AND created_at > NOW() - make_interval(days => $2)
           AND activation_sent_at IS NULL AND email IS NOT NULL AND deletion_started_at IS NULL
           AND (SELECT COUNT(*) FROM vault_items v
                WHERE v.owner_id = users.id AND v.deleted_at IS NULL) <= $3
           AND NOT (NOT EXISTS (SELECT 1 FROM vault_items v WHERE v.owner_id = users.id)
                    AND EXISTS (SELECT 1 FROM accounts a WHERE a.user_id = users.id))
           AND CASE WHEN EXISTS (SELECT 1 FROM devices d WHERE d.user_id = users.id)
                    THEN EXISTS (SELECT 1 FROM devices d WHERE d.user_id = users.id
                                 AND d.first_seen_at <= NOW() - make_interval(hours => $4))
                    ELSE install_sent_at IS NULL END
         RETURNING id, email,
           EXISTS (SELECT 1 FROM devices d WHERE d.user_id = users.id) AS extension,
           CASE WHEN plan = 'personal' AND NOT has_personal_cloud
                     AND trial_ends_at > NOW() THEN trial_ends_at END AS trial_ends_at",
    )
    .bind(ACTIVATION_AFTER_DAYS)
    .bind(ACTIVATION_LATEST_DAYS)
    .bind(ACTIVATION_MAX_ITEMS)
    .bind(ACTIVATION_DEVICE_HOURS)
    .fetch_all(&state.db)
    .await?;
    send_activation(state, "activation_sent_at", due).await
}

/// Queues the claimed install / getting-started emails, releasing `column`
/// for the ones the queue dropped.
async fn send_activation(
    state: &AppState,
    column: &'static str,
    due: Vec<ActivationDue>,
) -> Result<()> {
    let mut dropped = Vec::new();
    for user in due {
        let queued = crate::email::send_getting_started_email(
            state,
            &user.email,
            user.extension,
            user.trial_ends_at,
        )
        .await;
        if !queued {
            dropped.push(user.id);
        }
    }
    release(&state.db, column, &dropped).await
}

#[cfg(all(test, feature = "db-tests"))]
mod tests {
    use super::*;
    use crate::test_support::*;

    async fn row(db: &PgPool, user: Uuid) -> (String, Option<DateTime<Utc>>, bool, bool) {
        sqlx::query_as(
            "SELECT plan, trial_ends_at, trial_reminder_sent_at IS NOT NULL, trial_ended_sent_at IS NOT NULL
             FROM users WHERE id = $1",
        )
        .bind(user)
        .fetch_one(db)
        .await
        .unwrap()
    }

    async fn ends_in(db: &PgPool, user: Uuid, hours: i32) {
        sqlx::query("UPDATE users SET trial_ends_at = NOW() + make_interval(hours => $2), email = 'a@b.c' WHERE id = $1")
            .bind(user)
            .bind(hours)
            .execute(db)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn a_trial_starts_once() {
        let db = test_db().await;
        let user = create_user(&db.pool, "free").await;
        let end = start(&db.pool, user).await.unwrap().expect("started");
        let hours = (end - Utc::now()).num_hours();
        assert!((719..=720).contains(&hours), "{hours}");
        assert_eq!(row(&db.pool, user).await.0, "personal");

        // Over and back to Free: no second trial.
        ends_in(&db.pool, user, -1).await;
        assert_eq!(expire(&db.pool, Some(user)).await.unwrap(), 1);
        assert_eq!(row(&db.pool, user).await.0, "free");
        assert!(start(&db.pool, user).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn no_trial_for_paid_or_entitled_users() {
        let db = test_db().await;
        let team = create_user(&db.pool, "team_lite").await;
        assert!(start(&db.pool, team).await.unwrap().is_none());
        // Grandfathered 1.x Personal (or one whose team ended).
        let entitled = create_user(&db.pool, "free").await;
        sqlx::query("UPDATE users SET has_personal_cloud = true WHERE id = $1")
            .bind(entitled)
            .execute(&db.pool)
            .await
            .unwrap();
        assert!(start(&db.pool, entitled).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn expiry_leaves_subscribers_alone() {
        let db = test_db().await;
        let user = create_user(&db.pool, "free").await;
        start(&db.pool, user).await.unwrap();
        // Subscribed during the trial.
        sqlx::query("UPDATE users SET has_personal_cloud = true, personal_subscription_id = 'sub_1' WHERE id = $1")
            .bind(user)
            .execute(&db.pool)
            .await
            .unwrap();
        ends_in(&db.pool, user, -1).await;
        assert_eq!(expire(&db.pool, None).await.unwrap(), 0);
        assert_eq!(row(&db.pool, user).await.0, "personal");
    }

    #[tokio::test]
    async fn the_job_reminds_then_ends_once_each() {
        let db = test_db().await;
        let state = test_state(db.pool.clone());
        let user = create_user(&db.pool, "free").await;
        start(&db.pool, user).await.unwrap();

        // Far from the end: nothing.
        ends_in(&db.pool, user, 24 * 10).await;
        tick(&state).await.unwrap();
        assert!(!row(&db.pool, user).await.2);

        // Within the reminder window: claimed once.
        ends_in(&db.pool, user, 24 * REMINDER_DAYS - 1).await;
        tick(&state).await.unwrap();
        let r = row(&db.pool, user).await;
        assert_eq!((r.0.as_str(), r.2, r.3), ("personal", true, false));

        // Over: back to Free, "ended" claimed once.
        ends_in(&db.pool, user, -1).await;
        tick(&state).await.unwrap();
        let r = row(&db.pool, user).await;
        assert_eq!((r.0.as_str(), r.3), ("free", true));
        // Expiring again is a no-op.
        assert_eq!(expire(&db.pool, None).await.unwrap(), 0);
    }

    #[tokio::test]
    async fn a_trial_that_ended_on_a_team_gets_no_email() {
        let db = test_db().await;
        let state = test_state(db.pool.clone());
        let user = create_user(&db.pool, "free").await;
        start(&db.pool, user).await.unwrap();
        sqlx::query("UPDATE users SET plan = 'team_lite' WHERE id = $1")
            .bind(user)
            .execute(&db.pool)
            .await
            .unwrap();
        ends_in(&db.pool, user, -1).await;
        tick(&state).await.unwrap();
        let r = row(&db.pool, user).await;
        assert_eq!((r.0.as_str(), r.3), ("team_lite", false));
    }
    async fn activation_sent(db: &PgPool, user: Uuid) -> bool {
        sqlx::query_scalar("SELECT activation_sent_at IS NOT NULL FROM users WHERE id = $1")
            .bind(user)
            .fetch_one(db)
            .await
            .unwrap()
    }

    async fn signed_up_days_ago(db: &PgPool, days: i32) -> Uuid {
        let user = create_user(db, "free").await;
        sqlx::query(
            "UPDATE users SET email = 'a@b.c', created_at = NOW() - make_interval(days => $2) WHERE id = $1",
        )
        .bind(user)
        .bind(days)
        .execute(db)
        .await
        .unwrap();
        user
    }

    async fn install_sent(db: &PgPool, user: Uuid) -> bool {
        sqlx::query_scalar("SELECT install_sent_at IS NOT NULL FROM users WHERE id = $1")
            .bind(user)
            .fetch_one(db)
            .await
            .unwrap()
    }

    async fn signed_up_hours_ago(db: &PgPool, hours: i32) -> Uuid {
        let user = signed_up_days_ago(db, 0).await;
        age(db, user, hours).await;
        user
    }

    async fn age(db: &PgPool, user: Uuid, hours: i32) {
        sqlx::query(
            "UPDATE users SET created_at = NOW() - make_interval(hours => $2) WHERE id = $1",
        )
        .bind(user)
        .bind(hours)
        .execute(db)
        .await
        .unwrap();
    }

    async fn add_device(db: &PgPool, user: Uuid, hours_ago: i32) {
        sqlx::query(
            "INSERT INTO devices (user_id, device_id, name, os, browser, first_seen_at)
             VALUES ($1, $2, 'Mac', 'macOS', 'Chrome', NOW() - make_interval(hours => $3))",
        )
        .bind(user)
        .bind(Uuid::new_v4().to_string())
        .bind(hours_ago)
        .execute(db)
        .await
        .unwrap();
    }

    async fn add_blob(db: &PgPool, user: Uuid) {
        sqlx::query("INSERT INTO accounts (user_id, encrypted_blob) VALUES ($1, 'x')")
            .bind(user)
            .execute(db)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn the_install_email_goes_a_day_in_without_a_device_or_anything_saved() {
        let db = test_db().await;
        let state = test_state(db.pool.clone());
        let early = signed_up_hours_ago(&db.pool, 23).await;
        let due = signed_up_hours_ago(&db.pool, 25).await;
        let connected = signed_up_hours_ago(&db.pool, 25).await;
        add_device(&db.pool, connected, 24).await;
        let saved = signed_up_hours_ago(&db.pool, 25).await;
        add_item(&db.pool, saved).await;
        // Saved and deleted: they've used it.
        let deleted = signed_up_hours_ago(&db.pool, 25).await;
        add_item(&db.pool, deleted).await;
        sqlx::query("UPDATE vault_items SET deleted_at = NOW() WHERE owner_id = $1")
            .bind(deleted)
            .execute(&db.pool)
            .await
            .unwrap();
        let legacy = signed_up_hours_ago(&db.pool, 25).await;
        add_blob(&db.pool, legacy).await;
        let gone = signed_up_hours_ago(&db.pool, 25).await;
        sqlx::query("UPDATE users SET deletion_started_at = NOW() WHERE id = $1")
            .bind(gone)
            .execute(&db.pool)
            .await
            .unwrap();
        // Signed up before this shipped: nothing on deploy, with or without
        // the old email claimed.
        let old = signed_up_hours_ago(&db.pool, 96).await;
        let emailed = signed_up_hours_ago(&db.pool, 96).await;
        sqlx::query("UPDATE users SET activation_sent_at = NOW() WHERE id = $1")
            .bind(emailed)
            .execute(&db.pool)
            .await
            .unwrap();

        tick(&state).await.unwrap();
        for (user, sent) in [
            (early, false),
            (due, true),
            (connected, false),
            (saved, false),
            (deleted, false),
            (legacy, false),
            (gone, false),
            (old, false),
            (emailed, false),
        ] {
            assert_eq!(install_sent(&db.pool, user).await, sent, "{user}");
        }

        // Already sent: the next pass leaves it.
        let claimed = || async {
            sqlx::query_scalar::<_, DateTime<Utc>>(
                "SELECT install_sent_at FROM users WHERE id = $1",
            )
            .bind(due)
            .fetch_one(&db.pool)
            .await
            .unwrap()
        };
        let first = claimed().await;
        tick(&state).await.unwrap();
        assert_eq!(claimed().await, first);

        // Day 3, still no device: no second install email.
        age(&db.pool, due, 24 * 3 + 1).await;
        tick(&state).await.unwrap();
        assert!(!activation_sent(&db.pool, due).await);

        // Connected at last: the tour, once the device is a day old.
        add_device(&db.pool, due, 23).await;
        tick(&state).await.unwrap();
        assert!(!activation_sent(&db.pool, due).await);
        sqlx::query(
            "UPDATE devices SET first_seen_at = NOW() - interval '25 hours' WHERE user_id = $1",
        )
        .bind(due)
        .execute(&db.pool)
        .await
        .unwrap();
        tick(&state).await.unwrap();
        assert!(activation_sent(&db.pool, due).await);
    }

    #[tokio::test]
    async fn a_refused_install_email_is_released_and_sent_by_the_next_tick() {
        let db = test_db().await;
        let mut state = test_state(db.pool.clone());
        let user = signed_up_hours_ago(&db.pool, 25).await;
        // Refused: nobody is receiving.
        let (refusing, _) = tokio::sync::mpsc::unbounded_channel();
        state.activation_mailbox = Some(refusing);
        tick(&state).await.unwrap();
        assert!(!install_sent(&db.pool, user).await);
        assert!(!activation_sent(&db.pool, user).await);

        let (mailbox, mut sent) = tokio::sync::mpsc::unbounded_channel();
        state.activation_mailbox = Some(mailbox);
        tick(&state).await.unwrap();
        assert!(install_sent(&db.pool, user).await);
        assert!(sent.try_recv().unwrap().1.contains("Removed it?"));
        assert!(sent.try_recv().is_err());
    }

    #[tokio::test]
    async fn an_install_email_refused_until_its_window_closed_goes_at_day_3() {
        let db = test_db().await;
        let mut state = test_state(db.pool.clone());
        let user = signed_up_hours_ago(&db.pool, 25).await;
        let (refusing, _) = tokio::sync::mpsc::unbounded_channel();
        state.activation_mailbox = Some(refusing);
        tick(&state).await.unwrap();

        let (mailbox, mut sent) = tokio::sync::mpsc::unbounded_channel();
        state.activation_mailbox = Some(mailbox);
        age(&db.pool, user, 49).await;
        tick(&state).await.unwrap();
        assert!(sent.try_recv().is_err());
        age(&db.pool, user, 73).await;
        tick(&state).await.unwrap();
        assert!(!install_sent(&db.pool, user).await);
        assert!(activation_sent(&db.pool, user).await);
        assert!(sent.try_recv().unwrap().1.contains("Removed it?"));
    }

    /// Which of the two claims take an account that old, whichever runs first.
    #[tokio::test]
    async fn the_two_claims_never_meet_around_their_limits() {
        let db = test_db().await;
        let mut state = test_state(db.pool.clone());
        let (mailbox, mut sent) = tokio::sync::mpsc::unbounded_channel();
        state.activation_mailbox = Some(mailbox);
        for (hours, install, day_3) in [
            (23, false, false),
            (25, true, false),
            (47, true, false),
            (49, false, false),
            (71, false, false),
            (73, false, true),
        ] {
            for install_first in [true, false] {
                let user = signed_up_hours_ago(&db.pool, hours).await;
                if install_first {
                    install_nudge(&state).await.unwrap();
                    activation(&state).await.unwrap();
                } else {
                    activation(&state).await.unwrap();
                    install_nudge(&state).await.unwrap();
                }
                let case = format!("{hours} h, install first: {install_first}");
                assert_eq!(install_sent(&db.pool, user).await, install, "{case}");
                assert_eq!(activation_sent(&db.pool, user).await, day_3, "{case}");
                assert_eq!(sent.try_recv().is_ok(), install || day_3, "{case}");
                assert!(sent.try_recv().is_err(), "{case}");
                sqlx::query("DELETE FROM users WHERE id = $1")
                    .bind(user)
                    .execute(&db.pool)
                    .await
                    .unwrap();
            }
        }
    }

    /// Claimed by the 3-day pass (an older instance's, say): no install email.
    #[tokio::test]
    async fn no_install_email_once_the_getting_started_one_is_claimed() {
        let db = test_db().await;
        let state = test_state(db.pool.clone());
        let user = signed_up_hours_ago(&db.pool, 25).await;
        sqlx::query("UPDATE users SET activation_sent_at = NOW() WHERE id = $1")
            .bind(user)
            .execute(&db.pool)
            .await
            .unwrap();
        tick(&state).await.unwrap();
        assert!(!install_sent(&db.pool, user).await);
    }

    async fn add_item(db: &PgPool, user: Uuid) {
        sqlx::query("INSERT INTO vault_items (id, owner_id, encrypted_item) VALUES ($1, $2, 'x')")
            .bind(Uuid::new_v4())
            .bind(user)
            .execute(db)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn getting_started_goes_once_after_3_days_with_at_most_one_item() {
        let db = test_db().await;
        let state = test_state(db.pool.clone());
        let fresh = signed_up_days_ago(&db.pool, ACTIVATION_AFTER_DAYS - 1).await;
        let quiet = signed_up_days_ago(&db.pool, ACTIVATION_AFTER_DAYS).await;
        let one = signed_up_days_ago(&db.pool, ACTIVATION_AFTER_DAYS).await;
        add_item(&db.pool, one).await;
        add_device(&db.pool, one, 48).await;
        // Connected less than a day ago: not yet.
        let just = signed_up_days_ago(&db.pool, ACTIVATION_AFTER_DAYS).await;
        add_device(&db.pool, just, 23).await;
        let busy = signed_up_days_ago(&db.pool, ACTIVATION_AFTER_DAYS).await;
        add_item(&db.pool, busy).await;
        add_item(&db.pool, busy).await;
        // Deleted items don't count: back to one.
        let deleted = signed_up_days_ago(&db.pool, ACTIVATION_AFTER_DAYS).await;
        add_item(&db.pool, deleted).await;
        add_item(&db.pool, deleted).await;
        sqlx::query("UPDATE vault_items SET deleted_at = NOW() WHERE owner_id = $1 AND id = (SELECT id FROM vault_items WHERE owner_id = $1 LIMIT 1)")
            .bind(deleted)
            .execute(&db.pool)
            .await
            .unwrap();
        let old = signed_up_days_ago(&db.pool, ACTIVATION_LATEST_DAYS + 1).await;
        // Synced only through the 1.x blob: its items can't be counted.
        let legacy = signed_up_days_ago(&db.pool, ACTIVATION_AFTER_DAYS).await;
        sqlx::query("INSERT INTO accounts (user_id, encrypted_blob) VALUES ($1, 'x')")
            .bind(legacy)
            .execute(&db.pool)
            .await
            .unwrap();
        let gone = signed_up_days_ago(&db.pool, ACTIVATION_AFTER_DAYS).await;

        sqlx::query("UPDATE users SET deletion_started_at = NOW() WHERE id = $1")
            .bind(gone)
            .execute(&db.pool)
            .await
            .unwrap();

        tick(&state).await.unwrap();
        for (user, sent) in [
            (fresh, false),
            (quiet, true),
            (one, true),
            (just, false),
            (busy, false),
            (deleted, true),
            (legacy, false),
            (old, false),
            (gone, false),
        ] {
            assert_eq!(activation_sent(&db.pool, user).await, sent, "{user}");
        }
        // Once: a second pass sends nothing more.
        tick(&state).await.unwrap();
        assert!(activation_sent(&db.pool, quiet).await);
    }

    #[tokio::test]
    async fn a_dropped_email_is_released_for_the_next_run() {
        let db = test_db().await;
        let state = test_state(db.pool.clone());
        let user = create_user(&db.pool, "free").await;
        start(&db.pool, user).await.unwrap();
        ends_in(&db.pool, user, 24 * REMINDER_DAYS - 1).await;
        tick(&state).await.unwrap();
        assert!(row(&db.pool, user).await.2);

        release(&db.pool, "trial_reminder_sent_at", &[user])
            .await
            .unwrap();
        assert!(!row(&db.pool, user).await.2);
        // Claimed again on the next run.
        tick(&state).await.unwrap();
        assert!(row(&db.pool, user).await.2);
    }

    async fn offer_sent(db: &PgPool, user: Uuid) -> bool {
        sqlx::query_scalar("SELECT trial_offer_sent_at IS NOT NULL FROM users WHERE id = $1")
            .bind(user)
            .fetch_one(db)
            .await
            .unwrap()
    }

    fn offer_state(db: &PgPool) -> AppState {
        let mut state = test_state(db.clone());
        state.stripe_trial_offer_coupon_id = "trial-offer-50".into();
        state
    }

    /// A trial that ended `days` ago, its "ended" email sent.
    async fn ended_days_ago(db: &PgPool, days: i32) -> Uuid {
        let user = create_user(db, "free").await;
        sqlx::query(
            "UPDATE users SET email = 'a@b.c', trial_ends_at = NOW() - make_interval(days => $2),
                              trial_ended_sent_at = NOW() - make_interval(days => $2)
             WHERE id = $1",
        )
        .bind(user)
        .bind(days)
        .execute(db)
        .await
        .unwrap();
        user
    }

    #[tokio::test]
    async fn the_offer_goes_once_a_week_after_the_end() {
        let db = test_db().await;
        let state = offer_state(&db.pool);
        let user = ended_days_ago(&db.pool, OFFER_AFTER_DAYS - 1).await;
        tick(&state).await.unwrap();
        assert!(!offer_sent(&db.pool, user).await);
        assert!(offer_until(&db.pool, user).await.unwrap().is_none());

        sqlx::query(
            "UPDATE users SET trial_ends_at = NOW() - make_interval(days => $2) WHERE id = $1",
        )
        .bind(user)
        .bind(OFFER_AFTER_DAYS)
        .execute(&db.pool)
        .await
        .unwrap();
        tick(&state).await.unwrap();
        assert!(offer_sent(&db.pool, user).await);
        let until = offer_until(&db.pool, user).await.unwrap().expect("open");
        let hours = (until - Utc::now()).num_hours();
        assert!((24 * OFFER_OPEN_DAYS as i64 - 1..=24 * OFFER_OPEN_DAYS as i64).contains(&hours));

        // Closed once its week is over.
        sqlx::query("UPDATE users SET trial_offer_sent_at = NOW() - make_interval(days => $2) WHERE id = $1")
            .bind(user)
            .bind(OFFER_OPEN_DAYS)
            .execute(&db.pool)
            .await
            .unwrap();
        assert!(offer_until(&db.pool, user).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn no_offer_without_a_coupon_for_subscribers_or_old_trials() {
        let db = test_db().await;
        // No coupon configured: nothing is sent.
        let user = ended_days_ago(&db.pool, OFFER_AFTER_DAYS).await;
        tick(&test_state(db.pool.clone())).await.unwrap();
        assert!(!offer_sent(&db.pool, user).await);

        let state = offer_state(&db.pool);
        let old = ended_days_ago(&db.pool, OFFER_LATEST_DAYS + 1).await;
        let subscribed = ended_days_ago(&db.pool, OFFER_AFTER_DAYS).await;
        sqlx::query("UPDATE users SET plan = 'personal', has_personal_cloud = true WHERE id = $1")
            .bind(subscribed)
            .execute(&db.pool)
            .await
            .unwrap();
        // Paid once, cancelled since: Free again, but not offered.
        let former = ended_days_ago(&db.pool, OFFER_AFTER_DAYS).await;
        sqlx::query("UPDATE users SET subscribed_at = NOW() - interval '2 days' WHERE id = $1")
            .bind(former)
            .execute(&db.pool)
            .await
            .unwrap();
        let team = ended_days_ago(&db.pool, OFFER_AFTER_DAYS).await;
        sqlx::query("UPDATE users SET plan = 'team_lite' WHERE id = $1")
            .bind(team)
            .execute(&db.pool)
            .await
            .unwrap();
        tick(&state).await.unwrap();
        assert!(offer_sent(&db.pool, user).await);
        assert!(!offer_sent(&db.pool, old).await);
        assert!(!offer_sent(&db.pool, subscribed).await);
        assert!(!offer_sent(&db.pool, team).await);
        assert!(!offer_sent(&db.pool, former).await);

        // Subscribing closes an open offer.
        assert!(offer_until(&db.pool, user).await.unwrap().is_some());
        sqlx::query("UPDATE users SET plan = 'personal', has_personal_cloud = true WHERE id = $1")
            .bind(user)
            .execute(&db.pool)
            .await
            .unwrap();
        assert!(offer_until(&db.pool, user).await.unwrap().is_none());
    }
}
