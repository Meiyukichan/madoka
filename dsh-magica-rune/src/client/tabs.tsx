/**
 * Both tabs share one parameterized component `KindTab` (tools / skills are visually isomorphic,
 * differing only in data source and categorization rules — see docs/design/03 §3).
 *
 * Key point: `stateOf(scope)` returns the getter for that scope — the effective state of the
 * global zone and the workspace zone is **different** (the workspace overrides the global), so it
 * must be resolved per scope, not shared.
 * @module dsh-magica-rune/client/tabs
 */

import { cls } from './styles.ts'
import { categorizeSkill, categorizeTool, groupRows, matchesRow, type CategorizedRow } from './categorize.ts'
import { GroupHead, Pill, SearchRow, Zone, type RowState } from './parts.tsx'
import type { AbilityKind, ScopeKind } from '../shared/ability.ts'

type Translate = (key: string, params?: Record<string, unknown>) => string

/** Category title: prefer dictionary `cat.<category>`, falling back to the category name itself. */
function categoryLabel(t: Translate, category: string): string {
  const key = `cat.${category.toLowerCase()}`
  const text = t(key)
  return text === key ? category : text
}

export function KindTab(props: {
  kind: AbilityKind
  t: Translate
  rows: readonly CategorizedRow[]
  /** Resolve effective state per scope. */
  stateOf: (scope: ScopeKind) => (name: string) => RowState
  search: string
  onSearch: (text: string) => void
  globalOpen: boolean
  workspaceOpen: boolean
  onToggleGlobalZone: () => void
  onToggleWorkspaceZone: () => void
  workspaceId: string | undefined
  onToggle: (name: string, scope: ScopeKind) => void
  onBatch: (names: readonly string[], scope: ScopeKind, enable: boolean) => void
  workspaceExtra: unknown
}) {
  const word = props.kind === 'tools' ? 'tools' : 'skills'
  const query = props.search.trim().toLowerCase()
  // Both the category id (`file`) and the display name (`File operations`) must be searchable — the UI shows the latter.
  const filtered = query === ''
    ? props.rows
    : props.rows.filter(row => matchesRow(row, query, categoryLabel(props.t, row.category)))

  const groups = groupRows(filtered, props.kind === 'tools' ? 'tools' : 'skills')
  const globalState = props.stateOf('global')
  const workspaceState = props.stateOf('workspace')
  const globalStates = filtered.map(row => globalState(row.name))
  const globalEnabled = globalStates.filter(state => state === 'enabled').length
  const workspaceStates = filtered.map(row => workspaceState(row.name))
  const workspaceEnabled = workspaceStates.filter(state => state === 'enabled').length

  const renderGroups = (scope: ScopeKind, stateOf: (name: string) => RowState) => {
    if (groups.length === 0) {
      const key = query === '' ? `empty.${word}` : `noResults.${word}`
      return <div className={cls.empty}>{props.t(key)}</div>
    }
    return (
      <div className={cls.scroll}>
        {groups.map(group => {
          const category = group.category
          return (
            <div className={cls.group} key={category} data-category={category}>
              <GroupHead
                category={category}
                label={categoryLabel(props.t, category)}
                states={group.rows.map(row => stateOf(row.name))}
                onBatch={enable => props.onBatch(group.rows.map(row => row.name), scope, enable)}
              />
              <ul className={cls.grid}>
                {group.rows.map(row => (
                  <Pill
                    key={row.name}
                    name={row.name}
                    description={row.description}
                    state={stateOf(row.name)}
                    category={category}
                    builtinLabel={props.t('tool.builtin')}
                    onClick={() => props.onToggle(row.name, scope)}
                  />
                ))}
              </ul>
            </div>
          )
        })}
      </div>
    )
  }

  return (
    <div className={cls.body}>
      {/*
       * The search row sits **above both zones**: it filters the global and workspace lists at
       * once. raw §3.1 has "a List per zone, each with its own search row" = two search boxes;
       * here we deliberately share one, because two boxes look like they each govern half while
       * the semantics are the same filter.
       */}
      <SearchRow
        placeholder={props.t(`search.${word}`)}
        value={props.search}
        onChange={props.onSearch}
      />

      <Zone
        title={props.t('scope.global')}
        count={`${globalEnabled}/${globalStates.length}`}
        open={props.globalOpen}
        onToggle={props.onToggleGlobalZone}
      >
        {renderGroups('global', globalState)}
      </Zone>

      <Zone
        title={props.t('scope.workspace')}
        count={`${workspaceEnabled}/${workspaceStates.length}`}
        open={props.workspaceOpen}
        onToggle={props.onToggleWorkspaceZone}
        extra={props.workspaceExtra}
      >
        {props.workspaceId === undefined
          ? <div className={cls.empty}>{props.t('scope.placeholder')}</div>
          : renderGroups('workspace', workspaceState)}
      </Zone>
    </div>
  )
}

/** Assemble tool rows (drop protected items + categorize). */
export function toolRows(
  tools: readonly { name: string; description: string }[],
  isProtected: (name: string) => boolean,
  builtin: readonly string[],
): CategorizedRow[] {
  const rows: CategorizedRow[] = []
  for (const tool of tools) {
    if (isProtected(tool.name)) continue
    rows.push({
      name: tool.name,
      description: tool.description,
      category: categorizeTool(tool.name, builtin),
    })
  }
  return rows
}

/** Assemble skill rows. */
export function skillRows(
  skills: readonly { name: string; description: string; source?: string }[],
  isProtected: (name: string) => boolean,
): CategorizedRow[] {
  const rows: CategorizedRow[] = []
  for (const skill of skills) {
    if (isProtected(skill.name)) continue
    rows.push({
      name: skill.name,
      description: skill.description,
      category: categorizeSkill(skill.name),
    })
  }
  return rows
}
