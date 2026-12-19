/**
 * Inbound HTTP route helpers: response writing, same-origin fence, body reading, query, two-level wrappers.
 *
 * Why needed: `ctx.webServer.register({ kind, path, handler })` only gives bare `(req, res)`;
 * every plugin would otherwise copy the same method check / content-type / size limit /
 * JSON parsing / error envelope / headersSent guard.
 *
 * Gate order (must not change, see `docs/design/01-core-utils.zh.md` §3.3):
 * method gate → trust fence → body gate → match → business → onError.
 *
 * @module dsh-magica-agent-dsh/core/router
 */

import type { IncomingMessage, ServerResponse } from 'node:http'

/** Unified error: gates only throw this; the response shape is decided by `onError`. */
export class HttpRouteError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'HttpRouteError'
    this.status = status
    this.code = code
  }
}

/** Write response (the only response-writing point; silently returns if headers are already sent). */
export function sendResponse(
  response: ServerResponse,
  status: number,
  body: string | Buffer,
  headers: Record<string, string> = {},
): void {
  if (response.headersSent) return
  response.writeHead(status, headers)
  response.end(body)
}

/** Write JSON (with `cache-control: no-store`). */
export function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  sendResponse(response, status, JSON.stringify(payload), {
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
  })
}

/** Write text (with `cache-control: no-store`). */
export function sendText(
  response: ServerResponse,
  status: number,
  text: string,
  contentType = 'text/plain; charset=utf-8',
): void {
  sendResponse(response, status, text, { 'cache-control': 'no-store', 'content-type': contentType })
}

/** 405 + `Allow` header. */
export function sendMethodNotAllowed(response: ServerResponse, allow: string): void {
  sendResponse(response, 405, '', { allow })
}

/** Strict same-origin check: reject a missing `Origin`; compare the host **including port**. */
export function sameOrigin(request: IncomingMessage): boolean {
  const origin = request.headers.origin
  const host = request.headers.host
  if (typeof origin !== 'string' || typeof host !== 'string') return false
  try {
    return new URL(origin).host === host
  } catch {
    return false
  }
}

/** Read a JSON request body; throws `request body too large` when over the limit. */
export async function readJsonBody(request: IncomingMessage, maxBytes = 8192): Promise<unknown> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string)
    total += buffer.length
    if (total > maxBytes) throw new Error('request body too large')
    chunks.push(buffer)
  }
  if (total === 0) return undefined
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
}

function safeDecode(text: string, plusAsSpace = false): string | null {
  try {
    // `+` means space only in the query; `+` in a path param is a literal plus (diff C20)
    return decodeURIComponent(plusAsSpace ? text.replace(/\+/g, ' ') : text)
  } catch {
    return null
  }
}

/**
 * Get a query parameter (hand-written parsing: invalid URLs do not throw; **malformed pairs are skipped**).
 *
 * Real-world regression: `?a=%E0%A4&a=2` used to return `%E0%A4` (a decode failure) as the value;
 * the correct behavior is to drop that pair and return the next decodable `2`.
 */
export function queryOf(request: IncomingMessage, key: string): string | null {
  const url = request.url ?? ''
  const index = url.indexOf('?')
  if (index < 0) return null
  for (const pair of url.slice(index + 1).split('&')) {
    if (pair === '') continue
    const eq = pair.indexOf('=')
    const rawKey = eq < 0 ? pair : pair.slice(0, eq)
    if (safeDecode(rawKey, true) !== key) continue
    if (eq < 0) return ''
    // Query values also treat `+` as space (form-encoded convention); only path params preserve the plus
    const value = safeDecode(pair.slice(eq + 1), true)
    if (value === null) continue
    return value
  }
  return null
}

/** Context for a single route (no response). */
export interface JsonRouteContext {
  request: IncomingMessage
  query(key: string): string | null
}

/** Return value of a single route: any value uses 200; `{ status, body }` uses the specified status code. */
export type JsonRouteResult = unknown | { status: number; body?: unknown }

/** Single-route options (always strict same-origin). */
export interface JsonRouteOptions {
  method: string
  maxBytes?: number
  handler(body: unknown, context: JsonRouteContext): Promise<JsonRouteResult> | JsonRouteResult
}

function isStatusEnvelope(value: unknown): value is { status: number; body?: unknown } {
  return typeof value === 'object' && value !== null && typeof (value as { status?: unknown }).status === 'number'
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Single-route wrapper: method gate → same-origin → body → business → fallback. */
export function jsonRoute(
  options: JsonRouteOptions,
): (request: IncomingMessage, response: ServerResponse) => Promise<void> {
  const method = options.method.toUpperCase()
  const needsBody = method !== 'GET' && method !== 'HEAD'
  return async (request, response) => {
    if ((request.method ?? '').toUpperCase() !== method) {
      sendMethodNotAllowed(response, method)
      return
    }
    if (!sameOrigin(request)) {
      sendJson(response, 403, { error: 'forbidden', message: 'same-origin request required' })
      return
    }
    let body: unknown
    if (needsBody) {
      try {
        body = await readJsonBody(request, options.maxBytes)
      } catch (error) {
        sendJson(response, 400, { error: 'bad request', message: messageOf(error) })
        return
      }
    }
    try {
      const result = await options.handler(body, { request, query: (key) => queryOf(request, key) })
      if (isStatusEnvelope(result)) {
        sendJson(response, result.status, result.body)
        return
      }
      sendJson(response, 200, result)
    } catch (error) {
      sendJson(response, 500, { error: 'internal', message: messageOf(error) })
    }
  }
}

/** Methods supported by the table-driven router. */
export type JsonRouterMethod = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS'

/**
 * DSH's browser auth surface (structural type, avoiding a reverse SDK dependency on host packages).
 *
 * `ctx.connection.requestRejection(req)` is DSH's standard entry for web routes:
 * it handles both Host / Origin validation and browser session authentication,
 * returning `401` / `403` to reject.
 */
export interface JsonRouterConnection {
  requestRejection(request: { readonly headers: IncomingMessage['headers'] }): 401 | 403 | undefined
}

/** Trust level. */
export type JsonRouterTrust = 'strict' | 'browser'

/** Whether an inbound request is trusted (`browser` level allows requests without Origin). */
export function isTrustedInbound(request: IncomingMessage, trust: JsonRouterTrust = 'strict'): boolean {
  const site = request.headers['sec-fetch-site']
  if (typeof site === 'string' && site.toLowerCase() === 'cross-site') return false
  if (trust === 'browser' && request.headers.origin === undefined) return true
  return sameOrigin(request)
}

/**
 * Whether the Host header is a loopback address (port allowed, IPv6 brackets allowed).
 *
 * Why it is needed: checking Origin alone cannot stop **DNS rebinding**—after an attacker
 * resolves a domain to 127.0.0.1, the browser's `Host` and `Origin` are both `evil.example`
 * and `Sec-Fetch-Site` is `same-origin`; all three checks pass. So Host must be
 * **limited to loopback by default** (deployments behind a domain use `trustedHosts` to explicitly allow).
 */
export function isLoopbackHost(host: string): boolean {
  const bare = host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase()
  return bare === '127.0.0.1' || bare === 'localhost' || bare === '::1'
}

/** Whether the host is allowed: explicit allowlist first, otherwise it must be loopback. */
export function isTrustedHost(host: string | undefined, trustedHosts: readonly string[] = []): boolean {
  if (typeof host !== 'string' || host === '') return false
  const normalized = host.toLowerCase()
  if (trustedHosts.some((entry) => entry.toLowerCase() === normalized)) return true
  return isLoopbackHost(normalized)
}

/** Handler context for the table-driven router (with response: the handler writes the response itself). */
export interface JsonRouterContext {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly params: Readonly<Record<string, string>>
  query(key: string): string | null
  readonly body: Readonly<Record<string, unknown>>
}

/** One route row. */
export interface JsonRouterRoute {
  readonly method: JsonRouterMethod
  readonly path: string
  handler(context: JsonRouterContext): Promise<void> | void
}

/** Router options. */
export interface JsonRouterOptions {
  readonly prefix: string
  readonly routes: readonly JsonRouterRoute[]
  readonly trust?: JsonRouterTrust
  readonly maxBytes?: number
  readonly requireJsonContentType?: boolean
  readonly allow?: string
  readonly trustedHosts?: readonly string[]
  /**
   * DSH Connection facade. If passed, `requestRejection` is authoritative (standard
   * Host/Origin + browser authentication); only without it does it fall back to
   * standalone `trust` / `trustedHosts` checks.
   */
  readonly connection?: JsonRouterConnection
  onError?(response: ServerResponse, error: unknown): void
  onNotFound?(response: ServerResponse): void
  onMethodNotAllowed?(response: ServerResponse, allow: string): void
}

const METHOD_ORDER: readonly JsonRouterMethod[] = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']
const BODY_METHODS: ReadonlySet<string> = new Set(['POST', 'PUT', 'PATCH'])
const PARAM_PREFIX = ':'

interface CompiledRoute {
  readonly method: string
  readonly segments: readonly string[]
  readonly route: JsonRouterRoute
}

function defaultRouterOnError(response: ServerResponse, error: unknown): void {
  if (response.headersSent) return
  if (error instanceof HttpRouteError) {
    sendJson(response, error.status, { error: error.code, message: error.message })
    return
  }
  sendJson(response, 500, { error: 'internal', message: messageOf(error) })
}

async function readMutationBody(
  request: IncomingMessage,
  maxBytes: number,
  requireJsonContentType: boolean,
): Promise<Record<string, unknown>> {
  if (requireJsonContentType) {
    const contentType = request.headers['content-type']
    if (typeof contentType !== 'string' || !contentType.toLowerCase().startsWith('application/json')) {
      throw new HttpRouteError(415, 'invalid_input', 'content-type must be application/json')
    }
  }
  const declared = request.headers['content-length']
  if (typeof declared === 'string') {
    const size = Number(declared)
    if (Number.isFinite(size) && size > maxBytes) {
      throw new HttpRouteError(413, 'invalid_input', `request body exceeds ${maxBytes} bytes`)
    }
  }
  let parsed: unknown
  try {
    parsed = await readJsonBody(request, maxBytes)
  } catch {
    throw new HttpRouteError(400, 'invalid_input', 'body is not valid JSON or too large')
  }
  if (parsed === undefined) return {}
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new HttpRouteError(400, 'invalid_input', 'body is not a JSON object')
  }
  return parsed as Record<string, unknown>
}

function splitRoutePath(path: string): readonly string[] {
  return path.split('/').filter((segment) => segment !== '')
}

/** Strip query and hash: path matching only looks at pathname (real-world bug: a GET with `?id=` once landed on an empty-body 404). */
function pathnameOf(url: string): string {
  const hash = url.indexOf('#')
  const withoutHash = hash < 0 ? url : url.slice(0, hash)
  const query = withoutHash.indexOf('?')
  return query < 0 ? withoutHash : withoutHash.slice(0, query)
}

function segmentsAfterPrefix(pathname: string, prefix: string): readonly string[] | undefined {
  const normalized = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix
  if (normalized === '') return splitRoutePath(pathname)
  if (pathname === normalized) return []
  if (!pathname.startsWith(`${normalized}/`)) return undefined
  return splitRoutePath(pathname.slice(normalized.length))
}

function matchRoute(
  compiled: readonly CompiledRoute[],
  method: string,
  segments: readonly string[],
): { route: JsonRouterRoute; params: Record<string, string> } | undefined {
  for (const entry of compiled) {
    if (entry.method !== method) continue
    if (entry.segments.length !== segments.length) continue
    const params: Record<string, string> = {}
    let ok = true
    for (let index = 0; index < entry.segments.length; index += 1) {
      const expected = entry.segments[index]
      const actual = segments[index]
      if (expected === undefined || actual === undefined) {
        ok = false
        break
      }
      if (expected.startsWith(PARAM_PREFIX)) {
        if (actual === '') {
          ok = false
          break
        }
        // Path param decode failure: **keep the original text** (c.md:433 / semantics of `decodePathSegment`).
        // Earlier "the whole route does not match" was wrong: valid encodings such as `/x/a%2Fb`
        // and dirty strings such as `%ZZ` should land in params as-is, letting the handler decide.
        const decoded = safeDecode(actual, false)
        params[expected.slice(PARAM_PREFIX.length)] = decoded ?? actual
        continue
      }
      if (expected !== actual) {
        ok = false
        break
      }
    }
    if (ok) return { route: entry.route, params }
  }
  return undefined
}

/**
 * Create a handler that can be passed directly to `webServer.register({ kind: 'prefix', path, handler })`.
 * @param options - Prefix, route table, trust level, etc.
 */
export function createJsonRouter(
  options: JsonRouterOptions,
): (request: IncomingMessage, response: ServerResponse) => Promise<void> {
  const trust = options.trust ?? 'strict'
  const maxBytes = options.maxBytes ?? 8192
  const requireJsonContentType = options.requireJsonContentType ?? true
  const onError = options.onError ?? defaultRouterOnError
  const compiled: CompiledRoute[] = options.routes.map((route) => ({
    method: route.method.toUpperCase(),
    segments: splitRoutePath(route.path),
    route,
  }))
  const allow =
    options.allow ??
    [...new Set(compiled.map((entry) => entry.method))]
      .sort(
        (a, b) =>
          METHOD_ORDER.indexOf(a as JsonRouterMethod) - METHOD_ORDER.indexOf(b as JsonRouterMethod),
      )
      .join(', ')

  return async (request, response) => {
    try {
      // 1. DSH standard auth: Connection handles Host / Origin validation and browser session authentication.
      //    Only standalone use without Connection falls back to the local trust checks below.
      if (options.connection !== undefined) {
        const rejection = options.connection.requestRejection(request)
        if (rejection !== undefined) {
          sendResponse(response, rejection, '')
          return
        }
      }
      // 2. Method gate (table-level: does not leak whether a path exists)
      const method = (request.method ?? 'GET').toUpperCase()
      if (!compiled.some((entry) => entry.method === method)) {
        if (options.onMethodNotAllowed !== undefined) options.onMethodNotAllowed(response, allow)
        else sendMethodNotAllowed(response, allow)
        return
      }
      // 3. Standalone trust fence: Host must be loopback by default (blocks DNS rebinding), then check Origin / Sec-Fetch-Site
      if (options.connection === undefined) {
        if (!isTrustedHost(request.headers.host, options.trustedHosts)) {
          throw new HttpRouteError(403, 'forbidden', 'untrusted host')
        }
        if (!isTrustedInbound(request, trust)) {
          throw new HttpRouteError(403, 'forbidden', 'cross-origin request rejected')
        }
      }
      // 4. Body gate
      let body: Record<string, unknown> = {}
      if (BODY_METHODS.has(method)) {
        body = await readMutationBody(request, maxBytes, requireJsonContentType)
      }
      // 5. Match (pathname only: query/hash are not path segments)
      const rest = segmentsAfterPrefix(pathnameOf(request.url ?? ''), options.prefix)
      const matched = rest === undefined ? undefined : matchRoute(compiled, method, rest)
      if (matched === undefined) {
        if (options.onNotFound !== undefined) {
          options.onNotFound(response)
          return
        }
        sendResponse(response, 404, '')
        return
      }
      // 6. Business
      await matched.route.handler({
        request,
        response,
        params: matched.params,
        query: (key) => queryOf(request, key),
        body,
      })
    } catch (error) {
      // 7. Fallback
      onError(response, error)
    }
  }
}
