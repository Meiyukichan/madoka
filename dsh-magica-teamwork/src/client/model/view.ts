/**
 * Board view state (teamwork component library model layer, **pure functions**, no React/DOM).
 *
 * Five fields and four actions mirror raw t §4's `ViewController`:
 * `open` / `page` / `detailId` / `issue` / `layout`.
 *
 * @module dsh-magica-teamwork/client/model/view
 */

/** Page. */
export type TeamworkPage = 'board' | 'projects' | 'members' | 'settings'

/** Layout. */
export type BoardLayout = 'columns' | 'list'

/** View state. */
export interface ViewState {
  open: boolean
  page: TeamworkPage
  /** ID of the open card detail. */
  detailId?: string
  /** Detail opened from an issue's perspective. */
  issue?: string
  layout: BoardLayout
}

/** Initial state. */
export function initialView(page: TeamworkPage = 'board'): ViewState {
  return { open: false, page, layout: 'columns' }
}

/** Action. */
export type ViewAction =
  | { type: 'open'; page?: TeamworkPage }
  | { type: 'close' }
  | { type: 'go'; page: TeamworkPage }
  | { type: 'detail'; id?: string; issue?: string }
  | { type: 'layout'; layout: BoardLayout }

/** Reducer. */
export function reduceView(state: ViewState, action: ViewAction): ViewState {
  switch (action.type) {
    case 'open':
      return { ...state, open: true, page: action.page ?? state.page }
    case 'close':
      return { ...state, open: false, detailId: undefined, issue: undefined }
    case 'go':
      return { ...state, page: action.page, detailId: undefined, issue: undefined }
    case 'detail':
      return { ...state, detailId: action.id, issue: action.issue }
    case 'layout':
      return { ...state, layout: action.layout }
    default:
      return state
  }
}

/** Whether the detail is open. */
export function detailOpen(state: ViewState): boolean {
  return state.detailId !== undefined || state.issue !== undefined
}
