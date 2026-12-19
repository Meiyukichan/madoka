/**
 * Pure grouping and filtering for the board (components only call these; no logic in JSX).
 *
 * @module dsh-magica-teamwork/client/model/columns
 */
import { COLUMN_LABELS, pick } from './labels.js'
import type { Lang } from './labels.js'

/** Primary columns (their order is the UI order). */
export const MAIN_COLUMNS = ['todo', 'in_progress', 'in_review', 'done'] as const
/** Secondary columns (collapsed by default). */
export const SECONDARY_COLUMNS = ['canceled', 'archived', 'abandoned'] as const

/** Minimal card shape (compatible with the board protocol's TaskSummary). */
export interface BoardCard {
  id: string
  title: string
  status: string
  urgency: string
  issueId?: string
  createdAt: number
  updatedAt: number
  trashedAt?: number
  hasRunning?: boolean
  lastExecutionOutcome?: string
  checklist?: readonly { done: boolean }[]
}

/** One column. */
export interface Column<T extends BoardCard> {
  status: string
  label: string
  items: readonly T[]
}

/** Group by status (primary columns first, then secondary; unknown statuses land in the secondary "Other" bucket). */
export function groupIntoColumns<T extends BoardCard>(cards: readonly T[], lang: Lang = 'zh'): readonly Column<T>[] {
  const buckets = new Map<string, T[]>()
  for (const card of cards) {
    if (card.trashedAt !== undefined) continue
    const list = buckets.get(card.status) ?? []
    list.push(card)
    buckets.set(card.status, list)
  }
  const order = [...MAIN_COLUMNS, ...SECONDARY_COLUMNS]
  const columns: Column<T>[] = []
  for (const status of order) {
    const items = (buckets.get(status) ?? []).sort(byUrgencyThenAge)
    columns.push({ status, label: pick(COLUMN_LABELS[status], lang, status), items })
    buckets.delete(status)
  }
  for (const [status, items] of buckets) {
    if (status === 'trashed') continue
    columns.push({ status, label: status, items: items.sort(byUrgencyThenAge) })
  }
  return columns
}

/** Urgency sort weights. */
const URGENCY_WEIGHT: Record<string, number> = { urgent: 0, high: 1, normal: 2, low: 3, relaxed: 4 }

/** Sort by urgency, then creation time (oldest first). */
export function byUrgencyThenAge(left: BoardCard, right: BoardCard): number {
  const weight = (URGENCY_WEIGHT[left.urgency] ?? 9) - (URGENCY_WEIGHT[right.urgency] ?? 9)
  if (weight !== 0) return weight
  if (left.createdAt !== right.createdAt) return left.createdAt - right.createdAt
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
}

/** Filter criteria. */
export interface BoardFilter {
  text?: string
  urgency?: string
  onlyRunning?: boolean
  onlyIssue?: boolean
}

/** Filter without changing order. */
export function filterCards<T extends BoardCard>(cards: readonly T[], filter: BoardFilter): readonly T[] {
  const needle = filter.text?.trim().toLowerCase() ?? ''
  return cards.filter(card => {
    if (card.trashedAt !== undefined) return false
    if (filter.urgency !== undefined && card.urgency !== filter.urgency) return false
    if (filter.onlyRunning === true && card.hasRunning !== true) return false
    if (filter.onlyIssue === true && card.issueId === undefined) return false
    if (needle !== '' && !`${card.title} ${card.id}`.toLowerCase().includes(needle)) return false
    return true
  })
}

/** Checklist progress. */
export function checklistDone(card: BoardCard): { done: number; total: number } {
  const items = card.checklist ?? []
  return { done: items.filter(item => item.done).length, total: items.length }
}

/** Whether the card can be dragged (cards marked `running` are locked so the user does not fight the engine). */
export function draggable(card: BoardCard): boolean {
  if (card.hasRunning === true) return false
  if (card.lastExecutionOutcome === 'running') return false
  return card.trashedAt === undefined
}

/** Drag payload type (avoids clashing with other panels). */
export const DRAG_TYPE = 'application/x-dsh-castboard-task'
