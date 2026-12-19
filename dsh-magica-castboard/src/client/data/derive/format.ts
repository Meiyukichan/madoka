/**
 * Enum → copy key, time formatting, and small labels.
 *
 * @module dsh-magica-castboard/client/data/derive/format
 */
import { isImSource, type TaskStatus, type Urgency } from '../../../shared/wire.ts'
import type { BoardState } from '../state/types.ts'

/** Column titles. */
export const COLUMN_LABEL: Record<TaskStatus, string> = {
  todo: 'status.column.todo',
  in_progress: 'status.column.in_progress',
  in_review: 'status.column.in_review',
  done: 'status.column.done',
  canceled: 'status.column.canceled',
  archived: 'status.column.archived',
  abandoned: 'status.column.abandoned',
}

/** Detail-header status pill. */
export const PILL_LABEL: Record<TaskStatus, string> = {
  todo: 'status.pill.todo',
  in_progress: 'status.pill.in_progress',
  in_review: 'status.pill.in_review',
  done: 'status.pill.done',
  canceled: 'status.pill.canceled',
  archived: 'status.pill.archived',
  abandoned: 'status.pill.abandoned',
}

/** Move-button verbs. */
export const MOVE_LABEL: Record<TaskStatus, string> = {
  todo: 'status.move.todo',
  in_progress: 'status.move.in_progress',
  in_review: 'status.move.in_review',
  done: 'status.move.done',
  canceled: 'status.move.canceled',
  archived: 'status.move.archived',
  abandoned: 'status.move.abandoned',
}

/** Urgency. */
export const URGENCY_LABEL: Record<Urgency, string> = {
  runtime: 'urgency.runtime',
  direct: 'urgency.direct',
  urgent: 'urgency.urgent',
  normal: 'urgency.normal',
  relaxed: 'urgency.relaxed',
}

/** Execution outcome. */
export const OUTCOME_LABEL: Record<string, string> = {
  running: 'outcome.running',
  succeeded: 'outcome.succeeded',
  failed: 'outcome.failed',
  cancelled: 'outcome.cancelled',
}

/** Execution trigger. */
export const TRIGGER_LABEL: Record<string, string> = {
  user: 'trigger.user',
  manual: 'trigger.user',
  dispatch: 'trigger.dispatch',
  scheduled: 'trigger.scheduled',
  comment: 'trigger.comment',
  followup: 'trigger.comment',
  'issue-comment': 'trigger.comment',
  'issue-dispatch': 'trigger.dispatch',
  acceptance: 'trigger.acceptance',
}

/** Main columns (the board body). */
export const MAIN_LANES: readonly TaskStatus[] = ['todo', 'in_progress', 'in_review', 'done']

/** Secondary tab groups. */
export const SECONDARY_LANES: readonly TaskStatus[] = ['canceled', 'archived']

/** Urgency weight (lower is more urgent). */
export const URGENCY_WEIGHT: Record<Urgency, number> = { runtime: 0, direct: 1, urgent: 2, normal: 3, relaxed: 4 }

/** Local time `MM-DD HH:mm`. */
export function stampTime(ms: number | undefined): string {
  if (ms === undefined) return ''
  const date = new Date(ms)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** Execution duration (`1m20s` / `2h5m`). */
export function durationText(startedAt?: number, endedAt?: number): string {
  if (startedAt === undefined || endedAt === undefined) return ''
  const seconds = Math.max(0, Math.round((endedAt - startedAt) / 1000))
  if (seconds < 60) return `${String(seconds)}s`
  if (seconds < 3600) return `${String(Math.floor(seconds / 60))}m${String(seconds % 60)}s`
  return `${String(Math.floor(seconds / 3600))}h${String(Math.floor((seconds % 3600) / 60))}m`
}

/** Compact display of a session id (drops the common prefix, keeps 8 characters). */
export function shortSession(id: string | undefined): string {
  if (id === undefined) return ''
  // New sessions use a standard dsh UUID; old sessions are `session-<uuid>` / `magica-...`.
  // Keep only the first 8 characters for the chip.
  return id.replace(/^(session-)?(castboard-)?(magica-(ws-)?)?/, '').slice(0, 8)
}

/** Whether the value is a dsh session id (UUID / `session-` / old `magica-`). */
export function isSessionId(value: string | undefined): boolean {
  if (value === undefined || value === '') return false
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) return true
  return value.startsWith('session-') || value.startsWith('magica-')
}

/**
 * Execution sessions associated with a card (deduplicated, in order of appearance).
 *
 * This is the list used for "archive with sessions" when archiving a card: every execution
 * history entry with a session, plus the current holder (`claimedBy`, only when it is a session
 * id). Cards with no execution history return an empty array.
 */
export function taskSessionIds(task: {
  executions?: readonly { sessionId?: string }[]
  claimedBy?: string
}): string[] {
  const out: string[] = []
  const push = (id: string | undefined): void => {
    if (!isSessionId(id) || out.includes(id as string)) return
    out.push(id as string)
  }
  for (const execution of task.executions ?? []) push(execution.sessionId)
  push(task.claimedBy)
  return out
}

/** How long the wait has been (used by the interaction inbox). */
export function waitedText(t: (key: string, params?: Record<string, string | number>) => string, since: number): string {
  const seconds = Math.max(0, Math.round((Date.now() - since) / 1000))
  if (seconds < 60) return t('time.seconds', { n: String(seconds) })
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return t('time.minutes', { n: String(minutes) })
  return t('time.hours', { n: String(Math.round(minutes / 60)) })
}

/** Checklist completion count. */
export function checklistDone(task: { checklist?: readonly { done: boolean }[] }): number {
  return (task.checklist ?? []).filter(item => item.done).length
}

/** Sidebar entry readout (same definition as the 0.1.2 four cells; trashed cards excluded). */
export interface EntryStats {
  issue: number
  todo: number
  doing: number
  review: number
  pending: number
}

/** Compute the entry readout from the panel snapshot. IM cards are always-on main-channel cards, not to-dos, and are excluded. */
export function entryStats(state: BoardState): EntryStats {
  const live = state.tasks.filter(task => task.trashedAt === undefined && !isImSource(task.source))
  return {
    issue: state.issues.filter(issue => !isImSource(issue.source)).length,
    todo: live.filter(task => task.status === 'todo').length,
    doing: live.filter(task => task.status === 'in_progress').length,
    review: live.filter(task => task.status === 'in_review').length,
    pending: state.interactions.length,
  }
}

/** Localized name for a template row. */
export function templateName(template: { name: { zh: string; en: string } }, lang: 'zh' | 'en'): string {
  return template.name[lang] ?? template.name.zh
}
