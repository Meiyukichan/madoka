/**
 * Skill runtime shadowing: register a same-named runtime skill at the **agent scope layer** with
 * both invocation flags false.
 *
 * One register covers all four consumers (`packages/skill/skill/src/index.ts` + `tool-skill`):
 * - `isModelInvocable` in the `skill` tool's execute (`tool-skill/src/index.ts:138,145`)
 * - `<available_skills>` injection filtering (`:226`)
 * - `isUserInvocable` in the slash menu's `SessionSkillCatalog` (`api/session-controller/src/skill-catalog.ts:62-86`)
 * - `/skill-name` gesture injection (`tool-skill/src/index.ts:195`)
 *
 * ⚠️ **Which layer it lands in is a matter of life or death**: across layers nearest-wins (rank is
 * ignored); within a layer the smaller rank wins; runtime rank=250 while project-dsh=100 /
 * project-agents=200. So we must use `agent.ctx.get('skills')` to land in the **agent layer**;
 * registering at the preset / global layer puts us in the same layer as the project provider →
 * silently missed (no error, no warning).
 *
 * ⚠️ **Must dispose before register**: same-layer, same-name runtime registration is first-wins +
 * warn + no-op disposer (`:445-448`); without clearing the old one first, `register` is silently
 * ignored and the enable operation always fails.
 * @module dsh-magica-rune/skill-gate
 */

import type { DshAgent, DshContext, DshSkills, AgentCreatedPayload, AgentDisposedPayload } from './shared/dsh.ts'
import type { GuardState } from './state.ts'

/** Public handle. */
export interface SkillGateHandle {
  refresh(): void
  dispose(): void
}

export function installSkillGate(ctx: DshContext, state: GuardState): SkillGateHandle {
  /** agentId → that agent's shadowing disposer list. */
  const disposers = new Map<string, Array<() => void>>()
  const liveAgents = new Map<string, DshAgent>()

  const applyTo = (agent: DshAgent): void => {
    const agentId = String(agent.id)

    // ① Revoke the old ones first (otherwise a same-name register is silently ignored)
    for (const dispose of disposers.get(agentId) ?? []) {
      try { dispose() } catch { /* already reclaimed */ }
    }
    disposers.set(agentId, [])

    // The protected items were already removed from the list in state
    const denied = state.effectiveSkillNames(agentId)
    if (denied.length === 0) return

    // ② Must be agent-scoped
    const skills = agent.ctx.get<DshSkills>('skills')
    if (skills === undefined) {
      ctx.logger.warn(`[rune] skills service missing for ${agentId}; skill gate skipped`)
      return
    }

    const mine: Array<() => void> = []
    for (const name of denied) {
      try {
        mine.push(skills.register({
          name,
          description: '(disabled by ability gate)',
          content: '',
          source: 'custom',
          invocation: { modelInvocable: false, userInvocable: false },
        }))
      } catch (error) {
        ctx.logger.warn(`[rune] skill shadow "${name}" failed for ${agentId}: ${String(error)}`)
      }
    }
    disposers.set(agentId, mine)
  }

  const disposeListeners = ctx.effect(() => {
    const offCreated = ctx.on('agent/created', (...args: unknown[]) => {
      const payload = args[0] as AgentCreatedPayload
      const agent = payload?.agent
      if (agent === undefined) return
      liveAgents.set(String(agent.id), agent)
      try {
        applyTo(agent)
      } catch (error) {
        ctx.logger.warn(`[rune] skill gate setup failed: ${String(error)}`)
      }
    })
    const offDisposed = ctx.on('agent/disposed', (...args: unknown[]) => {
      const payload = args[0] as AgentDisposedPayload
      if (payload?.agent === undefined) return
      const agentId = String(payload.agent.id)
      liveAgents.delete(agentId)
      for (const dispose of disposers.get(agentId) ?? []) {
        try { dispose() } catch { /* already reclaimed */ }
      }
      disposers.delete(agentId)
    })
    return () => {
      offCreated(); offDisposed()
      for (const list of disposers.values()) {
        for (const dispose of list) { try { dispose() } catch { /* already reclaimed */ } }
      }
      disposers.clear(); liveAgents.clear()
    }
  }, 'dsh-magica-rune: skill gate scope')

  return {
    refresh(): void {
      for (const agent of liveAgents.values()) {
        try {
          applyTo(agent)
        } catch (error) {
          ctx.logger.warn(`[rune] skill refresh failed: ${String(error)}`)
        }
      }
    },
    dispose(): void { disposeListeners() },
  }
}
