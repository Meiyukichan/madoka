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

function handleOf(agent: AgentSessionHandle, resolvedAgent: string): SessionHandle {
  return {
    id: agent.id,
    agent: resolvedAgent,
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

function resolve(
  ctx: unknown,
  requested: string | undefined,
  defaultAgent: (() => string | undefined) | undefined,
): { executor: AgentExecutor; agent: string } {
  const resolution = resolveAgentExecutor(ctx, requested ?? defaultAgent?.())
  return { executor: resolution.executor, agent: resolution.actual }
}

function startOptions(input: StartSessionOptions): AgentStartOptions {
  return {
    ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
    ...(input.model === undefined ? {} : { model: input.model }),
    ...(input.permission === undefined ? {} : { permission: input.permission }),
    ...(input.context === undefined ? {} : { context: input.context as never }),
    ...(input.sections === undefined ? {} : { sections: input.sections as never }),
    ...(input.task.presetId === undefined ? {} : { agentPresetId: input.task.presetId }),
    // Injected context rows must carry this package's name, or the GUI would
    // attribute them to the agent package.
    contextPlugin: '@meiyukichan/dsh-magica-castboard',
    title: input.task.title,
    metadata: { taskId: input.task.id, projectId: input.task.workspaceId },
  }
}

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
 * Build a SessionsFace backed by agent executors. Returns undefined when no
 * executor can be resolved; callers can then use the legacy spellbook adapter.
 */
export function createAgentSessions(options: AgentSessionsOptions): SessionsFace | undefined {
  const start = async (input: StartSessionOptions): Promise<SessionHandle> => {
    const resolved = resolve(options.ctx, input.task.agent, options.defaultAgent)
    const workspace = await workspaceOf(input, options)
    const agentOptions: AgentStartOptions = {
      ...startOptions(input),
      ...(workspace === undefined
        ? { cwd: input.task.cwd ?? process.cwd() }
        : {
            workspace,
            // The board answers approvals/questions, so let them hang instead of
            // being resolved inside the session.
            humanInteraction: true,
          }),
    }
    const handle = await resolved.executor.start(agentOptions)
    return handleOf(handle, resolved.agent)
  }

  return {
    start,
    resume: async input => {
      const resolved = resolve(options.ctx, input.task.agent, options.defaultAgent)
      if (resolved.executor.resume === undefined) throw new Error(`agent "${resolved.agent}" does not support resume`)
      const workspace = await workspaceOf(input, options)
      if (workspace === undefined) throw new Error('续跑正式会话需要 workspaceId / workspacePath')
      const handle = await resolved.executor.resume({
        ...startOptions(input),
        workspace,
        sessionId: input.sessionId,
        humanInteraction: true,
      })
      return handleOf(handle, resolved.agent)
    },
    startDetached: async input => {
      const resolved = resolve(options.ctx, options.defaultAgent?.(), options.defaultAgent)
      if (resolved.executor.startDetached === undefined) throw new Error(`agent "${resolved.agent}" does not support detached sessions`)
      return await resolved.executor.startDetached({
        prompt: input.prompt,
        ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
        ...(input.sandbox === undefined ? {} : { permission: input.sandbox }),
        ...(input.context === undefined ? {} : { context: input.context as never }),
        ...(input.sections === undefined ? {} : { sections: input.sections as never }),
      })
    },
  }
}
