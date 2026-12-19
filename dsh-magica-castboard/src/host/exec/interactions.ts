/**
 * Pending interactions (approvals / questions): expose spellbook's pending interactions
 * to the board and accept answers.
 *
 * Ownership rule: **the session ledger is the only credential**; no in-process shadow
 * table is built — pending interactions survive a process restart and are rediscovered
 * through `listPending*`. No timeout is applied (the user handles them in the UI).
 *
 * @module dsh-magica-castboard/host/exec/interactions
 */
import { eventLog } from '../shared/event-log.ts'
import type { PendingInteractionRecord } from '../model.ts'
import type { InteractionQuestionAnswerItem } from '../../shared/interaction-protocol.ts'

export type InteractionKind = 'approval' | 'question'

/**
 * Id prefix for external sources (assistant host).
 *
 * The claimant includes it when minting the id; here it routes the answer back to the claimant
 * instead of spellbook's face.
 */
export const EXTERNAL_ID_PREFIX = 'native:'

/** Close result; `answered` means someone answered, but whether it is applied still depends on the source host. */
export type InteractionOutcome = 'answered' | 'cancelled' | 'expired' | 'reporting_disabled' | 'unknown'

/** Whether `refresh` succeeded; on `ok:false` the caller must skip the whole tick and must not treat the old cache as "no pending". */
export interface InteractionRefresh {
  items: readonly PendingInteraction[]
  ok: boolean
}

export interface PendingInteraction {
  id: string
  kind: InteractionKind
  sessionId: string
  /** Optional card the interaction is attached to. */
  taskId?: string
  title: string
  /** Approvals: what would run; questions: the question body. */
  body: string
  options?: readonly string[]
  /** Full option rows, including descriptions. */
  optionDetails?: readonly { label: string; description?: string }[]
  /** Multiple option labels may be selected at once. */
  multiSelect?: boolean
  createdAt: number
  /**
   * The untouched spellbook record. `/state` returns this directly instead of
   * re-projecting it, so flags such as `multiSelect` and option descriptions survive.
   */
  raw?: PendingInteractionRecord
}

/** Spellbook-injected face; absent means the board degrades to empty. */
export interface InteractionFace {
  listPendingApprovals?: () => Promise<readonly PendingInteraction[]>
  listPendingQuestions?: () => Promise<readonly PendingInteraction[]>
  // sessionId is part of the wire input: the bridge indexes pending work by session.
  answerApproval?: (input: { id: string; sessionId: string; approved: boolean; note?: string }) => Promise<void>
  answerQuestion?: (input: { id: string; sessionId: string; answer: string; selected?: readonly string[] }) => Promise<void>
  /** Full per-question answers (bridge/tool path); the panel keeps the single-answer method. */
  answerQuestionFull?: (input: {
    id: string
    sessionId: string
    answers: readonly InteractionQuestionAnswerItem[]
  }) => Promise<void>
  cancelQuestion?: (input: { id: string; sessionId: string }) => Promise<void>
}

/**
 * Pending items claimed by other subsystems in the same package (assistant host).
 *
 * One dataset, multiple entry points: these entries merge with `face`'s into the same `cache`,
 * so session cards, the interaction overview, the sidebar badge, and chat cards all see the
 * same items; answers use the same methods and the first answer wins (`settle()` deletes the
 * entry from the cache and the other side disappears on the next tick).
 */
export interface ExternalInteractionSource {
  /** Currently claimed pending items (questions). */
  list(): Promise<readonly PendingInteraction[]>
  /** Answer one; `false` means it is no longer pending (answered elsewhere). */
  answer(id: string, answer: string, selected?: readonly string[]): Promise<boolean>
  cancel(id: string): Promise<boolean>
}

export interface InteractionDeps {
  face?: InteractionFace
  /** Pending items claimed by the assistant host; parallel to `face`, absent means none. */
  external?: ExternalInteractionSource
  now: () => number
  /** Fallback used to attach interactions to cards when they carry no taskId. */
  taskIdOfSession?: (sessionId: string) => string | undefined
  /**
   * Whether this pending item is "ours": compared by issue → link.assigneeSessionId → sessionId,
   * the same rules as the reporter's `reportable()`.
   *
   * Without it imp can only use its own session routing to judge ownership; approvals often
   * arrive before the session is registered and would be misjudged as someone else's, sticking
   * on the panel. Defaults to ours (preserves old behavior).
   */
  ownsInteraction?: (item: { sessionId: string; taskId?: string }) => boolean
}

export class InteractionService {
  private readonly deps: InteractionDeps
  private cache: PendingInteraction[] = []
  /** Locally observed close result; written only the first time, lost on restart, with projection as fallback. */
  private readonly outcomes = new Map<string, InteractionOutcome>()

  constructor(deps: InteractionDeps) {
    this.deps = deps
  }

  /** Rides on `/state`; no polling of its own. */
  async refresh(): Promise<readonly PendingInteraction[]> {
    return (await this.refreshResult()).items
  }

  /**
   * Refresh with success/failure: reporter/coordinator may diff only when this returns `ok:true`,
   * otherwise one failed read would mark all pending as completed.
   */
  async refreshResult(): Promise<InteractionRefresh> {
    const face = this.deps.face
    const external = this.deps.external
    if (face === undefined && external === undefined) {
      // No authority at all: do not keep showing a snapshot nobody can answer.
      this.cache = []
      return { items: this.cache, ok: false }
    }
    try {
      const [approvals, questions, claimed] = await Promise.all([
        face?.listPendingApprovals?.() ?? Promise.resolve([]),
        face?.listPendingQuestions?.() ?? Promise.resolve([]),
        external?.list() ?? Promise.resolve([]),
      ])
      this.cache = [...approvals, ...questions, ...claimed]
        .map(item => ({
          ...item,
          taskId: item.taskId ?? this.deps.taskIdOfSession?.(item.sessionId),
        }))
        // Keep only pending items whose execution session for this issue is this one:
        // a wrong ownership decision makes another session's approval look like ours (panel always lit / wrongly rejected).
        .filter(item => this.deps.ownsInteraction?.(item) ?? true)
      return { items: this.cache, ok: true }
    } catch (error) {
      // Keep the last snapshot on a failed read (do not blank the UI), but report failure.
      // A silent freeze left no trace of why the pending list stopped updating.
      eventLog('warn', 'interactions-refresh-failed',
        error instanceof Error ? error.message : String(error))
      return { items: this.cache, ok: false }
    }
  }

  list(): readonly PendingInteraction[] {
    return this.cache
  }

  /** Record the close and drop the cached row in one place. */
  private settle(id: string, outcome: InteractionOutcome): void {
    this.noteOutcome(id, outcome)
    this.cache = this.cache.filter(item => item.id !== id)
  }

  /** Record a close result; first come first served, never overwriting `answered` written by `answerRemote`. */
  noteOutcome(id: string, outcome: InteractionOutcome): void {
    if (id === '' || this.outcomes.has(id)) return
    this.outcomes.set(id, outcome)
  }

  outcomeOf(id: string): InteractionOutcome | undefined {
    return this.outcomes.get(id)
  }

  /** Take the result (called after the Coordinator sends completed). */
  takeOutcome(id: string): InteractionOutcome | undefined {
    const outcome = this.outcomes.get(id)
    this.outcomes.delete(id)
    return outcome
  }

  ofTask(taskId: string): readonly PendingInteraction[] {
    return this.cache.filter(item => item.taskId === taskId)
  }

  async answerApproval(id: string, approved: boolean, note?: string): Promise<boolean> {
    const target = this.cache.find(item => item.id === id && item.kind === 'approval')
    if (target === undefined) return false
    const face = this.deps.face
    if (face?.answerApproval === undefined) return false
    await face.answerApproval({ id, sessionId: target.sessionId, approved, note })
    this.settle(id, 'answered')
    return true
  }

  async answerQuestion(id: string, answer: string, selected?: readonly string[]): Promise<boolean> {
    const target = this.cache.find(item => item.id === id && item.kind === 'question')
    if (target === undefined) return false
    // A question claimed by the assistant host: it holds the answer channel itself; hand it over to settle.
    const external = this.deps.external
    if (external !== undefined && this.isExternal(id)) {
      const accepted = await external.answer(id, answer ?? '', selected)
      if (accepted) this.settle(id, 'answered')
      return accepted
    }
    const face = this.deps.face
    if (face?.answerQuestion === undefined) return false
    await face.answerQuestion({
      id,
      sessionId: target.sessionId,
      answer: answer ?? '',
      ...(selected === undefined ? {} : { selected }),
    })
    this.settle(id, 'answered')
    return true
  }

  /**
   * Whether this id comes from an external source.
   *
   * The claimant already wrote the prefix (the assistant host uses `native:`); this only
   * compares it; always false when there is no external source.
   */
  private isExternal(id: string): boolean {
    return this.deps.external !== undefined && id.startsWith(EXTERNAL_ID_PREFIX)
  }

  /**
   * Apply a remote answer without requiring `/state` to have populated the cache.
   *
   * @returns `true` when the face accepted it; `false` when the interaction is gone or
   *   the kind/identity does not match (the caller treats it as stale).
   * @throws When the face rejects (bridge retries next tick).
   */
  async answerRemote(input: {
    interactionId: string
    sessionId: string
    kind: InteractionKind
    decision?: 'allowed-once' | 'rejected'
    note?: string
    answers?: readonly InteractionQuestionAnswerItem[]
  }): Promise<boolean> {
    const face = this.deps.face
    if (face === undefined) return false

    const find = (): PendingInteraction | undefined =>
      this.cache.find(item => item.id === input.interactionId && item.sessionId === input.sessionId)
    let target = find()
    if (target === undefined) {
      const refresh = await this.refreshResult()
      if (!refresh.ok) return false
      target = find()
    }
    if (target === undefined || target.kind !== input.kind) return false

    if (input.kind === 'approval') {
      if (face.answerApproval === undefined || input.decision === undefined) return false
      await face.answerApproval({
        id: input.interactionId,
        sessionId: input.sessionId,
        approved: input.decision === 'allowed-once',
        ...(input.note === undefined ? {} : { note: input.note }),
      })
    } else {
      if (face.answerQuestionFull === undefined || input.answers === undefined) return false
      await face.answerQuestionFull({
        id: input.interactionId,
        sessionId: input.sessionId,
        answers: input.answers,
      })
    }

    this.settle(input.interactionId, 'answered')
    return true
  }

  async cancelQuestion(id: string): Promise<boolean> {
    const target = this.cache.find(item => item.id === id && item.kind === 'question')
    if (target === undefined) return false
    const external = this.deps.external
    if (external !== undefined && this.isExternal(id)) {
      const accepted = await external.cancel(id)
      if (accepted) this.settle(id, 'cancelled')
      return accepted
    }
    const face = this.deps.face
    if (face?.cancelQuestion === undefined) return false
    await face.cancelQuestion({ id, sessionId: target.sessionId })
    this.settle(id, 'cancelled')
    return true
  }
}
