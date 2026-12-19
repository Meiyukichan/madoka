/**
 * Question takeover: isomorphic to approval, with three key differences (copying approval will bite):
 * ① **Failures always reject** (approval resolves with a closed set)—otherwise `ask_user_question` treats an empty answer as a normal result;
 * ② `request.agent` is **optional**—an unrecognized session can only `next()`;
 * ③ Questions have **no** audit event—so we record our own `question.*` diagnostic logs.
 *
 * @module dsh-magica-agent-dsh/sessions/questions
 */

import { randomUUID } from 'node:crypto'
import { createEventLogger, type EventLogger } from '../core/logger.ts'
import { manageWaterfallListener } from './core.ts'
import { serviceOf } from '../shared/dsh.ts'
import {
  WATERFALL_TAKEOVER,
  emitInteractionChanged,
  type InteractionAnswerItem,
  type InteractionQuestion,
  type PendingInteractionRecord,
} from '../shared/interaction.ts'
import type { AskUserQuestionAnswer, AskUserQuestionRequestEvent } from '@deepseek-ai/dsh-user-questions/types'
import type { DshContextLike } from '../shared/dsh.ts'

/** Pending question. */
export interface PendingQuestion {
  id: string
  questions: InteractionQuestion[]
  since: number
}

/** Answer result (no `invalid-outcome`: the answer shape is passed through to dsh as-is). */
export type QuestionAnswerResult = 'answered' | 'cancelled' | 'not-found' | 'session-gone' | 'invalid-answer'

/** Error codes (a subset of dsh's `UserQuestionError`). */
export type QuestionErrorCode = 'ASK_ABORTED' | 'ASK_CANCELLED' | 'NO_PROVIDER'

/** Takeover options. */
export interface QuestionAnswererOptions {
  timeoutMs?: number
}

interface PendingEntry {
  readonly id: string
  readonly questions: InteractionQuestion[]
  readonly since: number
  settleAnswer: (answer: AskUserQuestionAnswer) => void
  settleCancel: () => void
  settleAbort: () => void
}

interface Bridge {
  readonly sessionId: string
  readonly pending: Map<string, PendingEntry>
}

const bridges = new Map<string, Bridge>()

/** Log directory name: a single-segment package name (events are distinguished by `question.*`; no extra subdirectory). */
const LOG_PLUGIN = 'dsh-magica-spellbook'

let sharedLogger: EventLogger | null = null
let loggerOverride: EventLogger | null = null
let activeAnswerers = 0
/**
 * The log root resolved when the first listener is installed.
 *
 * The shared instance is reclaimed when the last listener is removed; the next rebuild has no ctx
 * (`eventLog` takes no arguments) and can only fall back to the default strategy—in practice it
 * lands elsewhere and the original log file stops growing, which is effectively no log for debugging.
 * The root is a process-level fact: remember it and reuse it on rebuild.
 */
let logRoot: string | undefined

/** Resolve the log root via the host's `dshHomePath`; if unavailable, leave it to the logger's default (`$DSH_HOME`). */
function logRootFrom(ctx: unknown): string | undefined {
  const home = serviceOf<(...segments: string[]) => string>(ctx, 'dshHomePath')
  if (typeof home !== 'function') return undefined
  try {
    const resolved = home('logs', LOG_PLUGIN)
    return typeof resolved === 'string' && resolved !== '' ? resolved : undefined
  } catch {
    return undefined
  }
}

/** Pin the log instance under the host home on first install (rather than relying only on process env vars). */
function ensureLogger(ctx: unknown): void {
  // ctx is always present when installing a listener: re-resolve so profile/home switches are followed.
  const resolved = logRootFrom(ctx)
  if (resolved !== undefined) logRoot = resolved
  if (loggerOverride !== null || sharedLogger !== null) return
  sharedLogger = createEventLogger(LOG_PLUGIN, logRoot)
}

function eventLog(): EventLogger {
  if (loggerOverride !== null) return loggerOverride
  sharedLogger ??= createEventLogger(LOG_PLUGIN, logRoot)
  return sharedLogger
}

function logInteraction(event: string, detail: Record<string, unknown>): void {
  try {
    eventLog().logEvent('info', event, JSON.stringify(detail))
  } catch {
    // logging must not affect the main flow
  }
}

/** Override the log instance (tests / host customization). */
export function setInteractionLogger(logger: EventLogger | null): void {
  loggerOverride = logger
}

/** Reclaim the shared log instance (called automatically when the reference count reaches zero). */
export function disposeInteractionLogger(): void {
  const current = sharedLogger
  sharedLogger = null
  if (current !== null) {
    try {
      current.dispose()
    } catch {
      // already reclaimed
    }
  }
}

function retainLogger(): void {
  activeAnswerers += 1
}

function releaseLogger(): void {
  activeAnswerers = Math.max(0, activeAnswerers - 1)
  if (activeAnswerers === 0) disposeInteractionLogger()
}

/** Duck-type dsh's `UserQuestionError` (no runtime class import, keeping zero runtime dependencies). */
function questionError(message: string, code: QuestionErrorCode): Error {
  const error = new Error(message) as Error & { code: string }
  error.name = 'UserQuestionError'
  error.code = code
  return error
}

/** The fields we care about in the request payload are all fields of dsh's `AskUserQuestionRequestEvent`. */

/**
 * Flatten a dsh request into the shape sent down in the list: add the derived `wait*` fields per question.
 * @param request - dsh's `user-questions/request` payload.
 * @returns One entry per question (invalid id / prompt text are skipped).
 */
function normalizeQuestions(request: AskUserQuestionRequestEvent): InteractionQuestion[] {
  const waitCallId = request.wait?.callId === undefined ? undefined : String(request.wait.callId)
  const waitTimed = request.wait?.timed === true ? true : undefined
  const out: InteractionQuestion[] = []
  for (const item of request.questions) {
    if (item.id === '' || item.question === '') continue
    const normalized: InteractionQuestion = { ...item }
    if (waitCallId !== undefined) normalized.waitCallId = waitCallId
    if (waitTimed === true) normalized.waitTimed = true
    out.push(normalized)
  }
  return out
}

function toPending(entry: PendingEntry): PendingQuestion {
  // Shallow-copy each item: copying only the array would leave elements shared with the held request
  return {
    id: entry.id,
    questions: entry.questions.map((question) => ({ ...question })),
    since: entry.since,
  }
}

function bridgeFor(sessionId: string): Bridge {
  let bridge = bridges.get(sessionId)
  if (bridge === undefined) {
    bridge = { sessionId, pending: new Map() }
    bridges.set(sessionId, bridge)
  }
  return bridge
}

/** Install a human takeover (reinstalling first aborts all pending items of the old bridge with `ASK_ABORTED`). */
export function installQuestionAnswerer(
  ctx: unknown,
  sessionId: string,
  options: QuestionAnswererOptions = {},
): () => void {
  const key = String(sessionId)
  const previous = bridges.get(key)
  if (previous !== undefined) {
    for (const entry of [...previous.pending.values()]) entry.settleAbort()
    previous.pending.clear()
  }
  const bridge = bridgeFor(key)
  let uninstalled = false
  ensureLogger(ctx)
  retainLogger()
  logInteraction('question.install', { sessionId: key })

  const hold = (request: AskUserQuestionRequestEvent): Promise<AskUserQuestionAnswer> => {
    const questions = normalizeQuestions(request)
    const signal = request.signal
    const id = randomUUID()
    const since = Date.now()
    logInteraction('question.asked', {
      sessionId: key,
      id,
      questions: questions.map((question) => ({
        id: question.id,
        question: question.question,
        options: question.options?.map((option) => option.label),
        multiSelect: question.multiSelect,
        intent: question.intent?.kind,
      })),
    })

    if (signal?.aborted === true) {
      logInteraction('question.aborted', { sessionId: key, id, reason: 'already-aborted' })
      return Promise.reject(questionError('ask_user_question was aborted before the user answered', 'ASK_ABORTED'))
    }

    const record: PendingInteractionRecord = {
      kind: 'question',
      id,
      sessionId: key,
      since,
      questions: questions.map(question => ({ ...question })),
    }

    return new Promise<AskUserQuestionAnswer>((resolve, reject) => {
      let done = false
      let timer: ReturnType<typeof setTimeout> | undefined

      const settle = (finish: () => void, event: string): void => {
        if (done) return
        done = true
        if (timer !== undefined) clearTimeout(timer)
        try {
          signal?.removeEventListener('abort', onAbort)
        } catch {
          // already removed
        }
        bridge.pending.delete(id)
        const outcome = event === 'question.answered'
          ? 'answered'
          : event === 'question.cancelled'
            ? 'cancelled'
            : event === 'question.aborted'
              ? 'aborted'
              : 'unknown'
        emitInteractionChanged(ctx, { action: 'removed', item: record, outcome })
        logInteraction(event, { sessionId: key, id, waitedMs: Date.now() - since })
        finish()
      }

      const onAbort = (): void => {
        settle(
          () => reject(questionError('ask_user_question was aborted before the user answered', 'ASK_ABORTED')),
          'question.aborted',
        )
      }

      if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
        timer = setTimeout(onAbort, options.timeoutMs)
        timer.unref?.()
      }
      try {
        signal?.addEventListener('abort', onAbort, { once: true })
      } catch {
        // only timeout / uninstall remain
      }

      bridge.pending.set(id, {
        id,
        questions,
        since,
        settleAnswer: (answer) => {
          settle(() => resolve({ answers: answer.answers ?? [] }), 'question.answered')
        },
        settleCancel: () => {
          settle(
            () => reject(questionError('the user cancelled ask_user_question', 'ASK_CANCELLED')),
            'question.cancelled',
          )
        },
        settleAbort: onAbort,
      })
      emitInteractionChanged(ctx, { action: 'added', item: record })
    })
  }

  return withLoggerRef(
    manageWaterfallListener(
      ctx,
      `magica:questions(${key})`,
      () =>
        (ctx as DshContextLike).on(
          'user-questions/request',
          (request: AskUserQuestionRequestEvent, next: () => Promise<AskUserQuestionAnswer>) => {
            if (uninstalled) return next()
            const owner = request.agent?.session?.id
            if (owner === undefined || String(owner) !== key) return next()
            return hold(request)
          },
          WATERFALL_TAKEOVER,
        ),
      () => {
        uninstalled = true
        for (const entry of [...bridge.pending.values()]) entry.settleAbort()
        if (bridges.get(key) === bridge) bridges.delete(key)
      },
    ),
  )
}

/**
 * fail-fast takeover: always reject `NO_PROVIDER`.
 *
 * Why we cannot `return next()`: after `next()`, the remote bridge holds the request waiting
 * for a browser, and dsh's built-in `noAnswerer` is never reached.
 */
export function installFailFastQuestionAnswerer(ctx: unknown, sessionId: string): () => void {
  const key = String(sessionId)
  let uninstalled = false
  ensureLogger(ctx)
  retainLogger()
  return withLoggerRef(
    manageWaterfallListener(
      ctx,
      `magica:questions(${key})`,
      () =>
        (ctx as DshContextLike).on(
          'user-questions/request',
          (request: AskUserQuestionRequestEvent, next: () => Promise<AskUserQuestionAnswer>) => {
            if (uninstalled) return next()
            const owner = request.agent?.session?.id
            if (owner === undefined || String(owner) !== key) return next()
            logInteraction('question.fail-fast', {
              sessionId: key,
              questions: (request.questions ?? []).map((item) => item.id),
            })
            return Promise.reject(
              questionError(
                'no user-questions answerer accepted the request (this session does not accept human input)',
                'NO_PROVIDER',
              ),
            )
          },
          WATERFALL_TAKEOVER,
        ),
      () => {
        uninstalled = true
        logInteraction('question.uninstall', { sessionId: key })
      },
    ),
  )
}

function withLoggerRef(uninstall: () => void): () => void {
  let released = false
  return () => {
    if (!released) {
      released = true
      releaseLogger()
    }
    uninstall()
  }
}

/**
 * Validate the answer shape and return an error message (`null` = valid).
 *
 * Why validate in the library (rather than trusting the HTTP layer only): `answerQuestion` is a
 * public API, and settling hands the object directly to the held tool. With a wrong shape, the
 * error surfaces much later as "the model received malformed answers", which is very hard to
 * trace; reject it on the spot here, and the HTTP layer maps it to 400 `invalid_input`.
 */
function validateAnswers(
  questions: readonly InteractionQuestion[],
  answer: unknown,
): string | null {
  if (typeof answer !== 'object' || answer === null) return 'answer must be an object'
  const answers = (answer as { answers?: unknown }).answers
  if (!Array.isArray(answers)) return 'answers must be an array'
  const known = new Set(questions.map((question) => question.id))
  const seen = new Set<string>()
  for (const [index, item] of answers.entries()) {
    if (typeof item !== 'object' || item === null) return `answers[${index}] must be an object`
    const candidate = item as { id?: unknown; selected?: unknown; custom?: unknown }
    if (typeof candidate.id !== 'string' || candidate.id === '') {
      return `answers[${index}].id must be a non-empty string`
    }
    if (!known.has(candidate.id)) return `answers[${index}].id "${candidate.id}" is not one of the pending questions`
    if (seen.has(candidate.id)) return `answers[${index}].id "${candidate.id}" is answered twice`
    seen.add(candidate.id)
    if (!Array.isArray(candidate.selected) || candidate.selected.some((value) => typeof value !== 'string' || value === '')) {
      return `answers[${index}].selected must be an array of non-empty strings`
    }
    if (candidate.custom !== undefined && typeof candidate.custom !== 'string') {
      return `answers[${index}].custom must be a string`
    }
  }
  return null
}

/** Settle a question (the whole answer set is returned at once). */
export function answerQuestion(
  sessionId: string,
  questionId: string,
  answer: AskUserQuestionAnswer,
): QuestionAnswerResult {
  const bridge = bridges.get(String(sessionId))
  if (bridge === undefined) return 'session-gone'
  const entry = bridge.pending.get(questionId)
  if (entry === undefined) return 'not-found'
  if (validateAnswers(entry.questions, answer) !== null) return 'invalid-answer'
  entry.settleAnswer(answer)
  return 'answered'
}

/** The user declines to answer (reject `ASK_CANCELLED`, **not** resolve with an empty answer). */
export function cancelQuestion(sessionId: string, questionId: string): QuestionAnswerResult {
  const bridge = bridges.get(String(sessionId))
  if (bridge === undefined) return 'session-gone'
  const entry = bridge.pending.get(questionId)
  if (entry === undefined) return 'not-found'
  entry.settleCancel()
  return 'cancelled'
}

/** List all pending questions (ascending by `since`). */
export function listPendingQuestions(sessionId?: string): Array<PendingQuestion & { sessionId: string }> {
  const out: Array<PendingQuestion & { sessionId: string }> = []
  for (const [key, bridge] of bridges) {
    if (sessionId !== undefined && key !== String(sessionId)) continue
    for (const entry of bridge.pending.values()) out.push({ ...toPending(entry), sessionId: key })
  }
  return out.sort((a, b) => a.since - b.since)
}

/** Pending question snapshot for a single session. */
export function snapshotPendingQuestions(sessionId: string): PendingQuestion[] {
  const bridge = bridges.get(String(sessionId))
  if (bridge === undefined) return []
  return [...bridge.pending.values()].map(toPending).sort((a, b) => a.since - b.since)
}

/** Drop all takeover state (for tests / diagnostics). */
export function resetQuestions(): void {
  for (const bridge of bridges.values()) {
    for (const entry of [...bridge.pending.values()]) entry.settleAbort()
  }
  bridges.clear()
  activeAnswerers = 0
  disposeInteractionLogger()
}
