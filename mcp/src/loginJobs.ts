// Long sign-ins (a phone approval, a visible window waiting for the person)
// outlive one tool call: the sign-in runs as a job, and the agent gets its
// result with check_browser_login. Independent of the transport: the server
// gives the work and how a finished sign-in is published; this file keeps the
// state, the clocks and the races.
//
// Rules:
// - The work is cancelled only if the client never got its login_id
//   (`abandon`, from the call that started it) or asks (`cancel`). A waiter
//   that goes away (a check cancelled) leaves it running.
// - A result is published (the session file written) only by a waiter whose
//   signal is live, once: later waiters get the same answer.
// - Nobody waiting for `idleMs` while it runs: it expires, its browser closes
//   and nothing is published. A result nobody collects within `readyMs`
//   expires and is dropped from memory. `capMs` after the credentials were
//   opened, it expires whatever its state.
// - Nothing is persisted: a restarted server knows no login_id.
import { randomUUID } from 'node:crypto'
import type { HumanStep, LoginStage } from './loginFeedback.js'
import { SESSION_SAFETY_CAP_MS } from './sessionStore.js'

/** The clocks (tests shorten them; fake timers drive them). */
export const jobTimes = { answerMs: 45_000, idleMs: 90_000, readyMs: 120_000, capMs: SESSION_SAFETY_CAP_MS }

/** Delay before publishing again after the server didn't answer. */
const RETRY_MS = 2_000

/** What the work ended with: a final answer (already sanitized), or a signed-in result still to publish. */
export type Outcome<A, R> = { answer: A } | { ready: R }

export type JobState = 'running' | 'ready' | 'done' | 'cancelled' | 'expired'

/** How a ready result is published, for one waiter. */
export type Publisher<A, R> = (ready: R, signal: AbortSignal, step: {
  /** Whether the result may still be published: call it right before writing, with no await between it and `commit`. */
  wanted(): boolean
  /** Stores the final answer (later waiters get it) and drops the ready result. */
  commit(answer: A): void
}) => Promise<A | null>

export type WaitResult<A> =
  | { kind: 'answer'; answer: A }
  | { kind: 'pending'; id: string }
  | { kind: 'cancelled'; id: string }
  | { kind: 'expired'; id: string }
  | { kind: 'unknown'; id: string }

type Progress = (stage: LoginStage, step?: HumanStep) => void

/** One sign-in. The work reads `signal`; it calls `opened` once the credentials are open. */
export class LoginJob<A, R> {
  readonly id = randomUUID()
  state: JobState = 'running'
  answer?: A
  ready?: R
  stage: LoginStage = 'approval'
  step?: HumanStep
  /** Called once if the job ends undelivered after its id was handed out (cancelled by the agent, expired). */
  onEnd?: (why: 'cancelled' | 'expired') => void
  readonly controller = new AbortController()
  readonly signal = this.controller.signal
  /** The work, settled once its browser is closed. */
  done!: Promise<void>
  waiters = 0
  publishing?: Promise<A | null>
  timer?: NodeJS.Timeout
  cap?: NodeJS.Timeout
  /** After a failed publish (the server didn't answer), when to try again. */
  retryAt = 0
  changed = new Set<() => void>()
  watchers = new Set<Progress>()

  constructor(private owner: LoginJobs<A, R>) {}

  /** The credentials are open: the safety cap starts now. */
  opened(onEnd?: (why: 'cancelled' | 'expired') => void): void {
    if (onEnd) this.onEnd = onEnd
    if (this.cap) return
    this.cap = setTimeout(() => this.owner.expire(this), jobTimes.capMs)
    this.cap.unref?.()
  }

  /** The stage the sign-in is at, sent to whoever waits. */
  progress(stage: LoginStage, step?: HumanStep): void {
    this.stage = stage
    this.step = step
    for (const w of this.watchers) w(stage, step)
  }

  notify(): void { for (const f of [...this.changed]) f() }

  private reported = false
  /** True once: whoever records this sign-in's outcome in the activity log (never twice). */
  claimReport(): boolean {
    if (this.reported) return false
    this.reported = true
    return true
  }
}

export class LoginJobs<A, R> {
  private jobs = new Map<string, LoginJob<A, R>>()
  /** Forgotten ids, newest last: a check names them as expired rather than unknown. */
  private gone: string[] = []
  closing = false

  /** `crashed`: the answer for work that threw (it shouldn't: the server's work catches its own errors). */
  constructor(private publish: Publisher<A, R>, private crashed: (e: unknown) => A) {}

  /** The sign-in still running or holding a result, if any: one per server. */
  active(): LoginJob<A, R> | undefined {
    for (const j of this.jobs.values()) if (j.state === 'running' || j.state === 'ready') return j
    return undefined
  }

  get(id: string): LoginJob<A, R> | undefined { return this.jobs.get(id) }

  /** Every job's work still running (shutdown, tests). */
  running(): Promise<void>[] { return [...this.jobs.values()].map(j => j.done) }

  /** Starts a sign-in. Throws when one is already active. */
  start(work: (job: LoginJob<A, R>) => Promise<Outcome<A, R>>): LoginJob<A, R> {
    if (this.active()) throw new Error('A sign-in is already running.')
    const job = new LoginJob<A, R>(this)
    this.jobs.set(job.id, job)
    this.trim()
    job.done = (async () => {
      let out: Outcome<A, R>
      try { out = await work(job) } catch (e) { out = { answer: this.crashed(e) } }
      if (job.state !== 'running') return // cancelled or expired meanwhile: whatever it returned is dropped
      if ('ready' in out) { job.state = 'ready'; job.ready = out.ready } else { job.state = 'done'; job.answer = out.answer }
      this.settle(job)
    })()
    return job
  }

  /**
   * Waits up to `ms` for the job: its answer (a ready result is published here,
   * with `signal`), or `pending`. `signal` ending only ends this wait.
   */
  async wait(id: string, signal: AbortSignal, ms: number, watch?: Progress): Promise<WaitResult<A>> {
    const job = this.jobs.get(id)
    if (!job) return { kind: this.gone.includes(id) ? 'expired' : 'unknown', id }
    job.waiters++
    this.schedule(job)
    if (watch) { job.watchers.add(watch); watch(job.stage, job.step) }
    let timer: NodeJS.Timeout | undefined
    let wake = () => {}
    const changed = () => wake()
    job.changed.add(changed)
    signal.addEventListener('abort', changed)
    const until = Date.now() + ms
    try {
      for (;;) {
        if (job.state === 'done') return { kind: 'answer', answer: job.answer as A }
        if (job.state === 'cancelled' || job.state === 'expired') return { kind: job.state, id }
        if (signal.aborted) return { kind: 'pending', id }
        if (job.state === 'ready') {
          const answer = await this.collect(job, signal)
          if (answer !== null) return { kind: 'answer', answer }
          // Not published: this signal ended (pending), another waiter's attempt
          // ended (try now), or the server didn't answer (try again shortly).
          if (job.state !== 'ready' || signal.aborted || job.retryAt <= Date.now()) continue
        }
        const left = Math.min(until, job.state === 'ready' ? job.retryAt : until) - Date.now()
        if (until - Date.now() <= 0) return { kind: 'pending', id }
        await new Promise<void>(resolve => {
          wake = resolve
          timer = setTimeout(resolve, left)
        })
        clearTimeout(timer)
        wake = () => {}
      }
    } finally {
      clearTimeout(timer)
      job.changed.delete(changed)
      signal.removeEventListener('abort', changed)
      if (watch) job.watchers.delete(watch)
      job.waiters--
      this.schedule(job)
    }
  }

  /** Publishes a ready result once; a waiter arriving meanwhile waits for that attempt. */
  private async collect(job: LoginJob<A, R>, signal: AbortSignal): Promise<A | null> {
    if (job.publishing) {
      await job.publishing.catch(() => null)
      return job.state === 'done' ? job.answer as A : null
    }
    const ready = job.ready as R
    const wanted = () => !signal.aborted && !this.closing && job.state === 'ready'
    const commit = (answer: A) => {
      if (job.state !== 'ready') return
      job.state = 'done'
      job.answer = answer
      job.ready = undefined
      this.settle(job)
    }
    job.publishing = this.publish(ready, signal, { wanted, commit })
    try {
      const answer = await job.publishing
      return job.state === 'done' ? job.answer as A : answer
    } catch {
      job.retryAt = Date.now() + RETRY_MS
      return null
    } finally {
      job.publishing = undefined
      job.notify()
    }
  }

  /** The agent cancels it (cancel_browser_login): reported as cancelled. A delivered answer stays. */
  cancel(id: string): WaitResult<A> {
    const job = this.jobs.get(id)
    if (!job) return { kind: this.gone.includes(id) ? 'expired' : 'unknown', id }
    if (job.state === 'done') return { kind: 'answer', answer: job.answer as A }
    if (job.state === 'cancelled' || job.state === 'expired') return { kind: job.state, id }
    this.end(job, 'cancelled', true)
    return { kind: 'cancelled', id }
  }

  /** The call that started it was cancelled before its client got the login_id: ended, never reported. */
  abandon(id: string): void {
    const job = this.jobs.get(id)
    if (job && (job.state === 'running' || job.state === 'ready')) this.end(job, 'cancelled', false)
  }

  /** Nobody checked in time, or the safety cap: ended, reported as expired. */
  expire(job: LoginJob<A, R>): void {
    if (job.state === 'running' || job.state === 'ready') this.end(job, 'expired', true)
  }

  /** The server stops: every job ends, nothing more is published. */
  closeAll(): void {
    this.closing = true
    for (const job of this.jobs.values()) if (job.state === 'running' || job.state === 'ready') this.end(job, 'cancelled', false)
  }

  private end(job: LoginJob<A, R>, why: 'cancelled' | 'expired', report: boolean) {
    job.state = why
    job.ready = undefined
    job.controller.abort(why)
    this.settle(job)
    if (report) { try { job.onEnd?.(why) } catch { /* best effort */ } }
  }

  /** A state change: timers follow it, waiters look again. */
  private settle(job: LoginJob<A, R>) {
    if (job.state !== 'running' && job.state !== 'ready') { clearTimeout(job.cap); job.cap = undefined }
    this.schedule(job)
    job.notify()
  }

  /** The expiry clock: running with nobody waiting → idleMs; ready with nobody waiting → readyMs. */
  private schedule(job: LoginJob<A, R>) {
    clearTimeout(job.timer)
    job.timer = undefined
    if (job.waiters > 0 || job.publishing) return
    const ms = job.state === 'running' ? jobTimes.idleMs : job.state === 'ready' ? jobTimes.readyMs : 0
    if (!ms) return
    job.timer = setTimeout(() => {
      if (job.waiters > 0 || job.publishing) return
      this.expire(job)
    }, ms)
    job.timer.unref?.()
  }

  /** Keeps the last few finished jobs' answers; older ids are only remembered as gone. */
  private trim() {
    const finished = [...this.jobs.values()].filter(j => j.state !== 'running' && j.state !== 'ready')
    for (const j of finished.slice(0, Math.max(0, finished.length - 10))) {
      this.jobs.delete(j.id)
      this.gone.push(j.id)
    }
    if (this.gone.length > 100) this.gone.splice(0, this.gone.length - 100)
  }
}
