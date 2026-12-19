/**
 * View preference persistence (project filter / sort).
 *
 * @module dsh-magica-castboard/client/data/state/persist
 */
import type { BoardState, SortBy } from './types.ts'

const VIEW_KEY = 'dsh-magica-castboard:view:v1'
const LAST_WORKSPACE_KEY = 'dsh-magica-castboard:last-workspace:v1'
const LAST_MODEL_KEY = 'dsh-magica-castboard:last-model:v1'

interface PersistedView {
  workspaceId?: string
  urgencies: string[]
  sortBy: SortBy
}

/** Read back the view preferences (falls back to defaults when storage is unavailable). */
export function readPersistedView(): PersistedView {
  try {
    const raw = localStorage.getItem(VIEW_KEY)
    if (raw === null) return { urgencies: [], sortBy: 'default' }
    const parsed = JSON.parse(raw) as Partial<PersistedView>
    return {
      ...(typeof parsed.workspaceId === 'string' ? { workspaceId: parsed.workspaceId } : {}),
      urgencies: Array.isArray(parsed.urgencies) ? parsed.urgencies.filter((item): item is string => typeof item === 'string') : [],
      sortBy: parsed.sortBy === 'updated' || parsed.sortBy === 'urgency' || parsed.sortBy === 'created' || parsed.sortBy === 'title'
        ? parsed.sortBy
        : 'default',
    }
  } catch {
    return { urgencies: [], sortBy: 'default' }
  }
}

/** Write back the view preferences (silently ignore failures: preferences are not business data). */
export function persistView(state: BoardState): void {
  try {
    localStorage.setItem(VIEW_KEY, JSON.stringify({
      ...(state.filters.workspaceId === undefined ? {} : { workspaceId: state.filters.workspaceId }),
      urgencies: state.filters.urgencies,
      sortBy: state.sortBy,
    }))
  } catch { /* storage unavailable */ }
}

/**
 * Remember the last project / model used in "New task" (the same behavior as 0.1.2).
 *
 * Project ids are determined by dsh workspaces and cannot be hardcoded; the first list item is
 * often unrelated to the project being created, so it can only live in browser storage. This is
 * only the "new-form default" and does not take part in any business decisions.
 */
export function readLastWorkspace(): string | undefined {
  try {
    const raw = localStorage.getItem(LAST_WORKSPACE_KEY)
    const id = raw === null ? '' : raw.trim()
    return id === '' ? undefined : id
  } catch {
    return undefined
  }
}

/** Remember the last project selected in the new form; pass `undefined` to clear it. */
export function saveLastWorkspace(workspaceId?: string): void {
  try {
    const id = workspaceId === undefined ? '' : workspaceId.trim()
    if (id === '') localStorage.removeItem(LAST_WORKSPACE_KEY)
    else localStorage.setItem(LAST_WORKSPACE_KEY, id)
  } catch { /* storage unavailable */ }
}

/** Read the last model entered in the new form (`provider/model`); `undefined` if none. */
export function readLastModel(): string | undefined {
  try {
    const raw = localStorage.getItem(LAST_MODEL_KEY)
    const id = raw === null ? '' : raw.trim()
    return id === '' ? undefined : id
  } catch {
    return undefined
  }
}

/** Remember the last model entered in the new form; leave empty to clear it. */
export function saveLastModel(model?: string): void {
  try {
    const id = model === undefined ? '' : model.trim()
    if (id === '') localStorage.removeItem(LAST_MODEL_KEY)
    else localStorage.setItem(LAST_MODEL_KEY, id)
  } catch { /* storage unavailable */ }
}
