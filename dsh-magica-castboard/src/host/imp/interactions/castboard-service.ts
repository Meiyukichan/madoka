/**
 * Interaction source: read castboard's own `InteractionService` directly (in-package call).
 *
 * Before the merge imp had to get the service via `ctx.get('castboard')` and fall back to HTTP
 * when unavailable — that path is blocked by DSH's connection auth with 401, and polling adds
 * latency. Now both are in one package, so call directly: real time, no auth issues, and no
 * reading an empty table across replicas.
 *
 * @module dsh-magica-castboard/host/imp/interactions/castboard-service
 */
import type { InteractionService } from '../../exec/interactions.ts'
import { createServiceInteractionClient } from './service-client.ts'
import type { InteractionClient } from './bridge.ts'

/**
 * Wrap castboard's interaction service as a client imp understands.
 *
 * Neither detail can be omitted:
 * - `list()` uses **`refresh()`**: `InteractionService.list()` is only a snapshot from the last refresh,
 *   and is empty when the board panel is not refreshing, so cards would never be pushed;
 * - `ready()`: before runtime is built the service does not exist, and that **must not** be treated
 *   as "no pending", or the bridge marks already-pushed cards as handled (user clicks do nothing).
 *
 * @param service - Lazily evaluated: get the current interaction service (undefined when not ready).
 * @returns Interaction client for imp.
 */
export function createCastboardInteractionSource(
  service: () => InteractionService | undefined,
): InteractionClient {
  const face = {
    list: async () => await (service()?.refresh() ?? []),
    answerApproval: async (id: string, approved: boolean, note?: string) =>
      await (service()?.answerApproval(id, approved, note) ?? false),
    answerQuestion: async (id: string, answer: string, selected?: readonly string[]) =>
      await (service()?.answerQuestion(id, answer, selected) ?? false),
    cancelQuestion: async (id: string) => await (service()?.cancelQuestion(id) ?? false),
  }
  const client = createServiceInteractionClient(face as never)
  return { ...client, ready: () => service() !== undefined }
}
