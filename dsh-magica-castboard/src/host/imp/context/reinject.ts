/**
 * Context injection for assistant sessions: **tier ③ plugin context messages**.
 *
 * In one line: session appears → install a persistent delivery handle and inject once → after
 * compaction reassemble and inject again.
 *
 * Not `systemPrompt.section` (tier ①) because tier ① must be registered by whoever **creates
 * the session**, and an assistant session may be restored by DSH itself (opened from the
 * sidebar after a restart) when nobody registers it; it is also invisible in the UI, so
 * "was it injected at all" cannot be checked by eye.
 *
 * "Once per session + re-inject after compaction" because the messages are history and must
 * not be injected repeatedly; compaction shadows them, so after `compaction/end` they have to
 * be reassembled (old message objects cannot be reused; ids must be new).
 *
 * **No need to handle "system prompt re-injection"**: this tier is history messages, and
 * rebuilding the system prompt only replaces the prompt without touching history. The old
 * "gone after rebuild" symptom belonged to tier ① (`systemPrompt.section`); with tier ③ that
 * scenario cannot occur, so no `system-prompt/change` listener is needed.
 *
 * Only handles imp's own assistant sessions (`routeOf` is the allowlist); ordinary task
 * sessions are never touched.
 *
 * @module dsh-magica-castboard/host/imp/context/reinject
 */
import {
  installContextDelivery,
  type AgentScope,
  type DeliveryHandle,
  type DeliveryEntry,
} from './deliver.ts'

export type {
  AgentScope,
  DeliveryEntry,
  PluginContextMessage,
  PreStepDecision,
  PreStepListener,
} from './deliver.ts'

/** Backwards-compatible name: one named entry to inject. */
export type ReinjectEntry = DeliveryEntry

/** Narrow face of the host agent: scoped ctx plus the session used to read history. */
export interface AgentWithHistory extends AgentScope {
  readonly session?: {
    /** All session events (including those shadowed by compaction). */
    readonly snapshotEvents?: () => readonly unknown[]
  }
}

/** Context kinds already injected in the session history (used to avoid duplicate delivery after reload). */
function deliveredKinds(agent: AgentWithHistory | undefined): Set<string> {
  const kinds = new Set<string>()
  let events: readonly unknown[] = []
  try {
    events = agent?.session?.snapshotEvents?.() ?? []
  } catch {
    return kinds
  }
  for (const event of events) {
    const record = event as { type?: unknown; data?: { source?: { kind?: unknown } } }
    if (record.type !== 'user/message') continue
    const kind = record.data?.source?.kind
    if (typeof kind === 'string' && kind !== '') kinds.add(kind)
  }
  return kinds
}

/** Retry schedule (ms) while the relation table is not yet written: about 1.3 s total, enough to cover the engine's tens-of-milliseconds race. */
export const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [0, 30, 100, 300, 800]

export interface ReinjectOptions {
  /** Session → our route; undefined means it is not our session. */
  readonly routeOf: (sessionId: string) => { readonly appId: string; readonly trackId: string } | undefined
  /** Retry schedule while the relation table is not yet written; defaults to `DEFAULT_RETRY_DELAYS_MS`. */
  readonly retryDelaysMs?: readonly number[]
  /**
   * Render context for a session (recomputed each time, including dynamic values such as
   * bot/owner/issueId/group name). `afterCompaction` is true only for re-injection after
   * compaction: that adds the replies the assistant kept with imp_response remember:true
   * (the first injection / restore does not need them; they are already in history).
   */
  readonly render: (
    sessionId: string,
    options?: { readonly afterCompaction?: boolean },
  ) => readonly DeliveryEntry[]
  /** Host agent (`agents.get(sessionId)`). */
  readonly agentOf: (sessionId: string) => AgentWithHistory | undefined
  readonly log: (level: 'info' | 'warn', event: string, detail: string) => void
}

/** Delivery state for one assistant session. */
interface SessionDelivery {
  readonly handle: DeliveryHandle
  readonly offCompaction: (() => void) | undefined
}

export class ContextReinjector {
  private readonly options: ReinjectOptions
  private readonly sessions = new Map<string, SessionDelivery>
  /** Retry counts and timers while the relation table is not yet written (per session). */
  private readonly retries = new Map<string, number>()
  private readonly retryTimers = new Map<string, unknown>()
  private readonly exhausted = new Set<string>()

  constructor(options: ReinjectOptions) {
    this.options = options
  }

  /**
   * Called when a session appears: install the delivery handle, inject once if needed, and
   * attach compaction re-injection.
   *
   * **Idempotency is judged by history, not memory**: the context is ordinary history
   * messages that survive plugin reload / DSH restart, so judging by "did this process inject
   * it" would inject again on every reload (observed).
   *
   * - History already has these `source.kind` → do not inject, only attach the compaction listener;
   * - Not present (new session) → inject once;
   * - After compaction → always re-inject (compaction shadows them; the only case that must be repaired).
   *
   * @param sessionId - Session id.
   * @param options - `force` skips the history check (used when restoring a session, guaranteeing the context is there after restore).
   * @returns Whether it was actually delivered (false for another session / agent not ready / already present).
   */
  attach(sessionId: string, options: { readonly force?: boolean } = {}): boolean {
    if (this.sessions.has(sessionId)) return false
    if (this.options.routeOf(sessionId) === undefined) {
      // The engine runs "start the session → then write assigneeSessionId", while this function
      // fires as soon as the session is created; the two are tens of milliseconds apart. Waiting
      // only for the next event could miss a one-step "hello" turn because the first round ends
      // before the next event. Retry a few times on a schedule (about 1.3 s total; for ordinary
      // sessions these are just a few empty checks).
      this.retryLater(sessionId, options)
      return false
    }
    const agent = this.options.agentOf(sessionId)
    if (agent?.ctx?.on === undefined) {
      // Returning silently would make "why was nothing delivered" undiagnosable: timing issues and configuration issues call for completely different fixes.
      this.options.log('info', 'imp-context-skipped', `${sessionId}: agent 作用域还没就绪（没有 ctx.on）`)
      return false
    }
    const entries = this.options.render(sessionId)
    if (entries.length === 0) {
      this.options.log('info', 'imp-context-skipped', `${sessionId}: 渲染不出任何上下文（助手/频道查不到）`)
      return false
    }
    this.retries.delete(sessionId)
    this.clearRetry(sessionId)

    const handle = installContextDelivery(agent.ctx, [])
    // Deduplication runs **before the first step**: the batch handed in at session creation is
    // not in the history snapshot yet, so judging on the spot would say "absent" and inject
    // twice into the same session. Session restore (force) is the exception; see `recheck`.
    if (options.force === true) {
      handle.push(entries)
      this.options.log('info', 'imp-context-delivered', `${sessionId}: ${entries.map(entry => entry.name).join('、')}`)
    } else {
      handle.ensure(() => {
        const missing = entries.filter(entry => !deliveredKinds(agent).has(entry.name))
        this.options.log('info', missing.length === 0 ? 'imp-context-present' : 'imp-context-delivered',
          `${sessionId}: ${(missing.length === 0 ? entries : missing).map(entry => entry.name).join('、')}`)
        return missing
      })
    }
    // Compaction shadows the context messages: listen on this session's agent scope and inject once more.
    const offCompaction = agent.ctx.on('session/event', ((_session: unknown, event: unknown): void => {
      if ((event as { type?: unknown } | undefined)?.type !== 'compaction/end') return
      if ((event as { data?: { error?: unknown } }).data?.error !== undefined) return
      this.reinject(sessionId, '压缩完成')
    }) as never)
    this.sessions.set(sessionId, { handle, offCompaction })
    return true
  }

  /**
   * **Force one re-injection** on session restore (`agent/created`).
   *
   * History is not consulted here because restore makes the host rebuild the system prompt,
   * and the user wants "it is really there in this round after restore"; a history check only
   * says "it was injected", not "it is currently in effect". Restore is rare (opening a
   * session, process restart), so injecting once more is preferable — under `snapshot`
   * semantics a later write of the same kind replaces the earlier one and the model uses the
   * latest.
   *
   * Ordinary rounds use `attach`'s history check, so nothing accumulates per round.
   *
   * @returns Whether it was delivered.
   */
  recheck(sessionId: string, source?: string): boolean {
    if (this.options.routeOf(sessionId) === undefined) {
      this.retryLater(sessionId, { force: source === 'resume' })
      return false
    }
    const entries = this.options.render(sessionId)
    if (entries.length === 0) return false
    const delivery = this.sessions.get(sessionId)
    // The rule is "once per agent/created, not once per round". A new session's content was
    // already handed in by the creation leg, so pushing it again duplicates it in the same
    // round (observed); only resume (reopening a session / opening after restart) must
    // re-inject unconditionally, because the user wants it present in the restored round.
    const force = source === 'resume'
    if (delivery === undefined) {
      this.retries.delete(sessionId)
      this.clearRetry(sessionId)
      return this.attach(sessionId, { force })
    }
    if (!force) return true
    delivery.handle.push(entries)
    this.options.log('info', 'imp-context-restored',
      `${sessionId}: ${entries.map(entry => entry.name).join('、')}`)
    return true
  }

  /** Retry schedule while the relation table is not yet written: about 1.3 s total, enough to cover the engine's tens-of-milliseconds race. */
  private retryLater(sessionId: string, options: { readonly force?: boolean }): void {
    const delays = this.options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS
    const used = this.retries.get(sessionId) ?? 0
    if (used >= delays.length) {
      if (!this.exhausted.has(sessionId)) {
        this.exhausted.add(sessionId)
        this.options.log('warn', 'imp-context-route-missing',
          `${sessionId}: 重试 ${String(delays.length)} 次仍查不到路由，放弃本会话`)
      }
      return
    }
    this.retries.set(sessionId, used + 1)
    this.clearRetry(sessionId)
    const timer = setTimeout(() => {
      this.retryTimers.delete(sessionId)
      this.attach(sessionId, options)
    }, delays[used])
    // Do not hold the process open on exit.
    ;(timer as { unref?: () => void }).unref?.()
    this.retryTimers.set(sessionId, timer)
  }

  private clearRetry(sessionId: string): void {
    const timer = this.retryTimers.get(sessionId)
    if (timer === undefined) return
    clearTimeout(timer as never)
    this.retryTimers.delete(sessionId)
  }

  /**
   * Re-inject after compaction. For tests and explicit calls only — the production path is
   * triggered by the `session/event` listener attached in `attach`, with no external call.
   *
   * @returns Whether it was delivered.
   */
  onCompaction(sessionId: string): boolean {
    return this.reinject(sessionId, '压缩完成')
  }

  dispose(): void {
    for (const delivery of this.sessions.values()) {
      try {
        delivery.offCompaction?.()
      } catch {
        // Already disposed with the scope
      }
      delivery.handle.dispose()
    }
    this.sessions.clear()
  }

  private reinject(sessionId: string, reason: string): boolean {
    const delivery = this.sessions.get(sessionId)
    // Confirm the handle is attached before rendering: rendering with `afterCompaction`
    // consumes the remember window, and it must not be consumed before knowing where to deliver.
    if (delivery === undefined) return this.attach(sessionId)
    const entries = this.options.render(sessionId, { afterCompaction: true })
    if (entries.length === 0) return false
    delivery.handle.push(entries)
    this.options.log('info', 'imp-context-reinjected',
      `${sessionId}: ${reason} → ${entries.map(entry => entry.name).join('、')}`)
    return true
  }
}
