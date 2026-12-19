/**
 * Localized selection of approval text (pure TS, unit-testable).
 *
 * In 0.2, `ApprovalRequestEvent.displayReason` is `{ en: string; [locale]: string }` — the host sends multiple
 * languages at once. The 0.1.6 implementation hard-coded `displayReason['zh']`, so the English UI showed a Chinese
 * title (a.md:788's semantics are "pick by current language, fall back if missing").
 *
 * @module dsh-magica-spellbook/client/panel/display-text
 */

/** Multi-language text sent by the host. */
export type LocalizedReason = Readonly<Record<string, string>>

/**
 * Pick text by the current UI language.
 *
 * Order: `lang` → primary language of `lang` (`en-US` → `en`) → `en` → `zh` → first non-empty value → `fallback`.
 *
 * @param displayReason - Host's multi-language text (may be undefined).
 * @param lang - Current UI language (e.g. `'zh-CN'`, `'en'`); treated as `en` when omitted.
 * @param fallback - Fallback when none is present (usually `reason` or the tool name).
 */
export function pickDisplayText(
  displayReason: LocalizedReason | undefined,
  lang: string | undefined,
  fallback: string,
): string {
  if (displayReason === undefined) return fallback
  const normalized = (lang ?? '').trim().toLowerCase()
  const primary = normalized.split('-')[0] ?? ''
  for (const key of [normalized, primary, 'en', 'zh']) {
    if (key === '') continue
    const value = displayReason[key]
    if (typeof value === 'string' && value.trim() !== '') return value
  }
  for (const value of Object.values(displayReason)) {
    if (typeof value === 'string' && value.trim() !== '') return value
  }
  return fallback
}

/** Read the current document language (returns `undefined` in SSR / when document is unavailable). */
export function currentLang(): string | undefined {
  if (typeof document === 'undefined') return undefined
  const lang = document.documentElement?.lang
  return typeof lang === 'string' && lang !== '' ? lang : undefined
}
