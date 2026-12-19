/**
 * Wire format: `/castboard` request/response types and the result envelope.
 *
 * Only **types** and **pure constants**; no runtime dependencies — client and host both take
 * their shapes from here.
 * @module dsh-magica-castboard/shared/wire
 */

/** Protocol version (`/version` and `/state` both carry it). */
export const CASTBOARD_SCHEMA_VERSION = 1

/** Prefix shared by every host route; client and host must use the same value. */
export const ROUTE_PREFIX = '/api/castboard'

/** The sole source marker for issues created by this plugin. */
export const ISSUE_SOURCE_DSH = 'dsh'

/** IM source: cards do not occupy execution concurrency slots and stay out of the board's regular task list. */
export const IM_SOURCE = 'im'

export function isImSource(source: string | undefined): boolean {
  return typeof source === 'string' && source.trim().toLowerCase() === IM_SOURCE
}

/** `self` is a legacy value; reads fold it into `dsh`. */
export function normalizeIssueSource(source: string | undefined): string {
  const value = (source ?? '').trim()
  return value === '' || value === 'self' ? ISSUE_SOURCE_DSH : value
}

/** Result envelope: success. */
export interface Ok<T> {
  ok: true
  value: T
}

/** Result envelope: failure. */
export interface Fail {
  ok: false
  error: { code: CastboardErrorCode; message: string; details?: unknown }
}

/** Public result. */
export type Result<T> = Ok<T> | Fail

/** Stable error codes (the client branches on these, not on the message). */
export type CastboardErrorCode =
  | 'invalid_input'
  | 'invalid_transition'
  | 'not_found'
  | 'conflict'
  | 'forbidden'
  | 'internal'

/** Task statuses (7 values; `trashedAt` is not a status). */
export const TASK_STATUSES = ['todo', 'in_progress', 'in_review', 'done', 'canceled', 'archived', 'abandoned'] as const
export type TaskStatus = (typeof TASK_STATUSES)[number]

/** Main columns (the board body). */
export const MAIN_STATUSES: readonly TaskStatus[] = ['todo', 'in_progress', 'in_review', 'done']

/** Secondary columns ("Other tasks"). */
export const SECONDARY_STATUSES: readonly TaskStatus[] = ['canceled', 'archived']

/** Status transition table (single source of truth; unlisted transitions are `invalid_transition`). */
export const TASK_TRANSITIONS: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = {
  todo: ['in_progress', 'canceled', 'abandoned'],
  in_progress: ['todo', 'in_review', 'canceled', 'abandoned'],
  in_review: ['todo', 'in_progress', 'done', 'canceled', 'abandoned'],
  done: ['archived'],
  canceled: ['todo', 'archived', 'abandoned'],
  archived: [],
  abandoned: [],
}

/** Urgency (weights in `URGENCY_RANK`). */
export const URGENCIES = ['runtime', 'direct', 'urgent', 'normal', 'relaxed'] as const
export type Urgency = (typeof URGENCIES)[number]

/** Dispatch/sort weight: lower comes first. */
export const URGENCY_RANK: Readonly<Record<Urgency, number>> = {
  runtime: 0,
  direct: 1,
  urgent: 2,
  normal: 3,
  relaxed: 4,
}

/** Permission presets (the three real dsh presets). */
export const PERMISSIONS = ['read-only', 'workspace-write', 'danger-full-access'] as const
export type Permission = (typeof PERMISSIONS)[number]

/** Issue statuses (7 values). */
export const ISSUE_STATUSES = ['pending', 'accepted', 'routing', 'running', 'success', 'failed', 'abandoned'] as const
export type IssueStatus = (typeof ISSUE_STATUSES)[number]

/** In planning (the board's "Planning" lane). */
export const PLANNING_ISSUE_STATUSES: readonly IssueStatus[] = ['pending', 'accepted', 'routing']

/** Statuses that may be overwritten remotely / converted to cards. */
export const MERGEABLE_ISSUE_STATUSES: readonly IssueStatus[] = ['pending', 'accepted']

/** Execution record outcome. */
export type ExecutionOutcome = 'running' | 'succeeded' | 'failed' | 'cancelled'

/** Task summary (indexed and sent in `/state`). */
export interface TaskSummary {
  id: string
  title: string
  status: TaskStatus
  urgency: Urgency
  workspaceId?: string
  projectId?: number
  model?: string
  /** Canonical AgentExecutor id; omitted = deployment default. */
  agent?: string
  permission?: Permission
  blocked?: boolean
  issueId?: string
  createdAt: number
  updatedAt: number
  claimedBy?: string
  claimedAt?: number
  releasedAt?: number
  trashedAt?: number
  execution?: { mode: 'queue' | 'scheduled'; cron?: string }
  lastExecutionOutcome?: ExecutionOutcome
  dispatchedIssueCount?: number
  /** Source channel (this plugin always writes `dsh`; `self` is legacy compatibility only). */
  source?: string
  /** Creator/updater (audit; D-19). */
  createdBy?: TaskActor
  updatedBy?: TaskActor
  /** Derived: whether an execution is running (not persisted; raw k §4.6). */
  hasRunning?: boolean
  /** Derived: checklist completion (not persisted; used by the card badge). */
  checklistProgress?: { done: number; total: number }
  /** Derived: most recent execution with a session (used by the card's session chip). */
  lastSessionId?: string
  /** Derived: alias from the most recent execution request (different from agent means a fallback). */
  requestedAgent?: string
  /** Derived: executor actually used by the most recent execution (canonical id). */
  executedAgent?: string
  /** Derived: the requested executor is not installed and the default executor was used. */
  agentFallback?: boolean
  /** Derived: trigger of the currently running round (used by the card's "dispatching / accepting" pill). */
  runningTrigger?: ExecutionRecord['trigger']
  /** Derived: next run of a scheduled card (response-only, not persisted). */
  nextRunAt?: string
  /** Derived: number of execution history entries (used by CSV export). */
  executionCount?: number
}

/** Audit actor (person / agent session / system). */
export interface TaskActor {
  kind: 'user' | 'agent' | 'system'
  /** Agent actions carry the session id (user/system may omit it). */
  sessionId?: string
}

/** One execution record. */
export interface ExecutionRecord {
  id: string
  trigger: 'user' | 'dispatch' | 'scheduled' | 'comment' | 'acceptance'
  startedAt: number
  endedAt?: number
  outcome: ExecutionOutcome
  sessionId?: string
  hostInstanceId?: string
  assist?: boolean
  /** Transient round (comment wake-up, etc.): does not write lastExecutionOutcome and does not change card status (D-4). */
  transient?: boolean
  /** Structured execution report (written by `castboard_execution_report`; source of finalize's assigneeMeta). */
  report?: {
    summary?: string
    changedFiles?: readonly string[]
    checks?: readonly string[]
    artifacts?: readonly string[]
    risk?: string
    reportedAt?: number
  }
  error?: string
}

/** Task detail (the truth in `tasks/<id>.json`). */
export interface TaskRecord extends TaskSummary {
  executions: readonly ExecutionRecord[]
  /** Body (detail only, not the summary; C-25). */
  detail?: string
  /** Acceptance strategy ids enabled for this card (detail only). */
  acceptanceStrategies?: readonly string[]
  acceptanceInjectedAt?: number
  /** Tags (≤12×30) */
  tags?: readonly string[]
  /** Acceptance checklist */
  checklist?: readonly {
    id?: string
    text: string
    done: boolean
    checkedBy?: string
    checkedAt?: number
    note?: string
  }[]
  /** Execution directory (only the path matters across machines; not a workspaceId). */
  cwd?: string
  /** Agent preset (defaults to global). */
  presetId?: string
  /** Reference plan left by the router (dag / proposal). */
  reference?: { dag?: string; proposal?: string }
  /** Derived issues (lineage). */
  derivedIssues?: readonly string[]
}

/** Board settings. */
export interface BoardSettings {
  defaultPermission: Permission
  /**
   * Maximum permission a runtime issue may request.
   *
   * A runtime is a single command that ends when it finishes, with no session and therefore no
   * approval channel: it can only choose "request this much permission at creation, run with
   * that much" — there is no mid-execution privilege escalation. So this is a hard boundary:
   * anything exceeding it is rejected, with a hint to dispatch it as a regular task instead
   * (which can go through ask_user_question approval).
   */
  runtimeMaxPermission: Permission
  maxConcurrent: number
  autoRoute: boolean
  portraitRunOnStart: boolean
  commentsEnabled: boolean
  commentPollMs: number
  interactionReportEnabled: boolean
}

/** Setting defaults (empty settings object = factory defaults). */
export const DEFAULT_SETTINGS: BoardSettings = {
  defaultPermission: 'workspace-write',
  runtimeMaxPermission: 'workspace-write',
  maxConcurrent: 4,
  autoRoute: true,
  portraitRunOnStart: false,
  commentsEnabled: true,
  commentPollMs: 5000,
  interactionReportEnabled: true,
}

/** Setting ranges (out of range = 400, never clamped). */
export const SETTINGS_RANGES = {
  maxConcurrent: { min: 1, max: 20 },
  commentPollMs: { min: 1000, max: 3600000 },
} as const

/** The 10 issue-side fields of a task summary (the IssueSummary in `castboard-issue.json`). */
export interface IssueSummary {
  /** Suggested execution directory (one of the router's cwd inputs). */
  cwd?: string;
  /** Requested permission (defaults to the execution side falling back to workspace-write). */
  permission?: Permission;
  /** Tags (router output, used by references rendering). */
  tags?: readonly string[];
  /** The shared library's workspaceId. */
  workspaceId?: string;
  /** Assigner metadata (fields other than title/detail go into references). */
  assignerMeta?: Record<string, unknown>;
  /** Assigner card (upstream lineage). */
  assignerTask?: string;
  /** Dependencies (enter planning only after all succeed; formal field in C-4). */
  dependsOn?: readonly string[];
  issueId: string
  title: string
  detail?: string
  status: IssueStatus
  urgency: Urgency
  source: string
  assignee?: string
  assigneeInstance?: string
  projectId?: number
  createdAt: number
  updatedAt: number
}

/** Relation table entry: stores only what exists nowhere else. */
export interface IssueLink {
  issueId: string
  assigneeTaskId?: string
  assignerSessionId?: string
  assigneeSessionId?: string
  lastSeenAt?: number
  lastCommentAt?: number
  commentsPendingSince?: number
}

/** Comment role. */
export type CommentRole = 'assigner' | 'assignee' | 'user' | 'system'

/** Comment (one per jsonl line). */
export interface ThreadComment {
  /** Session that wrote this comment (the thread attribute in references/commentsXml). */
  sessionId?: string;
  id: string
  body: string
  createdAt: number
  role: CommentRole
  authorType: 'human' | 'agent' | 'system'
  threadId: string
}

/** Incremental fast-path response of `/state`. */
export interface StateUnchanged {
  unchanged: true
  revision: number
  issueRevision: number
  linkRevision: number
  /** Fingerprint of the pending interaction set (`kind:id@createdAt` sorted and joined; empty set is `''`). */
  interactionRevision?: string
}

/** Full `/state` snapshot. */
export interface StateSnapshot {
  /** Pending interactions (carried in the full snapshot; omitted by the unchanged small packet). */
  interactions?: readonly unknown[]
  schemaVersion: number
  revision: number
  issueRevision: number
  linkRevision: number
  tasks: readonly TaskSummary[]
  issues: readonly IssueSummary[]
  issueLinks: Readonly<Record<string, { hasUnread: boolean; lastCommentAt?: number }>>
  settings?: BoardSettings
  /** Plugin version (small gray text next to the panel title; host reads it from package.json). */
  version?: string
}

/** Response of `/state`. */
export type StateResponse = StateSnapshot | StateUnchanged

/** Whether a status transition is valid. */
export function canTransition(from: TaskStatus, to: TaskStatus): boolean {
  return TASK_TRANSITIONS[from].includes(to)
}
