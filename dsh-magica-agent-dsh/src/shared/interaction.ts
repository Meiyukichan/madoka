/**
 * Spellbook's **own** pending-interaction HTTP / transport contract.
 *
 * This file has **no** dsh type mirrors:
 * - shapes that already exist in dsh are re-exported from the real packages (`AskUserQuestion*` / `ApprovalRequestEvent` / `ApprovalOutcome`);
 * - the rest is our **wire contract** (paths, transport tag, envelope, request bodies); these are not dsh
 *   concepts, so we must define them—but every field type still points at dsh's real type instead of being rewritten.
 *
 * Why put path constants and types together: host routes (`interactions/route.ts`) and the browser
 * transport (`client/panel/transport.ts`) share one copy and never drift by being written twice.
 *
 * @module dsh-magica-agent-dsh/shared/interaction
 */

import type { ApprovalOutcome, ApprovalRequestEvent } from '@deepseek-ai/dsh-user-approval/types'
import type { AskUserQuestionAnswerItem, AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions/types'

// ── Pure re-exports of dsh's real types (no rewritten fields) ─────

export type {
  AskUserQuestionAnswer as InteractionAnswer,
  AskUserQuestionAnswerItem as InteractionAnswerItem,
  AskUserQuestionIntent as InteractionIntent,
  AskUserQuestionOption as InteractionOption,
} from '@deepseek-ai/dsh-user-questions/types'

/**
 * One pending question: dsh's `AskUserQuestionItem` + the two derived fields we send down.
 *
 * `wait` is per **whole request** in dsh (`AskUserQuestionRequestEvent.wait`), while our list is sent
 * per question, so it is flattened onto each question (`&` expresses derivation clearly without recopying dsh's fields).
 */
export type InteractionQuestion = AskUserQuestionItem & {
  /** Tool call id of a timed question (from `request.wait.callId`). */
  waitCallId?: string
  /** Whether it is a foreground timed wait (from `request.wait.timed`). */
  waitTimed?: boolean
}

/**
 * One pending item sent down in the list.
 *
 * - `kind` / `id` / `since` / `sessionId` are **our** wire discriminator and derived fields (JSON has no brand,
 *   so `sessionId` is a `string`; it is only treated as `SessionId` when entering the browser-side transport);
 * - approval business fields are `Pick`ed from dsh's `ApprovalRequestEvent`;
 * - `callId` is a string on the wire (dsh's `ToolCallId` brand does not survive JSON).
 */
export type PendingInteractionRecord =
  | {
      kind: 'question'
      id: string
      sessionId: string
      since: number
      questions: InteractionQuestion[]
    }
  | ({
      kind: 'approval'
      id: string
      sessionId: string
      since: number
      /** Raw tool args JSON (may be truncated; no longer valid JSON after truncation). */
      args?: string
      /** dsh's `ToolCallId`, flattened to a string on the wire. */
      callId?: string
    } & Pick<ApprovalRequestEvent, 'toolName' | 'reason' | 'displayReason'>)

// ── Our own HTTP request bodies ───────────────────────────────────

/** `POST /interactions/question/answer` request body. */
export interface AnswerQuestionBody {
  sessionId: string
  questionId: string
  answers: AskUserQuestionAnswerItem[]
}

/** `POST /interactions/question/cancel` request body. */
export interface CancelQuestionBody {
  sessionId: string
  questionId: string
}

/** `POST /interactions/approval/answer` request body (the user can only pick these two values). */
export interface AnswerApprovalBody {
  sessionId: string
  approvalId: string
  decision: Extract<ApprovalOutcome, 'allowed-once' | 'rejected'>
}

/** List success value. */
export interface InteractionListValue {
  items: PendingInteractionRecord[]
}

/** Success value for the three answer endpoints (our HTTP response, not dsh's `AskUserQuestionAnswer`). */
export interface InteractionAnswerValue {
  result: string
}

/** Unified response envelope: one unwrapping function on the browser side handles all. */
export type InteractionEnvelope<T> =
  | { ok: true; value: T }
  | { ok: false; error: { code: string; message: string } }

// ── Path / transport constants ────────────────────────────────────

/** Mount prefix; must exactly match the `path` passed to `webServer.register`. */
export const INTERACTION_PREFIX = '/magica'

/** Paths of the four endpoints after the prefix (shared by the host route table and browser transport). */
export const INTERACTION_PATHS = {
  list: '/interactions',
  answerQuestion: '/interactions/question/answer',
  cancelQuestion: '/interactions/question/cancel',
  answerApproval: '/interactions/approval/answer',
} as const

/** Tag value for browser-side transport ownership (no `instanceof`: class identity is lost after hot reload). */
export const INTERACTION_TAG = 'dsh-magica-spellbook/interaction'

/** Exclusive waterfall listener options—the only way to preempt the `api/remotes` forwarder. */
export const WATERFALL_TAKEOVER = { prepend: true, global: true } as const

// ── Pending-interaction change events (cross-plugin observation) ──

/** Event name `magica/interaction-changed`; both sides share one contract. */
export const INTERACTION_CHANGED_EVENT = 'magica/interaction-changed' as const

/**
 * Notification of pending-interaction added / removed.
 *
 * The event is **observation only**: a listener throwing must not affect approval/question handling;
 * actual settling still goes through `answerApproval` / `answerQuestion` / `cancelQuestion`.
 */
export interface InteractionChangedEvent {
  action: 'added' | 'removed'
  item: PendingInteractionRecord
  /**
   * Original reason when removed:
   * - approval：`allowed-once` / `rejected` / `cancelled` / `unavailable`
   * - question：`answered` / `cancelled` / `aborted`
   */
  outcome?: string
}

/**
 * Emit a change event. ctx may be a test mock / non-cordis environment, so use duck typing + try/catch.
 * @param ctx - Host context (only needs `emit`).
 * @param change - Change payload.
 */
export function emitInteractionChanged(ctx: unknown, change: InteractionChangedEvent): void {
  try {
    const scope = ctx as { emit?: (name: string, payload: InteractionChangedEvent) => void }
    scope.emit?.(INTERACTION_CHANGED_EVENT, change)
  } catch {
    // Observer failure must not affect approval/question handling itself
  }
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Notification that a pending interaction appeared/disappeared.
     * @param change - added/removed and the pending item snapshot.
     */
    'magica/interaction-changed'(change: InteractionChangedEvent): void
  }
}
