/**
 * Secondary channel: per-agent `tools.restrict` + `system-prompt/assemble` filtering (saves tokens).
 *
 * Why it hangs off `createScope(ctx, agent)` instead of `agent.ctx` directly:
 * the 0.2 official pattern (`packages/experimental/browser-use-runtime/src/mcp.ts:108-118`) —
 * the same scope key lands in **the same layer** but has an **independent dispose boundary**, so a
 * refresh only revokes this scope without touching the agent's own registrations or accumulating
 * restrictions.
 *
 * Three hard constraints (all in the source):
 * - `tools.restrict` must be scoped; unscoped throws (`packages/core/tools/src/index.ts:1098-1101`).
 * - Unknown names **throw** (`:1114-1118`); 0.2 exposes no public `restrictableNames` → we can only
 *   pre-filter using the visible names from `tools.schemas(agent)`.
 * - The third argument of `system-prompt/assemble` is `next`, and `next()` **takes no arguments**
 *   (`packages/core/system-prompt/src/index.ts:19-31`).
 * @module dsh-magica-rune/restrict
 */

import { createScope as createScopeTyped } from '@deepseek-ai/dsh-scope'
import type {
  AssembledSection, DshAgent, DshContext, DshScope, DshTools, PromptAssembly,
  AgentCreatedPayload, AgentDisposedPayload,
} from './shared/dsh.ts'
import { disabledToolsNotice, knownDenied, restrictWithFallback } from './policy.ts'
import type { GuardState } from './state.ts'

/**
 * `@deepseek-ai/dsh-scope`'s `createScope` declares a **real Cordis `Context`**, while this
 * package does not depend on `@deepseek-ai/cordis` (not installed, and we don't import its
 * runtime) and uses the structural `DshContext` from `shared/dsh.ts`. This is a single narrowing
 * cast instead of scattering `as` everywhere: the signature makes it clear that "the input is a
 * structurally compatible ctx and the output is this package's DshScope".
 */
const createScope = createScopeTyped as unknown as (ctx: DshContext, key: object) => DshScope

/** Public handle: `refresh()` on config change, `dispose()` on unload. */
export interface RestrictHandle {
  refresh(): void
  dispose(): void
}

export function installRestrict(ctx: DshContext, state: GuardState): RestrictHandle {
  const masks = new Map<string, DshScope>()
  const liveAgents = new Map<string, DshAgent>()
  /** Each agent's currently **applied** deny fingerprint, used to skip redundant remounts. */
  const applied = new Map<string, string>()
  /** Per-agent tool names that are policy-disabled but cannot be removed by restrict (covered by a prompt notice). */
  const blocked = new Map<string, string[]>()

  /** Apply an agent's disabled set to the schema view and prompt sections. */
  const applyTo = (agent: DshAgent): void => {
    const agentId = String(agent.id)
    const tools = ctx.get<DshTools>('tools')
    if (tools === undefined) return

    // ① Snapshot first (the visible set before restrict is the full restrict-free set, used by the catalog UI)
    try {
      state.updateInternalTools(tools.schemas(agent))
    } catch (error) {
      ctx.logger.warn(`[rune] tool snapshot failed for ${agentId}: ${String(error)}`)
    }

    // ② Compute the target set first, then decide whether to touch the old mask.
    //    Order matters: previously it was "dispose first, then return if the target set is empty",
    //    so if the target set was empty due to a transient missing workspace mapping, the old mask
    //    was removed and never restored — the symptom was "a disabled tool disappears, then comes
    //    back into the model's tool list, while calls are still rejected by guard".
    const denied = state.restrictableNamesFor(agentId)
    const fingerprint = [...denied].sort().join('\u0000')
    const previous = masks.get(agentId)
    if (previous !== undefined && applied.get(agentId) === fingerprint) return



    // ③ Revoke the old mask (independent scope; leaves the agent's own registrations alone)
    if (previous !== undefined) {
      masks.delete(agentId)
      applied.delete(agentId)
      void previous.dispose()
    }
    if (denied.length === 0) return

    const scope = createScope(ctx, agent)

    // ④ Compute the "nameable" safe set.
    //
    // ⚠️ This **must** use `state.internalTools` (the full snapshot before restrict, grow-only),
    // not live `tools.schemas(agent)`: the old mask's `dispose()` is asynchronous and is often
    // still in effect here, so tools hidden in the previous round are invisible in the live view.
    // `denied ∩ visible` would then miss them → the new mask lacks them → they reappear in the
    // model's tool list. Symptom: disable category A, then category B, and A "comes back"
    // (observed in practice).
    const universe = state.internalTools.size > 0
      ? new Set(state.internalTools.keys())
      : new Set(tools.schemas(agent).map(schema => schema.name))
    const known = knownDenied(denied, universe)
    if (known.length > 0) {
      // If the batch fails, degrade to per-name: one non-restrictable name must not block the others
      const skipped = restrictWithFallback(
        names => { scope.ctx.tools.restrict({ deny: names }) },
        known,
      )
      if (skipped.length > 0) {
        // These are mostly registered in the agent's own layer (per-agent tools), so restrict
        // cannot remove them; guard still rejects them at execution time. Record once so we can
        // distinguish "hidden" from "only rejected".
        blocked.set(agentId, skipped)
        ctx.logger.info(`[rune] ${skipped.length} tool(s) stay visible but are guard-blocked: ${skipped.join(', ')}`)
      } else {
        blocked.delete(agentId)
      }
      if (skipped.length < known.length) applied.set(agentId, fingerprint)
    } else {
      blocked.delete(agentId)
    }

    // ④ Assemble filtering (saves tokens): reads state dynamically, so config changes need no middleware remount
    scope.ctx.on('system-prompt/assemble', async (...args: unknown[]) => {
      const next = args[2] as () => Promise<PromptAssembly>
      const result = await next()
      // Let failures from upstream (next) bubble up — that is the assemble chain's business;
      // but **our filter** must contain its own errors (SKILL §2.2: no uncaught exceptions).
      try {
        const now = state.effectiveNamesFor(agentId)
        if (!Array.isArray(result?.sections)) return result
        // Hide what we can: remove the tool:<name> section
        if (now.size > 0) {
          result.sections = result.sections.filter((section: AssembledSection) => {
            if (!section.name.startsWith('tool:')) return true
            return !now.has(section.name.slice('tool:'.length))
          })
        }
        // Third fallback for tools that cannot be hidden: state them in the prompt so the model does not waste a call
        const notice = disabledToolsNotice(blocked.get(agentId) ?? [])
        if (notice !== '') {
          result.sections = [
            ...result.sections,
            { name: 'dsh-magica-rune:disabled-notice', text: notice },
          ]
        }
      } catch (error) {
        ctx.logger.warn(`[rune] assemble filter failed for ${agentId}: ${String(error)}`)
      }
      return result
    })

    masks.set(agentId, scope)
  }

  /**
   * Backfill **already existing** live agents into the index and remount their masks.
   *
   * `agent/created` only notifies about agents created while we are listening. When the plugin
   * starts after the session (loader hot reload, continuing an old session after plugin add),
   * those agents never enter `liveAgents`, so `refresh()` never reaches them — the symptom is
   * "disabled in settings and guard rejects calls, but the model's tool list still shows it".
   * Use `agents.list()` here to backfill once.
   */
  const seedFromRegistry = (): void => {
    const registry = ctx.get<{ list(): DshAgent[] }>('agents')
    if (registry === undefined) return
    let agents: DshAgent[]
    try {
      agents = registry.list()
    } catch (error) {
      ctx.logger.warn(`[rune] agents.list() failed: ${String(error)}`)
      return
    }
    for (const agent of agents) {
      liveAgents.set(String(agent.id), agent)
      try {
        applyTo(agent)
      } catch (error) {
        ctx.logger.warn(`[rune] restrict seed failed for ${String(agent.id)}: ${String(error)}`)
      }
    }
  }

  const disposeListeners = ctx.effect(() => {
    // First backfill agents that existed before apply, then attach listeners for new ones
    seedFromRegistry()
    const offCreated = ctx.on('agent/created', (...args: unknown[]) => {
      const payload = args[0] as AgentCreatedPayload
      const agent = payload?.agent
      if (agent === undefined) return
      liveAgents.set(String(agent.id), agent)
      try {
        applyTo(agent)
      } catch (error) {
        ctx.logger.warn(`[rune] restrict setup failed for ${String(agent.id)}: ${String(error)}`)
      }
    })
    const offDisposed = ctx.on('agent/disposed', (...args: unknown[]) => {
      const payload = args[0] as AgentDisposedPayload
      if (payload?.agent === undefined) return
      const agentId = String(payload.agent.id)
      liveAgents.delete(agentId)
      const scope = masks.get(agentId)
      masks.delete(agentId)
      void scope?.dispose()
    })
    return () => {
      offCreated(); offDisposed()
      for (const scope of masks.values()) void scope.dispose()
      masks.clear(); liveAgents.clear(); applied.clear(); blocked.clear()
    }
  }, 'dsh-magica-rune: restrict scope')

  return {
    refresh(): void {
      // Realign on every config change: refresh known agents and backfill any that appeared or were missed
      seedFromRegistry()
      for (const agent of liveAgents.values()) {
        try {
          applyTo(agent)
        } catch (error) {
          ctx.logger.warn(`[rune] restrict refresh failed: ${String(error)}`)
        }
      }
    },
    dispose(): void { disposeListeners() },
  }
}
