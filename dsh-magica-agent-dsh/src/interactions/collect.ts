/**
 * Collection: merge the two in-memory pending tables into one renderable, transferable list, keeping only sessions in the ledger.
 *
 * @module dsh-magica-agent-dsh/interactions/collect
 */

import { listPendingApprovals } from '../sessions/approval.ts'
import { listPendingQuestions } from '../sessions/questions.ts'
import { isMagicaSession, type InteractionHostFace } from './ownership.ts'
import type { PendingInteractionRecord } from '../shared/interaction.ts'

/** Collection options. */
export interface CollectInteractionOptions {
  /** Only one session. */
  sessionId?: string
  /** Ledger directory override (must match the facade). */
  storeDir?: string
  /** Max characters for `args` in the list; omitted = no truncation. */
  maxArgsChars?: number
}

/** Truncate tool args (no longer **valid JSON** after truncation; the card must tolerate that). */
export function clipArgs(args: string, max?: number): string {
  if (max === undefined || !(max > 0) || args.length <= max) return args
  return `${args.slice(0, max)}…`
}

/**
 * Merge the two pending tables → filter → sort.
 * @param host - Host face (for ownership checks).
 * @param options - Filtering and truncation.
 */
export function collectPendingInteractions(
  host: InteractionHostFace,
  options: CollectInteractionOptions = {},
): PendingInteractionRecord[] {
  const { sessionId, storeDir, maxArgsChars } = options
  const owned = (candidate: string): boolean => isMagicaSession(host, candidate, storeDir)
  const out: PendingInteractionRecord[] = []

  for (const question of listPendingQuestions(sessionId)) {
    if (!owned(question.sessionId)) continue
    out.push({
      kind: 'question',
      id: question.id,
      sessionId: question.sessionId,
      since: question.since,
      questions: question.questions,
    })
  }

  for (const approval of listPendingApprovals(sessionId)) {
    if (!owned(approval.sessionId)) continue
    out.push({
      kind: 'approval',
      id: approval.id,
      sessionId: approval.sessionId,
      since: approval.since,
      toolName: approval.toolName,
      ...(approval.callId !== undefined ? { callId: approval.callId } : {}),
      ...(approval.reason !== undefined ? { reason: approval.reason } : {}),
      ...(approval.displayReason !== undefined ? { displayReason: approval.displayReason } : {}),
      ...(approval.args !== undefined ? { args: clipArgs(approval.args, maxArgsChars) } : {}),
    })
  }

  // The two tables' `since` values come from different clock sequences; they must be re-sorted after merging
  return out.sort((a, b) => (a.since === b.since ? a.id.localeCompare(b.id) : a.since - b.since))
}
