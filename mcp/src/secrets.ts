// What a tool call opened (passwords, 2FA secrets and codes, field values,
// notes) — so no error it returns to the agent, or reports for support, ever
// carries one. Kept per tool call (AsyncLocalStorage), in memory only.
import { AsyncLocalStorage } from 'node:async_hooks'
import { redact } from './redact.js'
import type { VaultItem } from './extension.js'

const store = new AsyncLocalStorage<string[]>()

/** Runs one tool call with its own list of secrets. */
export function withSecrets<T>(fn: () => Promise<T>): Promise<T> {
  return store.run([], fn)
}

/** Values this tool call holds that must never be shown. */
export function noteSecrets(...values: unknown[]): void {
  const list = store.getStore()
  if (!list) return
  for (const v of values) if (typeof v === 'string' && v.trim()) list.push(v)
}

/** Every value an opened item holds (not its title, sites or labels). */
export function itemSecrets(item: VaultItem): string[] {
  const out: string[] = []
  for (const f of item.fields || []) if (typeof f.value === 'string') out.push(f.value)
  if (item.totp?.secret) out.push(item.totp.secret)
  if (typeof item.notes === 'string') out.push(item.notes)
  for (const h of (item as { passwordHistory?: { value?: unknown; password?: unknown }[] }).passwordHistory || []) {
    if (typeof h?.value === 'string') out.push(h.value)
    if (typeof h?.password === 'string') out.push(h.password)
  }
  return out
}

/**
 * An error's message as it may be shown: without Playwright's call log (it
 * spells out what was typed: `fill("<the password>")`) or terminal colors,
 * and with every secret this tool call held replaced.
 */
export function safeMessage(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e)
  const cut = raw.split(/\n?\s*Call log:/)[0]
  // eslint-disable-next-line no-control-regex
  const plain = cut.replace(/\u001b\[[0-9;]*m/g, '').trim()
  // Short values (a 3-digit PIN) would wreck the message; the call log, where
  // values were printed, is already gone.
  return redact(plain, (store.getStore() || []).filter(s => s.length >= 4))
}
