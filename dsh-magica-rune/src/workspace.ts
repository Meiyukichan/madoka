/**
 * Workspace index: `agent/created` → `Map<agentId, workspaceId>`.
 *
 * Resolution uses the 0.2 native API `workspaceRegistry.resolveByPath()`
 * (`packages/workspace/workspace/src/index.ts:493-506`), which normalizes via `fs.realpath`
 * internally, so there is no need to hand-roll `realpathSync` + case normalization.
 *
 * Two invariants:
 * - The mapping is **overwritten by the resolution result**: `set` when resolution succeeds, and
 *   `delete` when it does not (`cwd` empty / registry not ready / `realpath` throws / not a
 *   registered workspace root); only `agent/disposed` clears unconditionally.
 *   When resolution fails, `state.workspaceOf` returns undefined and the gate and restrict
 *   **fall back to the global layer** — this is intended (sessions outside workspace roots do
 *   not get workspace-level policy), not data loss.
 * - Handlers never throw: `agent/created` is a serial listener, and a throw makes agent creation fail.
 * @module dsh-magica-rune/workspace
 */

import { normalize } from 'node:path'
import type { DshContext, DshWorkspaceRegistry, AgentCreatedPayload, AgentDisposedPayload } from './shared/dsh.ts'
import type { GuardState } from './state.ts'

/** Pure string normalization (no filesystem access; physical canon is solely owned by the dsh registry). */
export function normalizeProjectPath(input: string): string {
  const normalized = normalize(input)
  if (normalized.length > 1 && (normalized.endsWith('\\') || normalized.endsWith('/'))) {
    return normalized.slice(0, -1)
  }
  return normalized
}

/**
 * Resolve a workspaceId from cwd.
 * Missing registry → undefined (headless / test deployments degrade to "global only").
 * When the path does not exist, `resolveByPath` rejects → swallowed here, returning undefined.
 */
export async function resolveWorkspaceId(ctx: DshContext, cwd: string): Promise<string | undefined> {
  if (cwd === '') return undefined
  const registry = ctx.get<DshWorkspaceRegistry>('workspaceRegistry')
  if (registry === undefined) return undefined
  try {
    const workspace = await registry.resolveByPath(normalizeProjectPath(cwd))
    return workspace?.id
  } catch {
    return undefined
  }
}

/**
 * Install the workspace index.
 *
 * ⚠️ Two rules that must be followed:
 * 1. The `agent/created` payload is an **object** `{ agent, source, signal }` and must be
 *    destructured; getting it wrong makes `agent.id` undefined and workspace policy silently
 *    stop working.
 * 2. Handlers **never throw**: `agent/created` is a serial listener, and a throw makes agent
 *    creation fail.
 */

export function installWorkspaceIndex(ctx: DshContext, state: GuardState): () => void {
  return ctx.effect(() => {
    const offCreated = ctx.on('agent/created', async (...args: unknown[]) => {
      const payload = args[0] as AgentCreatedPayload
      const agent = payload?.agent
      if (agent === undefined) return
      const agentId = String(agent.id)
      try {
        const cwd = agent.session.header.cwd
        const workspaceId = cwd === undefined || cwd === '' ? undefined : await resolveWorkspaceId(ctx, cwd)
        if (workspaceId === undefined) state.agentWorkspace.delete(agentId)
        else state.agentWorkspace.set(agentId, workspaceId)
      } catch (error) {
        state.agentWorkspace.delete(agentId)
        ctx.logger.warn(`[rune] workspace resolve failed for agent ${agentId}: ${String(error)}`)
      }
    })
    const offDisposed = ctx.on('agent/disposed', (...args: unknown[]) => {
      const payload = args[0] as AgentDisposedPayload
      if (payload?.agent !== undefined) state.agentWorkspace.delete(String(payload.agent.id))
    })
    return () => { offCreated(); offDisposed() }
  }, 'dsh-magica-rune: workspace index')
}
