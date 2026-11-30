/**
 * DSH executor: adapts the native session/interaction implementation to the
 * spellbook AgentExecutor contract.
 *
 * The implementation lives here; the contract only knows the neutral types.
 * @module dsh-magica-agent-dsh/executor
 */
import {
  collectPendingInteractions,
  type CollectInteractionOptions,
} from './interactions/collect.ts'
import { answerApproval } from './sessions/approval.ts'
import { answerQuestion, cancelQuestion } from './sessions/questions.ts'
import { runEphemeralSession, type EphemeralSessionHandle } from './sessions/ephemeral.ts'
import { runWorkspaceSession, type WorkspaceSessionHandle } from './sessions/workspace.ts'
import type {
  AgentContextEntry,
  AgentDescriptor,
  AgentDetachedResult,
  AgentExecutor,
  AgentInteraction,
  AgentInteractionAnswer,
  AgentInteractionResult,
  AgentQuiescenceOptions,
  AgentSessionHandle,
  AgentSessionState,
  AgentStartOptions,
  AgentTurnSettlement,
  AgentPromptSection,
  AgentWorkspaceRef,
} from '@meiyukichan/dsh-magica-spellbook/agent'

import { AGENT_ALIASES, AGENT_ID } from './identity.ts'

type NativeHandle = WorkspaceSessionHandle | EphemeralSessionHandle

function entriesOf(entries: AgentContextEntry | readonly AgentContextEntry[] | undefined): readonly AgentContextEntry[] {
  if (entries === undefined) return []
  return Array.isArray(entries) ? entries : [entries as AgentContextEntry]
}

function promptOf(prompt: AgentStartOptions['prompt']): string | string[] | undefined {
  if (typeof prompt === 'string') return prompt
  if (prompt === undefined) return undefined
  return [...prompt]
}

function sectionsSetup(sections: readonly AgentPromptSection[] | undefined): ((agentCtx: unknown) => void) | undefined {
  if (sections === undefined || sections.length === 0) return undefined
  return (agentCtx: unknown): void => {
    const systemPrompt = (agentCtx as {
      systemPrompt?: { section?: (input: { name: string; order?: number; text: string }) => unknown }
    }).systemPrompt
    if (systemPrompt?.section === undefined) return
    for (const section of sections) {
      systemPrompt.section({ name: section.name, order: section.order, text: section.text })
    }
  }
}

/**
 * Combine the contract's declarative `sections` with the caller's own `setup`
 * hook, so a caller can mount host-level wiring (event listeners, extra prompt
 * state) exactly like the host session facade allows.
 */
function setupOf(input: AgentStartOptions): ((agentCtx: unknown) => void | Promise<void>) | undefined {
  const mount = sectionsSetup(input.sections)
  if (mount === undefined && input.setup === undefined) return undefined
  return async (agentCtx: unknown): Promise<void> => {
    mount?.(agentCtx)
    await input.setup?.(agentCtx)
  }
}


function settlementOf(value: Awaited<NativeHandle['firstTurn']>): AgentTurnSettlement {
  const kind = typeof value.kind === 'string' ? value.kind : undefined
  return {
    completed: value.completed === true,
    ...(kind === undefined ? {} : { kind: kind as AgentTurnSettlement['kind'] }),
    texts: Array.isArray(value.texts) ? value.texts : [],
    ...('reason' in value && value.reason !== undefined ? { reason: value.reason } : {}),
    ...(value.timedOut === true ? { timedOut: true } : {}),
    ...(value.externallyDisposed === true ? { externallyDisposed: true } : {}),
  }
}

function wrapHandle(handle: NativeHandle): AgentSessionHandle {
  return {
    id: handle.id,
    resumed: handle.resumed,
    firstTurn: handle.firstTurn.then(settlementOf),
    followup: message => handle.followup(message as never).then(settlementOf),
    followupNamedContext: entries => handle.followupNamedContext(entries as never).then(settlementOf),
    injectContext: entries => handle.injectContext(entries as never),
    steer: message => handle.steer(message as never),
    pushNamedContext: (entries, options) => handle.pushNamedContext(entries as never, options as never),
    getState: () => handle.getState() as unknown as AgentSessionState,
    ...(typeof (handle as EphemeralSessionHandle).waitForQuiescence === 'function'
      ? {
          waitForQuiescence: (options?: AgentQuiescenceOptions) =>
            (handle as EphemeralSessionHandle).waitForQuiescence!(options as never),
        }
      : {}),
    ...(typeof handle.wake === 'function' ? { wake: () => handle.wake() } : {}),
    cancel: cause => handle.cancel(cause as never),
    dispose: () => handle.dispose(),
  }
}

function interactionOf(record: unknown): AgentInteraction {
  const row = record as {
    id: string
    sessionId: string
    kind: 'approval' | 'question'
    since: number
    toolName?: string
    reason?: string
    displayReason?: string
    args?: string
    questions?: readonly {
      id?: string
      header?: string
      question?: string
      options?: readonly { label: string; description?: string }[]
      multiSelect?: boolean
    }[]
  }
  const first = row.kind === 'question' ? row.questions?.[0] : undefined
  return {
    id: row.id,
    sessionId: row.sessionId,
    kind: row.kind,
    title: row.kind === 'approval' ? (row.toolName ?? 'Approval') : (first?.header ?? 'Question'),
    body: row.kind === 'approval'
      ? (row.displayReason ?? row.reason ?? 'Waiting for approval')
      : (first?.question ?? 'Waiting for an answer'),
    createdAt: row.since,
    ...(first?.options === undefined || first.options.length === 0
      ? {}
      : {
          options: first.options.map(option => option.label),
          optionDetails: first.options.map(option => ({
            label: option.label,
            ...(option.description === undefined ? {} : { description: option.description }),
          })),
        }),
    ...(first?.multiSelect === true ? { multiSelect: true } : {}),
    raw: record,
  }
}

export interface DshExecutorOptions {
  storeDir?: string
  maxArgsChars?: number
}

export function createDshExecutor(ctx: unknown, options: DshExecutorOptions = {}): AgentExecutor {
  const pendingOptions: CollectInteractionOptions = {
    ...(options.storeDir === undefined ? {} : { storeDir: options.storeDir }),
    ...(options.maxArgsChars === undefined ? {} : { maxArgsChars: options.maxArgsChars }),
  }

  const listPending = async (): Promise<readonly AgentInteraction[]> =>
    collectPendingInteractions(ctx as never, pendingOptions).map(interactionOf)

  const start = async (input: AgentStartOptions): Promise<AgentSessionHandle> => {
    const prompt = promptOf(input.prompt)
    if (input.workspace !== undefined) {
      const handle = runWorkspaceSession(ctx, {
        ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
        ...(input.newSessionId === undefined ? {} : { newSessionId: input.newSessionId }),
        workspaceId: input.workspace.id,
        workspacePath: input.workspace.path,
        ...(prompt === undefined ? {} : { prompt }),
        ...(input.title === undefined ? {} : { title: input.title }),
        contextPlugin: input.contextPlugin ?? 'dsh-magica-agent-dsh',
        ...(input.agentPresetId === undefined ? {} : { agentPresetId: input.agentPresetId }),
        ...(input.context === undefined ? {} : { context: entriesOf(input.context) as never }),
        ...(input.model === undefined ? {} : { model: input.model }),
        ...(input.permission === undefined ? {} : { permission: input.permission as never }),
        ...(input.humanInteraction === true ? { humanInteraction: {} } : {}),
        ...(input.ttlMs === undefined ? {} : { ttlMs: input.ttlMs }),
        ...(input.storeDir === undefined ? {} : { storeDir: input.storeDir }),
        ...(setupOf(input) === undefined ? {} : { setup: setupOf(input) }),
      })
      return wrapHandle(handle)
    }

    const handle = runEphemeralSession(ctx, {
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      ...(input.newSessionId === undefined ? {} : { newSessionId: input.newSessionId }),
      prompt: typeof prompt === 'string' ? prompt : (prompt ?? []).join('\n'),
      cwd: input.cwd ?? process.cwd(),
      ...(input.title === undefined ? {} : { title: input.title }),
      contextPlugin: input.contextPlugin ?? 'dsh-magica-agent-dsh',
      ...(input.model === undefined ? {} : { model: input.model }),
      ...(input.permission === undefined ? {} : { sandbox: input.permission as never }),
      ...(input.context === undefined ? {} : { context: entriesOf(input.context) as never }),
      ...(input.ttlMs === undefined ? {} : { ttlMs: input.ttlMs }),
      ...(input.storeDir === undefined ? {} : { storeDir: input.storeDir }),
      ...(setupOf(input) === undefined ? {} : { setup: setupOf(input) }),
    })
    return wrapHandle(handle)
  }

  const resume = async (input: AgentStartOptions & { sessionId: string }): Promise<AgentSessionHandle> => {
    if (input.workspace === undefined) {
      throw new Error('dsh executor resume requires a workspace')
    }
    const prompt = promptOf(input.prompt)
    const handle = runWorkspaceSession(ctx, {
      sessionId: input.sessionId,
      workspaceId: input.workspace.id,
      workspacePath: input.workspace.path,
      ...(prompt === undefined ? {} : { prompt }),
      ...(input.title === undefined ? {} : { title: input.title }),
      contextPlugin: input.contextPlugin ?? 'dsh-magica-agent-dsh',
      ...(input.context === undefined ? {} : { context: entriesOf(input.context) as never }),
      ...(input.model === undefined ? {} : { model: input.model }),
      ...(input.permission === undefined ? {} : { permission: input.permission as never }),
      ...(input.humanInteraction === true ? { humanInteraction: {} } : {}),
      ...(input.ttlMs === undefined ? {} : { ttlMs: input.ttlMs }),
      ...(input.storeDir === undefined ? {} : { storeDir: input.storeDir }),
      ...(setupOf(input) === undefined ? {} : { setup: setupOf(input) }),
    })
    return wrapHandle(handle)
  }

  const startDetached = async (input: AgentStartOptions): Promise<AgentDetachedResult> => {
    const prompt = promptOf(input.prompt)
    const handle = runEphemeralSession(ctx, {
      prompt: typeof prompt === 'string' ? prompt : (prompt ?? []).join('\n'),
      cwd: input.cwd ?? process.cwd(),
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(input.model === undefined ? {} : { model: input.model }),
      ...(input.permission === undefined ? {} : { sandbox: input.permission as never }),
      ...(input.context === undefined ? {} : { context: entriesOf(input.context) as never }),
      ...(input.ttlMs === undefined ? {} : { ttlMs: input.ttlMs }),
      ...(input.storeDir === undefined ? {} : { storeDir: input.storeDir }),
    })
    try {
      const settlement = await settlementOf(await handle.firstTurn)
      return { texts: settlement.texts, kind: settlement.kind ?? (settlement.completed ? 'completed' : 'error') }
    } finally {
      await handle.dispose().catch(() => undefined)
    }
  }

  const answerInteraction = async (input: AgentInteractionAnswer): Promise<AgentInteractionResult> => {
    const row = (await listPending()).find(item => item.id === input.id && item.sessionId === input.sessionId)
    if (row === undefined) return 'not-found'
    if (row.kind === 'approval') {
      const result = answerApproval(
        input.sessionId,
        input.id,
        input.decision === 'allowed-once' ? 'allowed-once' : 'rejected',
      )
      return result === 'answered' ? 'answered' : 'not-found'
    }
    if (input.answers === undefined || input.answers.length === 0) return 'invalid'
    const result = answerQuestion(input.sessionId, input.id, { answers: input.answers } as never)
    return result === 'answered' ? 'answered' : result === 'invalid-answer' ? 'invalid' : 'not-found'
  }

  const cancelInteraction = async (input: { id: string; sessionId: string }): Promise<AgentInteractionResult> => {
    const result = cancelQuestion(input.sessionId, input.id)
    return result === 'cancelled' ? 'cancelled' : result === 'not-found' ? 'not-found' : 'session-gone'
  }

  const descriptor: AgentDescriptor = {
    id: AGENT_ID,
    aliases: [...AGENT_ALIASES],
    label: 'DSH',
    capabilities: {
      sessions: true,
      resume: true,
      detached: true,
      interactions: true,
      approvals: true,
      questions: true,
      store: false,
      workspace: false,
      http: false,
      runtime: false,
      permissions: ['read-only', 'workspace-write', 'danger-full-access'],
      models: true,
    },
  }

  const sessionsApi = { start, resume, startDetached }
  const interactionsApi = { list: listPending, answer: answerInteraction, cancel: cancelInteraction }

  return {
    descriptor,
    sessionsApi,
    interactionsApi,
    approvals: {
      list: async () => (await listPending()).filter(item => item.kind === 'approval'),
      answer: async input => {
        await answerApproval(input.sessionId, input.id, input.approved ? 'allowed-once' : 'rejected')
      },
      snapshot: () => [],
      reset: () => undefined,
    },
    questions: {
      list: async () => (await listPending()).filter(item => item.kind === 'question'),
      answer: async input => {
        if (input.answers !== undefined) await answerQuestion(input.sessionId, input.id, { answers: input.answers } as never)
      },
      cancel: async input => { cancelQuestion(input.sessionId, input.id) },
      snapshot: () => [],
      reset: () => undefined,
    },
    store: {
      getSession: () => undefined,
      listSessions: () => [],
      deleteSession: () => undefined,
      reset: () => undefined,
    },
    workspaces: {
      create: async path => ({ id: path, path }) as AgentWorkspaceRef,
      ensure: async path => ({ id: path, path }) as AgentWorkspaceRef,
      find: path => ({ id: path, path }) as AgentWorkspaceRef,
    },
    http: {},
    runtime: {
      constants: Object.freeze({}),
      resolveModel: input => input,
      resolvePermission: input => input ?? 'workspace-write',
      buildContext: entries => entries,
    },
    start,
    resume,
    startDetached,
    listPendingInteractions: listPending,
    answerInteraction,
    cancelInteraction,
  }
}

export { AGENT_ALIASES, AGENT_ID }
