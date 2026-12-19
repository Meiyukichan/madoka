/**
 * Page entry for the `main` slot: hands the slot-injected store / t to the board
 * and resolves the language.
 *
 * @module dsh-magica-castboard/client/app/panel-page
 */
import type { BoardStore } from '../data/state/index.ts'
import type { Translate } from '../labels/index.ts'
import { Lanes } from '../features/board/page.tsx'

/** Language (follows the GUI's document.lang). */
function currentLang(): 'zh' | 'en' {
  try {
    const lang = document.documentElement.lang.toLowerCase()
    if (lang.startsWith('en')) return 'en'
    if (lang.startsWith('zh')) return 'zh'
  } catch { /* no DOM */ }
  return 'zh'
}

/** Board page. */
export function PanelPage(props: { store: BoardStore; t: Translate; size?: number; active?: boolean }) {
  return <Lanes store={props.store} t={props.t} lang={currentLang()} />
}
