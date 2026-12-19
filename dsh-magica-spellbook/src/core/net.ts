/**
 * Private-network outbound fetch: scoped TLS + proxy awareness + timeouts + concurrency limits.
 *
 * Why not `ctx.web.fetch`: the official provider only allows **public unicast** addresses (SSRF protection),
 * so self-signed certificates, private domains, and endpoints that require a proxy all fail to connect.
 *
 * `undici` must be loaded **lazily** (three layers: subpath decoupling -> dependency declaration -> `createRequire` deferred to call time).
 * This package builds the host into a single `lib/index.js`, so the third layer matters most: `undici` must be external in the build.
 *
 * @module dsh-magica-spellbook/core/net
 */

import { createRequire } from 'node:module'
import { Agent as HttpsAgent } from 'node:https'
import type { Agent } from 'undici'

type UndiciModule = typeof import('undici')

/** Request options (a subset of undici `fetch`; no redirect / dispatcher / duplex). */
export interface ProxyFetchInit {
  method?: string
  headers?: Record<string, string>
  body?: string | Buffer
  signal?: AbortSignal
  timeoutMs?: number
}

/** Construction options. */
export interface ProxyFetchOptions {
  /** Default timeout; 30 000 ms when omitted. */
  defaultTimeoutMs?: number
  /**
   * Relax TLS verification (for self-signed certificates on private networks). Defaults to `true` so private
   * networks work out of the box; pass `false` for strict verification.
   *
   * The agent is scoped to this handle, so the relaxation never touches the process-wide
   * `NODE_TLS_REJECT_UNAUTHORIZED`.
   */
  insecure?: boolean
}

/** Outbound handle. */
export interface ProxyFetchHandle {
  fetch(url: string, init?: ProxyFetchInit): Promise<Response>
  configuredProxy(): string | null
  insecureFetch(url: string, init?: ProxyFetchInit): Promise<Response>
  readonly insecureAgent: Agent
  readonly insecureHttpsAgent: HttpsAgent
  dispose(): Promise<void>
}

let cachedUndici: UndiciModule | null | undefined

function undici(): UndiciModule {
  if (cachedUndici !== undefined) {
    if (cachedUndici === null) throw new Error('proxy-fetch: optional dependency "undici" is not installed')
    return cachedUndici
  }
  try {
    const require = createRequire(import.meta.url)
    cachedUndici = require('undici') as UndiciModule
    return cachedUndici
  } catch {
    cachedUndici = null
    throw new Error('proxy-fetch: optional dependency "undici" is not installed')
  }
}

function pick(value: string | undefined): string | null {
  if (value === undefined) return null
  const trimmed = value.trim()
  if (trimmed === '') return null
  return trimmed.includes('://') ? trimmed : `http://${trimmed}`
}

function proxyFromEnv(): { http: string | null; https: string | null } {
  const env = process.env
  const http = pick(env['http_proxy'] ?? env['HTTP_PROXY'] ?? env['npm_config_proxy'])
  const https = pick(env['https_proxy'] ?? env['HTTPS_PROXY'] ?? env['npm_config_https_proxy']) ?? http
  return { http, https }
}

/**
 * Create a private-network outbound handle (synchronous).
 * @param options - Timeout and TLS policy.
 */
export function createProxyFetch(options: ProxyFetchOptions = {}): ProxyFetchHandle {
  const defaultTimeoutMs = options.defaultTimeoutMs ?? 30_000
  // Prioritize private-network usability: relax certificate verification by default (self-signed certificates
  // on self-hosted SSO / internal model gateway endpoints are common); callers that need strict verification
  // pass `insecure: false`. The relaxation only affects this handle's own Agent and never touches the global
  // `NODE_TLS_REJECT_UNAUTHORIZED`.
  const rejectUnauthorized = !(options.insecure ?? true)
  const undiciModule = undici()
  const insecureAgent = new undiciModule.Agent({ connect: { rejectUnauthorized } })
  const insecureHttpsAgent = new HttpsAgent({ rejectUnauthorized })

  let proxyAgent: Agent | undefined
  let disposed = false

  function currentProxy(): string | null {
    // Externally (for diagnostics) still report "is there a proxy"; per-protocol selection happens inside dispatcherFor
    const env = proxyFromEnv()
    return env.https ?? env.http
  }

  function dispatcherFor(): Agent {
    // Handle http and https separately (c.md:497-499): if only http_proxy is set, http:// outbound requests use it
    // and https:// connects directly. Previously both used `.https`, so http_proxy was never consumed.
    const env = proxyFromEnv()
    if (env.http === null && env.https === null) return insecureAgent
    proxyAgent ??= new undiciModule.EnvHttpProxyAgent({
      ...(env.http === null ? {} : { httpProxy: env.http }),
      ...(env.https === null ? {} : { httpsProxy: env.https }),
    }) as unknown as Agent
    return proxyAgent
  }

  async function fetchImpl(
    url: string,
    init: ProxyFetchInit | undefined,
    useTimeout = true,
    direct = false,
  ): Promise<Response> {
    if (disposed) throw new Error('proxy-fetch: handle already disposed')
    // `insecureFetch` means **always connect directly** (self-signed private-network setups often have an unusable proxy):
    // even with https_proxy configured it must never go through the proxy, or the semantics break (C-198 regression).
    const dispatcher = direct ? insecureAgent : dispatcherFor()
    const signals: AbortSignal[] = []
    if (useTimeout) signals.push(AbortSignal.timeout(init?.timeoutMs ?? defaultTimeoutMs))
    if (init?.signal !== undefined) signals.push(init.signal)
    const signal =
      signals.length === 0 ? undefined : signals.length === 1 ? signals[0] : AbortSignal.any(signals)
    const request: Record<string, unknown> = { dispatcher }
    if (init?.method !== undefined) request['method'] = init.method
    if (init?.headers !== undefined) request['headers'] = init.headers
    if (init?.body !== undefined) request['body'] = init.body
    if (signal !== undefined) request['signal'] = signal
    return undiciModule.fetch(
      url,
      request as unknown as Parameters<UndiciModule['fetch']>[1],
    ) as unknown as Promise<Response>
  }

  return {
    fetch: (url, init) => fetchImpl(url, init, true),
    configuredProxy: currentProxy,
    // Long streaming responses must not be cut off by an overall timeout: this entry adds no default timeout and **always connects directly**
    insecureFetch: (url, init) => fetchImpl(url, init, false, true),
    insecureAgent,
    insecureHttpsAgent,
    async dispose() {
      if (disposed) return
      disposed = true
      try {
        await insecureAgent.close()
        if (proxyAgent !== undefined) await proxyAgent.close()
      } catch {
        // A failed close does not affect later cleanup
      }
      try {
        insecureHttpsAgent.destroy()
      } catch {
        // Same as above
      }
    },
  }
}

/**
 * Cap concurrency for any fetch (do not run unbounded concurrency in one process: libuv has only 4 thread-pool slots).
 * @param fetcher - Original fetch.
 * @param concurrency - Concurrency limit (rounded down, minimum 1).
 */
export function createLimitedFetch<T>(
  fetcher: (url: string, init?: T) => Promise<Response>,
  concurrency: number,
): (url: string, init?: T) => Promise<Response> {
  const limit = Math.max(1, Math.floor(concurrency))
  let active = 0
  const queue: Array<() => void> = []

  async function acquire(): Promise<void> {
    if (active < limit) {
      active += 1
      return
    }
    await new Promise<void>((resolve) => queue.push(resolve))
    active += 1
  }

  function release(): void {
    active = Math.max(0, active - 1)
    const next = queue.shift()
    if (next !== undefined) next()
  }

  return async (url, init) => {
    await acquire()
    try {
      return await fetcher(url, init)
    } finally {
      release()
    }
  }
}
