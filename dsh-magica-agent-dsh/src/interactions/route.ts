/**
 * Host-side HTTP surface: 1 GET + 3 POST, with request body validation, error code mapping, and a cross-site gate.
 *
 * Handler order rule (field validation **before** ownership validation: a bad request gets 400, not 403, so session ownership does not leak):
 * `requireString` (400) → `allowSession` (403) → payload validation (400) → `settle` (200/404/409/400).
 *
 * @module dsh-magica-agent-dsh/interactions/route
 */

import type { ServerResponse } from 'node:http'
import {
  createJsonRouter,
  HttpRouteError,
  type JsonRouterConnection,
  type JsonRouterRoute,
} from '../core/router.ts'
import { answerApproval } from '../sessions/approval.ts'
import { answerQuestion, cancelQuestion } from '../sessions/questions.ts'
import { collectPendingInteractions } from './collect.ts'
import { isMagicaSession, type InteractionHostFace } from './ownership.ts'
import {
  INTERACTION_PREFIX,
  type AnswerApprovalBody,
  type InteractionAnswerItem,
  type InteractionEnvelope,
} from '../shared/interaction.ts'

/** Request body limit (a set of answers or one decision needs only a few hundred bytes). */
export const MAX_BODY_BYTES = 64 * 1024

/** Handler options. */
export interface InteractionHandlerOptions {
  /** Mount prefix; **must match the `path` passed to `webServer.register`**. */
  prefix?: string
  /** Ledger directory override (must match the facade). */
  storeDir?: string
  /**
   * Whether mutation endpoints require strict same-origin.
   *
   * **Default `true`**: if a local script on this machine could POST
   * `/interactions/approval/answer` without an Origin, that would amount to approving
   * privileged tool calls with zero credentials (the same surface's `GET` freely gives
   * sessionId and pending ids, forming a complete exploit chain). Explicitly pass `false`
   * when local tools without an Origin really must be allowed.
   */
  strictMutations?: boolean
  /**
   * **Additional** Host header allowlist (loopback is always allowed, see `isTrustedHost`).
   * Add the public Host when deployed behind a domain/reverse proxy.
   */
  trustedHosts?: readonly string[]
  /** DSH Connection auth surface; if passed, `requestRejection` is authoritative. */
  connection?: JsonRouterConnection
}

interface RouterContextLike {
  readonly request: { url?: string; headers: Record<string, string | string[] | undefined> }
  readonly response: ServerResponse
  query(key: string): string | null
  readonly body: Readonly<Record<string, unknown>>
}

function ok(response: ServerResponse, value: unknown, status = 200): void {
  // Consistent with fail(): silently return if headers are sent; never raise ERR_HTTP_HEADERS_SENT (aborts the request in production)
  if (response.headersSent) return
  const envelope: InteractionEnvelope<unknown> = { ok: true, value }
  response.writeHead(status, { 'cache-control': 'no-store', 'content-type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(envelope))
}

function fail(response: ServerResponse, status: number, code: string, message: string): void {
  if (response.headersSent) return
  const envelope: InteractionEnvelope<never> = { ok: false, error: { code, message } }
  response.writeHead(status, { 'cache-control': 'no-store', 'content-type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(envelope))
}

function toFail(response: ServerResponse, error: unknown): void {
  if (error instanceof HttpRouteError) {
    fail(response, error.status, error.code, error.message)
    return
  }
  fail(response, 500, 'internal', `interaction route failed: ${error instanceof Error ? error.message : String(error)}`)
}

function requireString(
  context: RouterContextLike,
  key: string,
  label: string,
): string | null {
  const value = context.body[key]
  if (typeof value !== 'string' || value.trim() === '') {
    fail(context.response, 400, 'invalid_input', `${label} is required`)
    return null
  }
  return value
}

function readAnswers(context: RouterContextLike): InteractionAnswerItem[] | null {
  const raw = context.body['answers']
  if (!Array.isArray(raw) || raw.length === 0) {
    fail(context.response, 400, 'invalid_input', 'answers must be a non-empty array')
    return null
  }
  const answers: InteractionAnswerItem[] = []
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) {
      fail(context.response, 400, 'invalid_input', 'each answer must be an object')
      return null
    }
    const candidate = item as { id?: unknown; selected?: unknown; custom?: unknown }
    if (typeof candidate.id !== 'string' || candidate.id === '') {
      fail(context.response, 400, 'invalid_input', 'each answer needs a question id')
      return null
    }
    if (!Array.isArray(candidate.selected) || candidate.selected.some((entry) => typeof entry !== 'string')) {
      fail(context.response, 400, 'invalid_input', `answer "${candidate.id}": selected must be string[]`)
      return null
    }
    const answer: InteractionAnswerItem = {
      id: candidate.id,
      selected: candidate.selected as string[],
    }
    if (typeof candidate.custom === 'string' && candidate.custom.trim() !== '') answer.custom = candidate.custom
    answers.push(answer)
  }
  return answers
}

function allowSession(
  host: InteractionHostFace,
  context: RouterContextLike,
  sessionId: string,
  storeDir?: string,
): boolean {
  if (isMagicaSession(host, sessionId, storeDir)) return true
  fail(
    context.response,
    403,
    'forbidden',
    'this interaction surface only serves sessions created through this SDK',
  )
  return false
}

function settle(context: RouterContextLike, result: string): void {
  switch (result) {
    case 'answered':
    case 'cancelled':
      ok(context.response, { result })
      return
    case 'not-found':
      fail(
        context.response,
        404,
        'not_found',
        'this interaction is already settled, timed out, or its session ended',
      )
      return
    case 'session-gone':
      fail(
        context.response,
        409,
        'invalid_transition',
        'the session holding this interaction is no longer answerable',
      )
      return
    case 'invalid-answer':
      // Wrong shape (missing id / id not in this request / selected not a string array): give the user
      // readable text instead of splicing the internal result code verbatim into the message
      // (the message ladder in d.md:437-443)
      fail(
        context.response,
        400,
        'invalid_input',
        'answers do not match the pending questions: each answer needs a known id and a string array `selected`',
      )
      return
    default:
      fail(context.response, 400, 'invalid_input', `the interaction was not answered: ${result}`)
  }
}

/**
 * Four-row route table (for direct assembly or to hand to the router).
 * @param host - Host face.
 * @param options - Prefix / ledger / strict same-origin.
 */
export function interactionRoutes(
  host: InteractionHostFace,
  options: InteractionHandlerOptions = {},
): JsonRouterRoute[] {
  const storeDir = options.storeDir
  const strict = options.strictMutations !== false

  const list = (context: RouterContextLike): void => {
    const raw = context.query('sessionId')
    const sessionId = raw === null || raw === '' ? undefined : raw
    const items = collectPendingInteractions(host, {
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(storeDir !== undefined ? { storeDir } : {}),
    })
    ok(context.response, { items })
  }

  const answer = (context: RouterContextLike): void => {
    const sessionId = requireString(context, 'sessionId', 'sessionId')
    if (sessionId === null) return
    const questionId = requireString(context, 'questionId', 'questionId')
    if (questionId === null) return
    if (!allowSession(host, context, sessionId, storeDir)) return
    const answers = readAnswers(context)
    if (answers === null) return
    settle(context, answerQuestion(sessionId, questionId, { answers }))
  }

  const cancel = (context: RouterContextLike): void => {
    const sessionId = requireString(context, 'sessionId', 'sessionId')
    if (sessionId === null) return
    const questionId = requireString(context, 'questionId', 'questionId')
    if (questionId === null) return
    if (!allowSession(host, context, sessionId, storeDir)) return
    settle(context, cancelQuestion(sessionId, questionId))
  }

  const decide = (context: RouterContextLike): void => {
    const sessionId = requireString(context, 'sessionId', 'sessionId')
    if (sessionId === null) return
    const approvalId = requireString(context, 'approvalId', 'approvalId')
    if (approvalId === null) return
    if (!allowSession(host, context, sessionId, storeDir)) return
    const decision = context.body['decision']
    if (decision !== 'allowed-once' && decision !== 'rejected') {
      fail(context.response, 400, 'invalid_input', "decision must be 'allowed-once' or 'rejected'")
      return
    }
    settle(context, answerApproval(sessionId, approvalId, decision))
  }

  const guard = (handler: (context: RouterContextLike) => void) => (context: RouterContextLike): void => {
    if (!strict) {
      handler(context)
      return
    }
    // Strict same-origin: browser POSTs always carry Origin, so enabling this does not break the page
    const origin = context.request.headers['origin']
    const hostHeader = context.request.headers['host']
    if (typeof origin !== 'string' || typeof hostHeader !== 'string') {
      fail(context.response, 403, 'forbidden', 'same-origin request required')
      return
    }
    let sameByHost = false
    try {
      sameByHost = new URL(origin).host === hostHeader
    } catch {
      sameByHost = false
    }
    if (!sameByHost) {
      fail(context.response, 403, 'forbidden', 'same-origin request required')
      return
    }
    handler(context)
  }

  return [
    { method: 'GET', path: '/interactions', handler: (context) => list(context) },
    { method: 'POST', path: '/interactions/question/answer', handler: guard(answer) },
    { method: 'POST', path: '/interactions/question/cancel', handler: guard(cancel) },
    { method: 'POST', path: '/interactions/approval/answer', handler: guard(decide) },
  ]
}

/**
 * Create a handler that can be passed to `webServer.register({ kind: 'prefix', path, handler })`.
 * @param host - Host face.
 * @param options - Prefix / ledger / strict same-origin.
 */
export function createInteractionHandler(
  host: InteractionHostFace,
  options: InteractionHandlerOptions = {},
): (request: never, response: ServerResponse) => Promise<void> {
  return createJsonRouter({
    prefix: options.prefix ?? INTERACTION_PREFIX,
    trust: 'browser',
    maxBytes: MAX_BODY_BYTES,
    onError: toFail,
    onNotFound: (response) => {
      fail(response, 404, 'not_found', 'no such interaction endpoint')
    },
    ...(options.trustedHosts !== undefined ? { trustedHosts: options.trustedHosts } : {}),
    ...(options.connection !== undefined ? { connection: options.connection } : {}),
    routes: interactionRoutes(host, options),
  }) as unknown as (request: never, response: ServerResponse) => Promise<void>
}

export type { AnswerApprovalBody }
