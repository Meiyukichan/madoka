/**
 * spellbook's **own** pending-interaction HTTP / carrier contract.
 *
 * This file contains **no** dsh type mirrors:
 * - shapes dsh already has are re-exported from the real packages (`AskUserQuestion*` / `ApprovalRequestEvent` / `ApprovalOutcome`);
 * - the rest is **our wire contract** (paths, carrier tags, envelopes, request bodies). They are not dsh concepts,
 *   so only we can define them — but each field's type still points at the real dsh types instead of being rewritten.
 *
 * Why path constants and types live together: the host route (`interactions/route.ts`) and browser transport
 * (`client/panel/transport.ts`) share one copy, so the two sides never drift by each writing their own.
 *
 * @module dsh-magica-spellbook/shared/interaction
 */

import type { ApprovalOutcome, ApprovalRequestEvent } from '@deepseek-ai/dsh-user-approval/types'
import type { AskUserQuestionAnswerItem, AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions/types'

// ── Pure re-exports of real dsh types (no rewritten fields) ──────

export type {
  AskUserQuestionAnswer as InteractionAnswer,
  AskUserQuestionAnswerItem as InteractionAnswerItem,
  AskUserQuestionIntent as InteractionIntent,
  AskUserQuestionOption as InteractionOption,
} from '@deepseek-ai/dsh-user-questions/types'

/**
 * One pending question: dsh's `AskUserQuestionItem` + two derived fields we send.
 *
 * In dsh, `wait` belongs to the **whole request** (`AskUserQuestionRequestEvent.wait`), whereas our list is sent
 * per question, so it is flattened onto each question (`&` expresses the derivation without re-copying dsh fields).
 */
export type InteractionQuestion = AskUserQuestionItem & {
  /** Tool call id of a timed question (from `request.wait.callId`). */
  waitCallId?: string
  /** Whether this is a foreground timed wait (from `request.wait.timed`). */
  waitTimed?: boolean
}

/**
 * One pending item in the list payload.
 *
 * - `kind` / `id` / `since` / `sessionId` are **our** wire discriminator and derived fields (JSON has no brands,
 *   so `sessionId` is a `string`; it becomes a `SessionId` only in the browser-side carrier);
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
      /** Raw tool arguments JSON (may be truncated; once truncated it is no longer valid JSON). */
      args?: string
      /** dsh's `ToolCallId`, flattened to a string on the wire. */
      callId?: string
    } & Pick<ApprovalRequestEvent, 'toolName' | 'reason' | 'displayReason'>)

// ── Our own HTTP request bodies ─────────────────────────────────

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

/** `POST /interactions/approval/answer` request body (users can only pick these two values). */
export interface AnswerApprovalBody {
  sessionId: string
  approvalId: string
  decision: Extract<ApprovalOutcome, 'allowed-once' | 'rejected'>
}

/** Success value of the list endpoint. */
export interface InteractionListValue {
  items: PendingInteractionRecord[]
}

/** Success value of the three answer endpoints (this is our HTTP return, not dsh's `AskUserQuestionAnswer`). */
export interface InteractionAnswerValue {
  result: string
}

/** Unified response envelope: one unwrap helper on the browser side handles them all. */
export type InteractionEnvelope<T> =
  | { ok: true; value: T }
  | { ok: false; error: { code: string; message: string } }

// ── Path / carrier constants ────────────────────────────────────

/** Mount prefix; must match the `path` passed to `webServer.register` exactly. */
export const INTERACTION_PREFIX = '/magica'

/** Paths of the four endpoints after the prefix (shared by the host route table and browser transport). */
export const INTERACTION_PATHS = {
  list: '/interactions',
  answerQuestion: '/interactions/question/answer',
  cancelQuestion: '/interactions/question/cancel',
  answerApproval: '/interactions/approval/answer',
} as const

/** Tag value used by the browser-side carrier (no `instanceof`: class identity breaks across hot reload). */
export const INTERACTION_TAG = 'dsh-magica-spellbook/interaction'

/** Exclusive waterfall listener options — the only way to go before the `api/remotes` forwarder. */
export const WATERFALL_TAKEOVER = { prepend: true, global: true } as const

// ── Pending-interaction change event (cross-plugin observation) ──

/** Event name of `magica/interaction-changed`; both sides share one contract. */
export const INTERACTION_CHANGED_EVENT = 'magica/interaction-changed' as const

/**
 * added / removed notifications for pending interactions.
 *
 * The event is for **observation only**: a throwing listener must not affect the approval/question itself; actual
 * settlement still goes through `answerApproval` / `answerQuestion` / `cancelQuestion`.
 */
export interface InteractionChangedEvent {
  action: 'added' | 'removed'
  item: PendingInteractionRecord
  /**
   * Original reason on removal:
   * - approval: `allowed-once` / `rejected` / `cancelled` / `unavailable`
   * - question: `answered` / `cancelled` / `aborted`
   */
  outcome?: string
}

/**
 * Emit a change event. ctx may be a test mock / non-cordis environment, so duck typing + try/catch.
 * @param ctx - Host context (only needs `emit`).
 * @param change - Change payload.
 */
export function emitInteractionChanged(ctx: unknown, change: InteractionChangedEvent): void {
  try {
    const scope = ctx as { emit?: (name: string, payload: InteractionChangedEvent) => void }
    scope.emit?.(INTERACTION_CHANGED_EVENT, change)
  } catch {
    // A failing observer must not affect the approval/question itself
  }
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Notification when a pending interaction appears/disappears.
     * @param change - added/removed and the pending-item snapshot.
     */
    'magica/interaction-changed'(change: InteractionChangedEvent): void
  }
}
