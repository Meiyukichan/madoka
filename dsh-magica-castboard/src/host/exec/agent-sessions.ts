/**
 * Castboard session adapter over the spellbook AgentExecutor contract.
 *
 * It replaces the old dynamic import of spellbook sessions. The executor is
 * resolved at execution time through the process-level registry, so Castboard
 * never imports an agent package.
 *
 * @module dsh-magica-castboard/host/exec/agent-sessions
 */
import {
  ensureAgentExecutor,
  type AgentResolution,
  type AgentExecutor,
  type AgentSessionHandle,
  type AgentStartOptions,
} from '@meiyukichan/dsh-magica-spellbook/agent'

/**
 * Default agent for tasks that do not pin one, and the fallback when a pinned
 * agent is not installed. This is an alias the agent plugin declares itself —
 * spellbook owns no agent list.
 */
export const DEFAULT_AGENT = 'dsh'

import type {
  ContextEntry,
  SessionHandle,
  SessionStateLike,
  SessionsFace,
  StartSessionOptions,
} from './engine.ts'
import type { TurnSettlementLike } from '../model.ts'

interface AgentSessionsOptions {
  ctx: unknown
  /** Requested default when the task does not pin one. */
  defaultAgent?: () => string | undefined
  resolveWorkspacePath?: (workspaceId: string) => Promise<string | undefined> | string | undefined
}

function settlementOf(value: Awaited<AgentSessionHandle['firstTurn']>): TurnSettlementLike {
  return {
    completed: value.completed,
    ...(value.kind === undefined ? {} : { kind: value.kind }),
    texts: [...value.texts],
    externallyDisposed: value.externallyDisposed === true,
    ...(value.timedOut === true ? { timedOut: true } : {}),
  }
}

function handleOf(
  agent: AgentSessionHandle,
  resolution: { actual: string; fellBack: boolean },
): SessionHandle {
  return {
    id: agent.id,
    agent: resolution.actual,
    ...(resolution.fellBack ? { agentFallback: true } : {}),
    resumed: agent.resumed,
    firstTurn: agent.firstTurn.then(settlementOf),
    followUp: text => agent.followup(text).then(settlementOf),
    followupNamedContext: entries =>
      agent.followupNamedContext(entries as never).then(settlementOf),
    ...(agent.injectContext === undefined
      ? {}
      : { injectContext: (entries: readonly ContextEntry[]) => agent.injectContext?.(entries as never) ?? false }),
    ...(agent.steer === undefined ? {} : { steer: (text: string) => agent.steer?.(text) ?? false }),
    ...(agent.pushNamedContext === undefined
      ? {}
      : {
          pushNamedContext: (entries: readonly ContextEntry[], options?: { wake?: 'idle' | 'always' }) =>
            agent.pushNamedContext?.(entries as never, options) ?? 'skipped',
        }),
    ...(agent.getState === undefined
      ? {}
      : { getState: (): SessionStateLike => agent.getState?.() as unknown as SessionStateLike }),
    cancel: cause => agent.cancel(cause),
    dispose: () => agent.dispose(),
  }
}

/**
 * Resolve an executor with the board-wide fallback: an unknown or missing agent
 * always lands on the DSH agent instead of failing the turn.
 */
export function resolveAgentExecutor(ctx: unknown, requested?: string): AgentResolution {
  return ensureAgentExecutor(ctx, requested ?? DEFAULT_AGENT, DEFAULT_AGENT)
}

function startOptions(
  input: StartSessionOptions,
  resolution: AgentResolution,
): AgentStartOptions {
  // Model / permission / preset are agent-specific: they travel in `agentOptions`
  // and each executor reads the fields it knows.
  const agentOptions = {
    ...(input.model === undefined ? {} : { model: input.model }),
    ...(input.permission === undefined ? {} : { permission: input.permission }),
    ...(input.task.presetId === undefined ? {} : { presetId: input.task.presetId }),
  }
  return {
    ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
    ...(input.context === undefined ? {} : { context: input.context as never }),
    ...(input.sections === undefined ? {} : { sections: input.sections as never }),
    ...(Object.keys(agentOptions).length === 0 ? {} : { agentOptions }),
    // Injected context rows must carry this package's name, or the GUI would
    // attribute them to the agent package.
    contextPlugin: '@meiyukichan/dsh-magica-castboard',
    title: input.task.title,
    metadata: {
      taskId: input.task.id,
      projectId: input.task.workspaceId,
      requestedAgent: resolution.requested,
      agentFallback: resolution.fellBack,
    },
  }
}

interface PromptSectionLike {
  section?: (input: { name: string; order?: number; text: string }) => unknown
}

/**
 * A custom `setup` is recorded in the session ledger (`customSetup: true`), and resuming
 * then requires passing one again. Sessions created while this package still mounted the
 * assistant prompt sections carry that flag, so a no-op setup stays here on purpose:
 * dropping it would make those sessions unresumable. The assistant's own context is
 * delivered by the IM plugin on the agent scope, not from here.
 */
const KEEP_CUSTOM_SETUP = (): undefined => undefined

async function workspaceOf(
  input: StartSessionOptions,
  options: AgentSessionsOptions,
): Promise<{ id: string; path: string } | undefined> {
  const id = input.task.workspaceId
  const path = input.task.cwd ?? await options.resolveWorkspacePath?.(id)
  if (id === undefined || id === '' || path === undefined || path === '') return undefined
  return { id, path }
}

/**
 * Build a SessionsFace backed by agent executors.
 *
 * It always returns a face: an executor that cannot be resolved surfaces as a failed
 * start, which the caller reports, rather than as a missing face.
 */
export function createAgentSessions(options: AgentSessionsOptions): SessionsFace | undefined {
  const start = async (input: StartSessionOptions): Promise<SessionHandle> => {
    const resolution = resolveAgentExecutor(options.ctx, input.task.agent ?? options.defaultAgent?.())
    const workspace = await workspaceOf(input, options)
    const agentOptions: AgentStartOptions = {
      ...startOptions(input, resolution),
      ...(workspace === undefined
        ? { cwd: input.task.cwd ?? process.cwd() }
        : {
            workspace,
            // The board answers approvals/questions, so let them hang instead of
            // being resolved inside the session.
            humanInteraction: true,
          }),
      setup: KEEP_CUSTOM_SETUP,
    }
    const handle = await resolution.executor.start(agentOptions)
    return handleOf(handle, resolution)
  }

  return {
    start,
    resume: async input => {
      const resolution = resolveAgentExecutor(options.ctx, input.task.agent ?? options.defaultAgent?.())
      if (resolution.executor.resume === undefined) throw new Error(`agent "${resolution.actual}" does not support resume`)
      const workspace = await workspaceOf(input, options)
      if (workspace === undefined) throw new Error('续跑正式会话需要 workspaceId / workspacePath')
      const handle = await resolution.executor.resume({
        ...startOptions(input, resolution),
        workspace,
        sessionId: input.sessionId,
        humanInteraction: true,
        setup: KEEP_CUSTOM_SETUP,
      })
      return handleOf(handle, resolution)
    },
    startDetached: async input => {
      const resolution = resolveAgentExecutor(options.ctx, options.defaultAgent?.())
      if (resolution.executor.startDetached === undefined) throw new Error(`agent "${resolution.actual}" does not support detached sessions`)
      return await resolution.executor.startDetached({
        prompt: input.prompt,
        ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
        ...(input.sandbox === undefined ? {} : { agentOptions: { permission: input.sandbox } }),
        ...(input.context === undefined ? {} : { context: input.context as never }),
        ...(input.sections === undefined ? {} : { sections: input.sections as never }),
      })
    },
  }
}
