/**
 * View store (pure synchronous state: current tab, search text, collapsed state, selected workspace, pending confirmation).
 *
 * Uses 0.2's `defineStore` (`@deepseek-ai/dsh-client-store`):
 * `actions` are **pure draft mutations and cannot be async** — network/write-back lives in the controller.
 * Components read via `props.useStore(selector)` and write via `props.actions.xxx()`;
 * business components should not use `useSyncExternalStore`.
 * @module dsh-magica-rune/client/store
 */

import { defineStore } from '@deepseek-ai/dsh-client-store'
import type { AbilityKind, ScopeKind } from '../shared/ability.ts'

/** Only two tabs. */
/** Tab keys: two ability kinds + one settings view. */
export type AbilityTab = AbilityKind | 'settings'

export const TABS: readonly AbilityTab[] = ['tools', 'skills', 'settings']

export interface AbilityViewState {
  tab: AbilityTab
  /** Global zone is expanded by default. */
  globalOpen: boolean
  /** Workspace zone is collapsed by default. */
  workspaceOpen: boolean
  search: Record<AbilityKind, string>
  selectedWorkspaceId: string | undefined
  /**
   * Renders the confirmation dialog when not null.
   * - 
ame: a single pill (a DSH built-in tool; clicking asks for confirmation)
   * - 
ames: group batch (confirms first as well when the group contains DSH built-in tools)
   */
  pending:
    | { kind: AbilityKind; name: string }
    | { kind: AbilityKind; names: readonly string[]; scope: ScopeKind }
    | null
}

type AbilityViewActions = {
  selectTab(d: AbilityViewState, tab: AbilityTab): void
  toggleZone(d: AbilityViewState, zone: 'global' | 'workspace'): void
  setSearch(d: AbilityViewState, tab: AbilityKind, text: string): void
  selectWorkspace(d: AbilityViewState, id: string): void
  setPending(d: AbilityViewState, pending: AbilityViewState['pending']): void
}

/** Factory form passed to the slot's `store:` (one instance per entry in root scope). */
export function createAbilityViewStore() {
  return defineStore<AbilityViewState, AbilityViewActions>({
    init: (): AbilityViewState => ({
      tab: 'tools',
      globalOpen: true,
      workspaceOpen: false,
      search: { tools: '', skills: '' },
      selectedWorkspaceId: undefined,
      pending: null,
    }),
    actions: {
      selectTab: (d, tab) => { d.tab = tab },
      toggleZone: (d, zone) => {
        if (zone === 'global') d.globalOpen = !d.globalOpen
        else d.workspaceOpen = !d.workspaceOpen
      },
      setSearch: (d, tab, text) => { d.search[tab] = text },
      selectWorkspace: (d, id) => { d.selectedWorkspaceId = id; d.workspaceOpen = true },
      setPending: (d, pending) => { d.pending = pending },
    },
  })
}
