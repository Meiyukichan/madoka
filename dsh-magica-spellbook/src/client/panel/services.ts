/**
 * Service access from the client context (pure TS, **no `.tsx` imports**).
 *
 * Why it is extracted: wiring code lives in `surface.ts` (which depends on `Composer.tsx`), and Node's test process
 * cannot import `.tsx`, leaving no testable entry point for critical resilience like "is the property fallback safe".
 *
 * All three service surfaces **are real dsh types**:
 * - {@link InteractionScopeFace} = cordis `Context` (declaration merging from `dsh-client-ui-renderer` /
 *   `ui-session` / `ui-conversation` already brings in `ctx.slots`, `ctx.uiSession`, and `SlotMap['conversation.composer']`);
 * - {@link UiSessionFace} = `UiSession` from `dsh-client-ui-session`;
 * - {@link SlotsFace} = `SlotRegistry` from `dsh-client-ui-renderer`.
 *
 * @module dsh-magica-spellbook/client/panel/services
 */

import type { Context } from '@deepseek-ai/cordis'
import type { UiSession } from '@deepseek-ai/dsh-client-ui-session/client'
import type { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'

/** Client context (cordis's real `Context`). */
export type InteractionScopeFace = Context

/** `uiSession` (session UI state and controlled registry). */
export type UiSessionFace = UiSession

/** `slots` (slot registry). */
export type SlotsFace = SlotRegistry

/**
 * Get a service: try `ctx.get(name)` first, then fall back to property access.
 *
 * Both paths **must** be wrapped in try/catch: property access throws for services not declared in `inject`,
 * and one missed catch crashes the whole takeover wiring (symptom in production: "all cards vanish").
 *
 * @param scope - Client context.
 * @param name - Service name.
 * @returns The service instance, or `undefined` if unavailable.
 */
export function serviceOf<T>(scope: InteractionScopeFace, name: string): T | undefined {
  if (typeof scope.get === 'function') {
    try {
      const value: unknown = scope.get(name)
      if (value !== undefined && value !== null) return value as T
    } catch {
      // Not registered: fall back to property access
    }
  }
  try {
    // `Context` is a proxy and services are **dynamic properties**: not enumerable in types, readable only at runtime.
    const direct: unknown = Reflect.get(scope, name)
    return direct === undefined || direct === null ? undefined : (direct as T)
  } catch {
    return undefined
  }
}
