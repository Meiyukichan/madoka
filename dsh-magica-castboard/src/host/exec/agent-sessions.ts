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
  remountSections?: () => number,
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
    ...(remountSections === undefined ? {} : { remountSections }),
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
 * Keep a session's agent-scoped prompt sections across system-prompt rebuilds.
 *
 * Sections are registered in the agent scope when the session is created, and a
 * rebuild of that scope's system prompt drops them. `section()` throws on a
 * duplicate name, which is the only supported way to tell that one is still there.
 * The remounter is driven by events (`system-prompt/change`, `compaction/end`), never
 * per turn: see `ExecutionService.remountSections`.
 */
function sectionRemounter(input: StartSessionOptions): {
  setup: (agentCtx: unknown) => void
  remount: () => number
} {
  const sections = input.sections ?? []
  let prompt: PromptSectionLike | undefined
  return {
    setup: agentCtx => {
      prompt = (agentCtx as { systemPrompt?: PromptSectionLike }).systemPrompt
    },
    remount: (): number => {
      if (prompt?.section === undefined) return 0
      let mounted = 0
      for (const section of sections) {
        try {
          prompt.section({ name: section.name, order: section.order ?? 120, text: section.text })
          mounted += 1
        } catch {
          // already registered: the section survived, nothing to do
        }
      }
      return mounted
    },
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
    const resolution = resolveAgentExecutor(options.ctx, input.task.agent ?? options.defaultAgent?.())
    const workspace = await workspaceOf(input, options)
    const remounter = sectionRemounter(input)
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
      setup: remounter.setup,
    }
    const handle = await resolution.executor.start(agentOptions)
    return handleOf(handle, resolution, remounter.remount)
  }

  return {
    start,
    resume: async input => {
      const resolution = resolveAgentExecutor(options.ctx, input.task.agent ?? options.defaultAgent?.())
      if (resolution.executor.resume === undefined) throw new Error(`agent "${resolution.actual}" does not support resume`)
      const workspace = await workspaceOf(input, options)
      if (workspace === undefined) throw new Error('续跑正式会话需要 workspaceId / workspacePath')
      const remounter = sectionRemounter(input)
      const handle = await resolution.executor.resume({
        ...startOptions(input, resolution),
        workspace,
        sessionId: input.sessionId,
        humanInteraction: true,
        setup: remounter.setup,
      })
      return handleOf(handle, resolution, remounter.remount)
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
