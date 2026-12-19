/**
 * "My Assistants" settings page styles: top tabs (one per IM plugin) + the plugin's own panel below.
 *
 * Class names share the `imp-` prefix; the factory injects a `<style>` with `data-plugin` at
 * execution time, and the module system reclaims it.
 *
 * @module @meiyukichan/dsh-magica-imp/client/styles
 */

export const PLUGIN_ID = '@meiyukichan/dsh-magica-imp'
const STYLE_TAG_ID = `${PLUGIN_ID}/assistants.css`

export const cls = {
  section: 'imp-section',
  header: 'imp-header',
  title: 'imp-title',
  intro: 'imp-intro',
  tabs: 'imp-tabs',
  tab: 'imp-tab',
  tabActive: 'imp-tab-active',
  tabLogo: 'imp-tab-logo',
  body: 'imp-body',
  empty: 'imp-empty',
} as const

const CSS = `
.imp-section {
  box-sizing: border-box;
  max-width: 900px;
  color: var(--dsw-alias-label-primary);
  font-size: 14px;
  line-height: 22px;
}
.imp-header { margin-bottom: 12px; }
.imp-title { margin: 0; font-size: 16px; line-height: 24px; font-weight: 500; color: var(--dsw-alias-label-primary); }
.imp-intro { margin: 4px 0 0; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-tertiary); }
.imp-tabs {
  display: flex; align-items: center; gap: 22px;
  margin: 0 0 16px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l1);
  /* With few tabs it would overflow, yet Windows still paints a scrollbar track (a vertical
     line) for a scrollable container; wrap the tabs instead of scrolling when they do not fit. */
  flex-wrap: wrap;
}
.imp-tab {
  position: relative; margin-bottom: -1px; padding: 6px 0 9px;
  border: 0; background: transparent; cursor: pointer; white-space: nowrap;
  font: inherit; font-size: 14px; line-height: 22px; color: var(--dsw-alias-label-tertiary);
}
.imp-tab:hover { color: var(--dsw-alias-label-primary); }
.imp-tab-active { color: var(--dsw-alias-label-primary); font-weight: 600; }
.imp-tab-active::after {
  content: ''; position: absolute; left: 0; right: 0; bottom: 0;
  height: 2px; border-radius: 1px; background: var(--dsw-alias-label-primary);
}
.imp-body { min-width: 0; }
.imp-empty {
  padding: 28px; border: 1px dashed var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-xl, 12px);
  text-align: center; font-size: 13px; color: var(--dsw-alias-label-tertiary);
}
`

/** Inject (or reuse) this plugin's stylesheet; returns an uninstall function. */
export function installStyles(): () => void {
  const document_ = globalThis.document
  if (document_ === undefined) return () => undefined
  document_.getElementById(STYLE_TAG_ID)?.remove()
  const style = document_.createElement('style')
  style.id = STYLE_TAG_ID
  style.dataset['plugin'] = PLUGIN_ID
  style.textContent = CSS
  document_.head.appendChild(style)
  return () => {
    document_.getElementById(STYLE_TAG_ID)?.remove()
  }
}
