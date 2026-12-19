/**
 * Panel view state and view models.
 *
 * @module dsh-magica-castboard/client/data/state/types
 */
import type { BoardSettings, IssueSummary } from '../../../shared/wire.ts'
import type {
  AcceptanceEntry,
  DiagnosticsView,
  InteractionView,
  IssueDetail,
  RouterStrategyEntry,
  Snapshot,
  TaskDetailResponse,
  TaskSummaryView,
  TemplateView,
  WorkspaceNoteEntry,
  WorkspaceRow,
} from '../index.ts'

/** Sort order. */
export type SortBy = 'default' | 'updated' | 'urgency' | 'created' | 'title'

/** View filters. */
export interface Filters {
  workspaceId?: string
  urgencies: string[]
}

/** Result of "archive execution sessions with the card" (per session). */
export interface SessionArchiveResult {
  archived: readonly string[]
  failed: readonly { sessionId: string; error: string }[]
  unsupported: readonly string[]
}

/** Delete target awaiting confirmation. */
export interface AbandonTarget {
  kind: 'task' | 'issue'
  id: string
  title: string
}

/** Composer state. */
export interface ComposerState {
  open: boolean
  editingId?: string
  prefill?: TemplateView['spec']
}

/** Full panel rendering input. */
export interface BoardState {
  status: 'loading' | 'ready' | 'offline'
  error?: string
  revision: number
  issueRevision: number
  linkRevision: number
  tasks: readonly TaskSummaryView[]
  issues: readonly IssueSummary[]
  issueLinks?: Snapshot['issueLinks']
  version?: string
  agents?: readonly import('../dto.ts').AgentRow[]
  details: ReadonlyMap<string, TaskDetailResponse>
  issueDetails: ReadonlyMap<string, IssueDetail>
  interactions: readonly InteractionView[]
  workspaces: readonly WorkspaceRow[]
  templates: readonly TemplateView[]
  settings?: BoardSettings
  acceptanceStrategies?: readonly AcceptanceEntry[]
  workspaceNotes?: readonly WorkspaceNoteEntry[]
  routerStrategies?: readonly RouterStrategyEntry[]
  filters: Filters
  search: string
  sortBy: SortBy
  selectedId?: string
  composer: ComposerState
  issueComposer: ComposerState
  abandonTarget?: AbandonTarget
  secondaryOpen: boolean
  diagOpen: boolean
  diagnostics?: DiagnosticsView
  tplManagerOpen: boolean
  settingsOpen: boolean
  dispatchTarget?: string
  dispatchedOpen: boolean
  interactionTarget?: string
  interactionInboxOpen: boolean
  archiveSessionsSupported: boolean
  sessionArchive?: { taskId: string; result: SessionArchiveResult }
}
