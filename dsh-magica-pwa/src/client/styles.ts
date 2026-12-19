/**
 * Settings page styles (global injection approach, matching rune/castboard).
 *
 * The esbuild CLI does not do CSS Modules; following repo plugin convention, inject a `<style>`
 * with `data-plugin` at module execution time, and the module system reclaims it by `data-plugin` on unload / HMR. Row styles copy official
 * `packages/client/locale/src/client/LanguageRow.module.css` and
 * `packages/client/ui-theme/src/client/FontSizeRow.module.css` value for value; colors use only `--dsw-alias-*` tokens.
 * @module dsh-magica-pwa/client/styles
 */
export const PLUGIN_ID = '@meiyukichan/dsh-magica-pwa'
const STYLE_ID = 'dsh-magica-pwa-panel'

export const cls = {
  section: 'pwa-section',
  rows: 'pwa-rows',
  row: 'pwa-row',
  rowText: 'pwa-row-text',
  title: 'pwa-title',
  control: 'pwa-control',
  stepper: 'pwa-stepper',
  number: 'pwa-number',
  arrows: 'pwa-arrows',
  arrow: 'pwa-arrow',
  unit: 'pwa-unit',
  textInput: 'pwa-text-input',
  status: 'pwa-status',
  header: 'pwa-header',
  heading: 'pwa-heading',
  desc: 'pwa-desc',
  footer: 'pwa-footer',
  footerText: 'pwa-footer-text',
  save: 'pwa-save',
} as const

const CSS = `
.${cls.section} {
  display: flex;
  flex-direction: column;
  width: 100%;
}
.${cls.rows} {
  display: flex;
  flex-direction: column;
  width: 100%;
}
.${cls.rows} > .${cls.row}:last-child {
  border-bottom: none;
}
.${cls.row} {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 16px 0;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
}
.${cls.rowText} {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding-right: 48px;
}
.${cls.title} {
  font-size: 14px;
  font-weight: 400;
  line-height: 22px;
  color: var(--dsw-alias-label-primary);
}
.${cls.control} {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 8px;
}
.${cls.stepper} {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 96px;
  height: 36px;
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-module-platform);
}
.${cls.stepper}:focus-within {
  outline: var(--dsw-focus-ring-width, 2px) solid
    var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
}
.${cls.stepper} > .${cls.number} {
  width: 100%;
  height: 100%;
  padding: 0 26px 0 10px;
  border: none;
  border-radius: inherit;
  background: transparent;
}
.${cls.stepper} > .${cls.number} > input {
  flex: 1;
  min-width: 0;
  border: none;
  outline: none;
  background: transparent;
  text-align: center;
  font: inherit;
  font-size: 14px;
  line-height: 22px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-primary);
}
.${cls.arrows} {
  position: absolute;
  right: 8px;
  display: flex;
  flex-direction: column;
  gap: 2px;
  opacity: 0;
}
.${cls.stepper}:hover .${cls.arrows},
.${cls.stepper}:focus-within .${cls.arrows} {
  opacity: 1;
}
.${cls.arrow} {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 17px;
  height: 12px;
  padding: 0;
  border: none;
  border-radius: var(--dsw-radius-xs);
  background: color-mix(in srgb, var(--dsw-alias-bg-layer-1) 75%, transparent);
  color: var(--dsw-alias-label-primary);
  cursor: pointer;
}
.${cls.arrow}:hover:not(:disabled) {
  background: var(--dsw-alias-bg-layer-1);
}
.${cls.arrow}:disabled {
  color: var(--dsw-alias-label-caption);
  cursor: default;
}
.${cls.unit} {
  font-size: 14px;
  line-height: 22px;
  color: var(--dsw-alias-label-secondary);
}
.${cls.row} .${cls.textInput} {
  width: 340px;
  max-width: 52vw;
}
.${cls.status} {
  padding: 16px 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}
.${cls.rows} + .${cls.status} {
  padding-top: 12px;
  padding-bottom: 0;
}
.${cls.status}[data-error='true'] {
  color: var(--dsw-alias-state-error-primary);
}
  .${cls.header} {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding-bottom: 8px;
  }
  .${cls.heading} {
    margin: 0;
    font-size: 18px;
    font-weight: 600;
    line-height: 26px;
    color: var(--dsw-alias-label-primary);
  }
  .${cls.desc} {
    margin: 0;
    font-size: 13px;
    line-height: 20px;
    color: var(--dsw-alias-label-tertiary);
  }
  .${cls.footer} {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 8px;
    padding-top: 16px;
  }
  .${cls.footerText} {
    flex: 1;
    min-width: 0;
    margin: 0;
    font-size: 12px;
    line-height: 1.5;
    color: var(--dsw-alias-label-tertiary);
  }
  .${cls.footerText}[data-error='true'] {
    color: var(--dsw-alias-label-error);
  }
  .${cls.save} {
    appearance: none;
    border: 1px solid transparent;
    border-radius: var(--dsw-radius-md);
    padding: 5px 14px;
    font: inherit;
    font-size: 13px;
    line-height: 1.5;
    cursor: pointer;
    background: var(--dsw-alias-label-primary);
    color: var(--dsw-alias-bg-layer-3);
  }
  .${cls.save}:disabled {
    opacity: 0.4;
    cursor: default;
  }
  .${cls.save}:focus-visible {
    outline: var(--dsw-focus-ring-width, 2px) solid
      var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
    outline-offset: 2px;
  }
`

/** Inject the stylesheet once (idempotent; returns an unload disposer). */
export function installStyles(): () => void {
  if (typeof document === 'undefined') return () => undefined
  const existing = document.getElementById(STYLE_ID)
  if (existing !== null) return () => { existing.remove() }
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.dataset.plugin = PLUGIN_ID
  style.dataset.pluginCss = 'pwa-desktop'
  style.textContent = CSS
  document.head.appendChild(style)
  return () => { style.remove() }
}
