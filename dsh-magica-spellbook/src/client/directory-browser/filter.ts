/**
 * **Pure** filtering/navigation helpers for the directory picker (no React, unit-testable in Node).
 *
 * The rule comes from the preview requirement in `a.md`: while the user types in the path input, **only the
 * current column is filtered**; no network request is made (the preview leg is explicitly out of scope for 0.2,
 * see the Round 10 note in `05-conformance-client.md`).
 *
 * @module dsh-magica-spellbook/client/directory-browser/filter
 */

/** Directory entry (the minimal subset compatible with `DirectoryListing.entries`). */
export interface FilterEntry {
  name: string
  path: string
  hidden?: boolean
}

/**
 * Take the "current column prefix" from a draft path.
 *
 * Rule: take the last segment (after `/` or `\`). If that segment is a separator/empty string, return an empty
 * string (= no filtering). A Windows drive root (`D:\`) also yields an empty tail.
 *
 * @param draft - Draft path in the input box.
 * @returns The prefix to match (trimmed; the caller decides case sensitivity).
 */
export function tailPrefixOf(draft: string): string {
  const cut = Math.max(draft.lastIndexOf('/'), draft.lastIndexOf('\\'))
  return cut < 0 ? draft.trim() : draft.slice(cut + 1).trim()
}

/**
 * Prefix of an edit draft relative to the **current-level directory** (equivalent to the key branch of 0.1.6's
 * `readDraft`).
 *
 * Why it is needed: clicking the pencil fills the draft with the **full path** (`D:\p\src`). Using `tailPrefixOf`
 * directly to take the last segment would make the prefix `p` (spliced as the tail of `D:\p` in the Windows
 * backslash case), which matches nothing in the current column `src` → **the edit list is empty as soon as it opens**.
 *
 * Rules:
 * - The draft is the current directory itself (or only adds a trailing slash) → prefix empty (no filtering);
 * - The draft is a substring of the current directory (`dir\abc`) → prefix is the **first** remaining segment;
 * - Otherwise (the user typed a completely different path) → fall back to `tailPrefixOf`.
 *
 * @param dir - Current-level directory (`listing.path`).
 * @param draft - Draft path in the input box.
 */
export function prefixWithin(dir: string | undefined, draft: string): string {
  const base = (dir ?? '').trim().replace(/[\\/]+$/, '')
  if (base !== '' && draft.startsWith(base)) {
    const rest = draft.slice(base.length)
    if (rest === '' || /^[\\/]/.test(rest)) {
      const tail = rest.replace(/^[\\/]+/, '')
      const cut = Math.max(tail.indexOf('/'), tail.indexOf('\\'))
      return (cut < 0 ? tail : tail.slice(0, cut)).trim()
    }
  }
  return tailPrefixOf(draft)
}

/**
 * Filter entries by prefix.
 *
 * @param entries - Entries in the current column.
 * @param prefix - Prefix; an empty string means no filtering.
 * @param showHidden - Whether to show hidden entries.
 * @param selectedPath - Path of the currently selected entry (**always kept**, so filtering cannot drop it and lose focus).
 * @param caseInsensitive - Whether to ignore case (the Windows convention; case is ignored by default).
 */
export function filterEntries<T extends FilterEntry>(
  entries: readonly T[],
  prefix: string,
  showHidden: boolean,
  selectedPath?: string,
  caseInsensitive = true,
): T[] {
  const needle = caseInsensitive ? prefix.toLocaleLowerCase() : prefix
  return entries.filter((entry) => {
    if (!showHidden && entry.hidden === true) return false
    if (needle === '') return true
    if (selectedPath !== undefined && entry.path === selectedPath) return true
    const name = caseInsensitive ? entry.name.toLocaleLowerCase() : entry.name
    return name.startsWith(needle)
  })
}
