// Long sign-ins (a phone approval, a visible window waiting for the person)
// outlive one tool call: the sign-in runs as a job, and the agent gets its
// result with check_browser_login. Independent of the transport: the server
// gives the work and how a finished sign-in is published; this file keeps the
// state, the clocks and the races.
//
// Rules:
// - Each call (browser_login, a check) has its own budget (`answerMs`) from
//   when it starts, publishing included: once it runs out, that call may no
//   longer write and answers pending; a ready result stays for the next check.
// - The work is cancelled only if the client never got its login_id
//   (`abandon`, from the call that started it) or asks (`cancel`). A waiter
//   that goes away (a check cancelled) leaves it running.
// - A result is published (the session file written) only by a waiter whose
//   call is live, once: later waiters get the same answer.
// - Nobody waiting for `idleMs` while it runs: it expires, its browser closes
//   and nothing is published. A result nobody collects within `readyMs`
//   expires and is dropped from memory. `capMs` after the credentials were
//   opened, it expires whatever its state (checked on the clock too, not only
//   by its timer).
// - A job holds the server's one slot until its work has settled (its
//   browser closed), even once cancelled or expired.
// - Nothing is persisted: a restarted server knows no login_id.
import { randomUUID } from 'node:crypto'
import type { HumanStep, LoginStage } from './loginFeedback.js'
import { SESSION_SAFETY_CAP_MS } from './sessionStore.js'
import { anySignal } from './signals.js'

/** The clocks (tests shorten them; fake timers drive them). */
export const jobTimes = {
  answerMs: 45_000, idleMs: 90_000, readyMs: 120_000, capMs: SESSION_SAFETY_CAP_MS,
  /**
   * How long writing a session may block (on Windows a PowerShell call that
   * may take up to 15 s): a call doesn't start writing with less time left.
   */
  writeMs: process.platform === 'win32' ? 15_000 : 0,
}

/** Delay before publishing again after a passing failure. */
const RETRY_MS = 2_000

/** What the work ended with: a final answer (already sanitized), or a signed-in result still to publish. */
export type Outcome<A, R> = { answer: A } | { ready: R }

export type JobState = 'running' | 'ready' | 'done' | 'cancelled' | 'expired'

/**
 * Thrown by a publisher for a passing failure that left nothing written (the
 * server didn't answer, or a save failed and was cleaned up): the result stays
 * ready and is tried again.
 */
export class TryAgain extends Error {}

/**
 * How a ready result is published, for one waiter. It throws TryAgain only for
 * a passing failure that leaves nothing written; anything else ends in
 * `commit` (a final answer), never in a throw. A publisher that retries a
 * failed write bounds the attempts itself.
 */
export type Publisher<A, R> = (ready: R, signal: AbortSignal, step: {
  /**
   * Whether the result may still be published, with `needMs` left before the
   * call's deadline (by the clock): call it right before writing, with no
   * await between it and `commit`.
   */
  wanted(needMs?: number): boolean
  /** Stores a final answer that delivers nothing (a failure: later waiters get it) and drops the ready result; false if the job ended meanwhile. */
  commit(answer: A): boolean
  /**
   * Delivers what was just written (the session), decided once, right after
   * the write: only if this call is still live and within its deadline (by
   * the clock now). Then this same call returns it, however late it resumes.
   * False: the caller removes what it wrote; the result stays ready for
   * another check.
   */
  deliver(answer: A): boolean
}) => Promise<void>

export type WaitResult<A> =
  | { kind: 'answer'; answer: A }
  | { kind: 'pending'; id: string }
  | { kind: 'cancelled'; id: string }
  | { kind: 'expired'; id: string }
  /** Answered earlier; the answer is no longer kept in memory. */
  | { kind: 'forgotten'; id: string }
  /** Never handed out by this process (another OTPilot process did, or nobody). */
  | { kind: 'unknown'; id: string }
  /** Handed out by this process, but no longer known (never expected: kept apart from a restart). */
  | { kind: 'lost'; id: string }

type Progress = (stage: LoginStage, step?: HumanStep, waiting?: string) => void
type Attempt<A = unknown> = { signal: AbortSignal; deadline: number; promise: Promise<void>; /** The answer this attempt's own call delivered. */ delivered?: A }

/**
 * This process's mark on every login_id it hands out (its first 8 hex
 * digits): a login_id this process doesn't know tells whether it came from
 * another OTPilot process (a restart, or a second OTPilot server the agent
 * has configured) or from this one. Still a UUID; the rest stays random.
 */
export const PROCESS_MARK = randomUUID().slice(0, 8)
const newLoginId = () => `${PROCESS_MARK}${randomUUID().slice(8)}`
/** Whether this process handed out `id` (by its mark). */
export const fromThisProcess = (id: string) => id.slice(0, 8).toLowerCase() === PROCESS_MARK

/** One sign-in. The work reads `signal`; it calls `opened` once the credentials are open. */
export class LoginJob<A, R> {
  readonly id = newLoginId()
  state: JobState = 'running'
  answer?: A
  ready?: R
  stage: LoginStage = 'approval'
  step?: HumanStep
  /** Said with whatever this sign-in answers, however it ends (a reserved code left unused). */
  note?: string
  /** A request waiting for the user in the extension, in the words to relay. */
  waiting?: string
  /** Browser closed; only the original credentials deadline applies while waiting. */
  site?: { host: string; title: string; reason?: string; requested: boolean }
  /** What the sign-in is for (the account asked for), to tell a repeat call from another one. */
  account = ''
  /** Its login_id was handed to a client: from then on only the agent (cancel) or the clocks end it. */
  delivered = false
  /** Called once if the job ends undelivered after its credentials opened (cancelled by the agent, expired). */
  onEnd?: (why: 'cancelled' | 'expired') => void
  /** Called once if the job ends (cancelled, abandoned, expired, shutdown) before its credentials opened. */
  onUnopened?: () => void
  private isOpen = false
  get unopened(): boolean { return !this.isOpen }
  readonly controller = new AbortController()
  readonly signal = this.controller.signal
  /** The work, settled once its browser is closed. */
  done!: Promise<void>
  settled = false
  waiters = 0
  /** The publish attempt waiters join (its call's signal). */
  attempt?: Attempt<A>
  attempts = new Set<Promise<void>>()
  /** After a passing failure to publish, when to try again. */
  retryAt = 0
  /** When the safety cap ends it (0 = credentials not open yet). */
  capAt = 0
  timer?: NodeJS.Timeout
  cap?: NodeJS.Timeout
  changed = new Set<() => void>()
  watchers = new Set<Progress>()
  private reported = false

  constructor(private owner: LoginJobs<A, R>) {}

  /** The credentials are open: the safety cap starts now. Nothing for a job already ended. */
  opened(onEnd?: (why: 'cancelled' | 'expired') => void): void {
    if (this.state !== 'running' && this.state !== 'ready') return
    this.isOpen = true
    if (onEnd) this.onEnd = onEnd
    if (this.cap) return
    this.capAt = Date.now() + jobTimes.capMs
    this.cap = setTimeout(() => this.owner.expire(this), jobTimes.capMs)
    this.cap.unref?.()
  }

  /** Past the safety cap, by the clock (a delayed timer doesn't extend it). */
  overdue(): boolean { return this.capAt > 0 && Date.now() >= this.capAt }

  /** The stage the sign-in is at, sent to whoever waits. */
  progress(stage: LoginStage, step?: HumanStep, waiting?: string): void {
    this.stage = stage
    this.step = step
    this.waiting = waiting
    for (const w of this.watchers) w(stage, step, waiting)
  }

  notify(): void { for (const f of [...this.changed]) f() }

  /** Wait for client input, or for this job to end (cancel, shutdown, original cap). */
  until(ready: () => boolean): Promise<void> {
    return new Promise(resolve => {
      const wake = () => {
        if (!this.signal.aborted && !ready()) return
        this.changed.delete(wake)
        resolve()
      }
      this.changed.add(wake)
      wake()
    })
  }

  /** Its expiry clock again, after something it depends on changed (a site request sent). */
  reschedule(): void { this.owner.schedule(this) }

  /** True once: whoever records this sign-in's outcome in the activity log (never twice). */
  claimReport(): boolean {
    if (this.reported) return false
    this.reported = true
    return true
  }
}

const live = (j: { state: JobState }) => j.state === 'running' || j.state === 'ready'

export class LoginJobs<A, R> {
  private jobs = new Map<string, LoginJob<A, R>>()
  /** Ids no longer kept, newest last, with how they ended. */
  private gone = new Map<string, 'expired' | 'cancelled' | 'forgotten'>()
  closing = false

  /** `crashed`: the answer for work that threw (it shouldn't: the server's work catches its own errors). */
  constructor(private publish: Publisher<A, R>, private crashed: (e: unknown) => A) {}

  /** The sign-in holding the server's slot, if any: running, ready, or ended with its browser still closing. */
  active(): LoginJob<A, R> | undefined {
    for (const j of this.jobs.values()) if (live(j) || !j.settled) return j
    return undefined
  }

  get(id: string): LoginJob<A, R> | undefined { return this.jobs.get(id) }

  /** Every job's work and publish attempts still running (shutdown, tests). */
  running(): Promise<void>[] {
    return [...this.jobs.values()].flatMap(j => [j.done, ...j.attempts])
  }

  /** Starts a sign-in. Throws when one holds the slot. */
  start(work: (job: LoginJob<A, R>) => Promise<Outcome<A, R>>, account = ''): LoginJob<A, R> {
    if (this.active()) throw new Error('A sign-in is already running.')
    const job = new LoginJob<A, R>(this)
    job.account = account
    this.jobs.set(job.id, job)
    this.trim()
    job.done = (async () => {
      let out: Outcome<A, R>
      try { out = await work(job) } catch (e) { out = { answer: this.crashed(e) } }
      if (job.state !== 'running') return // cancelled or expired meanwhile: whatever it returned is dropped
      if ('ready' in out) { job.state = 'ready'; job.ready = out.ready } else { job.state = 'done'; job.answer = out.answer }
      this.settle(job)
    })().finally(() => { job.settled = true; job.notify() })
    return job
  }

  private lookup(id: string): WaitResult<A> {
    const gone = this.gone.get(id)
    if (gone) return { kind: gone, id }
    return { kind: fromThisProcess(id) ? 'lost' : 'unknown', id }
  }

  /**
   * Waits for the job until `deadline` (a time, taken when the call started:
   * whatever the call did before counts), publishing included: its answer (a
   * ready result is published here, by this call while it's live), or
   * `pending`. The deadline holds by the clock too, not only by its timer.
   * `signal` ending only ends this wait.
   */
  async wait(id: string, signal: AbortSignal, deadline: number, watch?: Progress): Promise<WaitResult<A>> {
    const job = this.jobs.get(id)
    if (!job) return this.lookup(id)
    const budget = new AbortController()
    const budgetTimer = setTimeout(() => budget.abort(), Math.max(0, deadline - Date.now()))
    const call = anySignal(signal, budget.signal)
    /** No time left for this call: by its signal, or by the clock (a late timer doesn't extend it). */
    const over = (needMs = 0) => call.aborted || Date.now() + needMs >= deadline
    /**
     * When this call stops waiting for a result it doesn't have yet: a write
     * (its own or another call's) may block everything for `writeMs`, so the
     * call answers pending before any write could hold it past its deadline.
     */
    const giveUpAt = deadline - jobTimes.writeMs
    /** The save this call started, if any. */
    let mine: Attempt<A> | undefined
    job.waiters++
    this.schedule(job)
    if (watch) { job.watchers.add(watch); watch(job.stage, job.step, job.waiting) }
    let timer: NodeJS.Timeout | undefined
    let wake = () => {}
    const changed = () => wake()
    job.changed.add(changed)
    call.addEventListener('abort', changed)
    // Sleeps until `until` (no timer for "until something changes"), a change, or `also` ending.
    const nap = (until: number, also?: AbortSignal) => new Promise<void>(resolve => {
      wake = resolve
      if (also?.aborted) return resolve()
      also?.addEventListener('abort', () => resolve(), { once: true })
      if (Number.isFinite(until)) timer = setTimeout(resolve, Math.max(0, until - Date.now()))
    }).finally(() => { clearTimeout(timer); timer = undefined; wake = () => {} })
    try {
      for (;;) {
        // The deadline first: an answer that came after it (a write that ran
        // long) is the next check's.
        if (over()) return { kind: 'pending', id }
        if (job.overdue()) this.expire(job)
        if (job.state === 'done') return { kind: 'answer', answer: job.answer as A }
        if (job.state === 'cancelled' || job.state === 'expired') return { kind: job.state, id }
        // Not enough time left for any write to end before the deadline.
        if (over(jobTimes.writeMs)) return { kind: 'pending', id }
        if (job.site && !job.delivered) return { kind: 'pending', id }
        if (job.site && !job.site.reason) return { kind: 'pending', id }
        if (job.state === 'ready' && job.retryAt <= Date.now()) {
          // Join the attempt under way while its call has time left to write;
          // otherwise this call publishes.
          let attempt = job.attempt
          if (!attempt || attempt.signal.aborted || Date.now() + jobTimes.writeMs >= attempt.deadline) {
            attempt = mine = this.attemptFor(job, call, deadline)
          }
          const settled = attempt.promise.then(() => {})
          // Joined or its own, this call still gives up on time.
          await Promise.race([settled, nap(giveUpAt, attempt.signal)])
          // Its own save, delivered within its deadline: returned now, even if
          // the clock moved since (it was decided when the file was written).
          if (attempt.delivered !== undefined && attempt.signal === mine?.signal) return { kind: 'answer', answer: attempt.delivered }
          continue
        }
        await nap(job.state === 'ready' ? Math.min(job.retryAt, giveUpAt) : giveUpAt)
      }
    } finally {
      // This call's attempt, if any, stops now (its GET too); a waiter joining it starts its own.
      budget.abort()
      clearTimeout(budgetTimer)
      clearTimeout(timer)
      job.changed.delete(changed)
      call.removeEventListener('abort', changed)
      if (watch) job.watchers.delete(watch)
      job.waiters--
      this.schedule(job)
    }
  }

  /**
   * One publish attempt, for a call (`call`, until `deadline`): it may write
   * only while that call is live and within its deadline. Its signal also
   * ends with the job (cancelled, expired), cutting the access check short.
   */
  private attemptFor(job: LoginJob<A, R>, call: AbortSignal, deadline: number): Attempt<A> {
    const ready = job.ready as R
    const signal = anySignal(call, job.signal)
    const wanted = (needMs = 0) => !signal.aborted && Date.now() + needMs < deadline
      && !this.closing && job.state === 'ready' && !job.overdue()
    const commit = (answer: A) => {
      if (job.state !== 'ready') return false
      job.state = 'done'
      job.answer = answer
      job.ready = undefined
      this.settle(job)
      return true
    }
    const attempt: Attempt<A> = { signal, deadline, promise: Promise.resolve() }
    const deliver = (answer: A) => {
      if (!wanted() || !commit(answer)) return false
      attempt.delivered = answer
      return true
    }
    attempt.promise = this.publish(ready, signal, { wanted, commit, deliver })
      .catch(e => {
        if (e instanceof TryAgain) { if (!signal.aborted) job.retryAt = Date.now() + RETRY_MS; return }
        // A publisher that broke its contract: one final answer, never a loop.
        if (job.state === 'ready') commit(this.crashed(e))
      })
      .finally(() => {
        job.attempts.delete(attempt.promise)
        if (job.attempt === attempt) job.attempt = undefined
        job.notify()
      })
    job.attempts.add(attempt.promise)
    job.attempt = attempt
    return attempt
  }

  /** The agent cancels it (cancel_browser_login): reported as cancelled. A delivered answer stays. */
  cancel(id: string): WaitResult<A> {
    const job = this.jobs.get(id)
    if (!job) return this.lookup(id)
    if (job.state === 'done') return { kind: 'answer', answer: job.answer as A }
    if (job.state === 'cancelled' || job.state === 'expired') return { kind: job.state, id }
    this.end(job, 'cancelled', true)
    return { kind: 'cancelled', id }
  }

  /**
   * The call that started it was cancelled before its client got the
   * login_id: ended, never reported. A job whose id was already handed out is
   * left alone.
   */
  abandon(id: string): void {
    const job = this.jobs.get(id)
    if (job && !job.delivered && live(job)) this.end(job, 'cancelled', false)
  }

  /** Nobody checked in time, or the safety cap: ended, reported as expired. */
  expire(job: LoginJob<A, R>): void {
    if (live(job)) this.end(job, 'expired', true)
  }

  /** The server stops: every job ends, nothing more is published. */
  closeAll(): void {
    this.closing = true
    for (const job of this.jobs.values()) if (live(job)) this.end(job, 'cancelled', false)
  }

  private end(job: LoginJob<A, R>, why: 'cancelled' | 'expired', report: boolean) {
    job.state = why
    job.ready = undefined
    job.controller.abort(why)
    this.settle(job)
    const onEnd = job.onEnd
    job.onEnd = undefined
    if (report && onEnd) { try { onEnd(why) } catch { /* best effort */ } }
    if (job.unopened) { try { job.onUnopened?.() } catch { /* best effort */ } }
  }

  /** A state change: timers follow it, waiters look again. */
  private settle(job: LoginJob<A, R>) {
    if (!live(job)) { clearTimeout(job.cap); job.cap = undefined }
    if (job.state === 'done') job.onEnd = undefined
    this.schedule(job)
    job.notify()
  }

  /**
   * The expiry clock: running with nobody waiting → idleMs; ready with nobody
   * waiting → readyMs. While a sign-in waits on a site to add (`site`):
   * idleMs between checks until the agent gave its reason, then nothing but
   * the original safety cap while the user decides (nothing is saved meanwhile).
   */
  schedule(job: LoginJob<A, R>) {
    clearTimeout(job.timer)
    job.timer = undefined
    if (job.waiters > 0 || job.site?.requested) return
    const ms = job.state === 'running' ? jobTimes.idleMs : job.state === 'ready' ? jobTimes.readyMs : 0
    if (!ms) return
    job.timer = setTimeout(() => {
      if (job.waiters > 0) return
      this.expire(job)
    }, ms)
    job.timer.unref?.()
  }

  /** Keeps the last few finished jobs' answers; older ids are only remembered by how they ended. */
  private trim() {
    const finished = [...this.jobs.values()].filter(j => !live(j) && j.settled)
    for (const j of finished.slice(0, Math.max(0, finished.length - 10))) {
      this.jobs.delete(j.id)
      this.gone.set(j.id, j.state === 'done' ? 'forgotten' : j.state === 'cancelled' ? 'cancelled' : 'expired')
    }
    while (this.gone.size > 100) this.gone.delete(this.gone.keys().next().value as string)
  }
}
