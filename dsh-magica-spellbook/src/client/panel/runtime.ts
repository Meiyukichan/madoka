/**
 * Module-level runtime: slot components read it to get `t` and `actions`.
 *
 * `install` / `release` are **deliberately not exported from the package entry**: only `surface.ts` may wire it;
 * exposing them would let third parties bypass the surface and misuse release's identity-comparison semantics.
 *
 * @module dsh-magica-spellbook/client/panel/runtime
 */

import type { InteractionActions } from './carrier.ts'
import type { InteractionTranslate } from './locales.ts'

/** External input needed to render cards. */
export interface InteractionRuntime {
  t: InteractionTranslate
  actions: InteractionActions
}

let current: InteractionRuntime | undefined

/** Install the runtime (called only by the surface). */
export function installInteractionRuntime(next: InteractionRuntime): void {
  current = next
}

/** Read the current runtime (used by slot components). */
export function interactionRuntime(): InteractionRuntime | undefined {
  return current
}

/** Release the runtime (clears only when `current === candidate`, so hot reload does not wipe a freshly installed one). */
export function releaseInteractionRuntime(candidate: InteractionRuntime): void {
  if (current === candidate) current = undefined
}
