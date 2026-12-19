/**
 * HTTP plumbing for `/castboard`: request gates, result envelopes, error mapping, and
 * the adapter from Castboard's route table to spellbook's JSON router.
 *
 * DSH's Connection service is the authentication authority: `requestRejection` owns
 * Host/Origin checks and browser-session authentication. The standalone spellbook
 * router stays usable without a Connection, but a DSH Web registration must pass one.
 *
 * @module dsh-magica-castboard/host/http
 */
import type { IncomingMessage, ServerResponse } from 'node:http'

import {
  createJsonRouter,
  type JsonRouterOptions,
  type JsonRouterRoute,
} from '@meiyukichan/dsh-magica-spellbook'

import type { CastboardErrorCode, Result } from '../../shared/wire.ts'
import { eventLog } from '../shared/event-log.ts'

export const MAX_BODY_BYTES = 5 * 1024 * 1024

/**
 * Structural face of DSH Connection. Castboard does not bring host types into the SDK: any
 * object with `requestRejection` is a standard DSH web auth entry point.
 */
export interface ConnectionGuard {
  requestRejection(request: { readonly headers: IncomingMessage['headers'] }): 401 | 403 | undefined
}

/** Newer spellbook options; kept structural so the published alpha.6 types still compile. */
type SpellbookRouterOptions = JsonRouterOptions & {
  connection?: ConnectionGuard
  onMethodNotAllowed?(response: ServerResponse, allow: string): void
}

const createSpellbookRouter = createJsonRouter as unknown as (
  options: SpellbookRouterOptions,
) => (req: IncomingMessage, res: ServerResponse) => Promise<void>


export class HttpFailure extends Error {
  readonly code: CastboardErrorCode
  readonly status: number

  constructor(code: CastboardErrorCode, message: string, status: number) {
    super(message)
    this.name = 'HttpFailure'
    this.code = code
    this.status = status
  }
}

export function sendOk(res: ServerResponse, value: unknown, status = 200): void {
  const payload: Result<unknown> = { ok: true, value }
  sendJson(res, status, payload)
}

export function sendFail(res: ServerResponse, code: CastboardErrorCode, message: string, status: number): void {
  const payload: Result<never> = { ok: false, error: { code, message } }
  sendJson(res, status, payload)
}

// A handler can fail after headers are sent; guard before writing.
export function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.headersSent) return
  const body = JSON.stringify(payload)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}

export function toFailure(error: unknown): { code: CastboardErrorCode; status: number; message: string } {
  if (error instanceof HttpFailure) return { code: error.code, status: error.status, message: error.message }
  if (error instanceof Error && error.name === 'ReadOnlyError') {
    return { code: 'forbidden', status: 403, message: error.message }
  }
  // Filesystem and network errno values must never surface as 400s, and their messages may contain absolute paths.
  const code = (error as { code?: unknown } | null | undefined)?.code
  const isErrno = typeof code === 'string' && /^(E[A-Z]+|ERR_[A-Z_]+|UV_)/.test(code)
  const internal = isErrno || error instanceof TypeError || error instanceof RangeError
  if (internal) {
    eventLog('warn', 'internal-failure', error instanceof Error ? error.message : String(error))
    return { code: 'internal', status: 500, message: 'internal error' }
  }
  return { code: 'invalid_input', status: 400, message: error instanceof Error ? error.message : String(error) }
}

export interface RouteContext {
  req: IncomingMessage
  res: ServerResponse
  params: Readonly<Record<string, string>>
  query: URLSearchParams
  body: unknown
  url: URL
}

export interface Route {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE'
  path: string
  handler: (context: RouteContext) => Promise<unknown> | unknown
}

export interface RouterOptions {
  // The table can be a getter: the handler registers synchronously while the table becomes ready at runtime.
  routes: readonly Route[] | (() => readonly Route[])
  isWritable: () => boolean
  ownerHint: () => string
  onRead?: () => Promise<void>
  awaitReady?: () => Promise<void>
  // The table uses prefix-relative paths; strip the mount prefix before matching.
  stripPrefix?: string
  /** DSH Connection guard; required for Web registrations, optional in unit tests. */
  connection?: ConnectionGuard
}

export interface RouteResult {
  status: number
  value: unknown
}

function isRouteResult(value: unknown): value is RouteResult {
  return typeof value === 'object' && value !== null && 'status' in value && 'value' in value
}

function urlOf(req: IncomingMessage): URL {
  return new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`)
}

function isRead(req: IncomingMessage): boolean {
  return req.method === 'GET' || req.method === 'HEAD'
}

/**
 * Adapt one Castboard route to spellbook's route contract. Authentication, body parsing,
 * path matching and error fallback all stay inside `createJsonRouter`; this adapter only
 * adds Castboard's lease/read hooks and `{ok,value}` envelope.
 */
function adaptRoute(route: Route, options: RouterOptions): JsonRouterRoute {
  return {
    method: route.method,
    path: route.path,
    handler: async context => {
      await options.awaitReady?.()

      if (isRead(context.request)) {
        try {
          await options.onRead?.()
        } catch (error) {
          eventLog('warn', 'readonly-sync-failed', error instanceof Error ? error.message : String(error))
        }
      } else if (!options.isWritable()) {
        throw new HttpFailure('forbidden', `read-only: ${options.ownerHint()}`, 403)
      }

      const url = urlOf(context.request)
      const value = await route.handler({
        req: context.request,
        res: context.response,
        params: context.params,
        query: url.searchParams,
        body: context.body,
        url,
      })
      if (value === undefined || context.response.writableEnded) return
      if (isRouteResult(value)) sendOk(context.response, value.value, value.status)
      else sendOk(context.response, value)
    },
  }
}

export function createRouter(options: RouterOptions): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return (req, res) => {
    // Defense in depth: enforce DSH's canonical gate here even if an older
    // spellbook build does not know the `connection` option yet.
    const rejection = options.connection?.requestRejection(req)
    if (rejection !== undefined) {
      res.statusCode = rejection
      res.end()
      return Promise.resolve()
    }

    // The table is a getter because routes are assembled after the runtime is ready.
    // Rebuild the thin spellbook router per request so a late table is visible; route
    // compilation itself stays in the SDK.
    const table = typeof options.routes === 'function' ? options.routes() : options.routes
    const trustedHosts = (process.env.DSH_CASTBOARD_TRUSTED_HOSTS ?? '')
      .split(',')
      .map(entry => entry.trim())
      .filter(entry => entry !== '')
    const handler = createSpellbookRouter({
      prefix: options.stripPrefix ?? '',
      trust: 'browser',
      ...(trustedHosts.length > 0 ? { trustedHosts } : {}),
      maxBytes: MAX_BODY_BYTES,
      requireJsonContentType: false,
      ...(options.connection !== undefined ? { connection: options.connection } : {}),
      routes: table.map(route => adaptRoute(route, options)),
      onNotFound: response => sendFail(response, 'not_found', 'no such endpoint', 404),
      onMethodNotAllowed: (response, allow) => {
        response.setHeader('allow', allow)
        sendFail(response, 'invalid_input', 'method not allowed', 405)
      },
      onError: (response, error) => {
        const failure = toFailure(error)
        sendFail(response, failure.code, failure.message, failure.status)
      },
    })
    return handler(req, res)
  }
}

export function matchPath(pattern: string, pathname: string): Record<string, string> | undefined {
  const patternParts = pattern.split('/').filter(part => part !== '')
  const pathParts = pathname.split('/').filter(part => part !== '')
  if (patternParts.length !== pathParts.length) return undefined
  const params: Record<string, string> = {}
  for (let index = 0; index < patternParts.length; index++) {
    const expected = patternParts[index]
    const actual = pathParts[index]
    if (expected === undefined || actual === undefined) return undefined
    if (expected.startsWith(':')) params[expected.slice(1)] = decodeURIComponent(actual)
    else if (expected !== actual) return undefined
  }
  return params
}
