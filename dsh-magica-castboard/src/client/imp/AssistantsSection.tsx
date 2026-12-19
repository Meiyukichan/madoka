/**
 * "Settings → My Assistants" page: top tabs (one per registered IM plugin) + that plugin's own panel below.
 *
 * Components never touch ctx; `t` comes from the slot registration's `locale: NS`.
 * Panel content is registered entirely by the IM plugins (`./registry.ts`).
 *
 * @module @meiyukichan/dsh-magica-imp/client/AssistantsSection
 */

import * as React from 'react'
import { assistantRegistry, type AssistantEntry } from './registry.ts'
import { cls } from './styles.ts'

type Translate = (key: string, params?: Record<string, unknown>) => string

export interface AssistantsSectionProps {
  t?: Translate
}

/**
 * Render the assistants settings section.
 * @param props - localized translate seat from the slot.
 * @returns tabbed section element tree.
 */
export function AssistantsSection({ t }: AssistantsSectionProps): React.ReactElement {
  const translate: Translate = typeof t === 'function' ? t : key => key
  const registry = React.useMemo(() => assistantRegistry(), [])
  const [entries, setEntries] = React.useState<readonly AssistantEntry[]>(registry.entries)
  const [selected, setSelected] = React.useState<string | undefined>(registry.entries[0]?.id)

  React.useEffect(() => {
    const unsubscribe = registry.subscribe(() => { setEntries([...registry.entries]) })
    setEntries([...registry.entries])
    return unsubscribe
  }, [registry])

  const active = entries.find(entry => entry.id === selected) ?? entries[0]

  return (
    <div className={cls.section}>
      <header className={cls.header}>
        <h2 className={cls.title}>{translate('title')}</h2>
        <p className={cls.intro}>{translate('subtitle')}</p>
      </header>

      {entries.length === 0
        ? <div className={cls.empty}>{translate('empty')}</div>
        : (
          <>
            <div className={cls.tabs} role="tablist" aria-label={translate('title')}>
              {entries.map(entry => (
                <button
                  key={entry.id}
                  type="button"
                  role="tab"
                  aria-selected={entry.id === active?.id}
                  className={entry.id === active?.id ? `${cls.tab} ${cls.tabActive}` : cls.tab}
                  onClick={() => { setSelected(entry.id) }}
                >
                  {entry.meta.title}
                </button>
              ))}
            </div>
            <div className={cls.body} role="tabpanel">
              {active === undefined ? null : <active.component t={translate} />}
            </div>
          </>
        )}
    </div>
  )
}
