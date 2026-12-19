/**
 * Style entry: concatenates the sections and injects them once (order is cascade order;
 * do not reorder).
 *
 * @module dsh-magica-castboard/client/design
 */
import { UI_CSS } from '@meiyukichan/dsh-magica-teamwork/client'

import { SHELL_CSS } from './shell.ts'
import { TILES_CSS } from './tiles.ts'
import { DRAWER_CSS } from './drawer.ts'
import { FORMS_CSS } from './forms.ts'
import { DIALOGS_CSS } from './dialogs.ts'

/** Style text. */
export const PANEL_CSS = [SHELL_CSS, TILES_CSS, DRAWER_CSS, FORMS_CSS, DIALOGS_CSS, UI_CSS].join('\n')

/** `<style>` element id. */
const STYLE_ID = 'dsh-magica-castboard-panel'

/** Owner marker. */
const STYLE_OWNER = '@meiyukichan/dsh-magica-castboard'

/** Idempotent injection (DOM check; rebuilds after a module reload). */
export function installPanelStyles(): () => void {
  if (typeof document === 'undefined') return () => undefined
  const existing = document.getElementById(STYLE_ID)
  if (existing !== null) return () => { existing.remove() }
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.dataset.plugin = STYLE_OWNER
  style.dataset.pluginCss = 'castboard-panel'
  style.textContent = PANEL_CSS
  document.head.appendChild(style)
  return () => { style.remove() }
}
