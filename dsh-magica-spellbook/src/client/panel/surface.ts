/**
 * Conversation-page takeover wiring: poll → publish carrier → occupy `conversation.composer` → inject styles → runtime.
 *
 * Subscribes to no dsh events: pending state lives on the host's call stack, and plugin rules forbid SSE long
 * connections, so the only option is "front-end short polling + publish into the uiSession registry".
 *
 * @module dsh-magica-spellbook/client/panel/surface
 */

import { InteractionComposer } from './Composer.tsx'
import { PendingInteractionCarrier, isInteractionCarrier, type InteractionActions } from './carrier.ts'
import { INTERACTION_LOCALE_NS, makeTranslate, zh } from './locales.ts'
import { installInteractionRuntime, releaseInteractionRuntime, type InteractionRuntime } from './runtime.ts'
import { InteractionRegistry, claim as claimRecords } from './registry.ts'
import { serviceOf as pickService, type InteractionScopeFace, type SlotsFace, type UiSessionFace } from './services.ts'
import { injectInteractionStyles } from './styles.ts'
import { createInteractionTransport, type InteractionTransport } from './transport.ts'
import type { InteractionTranslate } from './locales.ts'
import type { PendingInteractionRecord } from '../../shared/interaction.ts'
import type { ComposerChainProps } from '@deepseek-ai/dsh-client-ui-conversation/client'

export type { InteractionScopeFace } from './services.ts'
const serviceOf = pickService

/** Default polling interval (also a hard floor: must not go below 5 s). */
export const INTERACTION_POLL_MS = 5_000



/** Wiring options. */
export interface InteractionSurfaceOptions {
  t: InteractionTranslate
  pluginId: string
  intervalMs?: number
  prefix?: string
  transport?: InteractionTransport
  /** Diagnostic hook: called after each polling/publish round (consumers can log or assert from it). */
  debug?: (state: InteractionDebugState) => void
}

/** Diagnostic snapshot of one polling round. */
export interface InteractionDebugState {
  /** Number of pending records received this round (undefined if unavailable). */
  records?: number
  /** Currently published sessions (by sessionId). */
  published?: readonly string[]
  /** Reason the poll failed. */
  error?: string
}

/** Wiring result. */
export interface InteractionSurface {
  /** Manually trigger a round (on returning to the foreground / after answering). */
  refresh(): void
  dispose(): void
}







/** Keep only the longest-waiting carrier per session (implementation and tests both in registry.ts). */
const claim = claimRecords

/**
 * Wire up conversation-page takeover.
 * @param scope - Client context (only needs `get` / `effect`).
 * @param options - Translation, pluginId, polling interval.
 * @returns A handle; returns `undefined` when `uiSession` is unavailable.
 */
export function createInteractionSurface(
  scope: InteractionScopeFace,
  options: InteractionSurfaceOptions,
): InteractionSurface | undefined {
  const uiSession = serviceOf<UiSessionFace>(scope, 'uiSession')
  if (uiSession === undefined || typeof uiSession.registerPendingInteraction !== 'function') return undefined

  const transport = options.transport ?? createInteractionTransport(options.prefix === undefined ? {} : { prefix: options.prefix })
  const intervalMs = Math.max(INTERACTION_POLL_MS, options.intervalMs ?? INTERACTION_POLL_MS)
  const runtime: InteractionRuntime = { t: options.t ?? makeTranslate(zh), actions: transport as InteractionActions }

  const disposeStyles = injectInteractionStyles(options.pluginId)
  const publish = uiSession.registerPendingInteraction<PendingInteractionCarrier>(() => 1)
  const registry = new InteractionRegistry((record) =>
    publish(new PendingInteractionCarrier(record), () => Promise.resolve()),
  )

  let disposed = false
  let inFlight = false
  /** Generation counter: increments on every answer/removal to discard "stale responses" (A-224). */
  let generation = 0
  let timer: ReturnType<typeof setTimeout> | null = null
  let disposeSlot: (() => void) | null = null
  let onVisibility: (() => void) | null = null

  function isHidden(): boolean {
    return typeof document !== 'undefined' && document.visibilityState === 'hidden'
  }

  function drop(record: PendingInteractionRecord): void {
    // Removing a card = the world changed: invalidate in-flight polling, or "the list sent before answering"
    // would, when it returns, re-publish the just-removed card from old data (users see the card "revive")
    generation += 1
    registry.drop(record)
  }

  function dropCarrier(record: PendingInteractionRecord): void {
    drop(record)
  }

  function publishRecords(records: readonly PendingInteractionRecord[]): void {
    if (disposed) return
    const { kept, failed } = registry.sync(records.map((record) => record))
    if (failed.length > 0) {
      options.debug?.({ records: records.length, error: `publish failed: ${failed.join(',')}`, published: registry.keys() })
    }
    options.debug?.({ records: records.length, published: registry.keys() })
    void kept
  }

  async function pollOnce(): Promise<void> {
    // In-flight mutual exclusion (A-224): only one list() may run even when timer / foreground / refresh() all fire
    if (disposed || isHidden() || inFlight) return
    inFlight = true
    const startedAt = generation
    try {
      let records: PendingInteractionRecord[]
      try {
        records = await transport.list()
      } catch (error) {
        // Network jitter: keep the previous copy
        options.debug?.({ error: `list failed: ${String(error)}`, published: registry.keys() })
        return
      }
      if (disposed) return
      // Generation guard (A-224): if an answer/removal happened while the request was in flight, this response is stale and discarded entirely
      if (startedAt !== generation) {
        options.debug?.({ records: records.length, error: 'stale response discarded', published: registry.keys() })
        return
      }
      // Cover the second half too: a publish throw must not become an unhandled rejection (A-227)
      try {
        publishRecords(records)
      } catch (error) {
        options.debug?.({ error: `publish crashed: ${String(error)}`, published: registry.keys() })
      }
    } finally {
      inFlight = false
    }
  }

  function schedule(): void {
    if (disposed) return
    timer = setTimeout(() => {
      timer = null
      void pollOnce().finally(() => schedule())
    }, intervalMs)
    timer.unref?.()
  }

  const actions: InteractionActions = {
    async answerQuestion(view, answers) {
      const result = await transport.answerQuestion(view, answers)
      if (result.ok) dropCarrier(view)
      return result
    },
    async cancelQuestion(view) {
      const result = await transport.cancelQuestion(view)
      if (result.ok) dropCarrier(view)
      return result
    },
    async answerApproval(view, decision) {
      const result = await transport.answerApproval(view, decision)
      if (result.ok) dropCarrier(view)
      return result
    },
  }

  const runtimeWithActions: InteractionRuntime = { t: runtime.t, actions }
  installInteractionRuntime(runtimeWithActions)

  const slots = serviceOf<SlotsFace>(scope, 'slots')
  if (slots !== undefined && typeof slots.inject === 'function' && typeof slots.register === 'function') {
    try {
      disposeSlot = slots.inject('conversation.composer', () =>
        slots.register(
          {
            name: 'conversation.composer',
            // Only accept tagged carriers; never hijack dsh's own question/approval cards
            select: (owner: ComposerChainProps) => {
              const candidate = owner.pendingInteraction
              return isInteractionCarrier(candidate) ? candidate.view : null
            },
            locale: INTERACTION_LOCALE_NS,
            // Note: **do not** write the 0.1.6 `registrant` option — 0.2 Slot registration does not accept it,
            // passing it makes register throw, and silently catching here would mean "the takeover surface never appears".
          },
          InteractionComposer,
        ),
      )
    } catch (error) {
      disposeSlot = null
      // Immediately visible: in production this class of failure must show in the console instead of failing silently
      if (typeof console !== 'undefined') {
        console.warn('[spellbook] conversation.composer takeover failed to register:', error)
      }
    }
  }

  if (typeof document !== 'undefined') {
    onVisibility = () => {
      if (document.visibilityState === 'visible') void pollOnce()
    }
    document.addEventListener('visibilitychange', onVisibility)
  }

  void pollOnce()
  schedule()

  return {
    refresh() {
      void pollOnce()
    },
    dispose() {
      if (disposed) return
      disposed = true
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      if (onVisibility !== null) {
        document.removeEventListener('visibilitychange', onVisibility)
        onVisibility = null
      }
      registry.clear()
      try {
        disposeSlot?.()
      } catch {
        // Already unregistered
      }
      disposeSlot = null
      releaseInteractionRuntime(runtimeWithActions)
      disposeStyles()
    },
  }
}
