/**
 * Publication registry for pending carriers (pure TS, **no `.tsx` imports**, unit-testable in Node).
 *
 * Two rules (from `A-034/A-139/A-184`):
 * 1. **Only one carrier per session** (dedupe by `sessionId`, keeping the one waiting the longest) — one input box holds one chooser;
 * 2. Unregister/remove must be precise by **`kind:id`**, never clear by `sessionId` —
 *    when a session asks a question, settles it, then receives an approval, clearing by session would remove the newly published carrier too.
 *
 * @module dsh-magica-spellbook/client/panel/registry
 */

import type { PendingInteractionRecord } from '../../shared/interaction.ts'

/** Carrier key of a record (`kind:id`). */
export function carrierKey(record: { kind: string; id: string }): string {
  return `${record.kind}:${record.id}`
}

/** Publish function shape (matches what `uiSession.registerPendingInteraction` returns). */
export type PublishFn = (record: PendingInteractionRecord) => () => void

/** Dedupe by session: keep the earliest `since`, return results ascending by `since`. */
export function claim(records: readonly PendingInteractionRecord[]): PendingInteractionRecord[] {
  const bySession = new Map<string, PendingInteractionRecord>()
  for (const record of records) {
    const current = bySession.get(record.sessionId)
    if (current === undefined || record.since < current.since) bySession.set(record.sessionId, record)
  }
  return [...bySession.values()].sort((a, b) => a.since - b.since)
}

/** Registry of published carriers. */
export class InteractionRegistry {
  private readonly published = new Map<string, () => void>()
  private readonly publish: PublishFn

  // Note: do not use TypeScript parameter properties (`constructor(private readonly x)`) —
  // Node's type-stripping mode does not support them, and `node --test` fails with ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX.
  constructor(publish: PublishFn) {
    this.publish = publish
  }

  /** Published carrier keys (`kind:id`), for diagnostics. */
  keys(): string[] {
    return [...this.published.keys()]
  }

  /** Remove one precisely by `kind:id` (no-op if not published). */
  drop(record: { kind: string; id: string }): void {
    const key = carrierKey(record)
    const unpublish = this.published.get(key)
    if (unpublish === undefined) return
    this.published.delete(key)
    try {
      unpublish()
    } catch {
      // Already unregistered
    }
  }

  /** Remove everything (dispose). */
  clear(): void {
    for (const key of [...this.published.keys()]) {
      const unpublish = this.published.get(key) ?? null
      this.published.delete(key)
      try {
        unpublish?.()
      } catch {
        // Already unregistered
      }
    }
  }

  /**
   * Sync the registry with one polling round's results: remove extras, publish new ones.
   * @param records - All pending records from this round.
   * @returns Keys that failed to publish this round (for diagnostic hooks).
   */
  sync(records: readonly PendingInteractionRecord[]): { kept: PendingInteractionRecord[]; failed: string[] } {
    const kept = claim(records)
    const keepKeys = new Set(kept.map((record) => carrierKey(record)))
    for (const key of [...this.published.keys()]) {
      if (!keepKeys.has(key)) {
        const unpublish = this.published.get(key)
        this.published.delete(key)
        try {
          unpublish?.()
        } catch {
          // Already unregistered
        }
      }
    }
    const failed: string[] = []
    for (const record of kept) {
      const key = carrierKey(record)
      if (this.published.has(key)) continue
      try {
        this.published.set(key, this.publish(record))
      } catch {
        failed.push(key)
      }
    }
    return { kept, failed }
  }
}
