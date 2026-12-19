/**
 * Parse the "recommended" marker in option labels (pure TS, unit-testable).
 *
 * dsh's convention is to mark recommended items **inside the label text**
 * (`AskUserQuestionItem.options[].label` recommends "put the recommended option first and append `(Recommended)`").
 * This parses it into "clean label + is-recommended" so the badge can render separately while the answer sent back
 * is still the **clean label** (the host matches labels exactly; a suffix would answer the wrong thing).
 *
 * The rule is the **union** of the old implementation and spellbook (diff C9 / D9): case-insensitive, half-width /
 * full-width parentheses, English/Chinese suffixes all recognized; also keeps "empty label protection" — when a label
 * is only a suffix, fall back to the original instead of returning an empty string.
 *
 * @module dsh-magica-spellbook/client/panel/recommended
 */

const SUFFIX = /\s*(?:\(\s*recommended\s*\)|（\s*recommended\s*）|\(\s*推荐\s*\)|（\s*推荐\s*）)\s*$/i

/**
 * Split out the recommended marker.
 * @param label - Original option label.
 * @returns `clean`: label without the suffix; `recommended`: whether it was marked recommended.
 */
export function parseRecommended(label: string): { clean: string; recommended: boolean } {
  const match = SUFFIX.exec(label)
  if (match === null) return { clean: label, recommended: false }
  const clean = label.slice(0, match.index).trimEnd()
  if (clean === '') return { clean: label, recommended: false }
  return { clean, recommended: true }
}
