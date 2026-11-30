/**
 * Empty-but-explicit base for agent executors.
 *
 * Unsupported operations fail loudly instead of silently pretending to work.
 * Read-only capabilities return empty sets so a caller's generic polling path
 * stays simple; mutations throw AgentUnsupportedError.
 *
 * @module dsh-magica-spellbook/agent/base
 */
import {
  unsupported,
  type AgentApprovalApi,
  type AgentContextEntry,
  type AgentDescriptor,
  type AgentDetachedResult,
  type AgentExecutor,
  type AgentHttpApi,
  type AgentInteraction,
  type AgentInteractionAnswer,
  type AgentInteractionApi,
  type AgentInteractionResult,
  type AgentModelRef,
  type AgentPermission,
  type AgentQuestionApi,
  type AgentSessionApi,
  type AgentSessionHandle,
  type AgentSessionRuntimeApi,
  type AgentStartOptions,
  type AgentStoreApi,
  type AgentWorkspaceApi,
  type AgentWorkspaceRef,
} from './contract.ts'

export abstract class AgentExecutorBase implements AgentExecutor {
  abstract readonly descriptor: AgentDescriptor

  readonly sessionsApi: AgentSessionApi = {
    start: async () => unsupported('sessions.start'),
    resume: async () => unsupported('sessions.resume'),
    startDetached: async () => unsupported('sessions.startDetached'),
  }

  readonly interactionsApi: AgentInteractionApi = {
    list: async () => [],
    answer: async () => 'unsupported',
    cancel: async () => 'unsupported',
  }

  readonly approvals: AgentApprovalApi = {
    list: async () => [],
    answer: async () => unsupported('approvals.answer'),
    snapshot: () => [],
    reset: () => undefined,
  }

  readonly questions: AgentQuestionApi = {
    list: async () => [],
    answer: async () => unsupported('questions.answer'),
    cancel: async () => unsupported('questions.cancel'),
    snapshot: () => [],
    reset: () => undefined,
  }

  readonly store: AgentStoreApi = {
    getSession: () => undefined,
    listSessions: () => [],
    deleteSession: () => unsupported('store.deleteSession'),
    reset: () => undefined,
  }

  readonly workspaces: AgentWorkspaceApi = {
    create: async () => unsupported('workspaces.create'),
    ensure: async () => unsupported('workspaces.ensure'),
    find: () => undefined,
  }

  readonly http: AgentHttpApi = {}

  readonly runtime: AgentSessionRuntimeApi = {
    constants: Object.freeze({}),
    resolveModel: (input?: AgentModelRef) => input,
    resolvePermission: (input?: AgentPermission) => input ?? 'workspace-write',
    buildContext: (entries: readonly AgentContextEntry[]) => entries,
  }

  abstract start(options: AgentStartOptions): Promise<AgentSessionHandle>

  async startDetached(_options: AgentStartOptions): Promise<AgentDetachedResult> {
    return unsupported('sessions.startDetached')
  }

  async listPendingInteractions(): Promise<readonly AgentInteraction[]> {
    return []
  }

  async answerInteraction(_input: AgentInteractionAnswer): Promise<AgentInteractionResult> {
    return 'unsupported'
  }

  async cancelInteraction(_input: { id: string; sessionId: string }): Promise<AgentInteractionResult> {
    return 'unsupported'
  }

  async dispose(): Promise<void> {
    // No process-wide resources by default.
  }

  protected asWorkspaceRef(ref: AgentWorkspaceRef): AgentWorkspaceRef {
    return ref
  }
}
