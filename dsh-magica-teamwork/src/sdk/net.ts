/**
 * Outbound fetch facade: **directly use the published `@meiyukichan/dsh-magica-spellbook`** `createProxyFetch` /
 * `createLimitedFetch` (no vendor, no link).
 *
 * ## Why another facade layer (instead of importing it everywhere)
 *
 * 1. **TLS semantics are inverted**: spellbook's `insecure` means "loosen" and defaults to `true`
 *    (certificates not verified by default); this SDK's `rejectUnauthorized` means "verify" and defaults to `true`
 *    (**strict by default**). Flipping it at the call site is easy to get wrong.
 * 2. **The most common path should not depend on undici**: spellbook's `createProxyFetch` requires `undici`
 *    at construction (it always builds an Agent). Meanwhile "strict TLS + no proxy" can use the runtime global
 *    `fetch`, and we should not make 90% of users install undici just to reach localhost. So the facade splits
 *    by mode:
 *      - `global`: strict TLS + no proxy → native `fetch` (zero dependencies)
 *      - `undici`: relaxed certificates or a proxy present → **spellbook's handle** (only then is undici needed)
 * 3. **Unified naming**: spellbook's `insecureFetch` (no timeout + always direct) is called `fetchDirect` here,
 *    used for F2 large-file downloads.
 *
 * Everything else (proxy tiers, `AbortSignal.any` merging, unconsumed bodies, concurrency-gate semantics) is
 * **entirely the published package's responsibility**.
 *
 * Docs: `docs/design/castboard-sdk-design.zh.md` §11.2
 */

import {
  createLimitedFetch as spellbookLimitedFetch,
  createProxyFetch,
} from '@meiyukichan/dsh-magica-spellbook'

/** Request options (a subset of undici `fetch`; no redirect / dispatcher / duplex) */
export interface CastboardFetchInit {
  method?: string
  headers?: Record<string, string>
  body?: string | Uint8Array
  signal?: AbortSignal
  /** Per-call timeout (ms); omitted uses the handle default. Ignored by `fetchDirect` */
  timeoutMs?: number
}

export type CastboardFetch = (url: string, init?: CastboardFetchInit) => Promise<Response>

export interface CastboardProxyConfig {
  http?: string
  https?: string
}

export interface CastboardFetchOptions {
  /** Default timeout; 15 000 ms by default */
  defaultTimeoutMs?: number
  /**
   * Whether to verify certificates. **Defaults to `true` (strict)**; self-hosted services with
   * self-signed certificates on a private network need an explicit `false`.
   * Relaxation applies only to this handle (spellbook's Agent), never to the process-wide
   * `NODE_TLS_REJECT_UNAUTHORIZED`.
   */
  rejectUnauthorized?: boolean
  /** Explicit proxy; `false` = force direct (ignore `http_proxy`/`https_proxy`); defaults to environment variables */
  proxy?: CastboardProxyConfig | false
}

/** `global` = runtime global fetch (zero dependencies); `undici` = spellbook's Agent/proxy handle */
export type CastboardFetchMode = 'global' | 'undici'

export interface CastboardFetchHandle {
  fetch: CastboardFetch
  /** No default timeout + **always direct** (large files / streaming responses) */
  fetchDirect: CastboardFetch
  configuredProxy(): string | null
  readonly mode: CastboardFetchMode
  dispose(): Promise<void>
}

function pickUrl(value: string | undefined): string | null {
  if (value === undefined) return null
  const trimmed = value.trim()
  if (trimmed === '') return null
  return trimmed.includes('://') ? trimmed : `http://${trimmed}`
}

function proxyFromEnv(): { http: string | null; https: string | null } {
  const env = process.env
  const http = pickUrl(env['http_proxy'] ?? env['HTTP_PROXY'] ?? env['npm_config_proxy'])
  const https =
    pickUrl(env['https_proxy'] ?? env['HTTPS_PROXY'] ?? env['npm_config_https_proxy']) ?? http
  return { http, https }
}

function mergeSignals(signals: readonly (AbortSignal | undefined)[]): AbortSignal | undefined {
  const list = signals.filter((s): s is AbortSignal => s !== undefined)
  if (list.length === 0) return undefined
  if (list.length === 1) return list[0]
  return AbortSignal.any(list)
}

/** Decide which path this config should take (pure computation; constructs no Agent) */
export function netModeOf(options: CastboardFetchOptions = {}): CastboardFetchMode {
  const rejectUnauthorized = options.rejectUnauthorized ?? true
  const explicit = options.proxy
  const env = explicit === false ? { http: null, https: null } : proxyFromEnv()
  const http = explicit !== undefined && explicit !== false ? pickUrl(explicit.http) ?? env.http : env.http
  const https = explicit !== undefined && explicit !== false ? pickUrl(explicit.https) ?? env.https : env.https
  const hasProxy = http !== null || https !== null
  return rejectUnauthorized && !hasProxy ? 'global' : 'undici'
}

/** Direct implementation using global fetch (for strict TLS + no proxy; zero dependencies) */
function globalHandle(options: CastboardFetchOptions): CastboardFetchHandle {
  const defaultTimeoutMs = options.defaultTimeoutMs ?? 15_000

  const run = async (
    url: string,
    init: CastboardFetchInit | undefined,
    useTimeout: boolean,
  ): Promise<Response> => {
    const request: RequestInit = {}
    if (init?.method !== undefined) request.method = init.method
    if (init?.headers !== undefined) request.headers = init.headers
    if (init?.body !== undefined) request.body = init.body as never
    const signal = mergeSignals([
      useTimeout ? AbortSignal.timeout(init?.timeoutMs ?? defaultTimeoutMs) : undefined,
      init?.signal,
    ])
    if (signal !== undefined) request.signal = signal
    return fetch(url, request)
  }

  return {
    mode: 'global',
    fetch: (url, init) => run(url, init, true),
    fetchDirect: (url, init) => run(url, init, false),
    configuredProxy: () => null,
    async dispose() {
      /* global fetch needs no disposal */
    },
  }
}

/** Use the spellbook handle (for relaxed TLS or a proxy; loads undici only on **first call**) */
function undiciHandle(options: CastboardFetchOptions): CastboardFetchHandle {
  let handle: ReturnType<typeof createProxyFetch> | null = null
  let configuredProxy: string | null = null
  let disposed = false

  const ensure = (): ReturnType<typeof createProxyFetch> => {
    if (handle !== null) return handle
    handle = createProxyFetch({
      defaultTimeoutMs: options.defaultTimeoutMs ?? 15_000,
      // spellbook's `insecure` means "loosen"; our `rejectUnauthorized` means "verify" — negate it
      insecure: !(options.rejectUnauthorized ?? true),
    })
    configuredProxy = handle.configuredProxy()
    return handle
  }

  const toSpellbookInit = (
    init: CastboardFetchInit | undefined,
  ): { method?: string; headers?: Record<string, string>; body?: string | Buffer; signal?: AbortSignal; timeoutMs?: number } => {
    const out: {
      method?: string
      headers?: Record<string, string>
      body?: string | Buffer
      signal?: AbortSignal
      timeoutMs?: number
    } = {}
    if (init?.method !== undefined) out.method = init.method
    if (init?.headers !== undefined) out.headers = init.headers
    if (init?.body !== undefined) out.body = init.body as string | Buffer
    if (init?.signal !== undefined) out.signal = init.signal
    if (init?.timeoutMs !== undefined) out.timeoutMs = init.timeoutMs
    return out
  }

  return {
    mode: 'undici',
    fetch: (url, init) => {
      if (disposed) return Promise.reject(new Error('castboard-fetch: handle already disposed'))
      return ensure().fetch(url, toSpellbookInit(init))
    },
    fetchDirect: (url, init) => {
      if (disposed) return Promise.reject(new Error('castboard-fetch: handle already disposed'))
      return ensure().insecureFetch(url, toSpellbookInit(init))
    },
    configuredProxy: () => {
      if (configuredProxy === null && handle === null) ensure()
      return configuredProxy
    },
    async dispose() {
      if (disposed) return
      disposed = true
      if (handle !== null) {
        try {
          await handle.dispose()
        } catch {
          /* best-effort */
        }
        handle = null
      }
      configuredProxy = null
    },
  }
}

/**
 * Create an outbound handle (synchronous, no I/O; `global` mode does not touch undici).
 *
 * Mode see `netModeOf()`: strict TLS and no proxy → `global`; otherwise → `undici` (spellbook implementation).
 */
export function createCastboardFetch(options: CastboardFetchOptions = {}): CastboardFetchHandle {
  return netModeOf(options) === 'global' ? globalHandle(options) : undiciHandle(options)
}

/**
 * Concurrency gate: **use the published package's implementation directly** (regardless of whether
 * a custom fetch is injected; the gate is applied at the fetch layer, so callers' `Promise.all` is bounded too).
 */
export function createLimitedFetch<TInit extends CastboardFetchInit | undefined>(
  fetcher: (url: string, init?: TInit) => Promise<Response>,
  concurrency: number,
): (url: string, init?: TInit) => Promise<Response> {
  return spellbookLimitedFetch(fetcher, concurrency)
}

/** Bounded-concurrency map (order-preserving). Used by the composite layer for batch reads/uploads; spellbook has no such helper, so this layer implements it. */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const width = Math.max(1, Math.floor(limit))
  const results = new Array<R>(items.length)
  let cursor = 0
  const workers = Array.from({ length: Math.min(width, items.length) }, async () => {
    for (;;) {
      const index = cursor
      cursor += 1
      if (index >= items.length) return
      results[index] = await fn(items[index]!, index)
    }
  })
  await Promise.all(workers)
  return results
}
