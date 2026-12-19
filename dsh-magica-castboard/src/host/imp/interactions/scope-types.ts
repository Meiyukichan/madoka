/**
 * Minimal host types used when claiming requests (does not import DSH / Cordis implementations).
 *
 * @module dsh-magica-castboard/host/imp/interactions/scope-types
 */

/** Waterfall listener: returning a result claims it; `next()` yields to the next answerer. */
export type ScopeListener = (request: unknown, next: () => Promise<unknown>) => Promise<unknown>

/** Claim handler: the scope layer already decided "this is an assistant session"; this only handles business logic. */
export type ClaimHandler = (request: unknown, next: () => Promise<unknown>, sessionId: string) => Promise<unknown>

/** `on` available on the scope: may take `{ global }`. */
export interface CordisScopeLike {
  on?: (
    name: string,
    listener: ScopeListener,
    options?: { prepend?: boolean; global?: boolean },
  ) => (() => void) | undefined
}
