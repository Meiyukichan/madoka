/**
 * Settings nav icon: replace the shell's fallback gear with an app-window glyph
 * for the PWA desktop section.
 *
 * `settings.section` has no `icon` field in 0.2, so the shell falls back to a gear.
 * We mark the target button with an attribute and paint a ::before masked box;
 * neither touches React-managed DOM, and background:currentColor makes the glyph
 * follow the nav label colour in light/dark/hover/active automatically.
 * @module dsh-magica-pwa/client/nav-icon
 */

const MARKER = 'data-dsh-magica-pwa-nav'
const STYLE_ID = 'dsh-magica-pwa-nav-icon'

/** 16×16 desktop monitor with an app window glyph, percent-encoded for CSS url() (single quotes, no base64). */
const APP_WINDOW_SVG =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 16 16' fill='none' stroke='black' stroke-width='1.1' stroke-linecap='round' stroke-linejoin='round'%3E%3Crect x='1.5' y='2.2' width='13' height='9.2' rx='1.6'/%3E%3Cpath d='M8 11.4v2.1'/%3E%3Cpath d='M5.4 13.5h5.2'/%3E%3Crect x='4.2' y='4.3' width='7.6' height='5' rx='1'/%3E%3C/svg%3E"

const NAV_CSS =
  `[${MARKER}] > svg:first-child{display:none}` +
  `[${MARKER}]::before{content:'';flex:none;width:16px;height:16px;` +
  `background:currentColor;` +
  `-webkit-mask:url("${APP_WINDOW_SVG}") center / contain no-repeat;` +
  `mask:url("${APP_WINDOW_SVG}") center / contain no-repeat}`

export function setupNavIcon(label: () => string): () => void {
  if (document.getElementById(STYLE_ID) === null) {
    const el = document.createElement('style')
    el.id = STYLE_ID
    el.textContent = NAV_CSS
    document.head.appendChild(el)
  }

  let disposed = false
  const sync = (): void => {
    if (disposed) return
    const want = label().trim()
    for (const button of document.querySelectorAll<HTMLButtonElement>('[role="dialog"] nav button')) {
      if ((button.textContent ?? '').trim() === want) button.setAttribute(MARKER, '')
      else button.removeAttribute(MARKER)
    }
  }

  sync()
  const observer = new MutationObserver(sync)
  observer.observe(document.body, { childList: true, subtree: true, characterData: true })

  return () => {
    disposed = true
    observer.disconnect()
    for (const button of document.querySelectorAll(`[${MARKER}]`)) button.removeAttribute(MARKER)
    document.getElementById(STYLE_ID)?.remove()
  }
}
