/**
 * AbortSignal polyfills.
 * AbortSignal.any() was added in Node 20.3.0.
 * AbortSignal.timeout() was added in Node 17.3.0 (available in all Node 20).
 */

/** Combine multiple AbortSignals into one that fires when any of them fire. */
export function anySignal(...signals: AbortSignal[]): AbortSignal {
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(signals)
  const ctrl = new AbortController()
  for (const s of signals) {
    if (s.aborted) { ctrl.abort(s.reason); return ctrl.signal }
    s.addEventListener('abort', () => ctrl.abort(s.reason), { once: true, signal: ctrl.signal })
  }
  return ctrl.signal
}

/** Returns an AbortSignal that fires after `ms` milliseconds. */
export function abortAfter(ms: number): AbortSignal {
  if (typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms)
  const ctrl = new AbortController()
  const t = setTimeout(() => ctrl.abort(new DOMException('Timeout', 'TimeoutError')), ms)
  if (typeof t === 'object' && 'unref' in t) (t as NodeJS.Timeout).unref()
  return ctrl.signal
}
