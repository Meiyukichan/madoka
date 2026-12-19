/**
 * Pure helpers for the state machine: interaction identity, visibility, error text.
 *
 * @module dsh-magica-castboard/client/data/state/helpers
 */
import { ApiError, type InteractionView } from '../index.ts'

/** Stable identity for an interaction. */
export function interactionKey(item: InteractionView): string {
  return `${item.kind}:${item.id}:${item.sessionId}`
}

/** Whether two interaction lists hold the same set (order-independent). */
export function sameInteractionSet(a: readonly InteractionView[], b: readonly InteractionView[]): boolean {
  if (a.length !== b.length) return false
  return a.every((item, index) => interactionKey(item) === interactionKey(b[index]!))
}

/** Interaction fingerprint (same definition as the host's `interactionRevision`). */
export function fingerprintOf(list: readonly InteractionView[]): string {
  if (list.length === 0) return ''
  return list.map(item => `${item.kind}:${item.id}@${String(item.createdAt)}`).sort().join(',')
}

/** Whether the page is hidden. */
export function isHidden(): boolean {
  try {
    return typeof document !== 'undefined' && document.visibilityState === 'hidden'
  } catch {
    return false
  }
}

/** Fast-path response of `/state`. */
export function isUnchanged(value: unknown): value is { unchanged: true; revision: number; issueRevision: number; linkRevision: number; interactionRevision?: string } {
  return typeof value === 'object' && value !== null && (value as { unchanged?: unknown }).unchanged === true
}

/** Error → readable text. */
export function errorText(error: unknown): string {
  if (error instanceof ApiError) return error.message
  return error instanceof Error ? error.message : String(error)
}
