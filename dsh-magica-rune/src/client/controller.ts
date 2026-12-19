/**
 * Data + write-back controller (the apply world, holds ctx).
 *
 * Division of labor with the view store: only **async side effects** live here (fetch catalog,
 * read config, write config, conflict rollback); state is held by `createSnapshotStore` and
 * exposed as `useAbility` through the slot `inject` hooks.
 *
 * Writes go through the shell's generated `ctx.remote.settings` (0.2 no longer has
 * `settings.register`):
 * - Read: `describe()` → find the `value` and `revision` of the `ns === ABILITY_NS` entry
 * - Write: `replace(ns, section, revision)`, optimistic locking; on failure → silent reload to reconcile
 *
 * The three lists (builtinDisabled / nonDisableable / skillNonDisableable) are not part of the
 * client config; the host sends them via `/rune-ability/catalog`: the UI needs them to render the
 * builtin badge and hide protected items.
 * @module dsh-magica-rune/client/controller
 */

import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { DshContextLike } from './face.ts'
import {
  applyToggle, batchTarget, cloneSettings, effectiveState, emptySettings, normalizeSettings,
  type AbilityKind, type AbilitySettingsValue, type ScopeKind,
} from '../shared/ability.ts'
import { matches } from '../policy.ts'
import { ABILITY_NS, CATALOG_PATH } from '../namespace.ts'

export interface ToolRow { name: string; description: string }
export interface SkillRow { name: string; description: string; source?: string }
export interface WorkspaceRow { id: string; title: string; path: string }

export interface AbilityDataState {
  status: 'idle' | 'loading' | 'ready' | 'error'
  error: string | null
  value: AbilitySettingsValue
  revision: number
  tools: ToolRow[]
  skills: SkillRow[]
  workspaces: WorkspaceRow[]
  /** Lists sent by the host (for the builtin badge and hiding protected items). */
  builtinDisabled: string[]
  nonDisableable: string[]
  skillNonDisableable: string[]
}

function emptyState(): AbilityDataState {
  return {
    status: 'idle',
    error: null,
    value: emptySettings(),
    revision: 0,
    tools: [],
    skills: [],
    workspaces: [],
    builtinDisabled: [],
    nonDisableable: [],
    skillNonDisableable: [],
  }
}

interface CatalogPayload {
  ns?: string
  tools?: ToolRow[]
  skills?: SkillRow[]
  workspaces?: WorkspaceRow[]
  builtinDisabled?: string[]
  nonDisableable?: string[]
  skillNonDisableable?: string[]
}

export class AbilityController {
  /** Data snapshot (components read it via `useAbility`). */
  readonly store = createSnapshotStore<AbilityDataState>(emptyState(), { flush: 'sync' })
  readonly ctx: DshContextLike
  /**
   * Number of in-flight writes.
   *
   * Why needed: `load()` may be issued **before** a write and return **after** it, carrying an old
   * revision and old value. Applying that directly would roll back the revision just written, and
   * the next `replace` would hit the optimistic lock (symptom: "one click works, the next does
   * nothing"). So loads that arrive during a write update only the catalog fields and leave
   * `value` / `revision` alone.
   */
  private writes = 0
  /** Load sequence number: only the newest load may land, so old responses cannot overwrite new ones. */
  private loads = 0

  constructor(ctx: DshContextLike) {
    this.ctx = ctx
  }

  /** Current revision (for deduplicating `document-updated`). */
  get revision(): number {
    return this.store.getSnapshot().revision
  }

  /** Fetch catalog + read config. `silent` is for a silent refresh after "config changed elsewhere" (keeps the search text, no loading flash). */
  async load(silent = false): Promise<void> {
    const seq = ++this.loads
    if (!silent) this.store.update(draft => { draft.status = 'loading'; draft.error = null })
    try {
      const [catalog, descriptor] = await Promise.all([
        fetchCatalog(),
        this.ctx.remote.settings.describe(),
      ])
      if (!descriptor.ok) throw new Error(descriptor.error.message)
      const namespaces = descriptor.value.namespaces ?? []
      const found = namespaces.find(item => item.ns === ABILITY_NS)
      if (found === undefined) throw new Error(`settings namespace "${ABILITY_NS}" not found`)
      if (seq !== this.loads) return
      const writing = this.writes > 0
      this.store.update(draft => {
        draft.status = 'ready'
        draft.error = null
        draft.tools = catalog.tools ?? []
        draft.skills = catalog.skills ?? []
        draft.workspaces = catalog.workspaces ?? []
        draft.builtinDisabled = catalog.builtinDisabled ?? []
        draft.nonDisableable = catalog.nonDisableable ?? []
        draft.skillNonDisableable = catalog.skillNonDisableable ?? []
        if (writing) return
        draft.value = normalizeSettings(found.value)
        // Revision only grows: an old response must not roll it back
        draft.revision = Math.max(draft.revision ?? 0, found.revision)
      })
    } catch (error) {
      if (!silent && seq === this.loads) {
        this.store.update(draft => { draft.status = 'error'; draft.error = String(error) })
      }
    }
  }

  /**
   * Toggle a single switch. Optimistic update → persist → on conflict reconcile and retry once.
   *
   * Why retry: when clicking twice quickly, the first RPC response may not have returned yet, so
   * the second request goes out with the old revision → rejected by the optimistic lock →
   * symptom: "the click does nothing". Retrying re-applies the same flip **after reconciling to
   * the new revision**; the intent is still "the user wants to flip it".
   */
  async toggle(kind: AbilityKind, name: string, scope: ScopeKind, workspaceId?: string): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const previous = this.store.getSnapshot()
      const builtin = new Set<string>(previous.builtinDisabled)
      const next = cloneSettings(previous.value)
      if (!applyToggle(next[kind], scope, name, builtin, workspaceId)) return
      this.store.update(draft => { draft.value = next })
      if (await this.persist(next, previous.revision)) return
      // The second attempt is **without a revision**: on 0.2.1 every `describe()` call may advance
      // the revision (the raw includes `entry.options.config` / `fiber.uid`), so a locked retry is
      // always one version behind. The whole-section replace is last-write-wins anyway, so dropping
      // the lock does not lose the user's intent.
      if (await this.persist(next, undefined)) return
      await this.load(true)
    }
  }

  /** Group batch: unless all are enabled, enable all; otherwise disable all. Same reconcile-then-retry once on conflict. */
  async toggleBatch(
    kind: AbilityKind, names: readonly string[], scope: ScopeKind, workspaceId?: string,
  ): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const previous = this.store.getSnapshot()
      const builtin = new Set<string>(previous.builtinDisabled)
      const next = cloneSettings(previous.value)
      const enable = batchTarget(next[kind], scope, names, builtin, workspaceId)
      let changed = false
      for (const name of names) {
        const current = effectiveState(next[kind], scope, name, builtin, workspaceId)
        if (current === 'builtin') continue
        if (enable === (current === 'enabled')) continue
        if (applyToggle(next[kind], scope, name, builtin, workspaceId)) changed = true
      }
      if (!changed) return
      this.store.update(draft => { draft.value = next })
      if (await this.persist(next, previous.revision)) return
      if (await this.persist(next, undefined)) return
      await this.load(true)
    }
  }

  /** @returns Whether the write succeeded (the caller decides whether to retry on failure). */
  private async persist(value: AbilitySettingsValue, revision: number | undefined): Promise<boolean> {
    this.writes += 1
    try {
      // **Always pass 3 arguments**: the 0.2.1 client API validates the argument count and throws
      // `settings/replace expected 3 argument(s), got 2` when one is omitted.
      // Pass `undefined` explicitly when not using the optimistic lock.
      const result = await this.ctx.remote.settings.replace(
        ABILITY_NS,
        value as unknown as Record<string, unknown>,
        revision,
      )
      if (!result.ok) {
        // Structured rejection (conflict / read-only overlay / unwritable field): must be traceable for diagnosis
        console.warn('[rune] settings write rejected: ' + result.error.message)
        return false
      }
      // 0.2.0's `replace` returned the new revision; 0.2.1 (from rc.5) declares it as
      // `Promise<void>` (`packages/settings/settings/src/index.ts:357`), so the remote result is
      // `undefined`. This used to read `result.value.revision` directly → TypeError swallowed by
      // catch, so **a successful write was treated as a failure**, the caller retried and hit the
      // optimistic lock (revision incrementing in the logs).
      const wrote = result.value as { revision?: number } | undefined
      let nextRevision = typeof wrote?.revision === 'number' ? wrote.revision : undefined
      if (nextRevision === undefined) {
        // Fetch the new revision via describe ourselves: `write()` already described once at its
        // end (`:422`), so this reads the post-write value and does not advance the revision again.
        try {
          const again = await this.ctx.remote.settings.describe()
          if (again.ok) {
            const found = (again.value.namespaces ?? []).find(item => item.ns === ABILITY_NS)
            if (typeof found?.revision === 'number') nextRevision = found.revision
          }
        } catch {
          // If unavailable, let the next load reconcile; the write has still taken effect
        }
      }
      if (typeof nextRevision === 'number') {
        // Same as load: revision only grows
        this.store.update(draft => { draft.revision = Math.max(draft.revision ?? 0, nextRevision) })
      }
      return true
    } catch (error) {
      console.warn('[rune] settings write threw: ' + String(error))
      return false
    } finally {
      this.writes -= 1
    }
  }
}

async function fetchCatalog(): Promise<CatalogPayload> {
  try {
    const response = await fetch(CATALOG_PATH, { headers: { accept: 'application/json' } })
    if (!response.ok) return {}
    return (await response.json()) as CatalogPayload
  } catch {
    return {}
  }
}

/** UI side: whether the name is in the protected list (including `*` prefix rules). */
export function isProtected(patterns: readonly string[], name: string): boolean {
  return matches(patterns, name)
}
