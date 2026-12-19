/**
 * Lazily resolved interaction source: unknown at assembly time, checked at call time.
 *
 * Why needed: the assistant host assembles at the start of castboard's `apply`, while its
 * `InteractionService` only exists once runtime is built (`ready()`). Deciding "source absent" at
 * construction would cut the whole path — regardless of whether runtime gets built later, nothing
 * could ever be read (observed: the DSH side has cards while the chat platform pushes none).
 *
 * While not ready, `ready()` returns false and the combiner **skips** it (rather than treating it
 * as an empty table).
 *
 * @module dsh-magica-castboard/host/imp/interactions/deferred
 */
import type { InteractionClient } from './bridge.ts'

/**
 * Wrap lazy resolution.
 *
 * @param source - Get the current source; returns undefined when not ready.
 * @returns An interaction client resolved at call time.
 */
export function deferredInteractionClient(source: () => InteractionClient | undefined): InteractionClient {
  const require = (): InteractionClient => {
    const client = source()
    if (client === undefined) throw new Error('interaction source not ready')
    return client
  }

  return {
    ready: () => source() !== undefined,
    async list() {
      return await require().list()
    },
    async answerApproval(id, approved, note) {
      await require().answerApproval(id, approved, note)
    },
    async answerQuestion(id, answer, selected) {
      await require().answerQuestion(id, answer, selected)
    },
    async cancelQuestion(id) {
      await require().cancelQuestion(id)
    },
  }
}
