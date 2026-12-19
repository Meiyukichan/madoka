/**
 * Locale entry: namespace, both dictionaries, and a fallback translator without a React context.
 *
 * @module dsh-magica-castboard/client/labels
 */
import { en } from './en.ts'
import { zh } from './zh.ts'

/** Locale namespace. */
export const NS = 'castboard'

/** Translation function (`{name}` placeholders). */
export type Translate = (key: string, params?: Record<string, string | number>) => string

export { en, zh }

/**
 * Fallback translation outside component containers (for store-side messages).
 *
 * Components always use the slot-injected `t`; this function only serves corners without a
 * React context. It reads the current `<html lang>` once and never writes preferences.
 */
export function translate(key: string, params?: Record<string, string | number>): string {
  let lang: 'zh' | 'en' = 'zh'
  try {
    if (typeof document !== 'undefined' && document.documentElement.lang.toLowerCase().startsWith('en')) lang = 'en'
  } catch { /* no DOM */ }
  const dict = lang === 'en' ? en : zh
  const value = (dict as Record<string, string>)[key] ?? (zh as Record<string, string>)[key] ?? key
  if (params === undefined) return value
  return value.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name] ?? `{${name}}`))
}
