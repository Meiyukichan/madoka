/**
 * Board filtering and sorting (pure functions).
 *
 * @module dsh-magica-castboard/client/data/derive/filters
 */
import { isImSource, PLANNING_ISSUE_STATUSES, type IssueSummary } from '../../../shared/wire.ts'
import type { TaskSummaryView } from '../dto.ts'
import type { BoardState } from '../state/types.ts'
import { URGENCY_WEIGHT } from './format.ts'

/** Tasks visible in the current view (search + project + urgency + sort). */
export function visibleTasks(state: BoardState, tasks: readonly TaskSummaryView[]): TaskSummaryView[] {
  const query = state.search.trim().toLowerCase()
  const list = tasks.filter(task =>
    !isImSource(task.source)
    && (state.filters.workspaceId === undefined || task.workspaceId === state.filters.workspaceId)
    && (state.filters.urgencies.length === 0 || state.filters.urgencies.includes(task.urgency))
    && (query === '' || task.title.toLowerCase().includes(query) || task.id.toLowerCase().includes(query)))
  if (state.sortBy === 'default') return list
  const copy = [...list]
  if (state.sortBy === 'updated') copy.sort((a, b) => b.updatedAt - a.updatedAt)
  else if (state.sortBy === 'created') copy.sort((a, b) => b.createdAt - a.createdAt)
  else if (state.sortBy === 'urgency') copy.sort((a, b) => URGENCY_WEIGHT[a.urgency] - URGENCY_WEIGHT[b.urgency] || b.updatedAt - a.updatedAt)
  else copy.sort((a, b) => a.title.localeCompare(b.title, undefined, { numeric: true }))
  return copy
}

const ISSUE_RANK: Record<string, number> = { routing: 0, accepted: 1, pending: 2 }

/** Planning lane: always sorted by "status → urgency → creation time" (ignores the top sorter).
 *
 * Shows only issues not yet converted to cards (pending / accepted / routing); once a task
 * references the issue, the router has finished converting it, so it leaves the planning lane
 * and appears only in the task lanes.
 */
export function visibleIssues(state: BoardState, issues: readonly IssueSummary[]): IssueSummary[] {
  const query = state.search.trim().toLowerCase()
  const converted = new Set(state.tasks.filter(task => task.issueId !== undefined).map(task => task.issueId))
  return issues
    .filter(issue =>
      !isImSource(issue.source)
      && PLANNING_ISSUE_STATUSES.includes(issue.status)
      && !converted.has(issue.issueId)
      && (state.filters.workspaceId === undefined || issue.workspaceId === state.filters.workspaceId)
      && (state.filters.urgencies.length === 0 || state.filters.urgencies.includes(issue.urgency))
      && (query === '' || issue.title.toLowerCase().includes(query) || issue.issueId.toLowerCase().includes(query)))
    .sort((a, b) =>
      (ISSUE_RANK[a.status] ?? 9) - (ISSUE_RANK[b.status] ?? 9)
      || URGENCY_WEIGHT[a.urgency] - URGENCY_WEIGHT[b.urgency]
      || a.createdAt - b.createdAt)
}
