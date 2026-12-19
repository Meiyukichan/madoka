import type { ChangeEvent } from 'react'
/**
 * Page primitives: collapse zones, search row, group header, pill button, workspace dropdown.
 *
 * All styling and geometry come from `styles.ts` (values copied from raw/a.md §5).
 * Components take props only and never touch ctx.
 * @module dsh-magica-rune/client/parts
 */

import { useRef, useState } from 'react'
import { Button, Input, Menu, Modal, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import { cls } from './styles.ts'
import { CaretIcon, ChevronIcon } from './icons.tsx'
import { catColor, groupCount } from './categorize.ts'
import type { WorkspaceRow } from './controller.ts'

/** Effective state of one ability row. */
export type RowState = 'enabled' | 'disabled' | 'builtin'

/** Collapsible zone: global / workspace. */
export function Zone(props: {
  title: string
  count: string
  open: boolean
  onToggle: () => void
  extra?: unknown
  children?: unknown
}) {
  return (
    <section className={cls.zone}>
      <div className={cls.zoneHead}>
        <button
          type="button"
          className={cls.zoneToggle}
          aria-expanded={props.open ? 'true' : 'false'}
          onClick={props.onToggle}
        >
          <span className={cls.zoneCaret}><CaretIcon /></span>
          <span className={cls.zoneTitle}>{props.title}</span>
          <span className={cls.zoneCount}>{props.count}</span>
        </button>
        {props.extra as never}
      </div>
      {(props.open ? props.children : null) as never}
    </section>
  )
}

/**
 * Search row.
 *
 * Uses `ui-primitives`' `Input` (SKILL §3.2/§3.3: prefer reusing primitives). Note its
 * `className` lands on the **outer wrapper** while the inner `<input>` carries the `.input` class,
 * so sizing must be overridden in two places: the wrapper handles height/padding/radius, and the
 * inner one uses `.rune-search > input` ((0,1,1) beats the primitive's (0,1,0)) for font size.
 */
export function SearchRow(props: {
  placeholder: string
  value: string
  onChange: (text: string) => void
}) {
  return (
    <div className={cls.searchRow}>
      <Input
        className={cls.searchInput}
        type="search"
        placeholder={props.placeholder}
        value={props.value}
        aria-label={props.placeholder}
        onChange={(event: ChangeEvent<HTMLInputElement>) => props.onChange(event.target.value)}
      />
    </div>
  )
}

/** Group header: color dot → category name → `·N/M` → batch checkbox (pushed right). */
export function GroupHead(props: {
  category: string
  label: string
  states: readonly RowState[]
  onBatch: (enable: boolean) => void
}) {
  const local = useRef<HTMLInputElement | null>(null)
  const count = groupCount(props.states)
  const indeterminate = count.someEnabled
  return (
    <h4 className={cls.groupTitle}>
      <span className={cls.catDot} style={{ background: catColor(props.category) }} />
      <span>{props.label}</span>
      <span className={cls.groupCount}>{`${count.enabled}/${count.total}`}</span>
      <label className={cls.batchToggle}>
        <input
          ref={element => {
            local.current = element
            if (element !== null) element.indeterminate = indeterminate
          }}
          type="checkbox"
          checked={count.allEnabled}
          onChange={() => props.onBatch(!count.allEnabled)}
        />
      </label>
    </h4>
  )
}

/**
 * Pill button.
 *
 * The `builtin` state deliberately **does not use the `disabled` attribute** (it swallows
 * hover/focus, so the tooltip would not appear); instead it uses
 * `aria-disabled + tabIndex=-1 + no onClick`.
 */
export function Pill(props: {
  name: string
  description: string
  state: RowState
  category: string
  builtinLabel: string
  onClick: () => void
}) {
  const enabled = props.state === 'enabled'
  const builtin = props.state === 'builtin'
  const className = builtin
    ? `${cls.pill} ${cls.pillBuiltin}`
    : enabled ? `${cls.pill} ${cls.pillEnabled}` : cls.pill
  const style = enabled ? { borderColor: catColor(props.category) } : undefined
  const label = builtin && props.description !== ''
    ? `${props.description}`
    : props.description
  const button = (
    <Button
      type="button"
      variant="ghost"
      // Sizing comes from the primitive: `sm` is exactly H28 (same as raw); we then override padding/font/radius/border.
      size="sm"
      className={className}
      style={style as never}
      // Stable test/debug hook: E2E locates by data-name to avoid text matching (fragile across languages).
      data-name={props.name}
      data-state={props.state}
      aria-disabled={builtin ? true : undefined}
      tabIndex={builtin ? -1 : undefined}
      onClick={builtin ? undefined : props.onClick}
    >
      <span className={cls.pillName}>{props.name}</span>
      {builtin ? <span className={cls.badge}>{props.builtinLabel}</span> : null}
    </Button>
  )
  return (
    <li style={{ position: 'relative' }}>
      {label === ''
        ? button
        : (
          <Tooltip label={label} side="bottom" maxWidth={500} delayMs={1000} portal>
            {button}
          </Tooltip>
        )}
    </li>
  )
}

/** Workspace dropdown: custom trigger chevron, overlay delegated to 0.2's `Menu` (only it supplies the material). */
export function WorkspaceDropdown(props: {
  scopes: readonly WorkspaceRow[]
  selectedId: string | undefined
  /** Placeholder when nothing is selected (raw defines no key for this; the caller passes `t('scope.placeholder')`). */
  placeholder: string
  onSelect: (id: string) => void
}) {
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement | null>(null)
  const current = props.scopes.find(scope => scope.id === props.selectedId)
  return (
    <Menu
      open={open}
      onClose={() => setOpen(false)}
      portal
      getAnchorRect={() => trigger.current?.getBoundingClientRect() ?? null}
      selectedId={props.selectedId}
      items={props.scopes.map(scope => ({ id: scope.id, label: scope.title }))}
      onSelect={(id: string) => { setOpen(false); props.onSelect(id) }}
      listClassName={cls.menu}
      anchor={(
        <button
          ref={trigger}
          type="button"
          className={cls.select}
          data-empty={current === undefined ? 'true' : undefined}
          aria-haspopup="menu"
          aria-expanded={open ? 'true' : 'false'}
          onClick={() => setOpen(value => !value)}
        >
          {current?.title ?? props.placeholder}
          <span className={cls.chevron}><ChevronIcon /></span>
        </button>
      )}
    />
  )
}

/** Confirmation before disabling a built-in category tool. */
export function ConfirmDisable(props: {
  title: string
  description: string
  confirmLabel: string
  cancelLabel: string
  closeLabel: string
  onConfirm: () => void
  onCancel: () => void
}) {
  return (
    <Modal
      open
      onClose={props.onCancel}
      title={props.title}
      closeLabel={props.closeLabel}
      description={props.description}
      footer={(
        <>
          <Button variant="ghost" data-rune-cancel onClick={props.onCancel}>{props.cancelLabel}</Button>
          <Button variant="primary" data-rune-confirm onClick={props.onConfirm}>{props.confirmLabel}</Button>
        </>
      )}
    />
  )
}
