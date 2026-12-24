import { createRequire } from 'node:module'
import { abortAfter, anySignal } from './signals.js'
// The OTPilot API, as an agent (bearer token) or before it has one (pairing).
export const DEFAULT_API_URL = 'https://api.otpilot.app'

// From package.json, so --version, the MCP handshake and the API header always match the release.
export const VERSION: string = createRequire(import.meta.url)('../package.json').version

/** Sent on every call: the API knows this MCP opens copies with POST /agent/grants/open. */
export const MCP_HEADER = 'x-otpilot-mcp'

export class ApiError extends Error {
  constructor(public status: number, public body: unknown) {
    super(typeof body === 'object' && body && 'error' in body ? String((body as { error: unknown }).error) : `HTTP ${status}`)
  }

  /** The API's machine-readable error code (agent_uses_exhausted, mcp_outdated, not_granted…), if any. */
  get code(): string | undefined {
    const b = this.body as { code?: unknown } | null
    return typeof b?.code === 'string' ? b.code : undefined
  }
}

/** Failures that never got a reply: the network, or a request that timed out. */
const noReply = new WeakSet<object>()

/** OTPilot couldn't be reached: no reply, or a server error (5xx). Never a definite answer. */
export const unreachable = (e: unknown): boolean =>
  e instanceof ApiError ? e.status >= 500 : typeof e === 'object' && e !== null && noReply.has(e)

export class Api {
  constructor(public base: string, private token?: string) {}

  async call<T = unknown>(method: string, path: string, body?: unknown, timeoutMs = 30_000, signal?: AbortSignal): Promise<{ status: number; body: T }> {
    const timeout = abortAfter(Math.max(1, timeoutMs))
    const combined = signal ? anySignal(signal, timeout) : timeout
    const res = await fetch(`${this.base.replace(/\/$/, '')}${path}`, {
      method,
      signal: combined,
      headers: {
        'content-type': 'application/json',
        'user-agent': 'otpilot-mcp',
        [MCP_HEADER]: VERSION,
        ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }).catch(e => {
      // The caller cancelling says nothing about the server.
      if (!signal?.aborted && typeof e === 'object' && e !== null) noReply.add(e)
      throw e
    })
    const json = (await res.json().catch(() => null)) as T
    if (!res.ok) throw new ApiError(res.status, json)
    return { status: res.status, body: json }
  }

  get<T>(path: string, timeoutMs?: number, signal?: AbortSignal) { return this.call<T>('GET', path, undefined, timeoutMs, signal).then(r => r.body) }
  post<T>(path: string, body?: unknown, signal?: AbortSignal) { return this.call<T>('POST', path, body ?? {}, 30_000, signal).then(r => r.body) }
}
