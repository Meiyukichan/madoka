/**
 * Settings namespace constants.
 *
 * In 0.2 the settings namespace **is exactly the patch row's `id` in the profile**
 * (`entry.options.id` at `packages/settings/settings/src/index.ts:317`).
 * So it must match `insert.id` in `cordis.patch.yml` exactly; otherwise the frontend cannot write back.
 * @module dsh-magica-rune/namespace
 */

export const ABILITY_NS = 'dsh-magica-rune'

/** HTTP route the frontend uses to read catalog data. */
export const CATALOG_PATH = '/rune-ability/catalog'
