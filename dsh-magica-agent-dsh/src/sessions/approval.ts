/**
 * Approval takeover: use a `{ prepend: true, global: true }` waterfall listener to claim
 * `approval/request` before `api/remotes`, hold the Promise, and wait for the board to settle over HTTP.
 *
 * Why we must preempt: dsh web's remote bridge (`packages/api/remotes`) queues the request while
 * waiting for a browser answer, and it sits later in the listener chain without `prepend`—without
 * preempting, it is never our turn and the board never sees pending items.
 *
 * @module dsh-magica-agent-dsh/sessions/approval
 */

import { randomUUID } from 'node:crypto'
import { manageWaterfallListener } from './core.ts'
import {
  WATERFALL_TAKEOVER,
  emitInteractionChanged,
  type PendingInteractionRecord,
} from '../shared/interaction.ts'
import type { ApprovalOutcome as DshApprovalOutcome, ApprovalRequestEvent } from '@deepseek-ai/dsh-user-approval/types'
import type { DshContextLike } from '../shared/dsh.ts'

/**
 * Approval outcome closed set = dsh's `ApprovalOutcome` (`@deepseek-ai/dsh-user-approval`).
 *
 * Why enumerate again at runtime: `settle` branches and HTTP input validation need **values**.
 * The compile-time assertion below keeps this tuple always consistent with dsh's union
 * (adding/removing values in dsh → `tsc` errors immediately).
 */
export const APPROVAL_OUTCOMES = Object.freeze([
  'allowed-once',
  'rejected',
  'cancelled',
  'unavailable',
] as const satisfies readonly DshApprovalOutcome[])

type MissingOutcome = Exclude<DshApprovalOutcome, (typeof APPROVAL_OUTCOMES)[number]>
const _assertAllOutcomes: MissingOutcome extends never ? true : never = true
void _assertAllOutcomes

/** Approval outcome. */
export type ApprovalOutcome = DshApprovalOutcome

/** Runtime type guard (for narrowing HTTP input). */
export function isApprovalOutcome(value: unknown): value is ApprovalOutcome {
  return typeof value === 'string' && (APPROVAL_OUTCOMES as readonly string[]).includes(value)
}

/** Pending approval. */
export interface PendingApproval {
  id: string
  toolName: string
  callId?: string
  reason?: string
  /** Raw tool args JSON (may be truncated; no longer valid JSON after truncation). */
  args?: string
  /** New in 0.2: for localized display, not persisted (shape comes directly from dsh's `ApprovalRequestEvent.displayReason`). */
  displayReason?: ApprovalRequestEvent['displayReason']
  since: number
}

/** Answer result. */
export type ApprovalAnswerResult = 'answered' | 'invalid-outcome' | 'not-found' | 'session-gone'

/** Takeover options. */
export interface ApprovalAnswererOptions {
  /** Timeout in milliseconds; omitted = no timeout (consistent with dsh). */
  timeoutMs?: number
}

interface PendingEntry extends PendingApproval {
  settle: (outcome: ApprovalOutcome) => void
}

interface Bridge {
  readonly sessionId: string
  readonly pending: Map<string, PendingEntry>
}

const bridges = new Map<string, Bridge>()

function toPending(entry: PendingEntry): PendingApproval {
  const { settle: _settle, ...rest } = entry
  void _settle
  return { ...rest }
}

function bridgeFor(sessionId: string): Bridge {
  let bridge = bridges.get(sessionId)
  if (bridge === undefined) {
    bridge = { sessionId, pending: new Map() }
    bridges.set(sessionId, bridge)
  }
  return bridge
}

/**
 * Install a takeover (reinstalling for the same sessionId first settles all pending items of the old bridge as `cancelled`).
 * @param ctx - Host context (only uses `on` / `effect`).
 * @param sessionId - Session to take over.
 * @param options - Timeout.
 * @param resolveArgs - Look up tool args by `callId` (raw JSON recorded at `tool/call`).
 */
export function installApprovalAnswerer(
  ctx: unknown,
  sessionId: string,
  options: ApprovalAnswererOptions = {},
  resolveArgs?: (callId: string | undefined) => string | undefined,
): () => void {
  const key = String(sessionId)
  const previous = bridges.get(key)
  if (previous !== undefined) {
    for (const entry of [...previous.pending.values()]) entry.settle('cancelled')
    previous.pending.clear()
  }
  const bridge = bridgeFor(key)
  let uninstalled = false

  const hold = (request: ApprovalRequestEvent): Promise<ApprovalOutcome> => {
    const signal = request.signal
    const callId = request.callId === undefined ? undefined : String(request.callId)
    const id = randomUUID()
    const since = Date.now()
    const entry: PendingApproval = { id, toolName: request.toolName ?? '', since }
    if (callId !== undefined) entry.callId = callId
    if (request.reason !== undefined) entry.reason = request.reason
    if (request.displayReason !== undefined) entry.displayReason = { ...request.displayReason }
    if (callId !== undefined) {
      try {
        const args = resolveArgs?.(callId)
        if (args !== undefined) entry.args = args
      } catch {
        // Lookup failure does not affect the approval itself
      }
    }

    // An already-aborted AbortSignal will not fire abort again; must check first
    if (signal?.aborted === true) return Promise.resolve<ApprovalOutcome>('cancelled')

    const record: PendingInteractionRecord = {
      kind: 'approval',
      id,
      sessionId: key,
      since,
      toolName: entry.toolName,
      ...(entry.callId === undefined ? {} : { callId: entry.callId }),
      ...(entry.reason === undefined ? {} : { reason: entry.reason }),
      ...(entry.displayReason === undefined ? {} : { displayReason: entry.displayReason }),
      ...(entry.args === undefined ? {} : { args: entry.args }),
    }

    return new Promise<ApprovalOutcome>((resolve) => {
      let done = false
      let timer: ReturnType<typeof setTimeout> | undefined

      const settle = (outcome: ApprovalOutcome): void => {
        if (done) return
        done = true
        if (timer !== undefined) clearTimeout(timer)
        try {
          signal?.removeEventListener('abort', onAbort)
        } catch {
          // already removed
        }
        bridge.pending.delete(id)
        emitInteractionChanged(ctx, { action: 'removed', item: record, outcome })
        resolve(outcome)
      }

      const onAbort = (): void => {
        settle('cancelled')
      }

      // `timeoutMs: 0` = **no timeout** (C17 diff decision; the old implementation treated 0 as immediate timeout).
      // "Cancel after 0 seconds" is too counterintuitive; pass a tiny positive number for immediate failure.
      if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
        timer = setTimeout(() => settle('cancelled'), options.timeoutMs)
        timer.unref?.()
      }
      try {
        signal?.addEventListener('abort', onAbort, { once: true })
      } catch {
        // Cannot listen: only timeout/uninstall remain
      }
      bridge.pending.set(id, { ...entry, settle })
      emitInteractionChanged(ctx, { action: 'added', item: record })
    })
  }

  return manageWaterfallListener(
    ctx,
    `magica:approval(${key})`,
    () =>
      (ctx as DshContextLike).on(
        'approval/request',
        (request: ApprovalRequestEvent, next: () => Promise<ApprovalOutcome>) => {
          if (uninstalled) return next()
          const owner = request.agent?.session?.id
          if (owner === undefined || String(owner) !== key) return next()
          return hold(request)
        },
        WATERFALL_TAKEOVER,
      ),
    () => {
      uninstalled = true
      for (const entry of [...bridge.pending.values()]) entry.settle('cancelled')
      if (bridges.get(key) === bridge) bridges.delete(key)
    },
  )
}

/** fail-fast takeover: always `'unavailable'` ("this session does not accept human approval", not "auto-approve"). */
export function installFailFastAnswerer(ctx: unknown, sessionId: string): () => void {
  const key = String(sessionId)
  let uninstalled = false
  return manageWaterfallListener(
    ctx,
    `magica:approval(${key})`,
    () =>
      (ctx as DshContextLike).on(
        'approval/request',
        (request: ApprovalRequestEvent, next: () => Promise<ApprovalOutcome>) => {
          if (uninstalled) return next()
          const owner = request.agent?.session?.id
          if (owner === undefined || String(owner) !== key) return next()
          return Promise.resolve<ApprovalOutcome>('unavailable')
        },
        WATERFALL_TAKEOVER,
      ),
    () => {
      uninstalled = true
    },
  )
}

/** Settle an approval (an invalid outcome is explicitly rejected and **not settled**). */
export function answerApproval(sessionId: string, approvalId: string, outcome: string): ApprovalAnswerResult {
  if (!(APPROVAL_OUTCOMES as readonly string[]).includes(outcome)) return 'invalid-outcome'
  const bridge = bridges.get(String(sessionId))
  if (bridge === undefined) return 'session-gone'
  const entry = bridge.pending.get(approvalId)
  if (entry === undefined) return 'not-found'
  entry.settle(outcome as ApprovalOutcome)
  return 'answered'
}

/** List all pending approvals (ascending by `since`). */
export function listPendingApprovals(sessionId?: string): Array<PendingApproval & { sessionId: string }> {
  const out: Array<PendingApproval & { sessionId: string }> = []
  for (const [key, bridge] of bridges) {
    if (sessionId !== undefined && key !== String(sessionId)) continue
    for (const entry of bridge.pending.values()) {
      out.push({ ...toPending(entry), sessionId: key })
    }
  }
  return out.sort((a, b) => a.since - b.since)
}

/** Pending approval snapshot for a single session (empty array if the session is not in the takeover table). */
export function snapshotPendingApprovals(sessionId: string): PendingApproval[] {
  const bridge = bridges.get(String(sessionId))
  if (bridge === undefined) return []
  return [...bridge.pending.values()].map(toPending).sort((a, b) => a.since - b.since)
}

/** Drop all takeover state (for tests / diagnostics). */
export function resetApprovals(): void {
  for (const bridge of bridges.values()) {
    for (const entry of [...bridge.pending.values()]) entry.settle('cancelled')
  }
  bridges.clear()
}
