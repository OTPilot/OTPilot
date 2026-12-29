//! Audit log retention: how long OTPilot keeps the activity it shows users.
//!
//! - Agent activity (`agent_uses`: which agent used which account, on what
//!   site or command, when): by the user's current plan — Free 7 days,
//!   Personal (and the trial) 30 days, Team 90 days.
//! - Team activity (`audit_logs`): 90 days (teams are on a team plan).
//! - Agent usage counts (`agent_usage_daily`: counts only, no site or
//!   command): 12 months, every plan.
//! - Agent diagnostics (`agent_events`: sessions, scrubbed errors; for
//!   support, not shown to users): 30 days.
//! - Expired "set up another computer" transfers (`key_transfers`; also
//!   deleted when read): 10 minutes, or until the next run.
//!
//! Runs once a day. The count caps (KEEP_USES, KEEP_EVENTS) still bound an
//! agent reporting in a loop in between. Plan days live here and in
//! `web/src/lib/agents.ts` (AUDIT_RETENTION_DAYS): keep them equal.
use crate::AppState;
use std::time::Duration;

pub const FREE_DAYS: i32 = 7;
pub const PERSONAL_DAYS: i32 = 30;
pub const TEAM_DAYS: i32 = 90;
pub const USAGE_DAYS: i32 = 365;
pub const DIAGNOSTICS_DAYS: i32 = 30;

/// Days of agent activity a plan keeps.
pub fn agent_activity_days(plan: &str) -> i32 {
    match plan {
        "team_lite" | "team_pro" => TEAM_DAYS,
        "personal" => PERSONAL_DAYS,
        _ => FREE_DAYS,
    }
}

/// Deletes what's past each retention period. Returns the rows deleted.
pub async fn run(db: &sqlx::PgPool) -> anyhow::Result<u64> {
    let mut n = 0;
    n += sqlx::query(
        "DELETE FROM agent_uses x USING agents a, users u
         WHERE x.agent_id = a.id AND a.user_id = u.id
           AND x.created_at < NOW() - make_interval(days =>
             CASE WHEN u.plan IN ('team_lite', 'team_pro') THEN $1
                  WHEN u.plan = 'personal' THEN $2 ELSE $3 END)",
    )
    .bind(TEAM_DAYS)
    .bind(PERSONAL_DAYS)
    .bind(FREE_DAYS)
    .execute(db)
    .await?
    .rows_affected();
    n += sqlx::query("DELETE FROM audit_logs WHERE created_at < NOW() - make_interval(days => $1)")
        .bind(TEAM_DAYS)
        .execute(db)
        .await?
        .rows_affected();
    n += sqlx::query(
        "DELETE FROM agent_usage_daily WHERE day < (NOW() AT TIME ZONE 'UTC')::date - $1",
    )
    .bind(USAGE_DAYS)
    .execute(db)
    .await?
    .rows_affected();
    n += sqlx::query(
        "DELETE FROM agent_events WHERE created_at < NOW() - make_interval(days => $1)",
    )
    .bind(DIAGNOSTICS_DAYS)
    .execute(db)
    .await?
    .rows_affected();
    n += sqlx::query("DELETE FROM key_transfers WHERE expires_at <= NOW()")
        .execute(db)
        .await?
        .rows_affected();
    Ok(n)
}

pub fn spawn(state: AppState) {
    tokio::spawn(async move {
        // First run a minute after start (not in the way of startup), then daily.
        tokio::time::sleep(Duration::from_secs(60)).await;
        let mut every = tokio::time::interval(Duration::from_secs(24 * 3600));
        loop {
            every.tick().await;
            match run(&state.db).await {
                Ok(n) if n > 0 => {
                    tracing::info!("[retention] deleted {n} rows past their retention period")
                }
                Ok(_) => {}
                Err(e) => tracing::error!("[retention] {e:?}"),
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plans_keep_their_days() {
        assert_eq!(agent_activity_days("free"), 7);
        assert_eq!(agent_activity_days("personal"), 30);
        assert_eq!(agent_activity_days("team_lite"), 90);
        assert_eq!(agent_activity_days("team_pro"), 90);
        assert_eq!(agent_activity_days("unknown"), 7);
    }
}
