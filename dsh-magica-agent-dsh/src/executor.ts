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
import { getWorkspaceRegistry } from './sessions/ensure-workspace.ts'
import { serviceOf } from './shared/dsh.ts'
import type {
  AgentContextEntry,
  AgentDescriptor,
  AgentDetachedResult,
  AgentExecutor,
  AgentInteraction,
  AgentInteractionAnswer,
  AgentInteractionResult,
  AgentModelOption,
  AgentQuiescenceOptions,
  AgentWorkspaceOption,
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
      // `displayReason` is DSH's localized display structure (an object) and must not go into `body`:
      // list consumers treat it as a string, so `body.trim()` throws and blanks the whole pending list.
      // The display structure remains in `raw.displayReason`, so the UI can still read it.
      ? (row.reason ?? 'Waiting for approval')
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


interface AgentKnobs {
  model?: { provider: string; model: string; reasoningEffort?: string }
  permission?: string
  presetId?: string
}

/** Read this executor's own knobs out of the generic `agentOptions` bag. */
function knobsOf(input: AgentStartOptions): AgentKnobs {
  const bag = input.agentOptions ?? {}
  const modelRaw = bag['model']
  const model = typeof modelRaw === 'object' && modelRaw !== null
    ? modelRaw as { provider?: unknown; model?: unknown; reasoningEffort?: unknown }
    : undefined
  const permissionRaw = bag['permission']
  const presetRaw = bag['presetId'] ?? bag['agentPresetId']
  return {
    ...(typeof model?.provider === 'string' && typeof model.model === 'string'
      ? {
          model: {
            provider: model.provider,
            model: model.model,
            ...(typeof model.reasoningEffort === 'string' ? { reasoningEffort: model.reasoningEffort } : {}),
          },
        }
      : {}),
    ...(typeof permissionRaw === 'string' ? { permission: permissionRaw } : {}),
    ...(typeof presetRaw === 'string' ? { presetId: presetRaw } : {}),
  }
}

/** Identity of this executor plus the caller's requested alias (fallback audit). */
function identityOf(input: AgentStartOptions): {
  agentId: string
  requestedAgent?: string
  agentFallback?: boolean
} {
  const meta = input.metadata ?? {}
  const requested = meta['requestedAgent']
  return {
    agentId: AGENT_ID,
    ...(typeof requested === 'string' && requested !== '' ? { requestedAgent: requested } : {}),
    ...(meta['agentFallback'] === true ? { agentFallback: true } : {}),
  }
}

  const start = async (input: AgentStartOptions): Promise<AgentSessionHandle> => {
    const knobs = knobsOf(input)
    const identity = identityOf(input)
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
        ...(knobs.presetId === undefined ? {} : { agentPresetId: knobs.presetId }),
        ...(input.context === undefined ? {} : { context: entriesOf(input.context) as never }),
        ...(knobs.model === undefined ? {} : { model: knobs.model }),
        ...(knobs.permission === undefined ? {} : { permission: knobs.permission as never }),
        ...identity,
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
      ...(knobs.model === undefined ? {} : { model: knobs.model }),
      ...(knobs.permission === undefined ? {} : { sandbox: knobs.permission as never }),
      ...identity,
      ...(input.context === undefined ? {} : { context: entriesOf(input.context) as never }),
      ...(input.ttlMs === undefined ? {} : { ttlMs: input.ttlMs }),
      ...(input.storeDir === undefined ? {} : { storeDir: input.storeDir }),
      ...(setupOf(input) === undefined ? {} : { setup: setupOf(input) }),
    })
    return wrapHandle(handle)
  }

  const resume = async (input: AgentStartOptions & { sessionId: string }): Promise<AgentSessionHandle> => {
    const knobs = knobsOf(input)
    const identity = identityOf(input)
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
      ...(knobs.model === undefined ? {} : { model: knobs.model }),
      ...(knobs.permission === undefined ? {} : { permission: knobs.permission as never }),
      ...(input.humanInteraction === true ? { humanInteraction: {} } : {}),
      ...identity,
      ...(input.ttlMs === undefined ? {} : { ttlMs: input.ttlMs }),
      ...(input.storeDir === undefined ? {} : { storeDir: input.storeDir }),
      ...(setupOf(input) === undefined ? {} : { setup: setupOf(input) }),
    })
    return wrapHandle(handle)
  }

  const startDetached = async (input: AgentStartOptions): Promise<AgentDetachedResult> => {
    const knobs = knobsOf(input)
    const identity = identityOf(input)
    const prompt = promptOf(input.prompt)
    const handle = runEphemeralSession(ctx, {
      prompt: typeof prompt === 'string' ? prompt : (prompt ?? []).join('\n'),
      cwd: input.cwd ?? process.cwd(),
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(knobs.model === undefined ? {} : { model: knobs.model }),
      ...(knobs.permission === undefined ? {} : { sandbox: knobs.permission as never }),
      ...(input.context === undefined ? {} : { context: entriesOf(input.context) as never }),
      ...(input.ttlMs === undefined ? {} : { ttlMs: input.ttlMs }),
      ...(input.storeDir === undefined ? {} : { storeDir: input.storeDir }),
      ...identity,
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

  // ── Agent-specific option catalogs ─────────────────────────────────────
  // The board renders its selectors from these, so each executor owns its own
  // model and workspace lists instead of borrowing the host's.
  const listModels = async (): Promise<readonly AgentModelOption[]> => {
    const llm = serviceOf<{
      listProviders: () => readonly { id: string; name?: string }[]
      listModels: (provider: string) => Promise<readonly { id: string; name?: string; description?: string }[]>
    }>(ctx, 'llm')
    if (llm === undefined) return []
    const out: AgentModelOption[] = []
    for (const provider of llm.listProviders()) {
      try {
        for (const model of await llm.listModels(provider.id)) {
          out.push({
            id: `${provider.id}/${model.id}`,
            provider: provider.id,
            model: model.id,
            ...(model.name === undefined ? {} : { label: model.name }),
            ...(model.description === undefined ? {} : { description: model.description }),
          })
        }
      } catch {
        // An unreachable provider must not hide the others.
      }
    }
    return out
  }

  const listWorkspaces = async (): Promise<readonly AgentWorkspaceOption[]> => {
    const registry = getWorkspaceRegistry(ctx)
    if (registry === undefined) return []
    try {
      return registry.list().map(workspace => ({
        id: String(workspace.id),
        path: workspace.path,
        label: workspace.title,
      }))
    } catch {
      return []
    }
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
        const result = await answerApproval(input.sessionId, input.id, input.approved ? 'allowed-once' : 'rejected')
        // Resolving on a failed settle would tell the caller the approval took effect when it
        // never reached the waiting turn. `AgentExecutorBase`'s rule is "fail loudly".
        if (result !== 'answered') throw new Error(`approval ${input.id} was not settled: ${result}`)
      },
      snapshot: () => [],
      reset: () => undefined,
    },
    questions: {
      list: async () => (await listPending()).filter(item => item.kind === 'question'),
      answer: async input => {
        if (input.answers === undefined) return
        const result = await answerQuestion(input.sessionId, input.id, { answers: input.answers } as never)
        if (result !== 'answered') throw new Error(`question ${input.id} was not settled: ${result}`)
      },
      cancel: async input => {
        const result = cancelQuestion(input.sessionId, input.id)
        if (result !== 'cancelled') throw new Error(`question ${input.id} was not cancelled: ${result}`)
      },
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
    listModels,
    listWorkspaces,
    listPendingInteractions: listPending,
    answerInteraction,
    cancelInteraction,
  }
}

export { AGENT_ALIASES, AGENT_ID }
