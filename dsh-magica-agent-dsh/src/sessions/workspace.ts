/**
 * Workspace session facade: attach to a workspace, appear in the GUI list, and optionally take over human interaction.
 *
 * Differences from ephemeral sessions are only in **creation parameters** and **lifecycle policy** (the kernel is fully shared).
 *
 * @module dsh-magica-agent-dsh/sessions/workspace
 */

import {
  applyPermission,
  assertSessionNotLive,
  buildUserMessage,
  composeAgentScope,
  emptyRunState,
  errorMessage,
  installContextDelivery,
  isTurnCompleted,
  pickModel,
  formatDuration,
  releaseRunState,
  resolveAgents,
  resolveAgentPresetId,
  resolvePermission,
  resolveResumeTarget,
  toResumeError,
  runTurnVerified,
  SessionResumeError,
  snapshotRunState,
  type ApprovalRecord,
  toMessages,
  warnLedgerWriteFailure,
  type ContextDeliveryHandle,
  type ObserverHooks,
  type PluginContextEntry,
  type ResumeFailure,
  type SessionRunState,
  type TurnSettlement,
} from './core.ts'
import { getSessionStore, type SessionRecord, type SessionRecordStore } from './store.ts'
import { AGENT_ID } from '../identity.ts'
import { installApprovalAnswerer, snapshotPendingApprovals, type PendingApproval } from './approval.ts'
import { installQuestionAnswerer, snapshotPendingQuestions, type PendingQuestion } from './questions.ts'
import { getWorkspaceRegistry, normalizeProjectPath, type EnsureWorkspaceOptions } from './ensure-workspace.ts'
import { noteMagicaSession } from '../interactions/ownership.ts'
import { effectOf, serviceOf, asReasoningEffortId, asWorkspaceId } from '../shared/dsh.ts'
import type {
  DshAgentHandleLike,
  DshAgentSetup,
  DshCancelCause,
  DshSessionTitleLike,
  DshTurnEndReason,
  DshUserMessageLike,
} from '../shared/dsh.ts'
import type { SessionPermission } from './ephemeral.ts'

/** Human interaction takeover options. */
export interface HumanInteractionOptions {
  approvalTimeoutMs?: number
  questionTimeoutMs?: number
}

/** Construction options. */
export interface RunWorkspaceSessionOptions {
  sessionId?: string
  newSessionId?: () => string
  workspaceId: string
  /** Must equal the workspace's canonical path (attach strictly compares the session header cwd). */
  workspacePath: string
  /** First user turn; omit to wake with the named `context` only (no user bubble). */
  prompt?: string | string[]
  title?: string
  /** Producer name: only for diagnostics/errors; not written into message sources. */
  contextPlugin?: string
  context?: PluginContextEntry | readonly PluginContextEntry[]
  agentPresetId?: string | false
  setup?: DshAgentSetup
  /** ⚠️ Deliberately does not support `reasoningEffort` (unlike ephemeral sessions). */
  model?: { provider: string; model: string }
  permission?: SessionPermission
  humanInteraction?: HumanInteractionOptions
  onText?: (text: string) => void
  onTurnEnd?: (reason: DshTurnEndReason, turn: number) => void
  ttlMs?: number
  /** ★ Watchdog: fallback when `whenIdle()` does not converge. */
  idleTimeoutMs?: number
  storeDir?: string
  /** Creator identity (canonical id); written to the ledger and checked on resume. */
  agentId?: string
  /** Original caller alias; differs from agentId when a fallback occurs. */
  requestedAgent?: string
  /** `requestedAgent` is not installed; actually fell back to `agentId`. */
  agentFallback?: boolean
}

/** Public state. */
export interface WorkspaceSessionState {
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
  attachError?: string
  workspaceAttached: boolean
  ledgerWriteFailed?: boolean
  pendingApprovals: PendingApproval[]
  pendingQuestions: PendingQuestion[]
  /** Approval history (m.md §13.5: the board needs `waitedMs` etc., not just "pending"). */
  approvals: ApprovalRecord[]
  /** Runtime policy/mode snapshot (l.md:38: the board reads `state.sandboxMode`). */
  approvalPolicy?: string
  sandboxMode?: string
  planMode?: boolean
}

/** Public handle. */
export type PushMode = 'followup' | 'steer' | 'inject' | 'skipped'

export interface WorkspaceSessionHandle {
  id: string
  resumed: boolean
  firstTurn: Promise<TurnSettlement>
  getState(): WorkspaceSessionState
  followup(message: string | string[]): Promise<TurnSettlement>
  /** Wake one turn with named plugin contexts and return its settlement (no user message). */
  followupNamedContext(entries: PluginContextEntry | readonly PluginContextEntry[]): Promise<TurnSettlement>
  injectContext(entries: PluginContextEntry | readonly PluginContextEntry[]): boolean
  /** Three delivery modes: idle→followup / running→steer / otherwise inject (S2). */
  pushNamedContext(entries: PluginContextEntry | readonly PluginContextEntry[], options?: { wake?: 'idle' | 'always' }): PushMode
  /** Interject directly (does not wait for the next turn, S1). */
  steer(message: string | string[]): boolean
  cancel(cause?: DshCancelCause): void
  dispose(): Promise<void>
  wake(): Promise<void>
}

const DEFAULT_CONTEXT_PLUGIN = 'dsh-magica-spellbook'
const MAX_APPROVAL_ARGS_CHARS = 2000

function emptySettlement(): TurnSettlement {
  return { completed: false, texts: [], externallyDisposed: true }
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
 * Run a workspace session.
 * @param ctx - Host context.
 * @param options - See the type.
 */


export function runWorkspaceSession(
  ctx: unknown,
  options: RunWorkspaceSessionOptions,
): WorkspaceSessionHandle {
  const store: SessionRecordStore | null = getSessionStore(ctx, options.storeDir)
  const target = resolveResumeTarget(store, options.sessionId, 'magica-ws', 'workspace', options.newSessionId)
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
  const workspacePath = normalizeProjectPath(options.workspacePath)

  const contextPlugin = options.contextPlugin ?? DEFAULT_CONTEXT_PLUGIN
  // Model: explicit caller value → ledger → dsh's agentDefaultModel; throw synchronously if none (do not create an agent without a model)
  const model = pickModel(ctx, options.model, record)
  const ttlMs = options.ttlMs
  const state = emptyRunState()
  const contexts = toMessages(contextPlugin, options.context)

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
  const uninstall: Array<() => void> = []
  const toolCallArgs = new Map<string, string>()
  let mountedPresetId: string | undefined
  let workspaceAttached = false
  let attachError: string | undefined
  let disposed = false
  let disposing: Promise<void> | undefined
  let reattached = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let firstResult: Promise<TurnSettlement> | null = null
  let turnDone: Promise<void> = Promise.resolve()

  const hooks: ObserverHooks = {
    ...(options.onText !== undefined ? { onText: options.onText } : {}),
    ...(options.onTurnEnd !== undefined ? { onTurnEnd: options.onTurnEnd } : {}),
    // Record tool args only when human interaction is needed (otherwise it wastes memory)
    ...(options.humanInteraction !== undefined
      ? {
          onToolCall: (callId: string, _toolName: string, args: string) => {
            toolCallArgs.set(callId, args.length > MAX_APPROVAL_ARGS_CHARS ? `${args.slice(0, MAX_APPROVAL_ARGS_CHARS)}…` : args)
          },
          onToolResult: (callId: string) => {
            toolCallArgs.delete(callId)
          },
        }
      : {}),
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
      // The delivery handle must be **permanently installed**: `injectContext` must still work after wake.
      // Earlier, `!reattached` skipped installation, so woken sessions always had injectContext false
      // (ephemeral sessions hit the same pitfall, see D11-2 in `ephemeral.ts`). Pass an empty initial queue on resume/wake: that context was already consumed.
      if (delivery === null) {
        // When prompt is omitted, the first-turn named contexts are sent directly by the first-turn
        // branch below; delivering them again through the delivery handle would duplicate them.
        const initialContexts = !reattached && options.prompt !== undefined ? contexts : []
        delivery = installContextDelivery(agentCtx, initialContexts)
      }
      return composition.commit
    }
  }

  async function createAgent(agents: ReturnType<typeof resolveAgents>): Promise<DshAgentHandleLike> {
    // On resume, prefer the preset from the ledger (D15): the old implementation `workspace.ts:452`
    // constrained that "if the default preset changes later, an old session's toolset must not be swapped".
    const remembered =
      options.agentPresetId === undefined && resumed && record?.agentPresetId !== undefined
        ? (record.agentPresetId as string)
        : undefined
    let presetId = options.agentPresetId ?? remembered
    if (presetId !== false) presetId = await resolveAgentPresetId(ctx, presetId)
    return agents.create({
      sessionId,
      meta: {
        cwd: workspacePath,
        ...(typeof presetId === 'string' ? { agentPreset: presetId } : {}),
      },
      agentOptions: {
        provider: model.provider,
        model: model.model,
        // Public options do not expose reasoningEffort, but the value from dsh's default selection must pass through
        ...(model.reasoningEffort !== undefined
          ? { reasoningEffort: asReasoningEffortId(model.reasoningEffort) }
          : {}),
      },
      setup: makeSetup(),
    })
  }

  async function resumeAgent(agents: ReturnType<typeof resolveAgents>): Promise<DshAgentHandleLike> {
    assertSessionNotLive(agents, sessionId)
    if (record?.customSetup === true && options.setup === undefined) {
      throw new SessionResumeError(
        'SESSION_SETUP_REQUIRED',
        `${sessionId} was created with a custom setup; pass the same \`setup\` again to resume `
          + '(closures cannot be stored in the ledger)',
      )
    }
    return agents.resume({
      resumeSessionId: sessionId,
      agentOptions: {
        provider: model.provider,
        model: model.model,
        ...(model.reasoningEffort !== undefined
          ? { reasoningEffort: asReasoningEffortId(model.reasoningEffort) }
          : {}),
      },
      setup: makeSetup(),
    }).catch((error: unknown) => {
      // Same as the ephemeral facade: normalize errors like "already owned by an active write handle" into a structured code
      throw toResumeError(error, sessionId)
    })
  }

  async function attachToWorkspace(): Promise<void> {
    const registry = getWorkspaceRegistry(ctx)
    if (registry === undefined) {
      attachError = 'workspaceRegistry service unavailable'
      return
    }
    const workspace = registry.get(asWorkspaceId(options.workspaceId))
    if (workspace === undefined) {
      attachError = `workspace "${options.workspaceId}" not found in registry`
      return
    }
    if (typeof workspace.attachSession !== 'function') {
      // Without attach capability, do not falsely report "attached to the GUI list" (l.md:292 sets it only on success)
      attachError = 'workspace has no attachSession()'
      return
    }
    try {
      await workspace.attachSession(sessionId)
      workspaceAttached = true
      attachError = undefined
    } catch (error) {
      attachError = errorMessage(error)
    }
  }

  function writeRecord(): void {
    if (store === null) return
    try {
      store.put({
        sessionId,
        kind: 'workspace',
        createdAt: record?.createdAt ?? Date.now(),
        model,
        ...(options.permission !== undefined
          ? { permission: options.permission }
          : record?.permission !== undefined
            ? { permission: record.permission }
            : {}),
        workspaceId: options.workspaceId,
        workspacePath,
        ...(mountedPresetId !== undefined
          ? { agentPresetId: mountedPresetId }
          : typeof options.agentPresetId === 'string'
            ? { agentPresetId: options.agentPresetId }
            : {}),
        ...(options.title !== undefined
          ? { title: options.title }
          : record?.title !== undefined
            ? { title: record.title }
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

  function installInteractionHandlers(): void {
    if (options.humanInteraction === undefined) return
    const { approvalTimeoutMs, questionTimeoutMs } = options.humanInteraction
    uninstall.push(
      installApprovalAnswerer(
        ctx,
        sessionId,
        approvalTimeoutMs === undefined ? {} : { timeoutMs: approvalTimeoutMs },
        (callId) => (callId === undefined ? undefined : toolCallArgs.get(callId)),
      ),
      installQuestionAnswerer(
        ctx,
        sessionId,
        questionTimeoutMs === undefined ? {} : { timeoutMs: questionTimeoutMs },
      ),
    )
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

  function stopTimer(): void {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  function startTimer(): void {
    stopTimer()
    if (ttlMs === undefined || !(ttlMs > 0)) return
    timer = setTimeout(() => {
      timer = null
      if (disposed) return
      state.running = false
      state.done = true
      state.error = `会话超时（${formatDuration(ttlMs)}未完成）`
      void dispose()
    }, ttlMs)
    timer.unref?.()
  }

  async function runOneTurn(
    message: DshUserMessageLike | undefined,
    alreadyDelivered: boolean,
  ): Promise<TurnSettlement> {
    if (disposed || handle === null) throw new Error('session disposed or agent not ready')
    startTimer()
    try {
      return await runTurnVerified(handle, state, message, alreadyDelivered, options.idleTimeoutMs)
    } finally {
      stopTimer()
    }
  }

  async function startFirstTurn(): Promise<TurnSettlement> {
    const agents = resolveAgents(ctx)
    handle = resumed ? await resumeAgent(agents) : await createAgent(agents)
    if (disposed) {
      try {
        await (handle as DshAgentHandleLike).dispose()
      } catch {
        // already released
      }
      return emptySettlement()
    }
    const agent = handle.agent
    installInteractionHandlers()
    await attachToWorkspace()
    if (!resumed || options.permission !== undefined) {
      const applied = applyPermission(ctx, agent.session, resolvePermission(ctx, options.permission))
      if (applied === 'none') {
        warnLedgerWriteFailure(
          ctx,
          `permission "${options.permission ?? ''}" was not applied to ${sessionId}; `
            + 'the session runs with the composition default sandbox',
        )
      }
    }
    pinTitle()
    writeRecord()
    let settlement: TurnSettlement
    if (options.prompt === undefined) {
      if (contexts.length === 0) {
        throw new Error('runWorkspaceSession: prompt omitted and no context to wake the first turn')
      }
      // Context-only wake: the named context is the turn's initiating message, so
      // there is no user bubble and no separate context-delivery installation.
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
    for (const off of uninstall.splice(0, uninstall.length)) {
      try {
        off()
      } catch {
        // already unregistered
      }
    }
    toolCallArgs.clear()
    try {
      unsubscribe?.()
    } catch {
      // already unregistered
    }
    // Delivery dispose must also tolerate errors (D16): a throw would interrupt the
    // unsubscribe / handle.dispose that follow in runDispose, looking like "the session did not close cleanly"
    try {
      delivery?.dispose()
    } catch {
      // best-effort
    }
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
    await attachToWorkspace()
    writeRecord()
  }

  function followup(message: string | string[]): Promise<TurnSettlement> {
    return enqueueTurn(() => buildUserMessage(message))
  }

  /**
   * Same turn queueing/settlement semantics as {@link followup}, but delivers **named plugin contexts**
   * (`source.kind = section`), so the GUI shows context cards instead of user messages.
   * Used for acceptance turns where "the context itself is the wake-up message".
   */
  function followupNamedContext(
    entries: PluginContextEntry | readonly PluginContextEntry[],
  ): Promise<TurnSettlement> {
    const messages = toMessages(contextPlugin, entries)
    if (messages.length === 0) return Promise.reject(new Error('followupNamedContext requires at least one entry'))
    return enqueueTurn(() => messages)
  }

  /** Queue and run one turn: `makeMessages` decides which messages wake it. */
  function enqueueTurn(makeMessages: () => DshUserMessageLike | readonly DshUserMessageLike[]): Promise<TurnSettlement> {
    // The first turn must be settled first (D13): earlier `turnDone` started as an already-resolved
    // empty Promise and firstTurn was never linked in, so "followup right after creating the session
    // without awaiting" ran two turns concurrently. The old implementation `workspace.ts:767` chained
    // turnDone after firstTurn; here we equivalently wait for the first turn first.
    const previous = turnDone.then(() => ensureFirstTurn().then(() => undefined, () => undefined))
    const mine = previous.then(async () => {
      if (disposed) throw new Error('session disposed')
      if (handle === null) throw new Error('agent handle not created yet')
      if (state.error !== null) throw new Error(`previous turn errored: ${state.error}`)
      state.running = true
      state.done = false
      try {
        const messages = makeMessages()
        const list = Array.isArray(messages) ? messages : [messages]
        // Delivered here, then wait for idle: runTurnVerified(undefined, true) only observes.
        for (const message of list) handle!.agent.followup(message)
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

  // Auto-dispose when the plugin unloads (fiber inactive): otherwise the agent handle / observers / delivery handle / workspace attachment all leak.
  effectOf(ctx, () => () => {
    void dispose()
  }, 'magica:workspace:dispose')

  return {
    id: sessionId,
    resumed,
    firstTurn,
    getState(): WorkspaceSessionState {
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
        workspaceAttached,
        ...(attachError !== undefined ? { attachError } : {}),
        ...(snapshot.ledgerWriteFailed !== undefined ? { ledgerWriteFailed: snapshot.ledgerWriteFailed } : {}),
        pendingApprovals: snapshotPendingApprovals(sessionId),
        pendingQuestions: snapshotPendingQuestions(sessionId),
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

/** Lets the caller ensure the workspace exists before mounting (thin wrapper for a single import site). */
export async function ensureWorkspaceForSession(
  ctx: unknown,
  projectPath: string,
  options?: EnsureWorkspaceOptions,
): Promise<string | undefined> {
  const { ensureWorkspace } = await import('./ensure-workspace.ts')
  const workspace = await ensureWorkspace(ctx, projectPath, options)
  return workspace?.id
}
