/**
 * DSH native question source: imp is the answerer itself, not relying on castboard / agent-dsh.
 *
 * Why not read the projection: the `userQuestions` projection only records **timed** mode
 * questions (`active` is always empty when `timed: false`), and assistants use blocking mode, so
 * it cannot be read.
 *
 * The correct entry point is the waterfall event `user-questions/request`: returning an answer
 * claims it; calling `next()` yields to the next answerer. imp claims only **assistant (IM)
 * sessions**, passing the rest through; when someone already took over, this listener is never
 * called, so it naturally does not conflict with agent-dsh.
 *
 * @module dsh-magica-castboard/host/imp/interactions/native-source
 */
import type { InteractionClient, InteractionQuestion, InteractionRecord } from './bridge.ts'
import { claimWaterfallOnScopes } from './scopes.ts'

interface NativeQuestionItem {
  readonly id: string
  readonly question: string
  readonly header?: string
  readonly detail?: string
  readonly options?: readonly { readonly label: string; readonly description?: string }[]
  readonly multiSelect?: boolean
}

interface NativeRequest {
  readonly questions: readonly NativeQuestionItem[]
  readonly agent?: { readonly session?: { readonly id?: string } }
  /** DSH cancels a pending question through this signal; the answerer must observe it. */
  readonly signal?: AbortSignal
}

/**
 * The error shape DSH's `restoreUserQuestionError` recognises.
 *
 * A plain `Error('cancelled')` reaches the tool layer as an anonymous failure instead of a
 * structured "the question was cancelled" result.
 */
function questionError(code: string, message: string): Error {
  const error = new Error(message) as Error & { code: string }
  error.name = 'UserQuestionError'
  error.code = code
  return error
}

interface NativeAnswer {
  readonly answers: readonly { readonly id: string; readonly selected: string[]; readonly custom?: string }[]
}

/** Waterfall listener signature for `user-questions/request`. */
type QuestionListener = (request: NativeRequest, next: () => Promise<NativeAnswer>) => Promise<NativeAnswer>

interface Pending {
  readonly id: string
  readonly sessionId: string
  readonly since: number
  readonly questions: readonly InteractionQuestion[]
  readonly settle: (answer: NativeAnswer) => void
  readonly fail: (error: Error) => void
}

export interface NativeClientOptions {
  /** Take over only these sessions (assistant sessions); other sessions pass through to the next answerer. */
  readonly sessionIds: () => readonly string[]
  readonly now?: () => number
  readonly log?: (level: 'info' | 'warn', event: string, detail: string) => void
}

const PREFIX = 'native:'

function encodeId(sessionId: string, callId: string): string {
  return `${PREFIX}${sessionId}:${callId}`
}

export interface NativeQuestionSource {
  readonly client: InteractionClient
  /**
   * Mount question takeover on a session's **agent scope** (primary path).
   *
   * Events are scope-filtered (`ctx.waterfall(scopeTarget(agent, agent), ...)`), so only listeners
   * within scope reliably receive them — agent-dsh also mounts on the agent scope. Call once when
   * the session appears; idempotent.
   *
   * @returns Whether this call newly mounted it.
   */
  attach(sessionId: string, agentCtx: unknown): boolean
  /**
   * Mount the same takeover on the **root scope** (fallback).
   *
   * The agent-scope copy has a timing gap: a question sent before imp sees the session arrives
   * before it is mounted. The root scope exists from the start and plugs that gap. Waterfall
   * semantics keep it safe — once the earlier listener returns an answer, the later one is never
   * called, so two listeners never double-claim or both answer.
   *
   * @returns Whether it mounted (false when the host ctx does not support `on`).
   */
  attachGlobal(ctx: unknown): boolean
  dispose(): void
}

/**
 * Mount question takeover and return the source used by the interaction bridge.
 *
 * @param options - Assistant session list, log, clock.
 * @returns Interaction source (with attach / dispose).
 */
export function createNativeQuestionSource(options: NativeClientOptions): NativeQuestionSource {
  const now = options.now ?? (() => Date.now())
  const log = options.log
  const pending = new Map<string, Pending>()
  const claimed = new Map<string, number>()
  const watched = new Map<string, () => void>()
  /** Root-scope fallback listener (mounted once). */
  let globalOff: (() => void) | undefined
  let disposed = false

  const isAssistantSession = (sessionId: string): boolean => options.sessionIds().includes(sessionId)

  const claims = claimWaterfallOnScopes({
    event: 'user-questions/request',
    sessionIds: options.sessionIds,
    sessionOf: request => (request as NativeRequest | undefined)?.agent?.session?.id,
    log,
    handle: async (request, _next, sessionId) => {
      const message = request as NativeRequest
      // Blocking questions have no callId: use "session + sequence" as a stable id, registered once per batch.
      const seq = (claimed.get(sessionId) ?? 0) + 1
      claimed.set(sessionId, seq)
      const id = encodeId(sessionId, String(seq))
      const questions: InteractionQuestion[] = message.questions.map(item => ({
        id: item.id,
        question: item.question,
        ...(item.options === undefined ? {} : { options: item.options }),
        ...(item.multiSelect === undefined ? {} : { multiSelect: item.multiSelect }),
      }))
      log?.('info', 'native-question-claimed', `${sessionId}: ${String(questions.length)} 个问题`)
      return await new Promise<NativeAnswer>((resolve, reject) => {
        // DSH aborts the request signal when the turn is cancelled or disposed. Without this
        // the entry stays pending (and on the card / board) for the whole TTL, and an answer
        // settles a promise nobody awaits.
        const onAbort = (): void => {
          if (!pending.has(id)) return
          pending.delete(id)
          log?.('info', 'native-question-aborted', id)
          reject(questionError('ASK_ABORTED', 'the question was cancelled because its turn ended'))
        }
        const detach = (): void => { message.signal?.removeEventListener('abort', onAbort) }
        pending.set(id, {
          id,
          sessionId,
          since: now(),
          questions,
          settle: value => {
            detach()
            pending.delete(id)
            resolve(value)
          },
          fail: error => {
            detach()
            pending.delete(id)
            reject(error)
          },
        })
        if (message.signal?.aborted === true) onAbort()
        else message.signal?.addEventListener('abort', onAbort, { once: true })
      })
    },
  })

  const client: InteractionClient = {
    owns: id => id.startsWith(PREFIX),

    async list() {
      return [...pending.values()].map(entry => ({
        kind: 'question' as const,
        id: entry.id,
        sessionId: entry.sessionId,
        since: entry.since,
        questions: entry.questions,
      })) satisfies InteractionRecord[]
    },

    async answerApproval(id) {
      throw new Error(`native questions source cannot answer approval ${id}`)
    },

    async answerQuestion(id, answer, selected) {
      const entry = pending.get(id)
      if (entry === undefined) throw new Error(`question ${id} is no longer pending`)
      // Native requires "each question answered exactly once": the user's choice goes on the first
      // question (chat cards present one question), and the rest get an empty selection instead of
      // fabricated answers.
      entry.settle({
        answers: entry.questions.map((item, index) => (index === 0
          ? {
              id: item.id ?? '',
              selected: [...(selected ?? [])],
              ...((answer ?? '') === '' ? {} : { custom: answer }),
            }
          : { id: item.id ?? '', selected: [] })),
      })
      log?.('info', 'native-question-answered', id)
    },

    async cancelQuestion(id) {
      pending.get(id)?.fail(questionError('ASK_CANCELLED', 'the question was cancelled'))
    },
  }

  return {
    client,
    attach: claims.attach,
    attachGlobal: claims.attachGlobal,

    dispose() {
      for (const entry of [...pending.values()]) entry.fail(new Error('imp is shutting down'))
      pending.clear()
      claims.dispose()
    },
  }
}
