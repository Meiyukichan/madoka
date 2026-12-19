/**
 * Root component: the "Settings → Ability management" page (2 tabs: tools / skills).
 *
 * Contract (docs/design/03 §3):
 * - `t` is injected automatically by the slot's `locale: NS`;
 * - `useStore` / `actions` come from the `store:` seat (pure view state);
 * - `useAbility` / `load` / `toggle` / `toggleBatch` come from the `inject` hooks and callbacks (data + write-back).
 *
 * Components never touch ctx and never subscribe to locale themselves — a language switch
 * reprojects through the framework and `t`'s reference changes.
 * @module dsh-magica-rune/client/AbilitySection
 */

import { useEffect, useRef } from 'react'
import { cls, installStyles } from './styles.ts'
import { TABS, type AbilityTab, type AbilityViewState } from './store.ts'
import type { AbilityDataState } from './controller.ts'
import { isProtected } from './controller.ts'
import { DSH_BUILTIN_CATS } from './categorize.ts'
import { effectiveState, type AbilityKind, type ScopeKind } from '../shared/ability.ts'
import { KindTab, skillRows, toolRows } from './tabs.tsx'
import { SettingsTab } from './SettingsTab.tsx'
import { ConfirmDisable, WorkspaceDropdown } from './parts.tsx'
import type { RowState } from './parts.tsx'

type Translate = (key: string, params?: Record<string, unknown>) => string

/**
 * Actions derived from `store:` (same wording as `AbilityViewActions` in `store.ts`, but **without draft**).
 * Use a concrete interface rather than `Record<string, fn>`: with `noUncheckedIndexedAccess`, an
 * index signature becomes `fn | undefined`, forcing `!` at every call site — not worth it.
 */
export interface AbilitySectionActions {
  selectTab(tab: AbilityTab): void
  toggleZone(zone: ScopeKind): void
  setSearch(kind: AbilityKind, text: string): void
  selectWorkspace(id: string): void
  setPending(pending: AbilityViewState['pending']): void
}

export interface AbilitySectionProps {
  t: Translate
  useStore: <T>(selector: (state: AbilityViewState) => T) => T
  actions: AbilitySectionActions
  useAbility: <T>(selector: (state: AbilityDataState) => T) => T
  load: (silent?: boolean) => Promise<void>
  toggle: (kind: AbilityKind, name: string, scope: ScopeKind, workspaceId?: string) => Promise<void>
  toggleBatch: (
    kind: AbilityKind, names: readonly string[], scope: ScopeKind, workspaceId?: string,
  ) => Promise<void>
  /** Nudge threshold (a store shared with the nudge controller, preserved across remounts). */
  useNudgeEvery: <R>(selector: (state: { everyToolCalls: number }) => R) => R
  setEveryToolCalls: (value: number) => void
}

/** Styles are injected once when the module factory runs (not during component render). */
installStyles()

export function AbilitySection(props: AbilitySectionProps) {
  const view = props.useStore(state => state)
  const data = props.useAbility(state => state)
  const translate: Translate = typeof props.t === 'function' ? props.t : key => key
  const actions = props.actions

  // Load only once: props.load is produced by the inject factory and its reference may change on
  // every projection; depending on it directly would cause duplicate requests.
  const loaded = useRef(false)
  useEffect(() => {
    if (loaded.current) return
    loaded.current = true
    void props.load()
  }, [props.load])

  const builtin = new Set(data.builtinDisabled)
  const toolProtected = (name: string): boolean => isProtected(data.nonDisableable, name)
  const skillProtected = (name: string): boolean => isProtected(data.skillNonDisableable, name)

  const stateAt = (kind: AbilityKind, scope: ScopeKind) => (name: string): RowState =>
    effectiveState(
      data.value[kind], scope, name, builtin,
      scope === 'workspace' ? view.selectedWorkspaceId : undefined,
    )

  /** Clicking a pill: DSH built-in categories prompt for confirmation when "global + currently enabled". */
  const makeToggle = (kind: AbilityKind) => (name: string, scope: ScopeKind): void => {
    const current = stateAt(kind, scope)(name)
    if (current === 'builtin') return
    if (kind === 'tools' && scope === 'global' && current === 'enabled') {
      const row = toolRows(data.tools, toolProtected, data.builtinDisabled).find(item => item.name === name)
      if (row !== undefined && DSH_BUILTIN_CATS.has(row.category)) {
        actions.setPending({ kind, name })
        return
      }
    }
    void props.toggle(kind, name, scope, scope === 'workspace' ? view.selectedWorkspaceId : undefined)
  }

  /**
   * Group batch: same rule as single clicks — **disabling** DSH built-in tools asks first.
   * If any row in the group is "currently enabled + built-in category", show the dialog;
   * enabling never confirms (it cannot break conversation capability).
   */
  const makeBatch = (kind: AbilityKind) => (
    names: readonly string[], scope: ScopeKind, enable: boolean,
  ): void => {
    if (kind === 'tools' && scope === 'global' && !enable) {
      const stateOf = stateAt(kind, scope)
      const rows = kind === 'tools' ? toolRows(data.tools, toolProtected, data.builtinDisabled) : []
      const hits = names.filter(name => {
        if (stateOf(name) !== 'enabled') return false
        const row = rows.find(item => item.name === name)
        return row !== undefined && DSH_BUILTIN_CATS.has(row.category)
      })
      if (hits.length > 0) {
        actions.setPending({ kind, names, scope })
        return
      }
    }
    void props.toggleBatch(
      kind, names, scope, scope === 'workspace' ? view.selectedWorkspaceId : undefined,
    )
  }

  const workspaceExtra = (): unknown => {
    if (data.workspaces.length === 0) return undefined
    return (
      <WorkspaceDropdown
        scopes={data.workspaces}
        selectedId={view.selectedWorkspaceId}
        placeholder={translate('scope.placeholder')}
        onSelect={id => actions.selectWorkspace(id)}
      />
    )
  }

  const renderTab = (kind: AbilityKind) => (
    <KindTab
      kind={kind}
      t={translate}
      rows={kind === 'tools'
        ? toolRows(data.tools, toolProtected, data.builtinDisabled)
        : skillRows(data.skills, skillProtected)}
      stateOf={scope => stateAt(kind, scope)}
      search={view.search[kind]}
      onSearch={text => actions.setSearch(kind, text)}
      globalOpen={view.globalOpen}
      workspaceOpen={view.workspaceOpen}
      onToggleGlobalZone={() => actions.toggleZone('global')}
      onToggleWorkspaceZone={() => actions.toggleZone('workspace')}
      workspaceId={view.selectedWorkspaceId}
      onToggle={makeToggle(kind)}
      onBatch={makeBatch(kind)}
      workspaceExtra={workspaceExtra()}
    />
  )

  const body = data.status === 'loading' || data.status === 'idle'
    ? <div className={cls.loading}>{translate('loading')}</div>
    : data.status === 'error'
      ? <div className={cls.error}>{`${translate('error')}${data.error === null ? '' : `：${data.error}`}`}</div>
      : view.tab === 'settings'
        ? (
          <SettingsTab
            t={translate}
            useEveryToolCalls={props.useNudgeEvery}
            setEveryToolCalls={props.setEveryToolCalls}
          />
        )
        : renderTab(view.tab as AbilityKind)

  const pending = view.pending

  return (
    <div className={cls.section}>
      <div className={cls.header}>
        <h2 className={cls.title}>{translate('nav')}</h2>
        <p className={cls.desc}>{translate('desc')}</p>
      </div>

      <div className={cls.tabs} role="tablist" aria-label={translate('nav')}>
        {TABS.map(key => (
          <button
            key={key}
            type="button"
            role="tab"
            className={cls.tab}
            aria-selected={view.tab === key ? 'true' : 'false'}
            data-active={view.tab === key ? 'true' : undefined}
            onClick={() => actions.selectTab(key)}
          >
            {translate(`tab.${key}`)}
          </button>
        ))}
      </div>

      {body}

      {pending === null ? null : (
        <ConfirmDisable
          title={translate('names' in pending ? 'disable.batchTitle' : 'disable.title')}
          description={'names' in pending
            ? translate('disable.batchDesc', { count: String(pending.names.length) })
            : translate('disable.desc', { name: pending.name })}
          confirmLabel={translate('disable.confirm')}
          cancelLabel={translate('disable.cancel')}
          closeLabel={translate('close')}
          onCancel={() => actions.setPending(null)}
          onConfirm={() => {
            const target = pending
            actions.setPending(null)
            if ('names' in target) {
              void props.toggleBatch(
                target.kind,
                target.names,
                target.scope,
                target.scope === 'workspace' ? view.selectedWorkspaceId : undefined,
              )
              return
            }
            void props.toggle(target.kind, target.name, 'global')
          }}
        />
      )}
    </div>
  )
}
