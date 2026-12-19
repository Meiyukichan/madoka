/**
 * Primary channel: `tools.guard` (monotonic rejection before execution, authoritative).
 *
 * 0.2 semantics (`packages/core/tools/src/index.ts:723-731, 1136-1154, 1503-1531`):
 * - Signature unchanged: `(exec) => string | undefined`; returning a string rejects.
 * - Runs **after** the `tools/pre-execute` waterfall and **before** the tool body.
 * - **Monotonic**: no guard can turn another guard's rejection back into an allow → mandatory
 *   disabling must use this.
 * - The global layer is checked first, then the scope chain → registering on the **plugin's
 *   top-level ctx** (unscoped) covers all agents (including subagents).
 *
 * Body discipline: Map/Set lookups only, never throw (a throw takes the exception path and
 * subsequent guards stop running).
 * @module dsh-magica-rune/guard
 */

import type { DshContext, ToolExecution } from './shared/dsh.ts'
import type { GuardState } from './state.ts'

/** Parameter name of the `skill` tool (`packages/skill/tool-skill/src/index.ts:81-161`). */
export const SKILL_TOOL_NAME = 'skill'

export function installGuard(ctx: DshContext, state: GuardState): () => void {
  const tools = ctx.get<{ guard: (fn: (exec: ToolExecution) => string | undefined) => () => void }>('tools')
  if (tools === undefined) {
    ctx.logger.warn('[rune] tools service missing; tool gate disabled')
    return () => {}
  }
  return ctx.effect(() => tools.guard((exec) => {
    try {
      const agentId = exec.agent === undefined ? undefined : String(exec.agent.id)

      // ① The **parameter-level** gate for `skill` must come before the "protected early return".
      //    Otherwise, once `skill` is in the nonDisableable list, no individual skill can be disabled.
      if (exec.name === SKILL_TOOL_NAME) {
        const name = (exec.arguments as { name?: unknown } | undefined)?.name
        if (typeof name === 'string' && state.isSkillDenied(agentId, name)) {
          return `ability: skill "${name}" is disabled by settings`
        }
        return undefined
      }

      // ② Protected tools (including the `run_code` hard protection) pass straight through
      if (state.policy.toolProtected(exec.name)) return undefined

      // ③ Tool-name gate
      if (state.denied(agentId, exec.name)) {
        return `ability: tool "${exec.name}" is disabled by settings`
      }
      return undefined
    } catch (error) {
      ctx.logger.warn(`[rune] guard failed: ${String(error)}`)
      return undefined
    }
  }), 'dsh-magica-rune: tool guard')
}
