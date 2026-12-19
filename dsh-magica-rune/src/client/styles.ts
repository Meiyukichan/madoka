/**
 * All styles for this page (**single source of truth**).
 *
 * Delivery note (docs/design/04 §4.2): official 0.2 uses CSS Modules + lightningcss, compiled by
 * the shared tsdown preset and injected as a `<style>` with `data-plugin` **when the module
 * factory runs**. This repo builds with the esbuild CLI (to avoid pipe EPERM in the sandbox), and
 * esbuild does not do CSS Modules, so we use the docs' "lightweight (B)" approach: class names all
 * use the `rune-` prefix for uniqueness, styles are injected once **at module top** (at factory
 * execution, like the official approach, not during component render), and the module system
 * reclaims them by `data-plugin`.
 *
 * All values are copied from docs/raw/a.md §5, with only 4 mapped to their real 0.2 names:
 *   1. `--dsw-alias-brand-primary` (0.2 = near-black/near-white) → `--dsw-alias-state-business-primary`
 *   2. `border-l4` is .2 in dark mode (use the token directly rather than hard-coding a value)
 *   3. Focus ring → `--dsw-focus-ring-*` (0.1.2's `outline: 2px solid` + brand color)
 *   4. State colors such as `--dsw-alias-state-warn-primary` keep the same token name
 *
 * ⚠️ Three spots **deliberately keep literal px** (raw is 6px / 6px / 5px; 0.2's `--dsw-radius-*`
 * only has 4/8/12/16/20/28, so using tokens would yield 8px / 8px / 4px, which does not match):
 *   - `.rune-search-input` / `.rune-pill` → `border-radius: 6px`
 *   - `.rune-badge` → `border-radius: 5px`
 * These three are not oversights; they are the tradeoff of "match raw value for value" over "use only tokens".
 * @module dsh-magica-rune/client/styles
 */

export const PLUGIN_ID = '@meiyukichan/dsh-magica-rune'
const STYLE_TAG_ID = `${PLUGIN_ID}/ability.css`

/** Class-name constants (one-to-one with the CSS below). */
export const cls = {
  section: 'rune-section',
  header: 'rune-header',
  title: 'rune-title',
  desc: 'rune-desc',
  tabs: 'rune-tabs',
  tab: 'rune-tab',
  body: 'rune-body',
  zone: 'rune-zone',
  zoneHead: 'rune-zone-head',
  zoneToggle: 'rune-zone-toggle',
  zoneCaret: 'rune-zone-caret',
  zoneTitle: 'rune-zone-title',
  zoneCount: 'rune-zone-count',
  searchRow: 'rune-search-row',
  searchInput: 'rune-search-input',
  scroll: 'rune-scroll',
  group: 'rune-group',
  groupTitle: 'rune-group-title',
  catDot: 'rune-cat-dot',
  groupCount: 'rune-group-count',
  batchToggle: 'rune-batch-toggle',
  grid: 'rune-grid',
  pill: 'rune-pill',
  pillEnabled: 'rune-pill-enabled',
  pillBuiltin: 'rune-pill-builtin',
  pillName: 'rune-pill-name',
  badge: 'rune-badge',
  select: 'rune-select',
  chevron: 'rune-chevron',
  menu: 'rune-menu',
  empty: 'rune-empty',
  loading: 'rune-loading',
  error: 'rune-error',
} as const

/** Stylesheet text. Values correspond to raw/a.md §5 item by item. */
const CSS = `
.${cls.section} {
  display: flex; flex-direction: column; gap: 12px; max-width: 760px;
  color: var(--dsw-alias-label-primary);
}
.${cls.header} { display: flex; flex-direction: column; gap: 8px; }
.${cls.title} { margin: 0; font-size: 18px; font-weight: 600; }
.${cls.desc} { margin: 0; font-size: 13px; color: var(--dsw-alias-label-tertiary); }

.${cls.tabs} {
  display: flex; align-items: flex-end; gap: 22px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2); margin-top: 2px;
}
.${cls.tab} {
  position: relative; border: 0; padding: 7px 1px 9px; background: transparent;
  color: var(--dsw-alias-label-tertiary); font: inherit;
  font-size: 13px; line-height: 20px; cursor: pointer;
}
.${cls.tab}:hover, .${cls.tab}[data-active='true'] { color: var(--dsw-alias-label-primary); }
.${cls.tab}[data-active='true']::after {
  position: absolute; right: 0; bottom: -1px; left: 0; height: 2px;
  border-radius: 2px 2px 0 0; background: var(--dsw-alias-label-primary); content: '';
}
.${cls.tab}:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px)
    solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px; border-radius: 2px; color: var(--dsw-alias-label-primary);
}

.${cls.body} { display: flex; flex-direction: column; gap: 16px; padding-top: 2px; }

.${cls.zone} { display: flex; flex-direction: column; gap: 8px; }
.${cls.zoneHead} { display: flex; align-items: center; gap: 8px; }
.${cls.zoneToggle} {
  display: flex; align-items: center; gap: 6px; border: 0; background: transparent;
  padding: 0; font: inherit; cursor: pointer; color: var(--dsw-alias-label-primary);
}
.${cls.zoneToggle}:hover { color: var(--dsw-alias-state-business-primary); }
.${cls.zoneCaret} {
  display: inline-flex; align-items: center; justify-content: center;
  width: 12px; height: 12px; flex: none; transition: transform .15s;
  color: var(--dsw-alias-label-tertiary);
}
.${cls.zoneToggle}[aria-expanded='false'] .${cls.zoneCaret} { transform: rotate(-90deg); }
.${cls.zoneTitle} { margin: 0; font-size: 13px; font-weight: 400; line-height: 20px; color: inherit; }
.${cls.zoneCount} {
  margin-left: 4px; font-size: 12px; font-weight: 400; color: var(--dsw-alias-label-tertiary);
}
.${cls.zoneCount}::before { content: '·'; margin-right: 4px; }

.${cls.searchRow} { display: flex; gap: 8px; }
/*
 * The search box is rendered by ui-primitives' Input (SKILL §3.2: reuse primitives):
 * className lands on the outer wrapper, so height/padding/radius are overridden on the wrapper;
 * font size and placeholder color target the inner input — the child selector below (0,1,1) beats
 * the primitive's (0,1,0); the focus-within brand-color outline is provided by the primitive itself.
 */
.${cls.searchInput} {
  flex: 1; height: 30px; padding: 0 10px;
  border: 0.5px solid var(--dsw-alias-border-l4); border-radius: 6px;
  background: var(--dsw-alias-bg-layer-1);
}
.${cls.searchInput} > input {
  font: inherit; font-size: 13px; line-height: 20px;
  color: var(--dsw-alias-label-primary);
}
.${cls.searchInput} > input::placeholder { color: var(--dsw-alias-label-dimmed); }
.${cls.scroll} { max-height: 420px; overflow-y: auto; padding: 0 0 12px; margin: 0; }

.${cls.group} { margin: 0; }
.${cls.group} + .${cls.group} { margin-top: 10px; }
.${cls.groupTitle} {
  display: flex; align-items: center; gap: 6px; margin: 0 0 6px;
  font-size: 11px; font-weight: 600; color: var(--dsw-alias-label-tertiary);
}
.${cls.catDot} {
  width: 8px; height: 8px; border-radius: 50%; corner-shape: round;
  flex: none; display: inline-block;
}
.${cls.groupCount} { margin-left: 4px; font-size: 11px; font-weight: 400; }
.${cls.groupCount}::before { content: '·'; margin-right: 4px; }
.${cls.batchToggle} {
  margin-left: auto; margin-right: 12px; display: inline-flex; align-items: center; cursor: pointer;
}
.${cls.batchToggle} input { width: 14px; height: 14px; margin: 0; cursor: pointer;
  accent-color: var(--dsw-alias-brand-primary); }

.${cls.grid} { display: flex; flex-wrap: wrap; gap: 8px; list-style: none; margin: 0; padding: 0; }
/*
 * The pill is rendered by ui-primitives' Button (variant=ghost + size=sm): sm already gives H28,
 * exactly the raw value, and the rest is overridden per raw.
 *
 * ⚠️ The hover rule must gain specificity: the primitive's ghost:hover:not(:disabled) is (0,3,0),
 * while the single-class .rune-pill:hover is only (0,2,0), so the rule below uses a two-class
 * selector (also (0,3,0), but our stylesheet is injected later → it wins).
 */
.${cls.pill} {
  display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 11px;
  border: 0.5px solid var(--dsw-alias-border-l3); border-radius: 6px;
  background: transparent; font: inherit; font-size: 13px; line-height: 20px;
  color: var(--dsw-alias-label-secondary); cursor: pointer;
  transition: background .12s, border-color .12s, color .12s;
}
.${cls.pill}:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.${cls.pill}.${cls.pillEnabled} {
  border-color: var(--dsw-alias-state-business-primary);
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-primary);
}
.${cls.pill}.${cls.pillEnabled}:hover { background: var(--dsw-alias-interactive-bg-active); }
.${cls.pill}.${cls.pillBuiltin} { opacity: .5; cursor: not-allowed; border-style: dashed; }
.${cls.pill}.${cls.pillBuiltin}:hover { background: transparent; color: var(--dsw-alias-label-secondary); }
.${cls.pillName} { font-family: var(--ds-font-family-code); }
.${cls.badge} {
  font-size: 10px; padding: 1px 6px; border-radius: 5px;
  background: var(--dsw-alias-state-warn-primary);
  color: var(--dsw-alias-label-primary-foreground);
}

.${cls.select} {
  box-sizing: border-box; flex: none; height: 24px; padding: 0 24px 0 8px;
  border: 0.5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-sm, 8px);
  font: inherit; font-size: 13px; line-height: 20px; cursor: pointer; appearance: none;
  background-color: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary);
  position: relative;
}
.${cls.select}:hover { border-color: var(--dsw-alias-label-caption); }
.${cls.select}:focus { outline: none; border-color: var(--dsw-alias-state-business-primary); }
.${cls.select}[data-empty='true'] { color: var(--dsw-alias-label-tertiary); }
.${cls.chevron} {
  position: absolute; right: 10px; top: 50%; transform: translateY(-50%);
  color: var(--dsw-alias-label-tertiary); pointer-events: none;
}
/* Workspace dropdown overlay: Menu's listClassName lands on the card, and its inner .viewport
   already has overflow-y:auto in scrollable mode (Menu.module.css:65-77), so capping the card
   height lets many workspaces scroll inside the overlay without overflowing the viewport. */
.${cls.menu} { min-width: 160px; max-width: 280px; max-height: 260px; }

.${cls.empty} {
  padding: 20px; text-align: center; font-size: 13px; color: var(--dsw-alias-label-tertiary);
  border: 0.5px dashed var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-sm, 8px);
}
.${cls.loading} { padding: 20px; text-align: center; font-size: 13px; color: var(--dsw-alias-label-tertiary); }
.${cls.error} {
  padding: 12px; font-size: 13px; color: var(--dsw-alias-state-error-primary);
  border: 0.5px solid var(--dsw-alias-state-error-primary);
  border-radius: var(--dsw-radius-sm, 8px); background: var(--dsw-alias-bg-layer-1);
}
`

/**
 * Inject the stylesheet once (**called when the module factory runs**, not during component render).
 * `data-plugin` lets the module system reclaim it per plugin on unload / HMR.
 */

/**
 * Styles for the "reminder threshold" row in general settings.
 *
 * Copied item by item from `packages/client/ui-theme/src/client/FontSizeRow.module.css`:
 * row (16px vertical padding + 0.5px divider + gap 8), stepper (min-width 72 / height 36 /
 * radius md / bg-module-platform), value (14/22 tabular-nums), unit (14/22 secondary), and the
 * right-side arrow column shown on hover. This makes it visually identical to the "font size" row.
 */
export const SETTINGS_CSS = `
.rune-setting-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 16px 0;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
}

.rune-setting-text {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding-right: 48px;
}

.rune-setting-title {
  font-size: 14px;
  font-weight: 400;
  line-height: 22px;
  color: var(--dsw-alias-label-primary);
}

.rune-setting-desc {
  font-size: 12px;
  font-weight: 400;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}

.rune-setting-error {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-state-error-primary);
}

.rune-setting-control {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.rune-stepper {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 72px;
  height: 36px;
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-module-platform);
}

.rune-stepper-value {
  min-width: 18px;
  text-align: center;
  font-size: 14px;
  line-height: 22px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-primary);
}

.rune-stepper-unit {
  font-size: 14px;
  line-height: 22px;
  color: var(--dsw-alias-label-secondary);
}

.rune-stepper-arrows {
  position: absolute;
  right: 8px;
  display: flex;
  flex-direction: column;
  gap: 2px;
  opacity: 0;
}

.rune-stepper:hover .rune-stepper-arrows,
.rune-stepper:focus-within .rune-stepper-arrows {
  opacity: 1;
}

.rune-stepper-arrow {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  padding: 0;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
}

.rune-stepper-arrow:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}

.rune-stepper-arrow:disabled {
  opacity: 0.4;
  cursor: default;
}
`

export function installStyles(): void {
  if (typeof document === 'undefined') return
  if (document.querySelector(`style[data-plugin-css="${STYLE_TAG_ID}"]`) !== null) return
  const tag = document.createElement('style')
  tag.dataset.plugin = PLUGIN_ID
  tag.dataset.pluginCss = STYLE_TAG_ID
  tag.textContent = CSS + SETTINGS_CSS
  document.head.appendChild(tag)
}
