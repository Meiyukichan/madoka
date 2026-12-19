/**
 * The "reminder threshold" in general settings: reads `nudge.everyToolCalls` from the
 * `dsh-magica-rune` namespace.
 *
 * Write-back reuses the ability page's `settings.replace` (whole-section replace + optimistic
 * lock), because the 0.2.1 client surface only exposes describe / replace / mutate; `mutate`'s
 * path semantics are more convoluted and unnecessary here.
 */
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { DshContextLike } from './face.ts'
import { ABILITY_NS } from '../namespace.ts'

interface NudgeSettingState {
  everyToolCalls: number
  revision: number
  busy: boolean
}

interface Descriptor {
  ns: string
  revision: number
  value: unknown
}

interface RemoteResult<T> {
  ok: boolean
  value: T
  error?: { message?: string }
}

const FALLBACK = 15

export class NudgeSettingController {
  readonly store = createSnapshotStore<NudgeSettingState>({ everyToolCalls: FALLBACK, revision: 0, busy: false })
  private readonly ctx: DshContextLike
  /** Latest value waiting to be written (rapid clicks keep only the last one). */
  private pending: number | undefined
  /** Debounce timer: rapid clicks merge into one disk write. */
  private timer: ReturnType<typeof setTimeout> | undefined
  /** Whether a write is already in flight: clicks during it queue instead of running concurrently. */
  private inFlight = false
  /** Persistence debounce (much longer than the memory push: make the effect visible first, persist later). */
  private saveTimer: ReturnType<typeof setTimeout> | undefined

  constructor(ctx: DshContextLike) {
    this.ctx = ctx
  }

  async load(): Promise<void> {
    try {
      const result = await this.ctx.remote.settings.describe() as RemoteResult<{ namespaces?: Descriptor[] }>
      if (!result.ok) return
      const found = (result.value.namespaces ?? []).find(item => item.ns === ABILITY_NS)
      if (found === undefined) return
      const every = readThreshold(found.value)
      this.store.update((draft) => {
        if (this.pending === undefined) draft.everyToolCalls = every
        draft.revision = Math.max(draft.revision, found.revision)
      })
    } catch {
      // If it cannot be read, keep showing the default
    }
  }

  /**
   * Change the threshold: **update the local store for instant echo first**, then merge into one write.
   *
   * Why not write on every click: one interaction was describe → replace → describe (three round
   * trips), and replace makes the host write config and fire a volatile update (1–2s observed), so
   * rapid clicks froze like slides. Now: optimistic update + 250ms debounce + single-flight;
   * rapid clicks write only the last value and the UI has no latency.
   */
  setEveryToolCalls(value: number): void {
    this.store.update((draft) => {
      draft.everyToolCalls = value
      draft.busy = true
    })
    // 1) Immediate in-memory effect: POST a lightweight route; the host only changes state.nudgeEvery, no disk.
    void this.pushRuntime(value)
    // 2) Deferred persistence: no disk write during rapid clicks; 1s after stopping, merge into one settings.replace.
    this.pending = value
    if (this.saveTimer !== undefined) clearTimeout(this.saveTimer)
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined
      if (this.inFlight || this.timer !== undefined) return
      this.timer = setTimeout(() => {
        this.timer = undefined
        void this.flush()
      }, 0)
    }, 1000)
  }

  /**
   * Actually persist: consume pending **serially**.
   *
   * Concurrency is the root of jank/rebounds: two writes in flight collide on the optimistic
   * lock; when one fails, load() pulls the new on-screen value back to the old one (7→5 jumping
   * back to 6). So only one write is allowed at a time; clicks during it only update pending, and
   * the last one is written after it finishes.
   */
  /** Push the threshold to the host's **memory** channel (takes effect immediately, no disk). Failure is fine: the persistence path covers it. */
  private async pushRuntime(value: number): Promise<void> {
    try {
      await fetch('/rune-ability/nudge', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ everyToolCalls: value }),
      })
    } catch {
      // Offline / host not mounted: ignore and wait for the volatile update after persistence
    }
  }
  private async flush(): Promise<void> {
    if (this.inFlight) return
    this.inFlight = true
    try {
      while (this.pending !== undefined) {
        const value = this.pending
        this.pending = undefined
        try {
          await this.write(value, this.store.getSnapshot().revision)
        } catch {
          // Reconcile only on failure; if the user clicked again after that, the loop keeps writing the latest value
          await this.load()
        }
      }
    } finally {
      this.inFlight = false
      this.store.update((draft) => { draft.busy = false })
      if (this.pending !== undefined) {
        this.timer = setTimeout(() => {
          this.timer = undefined
          void this.flush()
        }, 0)
      }
    }
  }

  /** One replace: read back the whole value → change nudge.everyToolCalls → write back. */
  private async write(value: number, revision: number): Promise<void> {
    const described = await this.ctx.remote.settings.describe() as RemoteResult<{ namespaces?: Descriptor[] }>
    if (!described.ok) throw new Error(described.error?.message ?? 'settings describe failed')
    const found = (described.value.namespaces ?? []).find(item => item.ns === ABILITY_NS)
    if (found === undefined) throw new Error(`settings namespace "${ABILITY_NS}" not found`)
    const current = (found.value ?? {}) as Record<string, unknown>
    const nudge = (current.nudge ?? {}) as Record<string, unknown>
    const next = { ...current, nudge: { ...nudge, everyToolCalls: value } }
    const written = await this.ctx.remote.settings.replace(
      ABILITY_NS,
      next as unknown as Record<string, unknown>,
      found.revision ?? revision,
    ) as RemoteResult<unknown>
    if (!written.ok) throw new Error(written.error?.message ?? 'settings replace failed')
    this.store.update((draft) => {
      // The user clicked again during the write: trust their latest intent, don't let this response pull it back
      if (this.pending === undefined) draft.everyToolCalls = value
      draft.revision = Math.max(draft.revision, found.revision + 1)
    })
  }

  }

/** Read `nudge.everyToolCalls` from the namespace value (default if unreadable). */
export function readThreshold(value: unknown): number {
  const nudge = (value as { nudge?: { everyToolCalls?: unknown } } | undefined)?.nudge
  const raw = nudge?.everyToolCalls
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return FALLBACK
  return Math.min(100, Math.max(1, Math.round(raw)))
}
