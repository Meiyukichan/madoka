/**
 * Claim one waterfall request on the **root scope** and the **session's agent scope**.
 *
 * Questions and approvals are both `ctx.waterfall(...)` + scope filtering: only listeners within
 * scope receive the request, and the return value is the claim. The two layers are mounted for
 * different reasons —
 * - Agent scope (primary): mounted as soon as the session appears, consistent with agent-dsh;
 * - Root scope (fallback): when a request is sent before the session is seen, the agent-scope
 *   listener is not mounted yet.
 *
 * Waterfall semantics keep the layers from conflicting: once the first returns an answer, the
 * second is never called, so there is no double claim. Applies only to **assistant (IM) sessions**;
 * all other sessions pass through with `next()` and ordinary task sessions are never disturbed.
 *
 * @module dsh-magica-castboard/host/imp/interactions/scopes
 */
import type { ClaimHandler, CordisScopeLike } from './scope-types.ts'

export interface ScopeClaimsOptions {
  /** Event name, e.g. `user-questions/request`. */
  readonly event: string
  /** Assistant session list (read live). */
  readonly sessionIds: () => readonly string[]
  /** Extract the session id from the request; if absent, treat it as someone else's request and pass it through. */
  readonly sessionOf: (request: unknown) => string | undefined
  /** Handling after claiming: only assistant sessions are handled; answers/decisions happen here. */
  readonly handle: ClaimHandler
  readonly log?: (level: 'info' | 'warn', event: string, detail: string) => void
}

export interface ScopeClaims {
  /**
   * Mount the claim on a session's agent scope (primary path).
   *
   * @returns Whether this call newly mounted it (false when already mounted, not an assistant session, or scope does not support `on`).
   */
  attach(sessionId: string, agentCtx: unknown): boolean
  /**
   * Mount the same claim on the root scope (fallback).
   *
   * @returns Whether it mounted (false when already mounted or scope does not support `on`).
   */
  attachGlobal(ctx: unknown): boolean
  dispose(): void
}

/**
 * Build a two-layer claim set.
 *
 * @param options - Event name, assistant session list, session extraction and handler.
 * @returns Claim handle (attach / attachGlobal / dispose).
 */
export function claimWaterfallOnScopes(options: ScopeClaimsOptions): ScopeClaims {
  const watched = new Map<string, () => void>()
  let globalOff: (() => void) | undefined
  let disposed = false

  const isAssistant = (sessionId: string): boolean => options.sessionIds().includes(sessionId)

  const guard = async (request: unknown, next: () => Promise<unknown>): Promise<unknown> => {
    const sessionId = options.sessionOf(request)
    // Non-assistant sessions (ordinary task cards, development sessions): do not claim; pass through to the next answerer.
    if (disposed || sessionId === undefined || !isAssistant(sessionId)) return await next()
    return await options.handle(request, next, sessionId)
  }

  return {
    attach(sessionId, agentCtx) {
      if (disposed || watched.has(sessionId)) return false
      if (!isAssistant(sessionId)) return false
      const off = (agentCtx as CordisScopeLike | undefined)?.on?.(options.event, guard)
      if (off === undefined) return false
      watched.set(sessionId, off)
      options.log?.('info', `${options.event}-attached`, sessionId)
      return true
    },

    attachGlobal(ctx) {
      if (disposed || globalOff !== undefined) return false
      // `global` ignores context filtering: the root scope already sits above all agent scopes; one more covers filtering differences.
      const off = (ctx as CordisScopeLike | undefined)?.on?.(options.event, guard, { global: true })
      if (off === undefined) return false
      globalOff = off
      options.log?.('info', `${options.event}-attached-global`, '根作用域兜底已挂')
      return true
    },

    dispose() {
      disposed = true
      try {
        globalOff?.()
      } catch {
        // Already disposed with the scope
      }
      globalOff = undefined
      for (const off of watched.values()) {
        try {
          off()
        } catch {
          // Already disposed with the scope
        }
      }
      watched.clear()
    },
  }
}
