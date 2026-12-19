/**
 * Browser-side carrier: publishes one pending item into `uiSession`'s pending-interaction registry.
 *
 * Detection relies on a **tag field** (`tag`), not `instanceof`: after hot reload the old instance is still in the
 * registry, and class identity breaks while the tag does not.
 *
 * The base shape comes straight from dsh's `SessionPendingInteractionBase`
 * (`@deepseek-ai/dsh-client-ui-session/client`) — the constraint of `registerPendingInteraction<T>`.
 * We only add two own fields: "tag + view".
 *
 * @module dsh-magica-spellbook/client/panel/carrier
 */

import {
  INTERACTION_TAG,
  type InteractionAnswerItem,
  type PendingInteractionRecord,
} from '../../shared/interaction.ts'
import { asSessionId } from '../../shared/dsh.ts'
import type { SessionPendingInteractionBase } from '@deepseek-ai/dsh-client-ui-session/client'

export { INTERACTION_TAG }

/** dsh's pending-interaction base class (our published carrier must satisfy it; shape comes straight from dsh). */
export type { SessionPendingInteractionBase }

/** Browser-side carrier for one pending item (dsh base class + our own tag and view). */
export class PendingInteractionCarrier implements SessionPendingInteractionBase {
  readonly tag = INTERACTION_TAG
  readonly key: string
  readonly kind: 'question' | 'approval'
  readonly sessionId: SessionPendingInteractionBase['sessionId']
  readonly view: PendingInteractionRecord

  constructor(view: PendingInteractionRecord) {
    this.view = view
    this.kind = view.kind
    this.sessionId = asSessionId(view.sessionId)
    this.key = `${view.kind}:${view.id}`
  }
}

/** Check "is this a carrier published by this SDK". */
export function isInteractionCarrier(value: unknown): value is PendingInteractionCarrier {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as { tag?: unknown; key?: unknown; kind?: unknown; sessionId?: unknown }
  return (
    candidate.tag === INTERACTION_TAG
    && typeof candidate.key === 'string'
    && typeof candidate.kind === 'string'
    && typeof candidate.sessionId === 'string'
  )
}

/** Result of one answer (failures carry a message for inline display). */
export type InteractionResult = { ok: true } | { ok: false; error: string }

/** Answer entry point shared by cards and the board. */
export interface InteractionActions {
  answerQuestion(view: PendingInteractionRecord, answers: InteractionAnswerItem[]): Promise<InteractionResult>
  cancelQuestion(view: PendingInteractionRecord): Promise<InteractionResult>
  answerApproval(view: PendingInteractionRecord, decision: 'allowed-once' | 'rejected'): Promise<InteractionResult>
}

/** Pick this SDK's pending items from the `uiSession.pendingInteractions` snapshot (ascending by `since`). */
export function interactionRecords(snapshot: ReadonlyMap<string, unknown>): PendingInteractionRecord[] {
  const out: PendingInteractionRecord[] = []
  for (const value of snapshot.values()) {
    if (!isInteractionCarrier(value)) continue
    out.push(value.view)
  }
  return out.sort((a, b) => (a.since === b.since ? a.id.localeCompare(b.id) : a.since - b.since))
}
