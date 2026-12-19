/**
 * Escalation approvals for assistant sessions: always rejected.
 *
 * Why imp claims it itself: approvals have **no pending projection** (pending lives in the Promise
 * of whichever answerer grabs the request), so only the answerer can do it. It used to be
 * installed only by agent-dsh on its session handle; sessions restored by DSH itself had nobody
 * installing it, so approvals sat quietly until timeout.
 *
 * Why racing with agent-dsh is safe: imp's policy is "assistant sessions are read-only; to write,
 * dispatch a child issue", and the result is always `rejected`. Both sides claiming the same
 * request behave identically, so there is no "whoever wins changes the outcome".
 *
 * Non-assistant sessions always pass through with `next()`, never disturbing ordinary task sessions.
 *
 * @module dsh-magica-castboard/host/imp/interactions/approval-source
 */
import { claimWaterfallOnScopes, type ScopeClaims } from './scopes.ts'

/** DSH approval answers (only these four; no reason channel). */
const REJECTED = 'rejected'

export interface ApprovalSourceOptions {
  /** Assistant session list (read live). */
  readonly sessionIds: () => readonly string[]
  readonly log?: (level: 'info' | 'warn', event: string, detail: string) => void
}

export interface ApprovalSource extends ScopeClaims {}

/**
 * Build the "always reject approvals for assistant sessions" claim.
 *
 * @param options - Assistant session list and log.
 * @returns Claim handle (attach / attachGlobal / dispose).
 */
export function createApprovalDenier(options: ApprovalSourceOptions): ApprovalSource {
  return claimWaterfallOnScopes({
    event: 'approval/request',
    sessionIds: options.sessionIds,
    sessionOf: request => (request as { agent?: { session?: { id?: string } } } | undefined)?.agent?.session?.id,
    log: options.log,
    handle: async (request, _next, sessionId) => {
      const toolName = (request as { toolName?: unknown }).toolName
      options.log?.('warn', 'escalation-denied',
        `${sessionId}: ${typeof toolName === 'string' ? toolName : 'approval'}（助手会话只读，要写就派子 issue）`)
      // DSH's approval answer has no reason channel: the explanation goes only to the log; the model sees DSH's default copy.
      return REJECTED
    },
  })
}
