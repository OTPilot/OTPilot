// OTPilot for AI agents (2.1): what each plan allows. One place for the
// pricing table, the /ai-agents page, the FAQ and the comparison pages.
export const FREE_AGENTS = 1
export const FREE_AGENT_USES = 10
// Personal, in USD.
export const PERSONAL_PRICE = { monthly: 3, yearly: 30 } as const

// Audit log retention (agent and team activity), by plan: api/src/retention.rs
// keeps the same days. Usage counts (no sites or commands) are kept 12 months.
export const AUDIT_RETENTION_DAYS = { free: 7, personal: 30, team: 90 } as const

export const FREE_AGENTS_LABEL = `${FREE_AGENTS} agent, ${FREE_AGENT_USES} uses a month`
