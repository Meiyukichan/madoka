/**
 * Ephemeral session facade: run a one-shot, ungrouped session that is discarded when done.
 *
 * Three deliberate differences from a workspace session: no workspace attach; `cwd` is provided
 * by the caller; the sandbox default is **fixed** to `workspace-write` (does not follow the GUI
 * global default, for predictability).
 *
 * @module dsh-magica-agent-dsh/sessions/ephemeral
 */

import {
  applyPermission,
  buildPluginMessage,
  buildUserMessage,
  composeAgentScope,
  emptyRunState,
  installContextDelivery,
  isTurnCompleted,
  pickModel,
  formatDuration,
  releaseRunState,
  resolveAgents,
  resolveAgentPresetId,
  resolvePermission,
  resolveResumeTarget,
  assertSessionNotLive,
  toResumeError,
  runTurnVerified,
  SessionResumeError,
  snapshotRunState,
  type ApprovalRecord,
  toMessages,
  warnLedgerWriteFailure,
  errorMessage,
  type ContextDeliveryHandle,
  type ObserverHooks,
  type PluginContextEntry,
  type ResolvedModel,
  type ResumeFailure,
  type SessionRunState,
  type TurnSettlement,
} from './core.ts'
import {
  getSessionStore,
  type SessionRecord,
  type SessionRecordStore,
} from './store.ts'
import { AGENT_ID } from '../identity.ts'
import { installFailFastAnswerer, snapshotPendingApprovals } from './approval.ts'
import { effectOf, asReasoningEffortId, serviceOf } from '../shared/dsh.ts'
import { installFailFastQuestionAnswerer, snapshotPendingQuestions } from './questions.ts'
import { noteMagicaSession } from '../interactions/ownership.ts'
import type {
  DshAgentHandleLike,
  DshAgentSetup,
  DshCancelCause,
  DshSandboxMode,
  DshSessionTitleLike,
  DshTurnEndReason,
  DshUserMessageLike,
} from '../shared/dsh.ts'

/** Model route for ephemeral sessions (supports `reasoningEffort`; workspace sessions deliberately do not). */
export interface EphemeralModel {
  provider: string
  model: string
  reasoningEffort?: string
}

/** Permission name (= dsh's `SandboxMode`, re-exported from `PresetSpec`, not a copied union). */
export type SessionPermission = DshSandboxMode

/** Default sandbox. */
export const DEFAULT_SANDBOX: SessionPermission = 'workspace-write'

/** Default TTL: 30 minutes. */
export const DEFAULT_TTL_MS = 30 * 60_000

/** Plugin rule injected when `noInteraction` is on by default. */
export const NO_INTERACTION_PREFIX = 'Do not ask the user questions; complete or answer directly.'

/** Default producer name: only for diagnostics/errors; V4 sources no longer write a `plugin` field. */
const DEFAULT_CONTEXT_PLUGIN = 'dsh-magica-spellbook'

/** Construction options. */
export interface RunEphemeralSessionOptions {
  sessionId?: string
  newSessionId?: () => string
  /** Producer name: only for diagnostics/errors; not written into message sources. */
  contextPlugin?: string
  cwd: string
  /** First-turn user text; omitted = wake directly with the first named context from `context` (no user bubble). */
  prompt?: string | string[]
  /** Session title; pinned after session creation and before the first turn starts. */
  title?: string
  context?: PluginContextEntry | readonly PluginContextEntry[]
  agentPresetId?: string | false
  setup?: DshAgentSetup
  model?: EphemeralModel
  sandbox?: SessionPermission
  onText?: (text: string) => void
  onTurnEnd?: (reason: DshTurnEndReason, turn: number) => void
  ttlMs?: number
  /** Creator identity (canonical id); written to the ledger and checked on resume. */
  agentId?: string
  /** Original caller alias; differs from agentId when a fallback occurs. */
  requestedAgent?: string
  /** `requestedAgent` is not installed; actually fell back to `agentId`. */
  agentFallback?: boolean
  /** ★ Watchdog: fallback when `whenIdle()` does not converge (0.1.6 had the capability but the facade did not pass it). */
  idleTimeoutMs?: number
  noInteraction?: boolean
  storeDir?: string
}

/** Public state. */
export interface EphemeralSessionState {
  running: boolean
  messages: string[]
  done: boolean
  error: string | null
  errorCode?: ResumeFailure
  turnEnds: DshTurnEndReason[]
  outcome?: string
  externallyDisposed: boolean
  disposed: boolean
  resumed: boolean
  ledgerWriteFailed?: boolean
  /** Ephemeral sessions always install fail-fast, so this is always an empty array. */
  pendingApprovals: readonly never[]
  pendingQuestions: readonly never[]
  /** Approval history (same shape as the workspace facade: the board reads both the same way). */
  approvals: ApprovalRecord[]
  approvalPolicy?: string
  sandboxMode?: string
  planMode?: boolean
}

/** Public handle. */
export type PushMode = 'followup' | 'steer' | 'inject' | 'skipped'

export interface SessionQuiescenceOptions {
  /** Hard cap for the whole wait; default 10 minutes. */
  timeoutMs?: number
  /** Polling interval; default 5 seconds. */
  pollMs?: number
  /** How long parent and descendants must stay idle before declaring quiescence; default 10 seconds (two 5s polls). */
  quietMs?: number
}

export interface EphemeralSessionHandle {
  id: string
  resumed: boolean
  firstTurn: Promise<TurnSettlement>
  getState(): EphemeralSessionState
  followup(message: string | string[]): Promise<TurnSettlement>
  /** Wake one turn with named contexts only (no user followup text). */
  followupNamedContext(entries: PluginContextEntry | readonly PluginContextEntry[]): Promise<TurnSettlement>
  injectContext(entries: PluginContextEntry | readonly PluginContextEntry[]): boolean
  /** Three delivery modes: idle→followup / running→steer / otherwise inject (S2). */
  pushNamedContext(entries: PluginContextEntry | readonly PluginContextEntry[], options?: { wake?: 'idle' | 'always' }): PushMode
  /** Interject directly (does not wait for the next turn, S1). */
  steer(message: string | string[]): boolean
  /**
   * Wait until the parent agent and every live descendant are idle for a short quiet
   * window. Used by callers whose main turn may settle before its subagents finish.
   */
  waitForQuiescence?(options?: SessionQuiescenceOptions): Promise<boolean>
  cancel(cause?: DshCancelCause): void
  dispose(): Promise<void>
  wake(): Promise<void>
}

function emptySettlement(): TurnSettlement {
  return { completed: false, texts: [], externallyDisposed: true }
}

/** Unref'd delay: quiescence polling must not hold the host open. */
function delay(ms: number): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

function lastSettlement(state: SessionRunState): TurnSettlement {
  const reason = state.turnEnds.length === 0 ? undefined : state.turnEnds[state.turnEnds.length - 1]
  return {
    ...(reason !== undefined ? { reason, kind: reason.kind } : {}),
    completed: isTurnCompleted(reason),
    texts: [],
    externallyDisposed: state.externallyDisposed,
  }
}

/**
 * Run an ephemeral session.
 * @param ctx - Host context (the library does not inject; everything goes through `ctx.get`).
 * @param options - See the type.
 */
/** Duration text (defined in core, shared by both facades). */
/** Duration text: under 1 minute say ms/seconds, avoiding `Math.round(120/60000)=0` becoming "0 minutes". */



export function runEphemeralSession(ctx: unknown, options: RunEphemeralSessionOptions): EphemeralSessionHandle {
  const store: SessionRecordStore | null = getSessionStore(ctx, options.storeDir)
  const target = resolveResumeTarget(store, options.sessionId, 'magica', 'ephemeral', options.newSessionId)
  const sessionId = target.sessionId
  const record: SessionRecord | undefined = target.record
  const resumed = target.resumed
  // No cross-agent resume. A legacy (v1) record carries no `agent`, and those
  // sessions all belong to this DSH agent, so it counts as ours.
  if (resumed && record !== undefined && options.agentId !== undefined) {
    const owner = record.agent ?? AGENT_ID
    if (owner !== options.agentId) {
      throw new Error(
        `agent-mismatch: session "${sessionId}" was created by ${owner}, `
          + `${options.agentId} cannot resume it`,
      )
    }
  }

  const contextPlugin = options.contextPlugin ?? DEFAULT_CONTEXT_PLUGIN
  const sandbox = options.sandbox ?? (record?.permission as SessionPermission | undefined) ?? DEFAULT_SANDBOX
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS
  // Model: explicit caller value → ledger → dsh's agentDefaultModel; throw synchronously if none (do not create an agent without a model)
  const model = pickModel(ctx, options.model, record)

  const state = emptyRunState()
  const contexts: DshUserMessageLike[] = [
    ...toMessages(contextPlugin, options.context),
    ...((options.noInteraction ?? true) ? [buildPluginMessage(contextPlugin, NO_INTERACTION_PREFIX)] : []),
  ]

  let handle: DshAgentHandleLike | null = null

/** One named context → delivery mode. */

/**
 * Three delivery modes (folding review report §7-S2 into the SDK).
 *
 * - Session idle → `followup` (start a turn);
 * - Running → `steer` (insert into the nearest step, without queueing for the next turn);
 * - Status unavailable/ended → `inject` (hang in the inbox and wait for the next wake).
 */
function pushNamedContextImpl(
  entries: PluginContextEntry | readonly PluginContextEntry[],
  options?: { wake?: 'idle' | 'always' },
): PushMode {
  const messages = toMessages(contextPlugin, entries)
  if (messages.length === 0 || handle === null || disposed) return 'skipped'
  const agent = handle.agent
  const status = agent.status
  if ((options?.wake ?? 'idle') === 'always' || status === 'running') {
    for (const message of messages) agent.steer(message)
    return 'steer'
  }
  if (status === 'idle') {
    for (const message of messages) agent.followup(message)
    return 'followup'
  }
  for (const message of messages) agent.inject(message)
  return 'inject'
}

/** Interject directly (no queueing). */
function steerImpl(message: string | string[]): boolean {
  if (disposed || handle === null) return false
  const blocks = Array.isArray(message) ? message : [message]
  for (const block of blocks) handle.agent.steer(buildUserMessage(block))
  return true
}

  let unsubscribe: (() => void) | null = null
  let delivery: ContextDeliveryHandle | null = null
  let mountedPresetId: string | undefined
  const uninstall: Array<() => void> = []
  let disposed = false
  let reattached = false
  let disposing: Promise<void> | undefined
  let timer: ReturnType<typeof setTimeout> | null = null
  let firstResult: Promise<TurnSettlement> | null = null
  let turnDone: Promise<void> = Promise.resolve()

  const hooks: ObserverHooks = {
    ...(options.onText !== undefined ? { onText: options.onText } : {}),
    ...(options.onTurnEnd !== undefined ? { onTurnEnd: options.onTurnEnd } : {}),
  }

  function makeSetup(): DshAgentSetup {
    return async (agentCtx) => {
      const composition = await composeAgentScope({
        ctx,
        agentCtx,
        sessionId,
        state,
        hooks,
        presetId: options.agentPresetId,
        userSetup: options.setup,
      })
      unsubscribe = composition.unsubscribe
      if (composition.presetId !== undefined) mountedPresetId = composition.presetId
      // The delivery handle must be **permanently installed** (D11-2 / old implementation `ephemeral.ts:461`):
      // `injectContext` must still work after wake. Earlier, `if (!reattached)` skipped installation, so
      // woken ephemeral sessions always had injectContext false. Pass an empty initial queue on resume/wake (context was already consumed).
      if (delivery === null) {
        // No `prompt` means the initial named contexts are the first-turn messages;
        // delivering them through the pre-step queue as well would duplicate them.
        const initialContexts = options.prompt === undefined ? [] : contexts
        delivery = installContextDelivery(agentCtx, resumed || reattached ? [] : initialContexts)
      }
      return composition.commit
    }
  }

  async function createAgent(agents: ReturnType<typeof resolveAgents>): Promise<DshAgentHandleLike> {
    let presetId = options.agentPresetId
    if (presetId !== false) presetId = await resolveAgentPresetId(ctx, presetId)
    const created = await agents.create({
      sessionId,
      meta: {
        cwd: options.cwd,
        ...(typeof presetId === 'string' ? { agentPreset: presetId } : {}),
      },
      agentOptions: {
        provider: model.provider,
        model: model.model,
        ...(model.reasoningEffort !== undefined
          ? { reasoningEffort: asReasoningEffortId(model.reasoningEffort) }
          : {}),
      },
      setup: makeSetup(),
    })
    return created
  }

  async function resumeAgent(agents: ReturnType<typeof resolveAgents>): Promise<DshAgentHandleLike> {
    if (record?.customSetup === true && options.setup === undefined) {
      throw new SessionResumeError(
        'SESSION_SETUP_REQUIRED',
        `${sessionId} was created with a custom setup; pass the same \`setup\` again to resume `
          + '(closures cannot be stored in the ledger)',
      )
    }
    // Early check (C22): if the session is still live, return `SESSION_LIVE` directly instead of waiting for dsh to throw and normalizing
    assertSessionNotLive(agents, sessionId)
    try {
      return await agents.resume({
        resumeSessionId: sessionId,
        agentOptions: {
          provider: model.provider,
          model: model.model,
          ...(model.reasoningEffort !== undefined
            ? { reasoningEffort: asReasoningEffortId(model.reasoningEffort) }
            : {}),
        },
        setup: makeSetup(),
      })
    } catch (error) {
      // Normalize: errors like dsh's "already owned by an active write handle" must carry a structured code,
      // otherwise callers can only read the string (real-world regression: errorCode was always undefined)
      throw toResumeError(error, sessionId)
    }
  }

  function writeRecord(mountedPresetId?: string): void {
    if (store === null) return
    try {
      store.put({
        sessionId,
        kind: 'ephemeral',
        createdAt: record?.createdAt ?? Date.now(),
        model,
        // Explicit caller value wins (l.md:488-489 "options take precedence"); otherwise reuse the ledger value.
        // Earlier the ledger won: a sandbox passed on resume applied to the session, but the ledger kept the old value → long-term drift.
        permission: sandbox ?? (resumed ? record?.permission : undefined),
        cwd: options.cwd ?? (resumed ? record?.cwd : undefined),
        ...(mountedPresetId !== undefined
          ? { agentPresetId: mountedPresetId }
          : typeof options.agentPresetId === 'string'
            ? { agentPresetId: options.agentPresetId }
            : record?.agentPresetId !== undefined
              ? { agentPresetId: record.agentPresetId }
              : {}),
        ...(options.setup !== undefined ? { customSetup: true } : {}),
        agent: options.agentId ?? AGENT_ID,
        ...(options.requestedAgent === undefined ? {} : { requestedAgent: options.requestedAgent }),
        ...(options.agentFallback === true ? { agentFallback: true } : {}),
      })
      noteMagicaSession(sessionId, options.storeDir)
    } catch (error) {
      state.ledgerWriteFailed = true
      warnLedgerWriteFailure(ctx, `ledger write failed for ${sessionId}: ${errorMessage(error)}`)
    }
  }

  function stopTimer(): void {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  function startTimer(): void {
    stopTimer()
    if (!(ttlMs > 0)) return
    timer = setTimeout(() => {
      timer = null
      if (disposed) return
      state.running = false
      state.done = true
      state.error = `临时会话超时（${formatDuration(ttlMs)}未完成）`
      void dispose()
    }, ttlMs)
    timer.unref?.()
  }

  async function runOneTurn(message: DshUserMessageLike | undefined, alreadyDelivered: boolean): Promise<TurnSettlement> {
    if (disposed || handle === null) throw new Error('session disposed or agent not ready')
    startTimer()
    try {
      return await runTurnVerified(handle, state, message, alreadyDelivered, options.idleTimeoutMs)
    } finally {
      stopTimer()
    }
  }

  /**
   * Install fail-fast answerers.
   *
   * ⚠️ Only install when `noInteraction !== false`: when the caller explicitly wants "human in the loop"
   * (`noInteraction: false`), auto-declining would **swallow** questions and approvals meant for the
   * upper layer (GUI / the plugin's own HTTP surface)—in production this shows up as `question.fail-fast`
   * answering first, and the takeover side never sees pending items.
   */
  function installInteractionHandlers(): void {
    if (options.noInteraction === false) return
    uninstall.push(installFailFastAnswerer(ctx, sessionId))
    uninstall.push(installFailFastQuestionAnswerer(ctx, sessionId))
  }

  function pinTitle(): void {
    if (options.title === undefined || handle === null) return
    const titles = serviceOf<DshSessionTitleLike>(ctx, 'sessionTitle')
    try {
      titles?.rename?.(handle.agent.session, options.title)
    } catch {
      // cosmetic: failing to pin the title does not affect the task
    }
  }

  async function startFirstTurn(): Promise<TurnSettlement> {
    const agents = resolveAgents(ctx)
    handle = resumed ? await resumeAgent(agents) : await createAgent(agents)
    if (disposed) {
      try {
        await handle.dispose()
      } catch {
        // already released
      }
      return emptySettlement()
    }
    installInteractionHandlers()
    if (!resumed || options.sandbox !== undefined) {
      const applied = applyPermission(ctx, handle.agent.session, resolvePermission(ctx, sandbox))
      if (applied === 'none') {
        warnLedgerWriteFailure(ctx, `permission "${sandbox}" was not applied to ${sessionId}`)
      }
    }
    pinTitle()
    writeRecord(mountedPresetId)
    let settlement: TurnSettlement
    if (options.prompt === undefined) {
      if (contexts.length === 0) throw new Error('runEphemeralSession: prompt omitted and no context to wake the first turn')
      state.running = true
      state.done = false
      for (const message of contexts) handle.agent.followup(message)
      settlement = await runOneTurn(undefined, true)
    } else {
      settlement = await runOneTurn(buildUserMessage(options.prompt), false)
    }
    if (!disposed) {
      state.running = false
      state.done = true
    }
    return settlement
  }

  function ensureFirstTurn(): Promise<TurnSettlement> {
    firstResult ??= startFirstTurn().catch((error: unknown) => {
      state.running = false
      state.done = true
      state.error = errorMessage(error)
      if (error instanceof SessionResumeError) state.errorCode = error.code
      return lastSettlement(state)
    })
    return firstResult
  }

  async function runDispose(): Promise<void> {
    disposed = true
    stopTimer()
    // Remove interaction takeovers first: they settle all held approvals/questions, otherwise the turn hangs forever
    for (const off of uninstall.splice(0, uninstall.length)) {
      try {
        off()
      } catch {
        // already unregistered
      }
    }
    try {
      unsubscribe?.()
    } catch {
      // already unregistered
    }
    delivery?.dispose()
    delivery = null
    state.running = false
    state.done = true
    const current = handle
    handle = null
    if (current !== null) {
      try {
        await current.dispose()
      } catch {
        // best-effort
      }
    }
    releaseRunState(state)
  }

  async function dispose(): Promise<void> {
    if (disposed) {
      if (disposing !== undefined) await disposing
      return
    }
    disposing = runDispose()
    try {
      await disposing
    } finally {
      disposing = undefined
    }
  }

  /**
   * Wait until both the parent agent and every live descendant are idle for a short
   * quiet window. `listDescendants` reads the durable subagent catalog without
   * loading or resuming any agent; `activity` is the host's live-session check.
   */
  async function waitForQuiescence(options: SessionQuiescenceOptions = {}): Promise<boolean> {
    const timeoutMs = options.timeoutMs ?? 600_000
    const pollMs = options.pollMs ?? 5_000
    const quietMs = options.quietMs ?? 10_000
    const deadline = Date.now() + timeoutMs
    let calmSince: number | undefined
    let sawDescendant = false
    while (Date.now() < deadline) {
      if (disposed) return false
      const parentRunning = handle?.agent.status === 'running'
      let childRunning = false
      try {
        const scope = ctx as { get?: (name: string) => unknown }
        const runtime = scope.get?.('subagents') as
          | { listDescendants?: (root: string) => Promise<readonly { kind?: string; activity?: string }[]> }
          | undefined
        if (runtime?.listDescendants !== undefined) {
          const rows = await runtime.listDescendants(sessionId)
          if (rows.length > 0) sawDescendant = true
          childRunning = rows.some(row => row.kind === 'child' && row.activity === 'running')
        }
      } catch {
        // Subagent inspection is optional; without it the parent state is the only signal.
      }
      // No descendant ever existed: there is nothing that could still be running,
      // so avoid paying one polling interval on ordinary turns.
      if (!parentRunning && !childRunning && !sawDescendant) return true
      if (parentRunning || childRunning) {
        calmSince = undefined
      } else if (calmSince === undefined) {
        calmSince = Date.now()
      } else if (Date.now() - calmSince >= quietMs) {
        // Re-read after the quiet window: a subagent settlement may have queued a
        // parent continuation turn after the previous sample.
        if (handle?.agent.status !== 'running') return true
        calmSince = undefined
      }
      await delay(pollMs)
    }
    return false
  }

  async function wake(): Promise<void> {
    if (!disposed) return
    if (disposing !== undefined) await disposing
    const agents = resolveAgents(ctx)
    reattached = true
    disposed = false
    let revived: DshAgentHandleLike
    try {
      revived = await resumeAgent(agents)
    } catch (error) {
      disposed = true
      throw error
    }
    if (disposed) {
      try {
        await revived.dispose()
      } catch {
        // already released
      }
      return
    }
    handle = revived
    state.disposed = false
    state.done = false
    state.error = null
    installInteractionHandlers()
    writeRecord()
  }

  function followup(message: string | string[]): Promise<TurnSettlement> {
    const previous = turnDone
    const mine = previous.then(async () => {
      if (disposed) throw new Error('session disposed')
      if (handle === null) throw new Error('agent handle not created yet')
      if (state.error !== null) throw new Error(`previous turn errored: ${state.error}`)
      state.running = true
      state.done = false
      try {
        return await runOneTurn(buildUserMessage(message), false)
      } catch (error) {
        if (!disposed) {
          state.running = false
          state.done = true
          state.error = errorMessage(error)
        }
        throw error
      } finally {
        if (!disposed) {
          state.running = false
          state.done = true
        }
      }
    })
    turnDone = mine.then(
      () => undefined,
      () => undefined,
    )
    return mine
  }

  /**
   * Wake one turn with named contexts only: no user bubble, one settlement.
   *
   * Mirrors the workspace-session implementation, but runs on the ephemeral queue so
   * the first turn and all later turns stay serialized.
   */
  function followupNamedContext(
    entries: PluginContextEntry | readonly PluginContextEntry[],
  ): Promise<TurnSettlement> {
    const messages = toMessages(contextPlugin, entries)
    if (messages.length === 0) {
      return Promise.reject(new Error('followupNamedContext requires at least one entry'))
    }
    const previous = turnDone
    const mine = previous.then(async () => {
      if (disposed) throw new Error('session disposed')
      if (handle === null) throw new Error('agent handle not created yet')
      if (state.error !== null) throw new Error(`previous turn errored: ${state.error}`)
      state.running = true
      state.done = false
      try {
        for (const message of messages) handle.agent.followup(message)
        return await runOneTurn(undefined, true)
      } catch (error) {
        if (!disposed) {
          state.running = false
          state.done = true
          state.error = errorMessage(error)
        }
        throw error
      } finally {
        if (!disposed) {
          state.running = false
          state.done = true
        }
      }
    })
    turnDone = mine.then(
      () => undefined,
      () => undefined,
    )
    return mine
  }

  const firstTurn = ensureFirstTurn()

  // Auto-dispose when the plugin unloads (fiber inactive): otherwise the agent handle / observers / context delivery leak.
  effectOf(ctx, () => () => {
    void dispose()
  }, 'magica:ephemeral:dispose')

  return {
    id: sessionId,
    resumed,
    firstTurn,
    getState(): EphemeralSessionState {
      const snapshot = snapshotRunState(state)
      return {
        running: snapshot.running,
        messages: snapshot.messages,
        done: snapshot.done,
        error: snapshot.error,
        ...(snapshot.errorCode !== undefined ? { errorCode: snapshot.errorCode } : {}),
        turnEnds: snapshot.turnEnds,
        ...(snapshot.outcome !== undefined ? { outcome: snapshot.outcome } : {}),
        externallyDisposed: snapshot.externallyDisposed,
        disposed: snapshot.disposed,
        resumed,
        ...(snapshot.ledgerWriteFailed !== undefined ? { ledgerWriteFailed: snapshot.ledgerWriteFailed } : {}),
        pendingApprovals: [],
        pendingQuestions: [],
        // The field must exist: the board reads both facades the same way (ephemeral sessions are always fail-fast, so the array is usually empty)
        approvals: snapshot.approvals,
        ...(snapshot.approvalPolicy !== undefined ? { approvalPolicy: snapshot.approvalPolicy } : {}),
        ...(snapshot.sandboxMode !== undefined ? { sandboxMode: snapshot.sandboxMode } : {}),
        ...(snapshot.planMode !== undefined ? { planMode: snapshot.planMode } : {}),
      }
    },
    followup,
    followupNamedContext,
    injectContext(entries) {
      const messages = toMessages(contextPlugin, entries)
      if (delivery === null || messages.length === 0) return false
      delivery.push(messages)
      return true
    },
    pushNamedContext(entries, options) {
      return pushNamedContextImpl(entries, options)
    },
    steer(message) {
      return steerImpl(message)
    },
    waitForQuiescence,
    cancel(cause: DshCancelCause = { kind: 'hook', reason: 'magica:cancel' }) {
      if (disposed || handle === null) return
      try {
        handle.agent.cancel(cause, { keepInbox: true })
      } catch {
        // already ended
      }
    },
    dispose,
    wake,
  }
}

/** Read-only entry for reading pending items from outside the facade (always empty for ephemeral sessions, kept for a uniform shape). */
export function ephemeralPending(sessionId: string): {
  approvals: ReturnType<typeof snapshotPendingApprovals>
  questions: ReturnType<typeof snapshotPendingQuestions>
} {
  return {
    approvals: snapshotPendingApprovals(sessionId),
    questions: snapshotPendingQuestions(sessionId),
  }
}
