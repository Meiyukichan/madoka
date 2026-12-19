/**
 * View models (DTOs) used by the panel. Types only; no requests.
 *
 * @module dsh-magica-castboard/client/data/dto
 */
import type {
  BoardSettings,
  IssueSummary,
  TaskRecord,
  TaskStatus,
  ThreadComment,
  Urgency,
} from '../../shared/wire.ts'

/** A full `/state` snapshot. */
/** One selectable executor, mirrored from /state.agents. */
export interface AgentModelRow {
  id: string
  provider: string
  model: string
  label?: string
  description?: string
}

export interface AgentWorkspaceRow {
  id: string
  path: string
  label?: string
}

export interface AgentRow {
  id: string
  label: string
  aliases: readonly string[]
  /** Empty = use the host model catalog. */
  models: readonly AgentModelRow[]
  /** Empty = use the board's own workspace list. */
  workspaces: readonly AgentWorkspaceRow[]
}

export interface Snapshot {
  schemaVersion?: number
  revision: number
  issueRevision: number
  linkRevision: number
  tasks: TaskSummaryView[]
  issues: IssueSummary[]
  issueLinks?: Record<string, { hasUnread: boolean; lastCommentAt?: number }>
  settings?: BoardSettings
  version?: string
  agents?: AgentRow[]
  interactions?: InteractionView[]
}

/** Task summary (declared by the host in `shared/wire.ts`; adds the client's derived view). */
export type TaskSummaryView = import('../../shared/wire.ts').TaskSummary & {
  nextRunAt?: string
  checklistProgress?: { done: number; total: number }
  lastSessionId?: string
  acceptanceStrategyCount?: number
  acceptanceFailed?: boolean
  dispatching?: boolean
  accepting?: boolean
  acceptanceKind?: 'close' | 'issue'
  trashed?: boolean
}

/** A pending interaction (the same shape in `/state` piggyback data and `/magica/interactions`). */
export interface InteractionView {
  id: string
  kind: 'approval' | 'question'
  sessionId: string
  taskId?: string
  title: string
  body: string
  options?: readonly string[]
  optionDetails?: readonly { label: string; description?: string }[]
  multiSelect?: boolean
  /** Approval requests: raw tool arguments as JSON text. */
  args?: string
  createdAt: number
}

/** Task detail response. */
export interface TaskDetailResponse {
  task: TaskRecord & { nextRunAt?: string }
  comments: readonly ThreadComment[]
}

/** One attachment of the issue behind a task card (target model + derived kind). */
export interface TaskAttachmentView {
  name: string
  path: string
  targetType: 'issue' | 'comment'
  targetId: string
  role: 'assigner' | 'assignee'
  kind: 'input' | 'output' | 'comment'
  state: 'pending' | 'ready'
  fileId?: string
  size?: number
  description?: string
}

export interface TaskAttachmentsResponse {
  taskId: string
  issueId?: string
  items: readonly TaskAttachmentView[]
}

/** Workspace row (projection of the dsh `workspaces` snapshot). */
export interface WorkspaceRow {
  id: string
  path: string
  title: string
  sessionCount: number
}

/** Template (the shape of the host `TemplateStore`). */
export interface TemplateView {
  id: string
  name: { zh: string; en: string }
  description?: { zh: string; en: string }
  spec: {
    title?: string
    detail?: string
    urgency?: Urgency
    workspaceId?: string
    model?: string
    permission?: string
    checklist?: string[]
    execution?: { mode: 'queue' | 'scheduled'; cron?: string }
  }
  builtin?: boolean
}

/** Dispatch targets (shared-library view). */
export interface IssueTargets {
  online?: boolean
  onlineFlag?: boolean
  projects: readonly { id: string; label: string; detail?: string }[]
  members: readonly { id: string; label: string; detail?: string; groupId?: string }[]
  instances: readonly { id: string; label: string; detail?: string }[]
  selfAccount?: string
  localInstance?: string
  degraded?: boolean
  reason?: string
}

/** Health diagnostics. */
export interface DiagnosticsView {
  revision?: number
  issueRevision?: number
  linkRevision?: number
  tasks?: number
  issues?: number
  writable?: boolean
  instance?: string
  sdkMissing?: readonly string[]
}

/** Custom workspace entry. */
export interface WorkspaceNoteEntry {
  workspaceId: string
  name?: string
  path?: string
  description?: string
}

/** Custom Router strategy entry. */
export interface RouterStrategyEntry {
  id?: string
  name: string
  text: string
  description?: string
}

/** Acceptance strategy entry. */
export interface AcceptanceEntry {
  id: string
  type: 'issue' | 'close'
  title: string
  /** Acceptance criteria body (the host persists it as `description`). */
  description: string
}

/** One selectable model from DSH's own catalog. */
export interface ModelCatalogRow {
  provider: string
  model: string
  name: string
  groupName: string
}

/** Catalog snapshot: selectable rows, host default, and provider failures. */
export interface ModelCatalogView {
  models: readonly ModelCatalogRow[]
  defaultModel?: { provider: string; model: string }
  failures?: readonly { name: string; message: string }[]
}

/** One slash completion candidate. */
export interface PromptCompletionItem {
  name: string
  kind: 'command' | 'skill'
  description?: string
  hint?: string
}

/** Slash candidates grouped by source. */
export interface PromptCompletions {
  commands: readonly PromptCompletionItem[]
  skills: readonly PromptCompletionItem[]
}
