/**
 * Gate state: the single data source shared by the guard / restrict / skill-shadowing hot paths.
 *
 * Constraints:
 * - **Zero I/O**, O(1), never throws (guard body discipline).
 * - `sync()` only replaces fields, **not the instance**, so guard closures never need remounting.
 * @module dsh-magica-rune/state
 */

import type { ReadonlyAbilityKindSettings } from './shared/ability.ts'
import type { SkillSummary } from './shared/dsh.ts'
import { Policy, buildEffective, emptyGate, type EffectiveGate } from './policy.ts'

/** One tool row in the catalog. */
export interface ToolCatalogEntry {
  name: string
  description: string
}

/** One skill row in the catalog. */
export interface SkillCatalogEntry {
  name: string
  description: string
  source?: string
}

/** Input to `sync()`: the config snapshot. */
export interface StateInput {
  tools: ReadonlyAbilityKindSettings
  skills: ReadonlyAbilityKindSettings
  builtinDisabled: readonly string[]
  nonDisableable: readonly string[]
  skillNonDisableable: readonly string[]
}

export class GuardState {
  /** List matcher (`run_code`'s hard protection lives inside Policy, independent of config). */
  policy: Policy = new Policy({
    toolBuiltin: [], toolNonDisableable: [], skillNonDisableable: [],
  })

  /** Tool gate (reflects config only; protection lists are filtered at query time). */
  gate: EffectiveGate = emptyGate()
  /** Skill gate (no built-in disabled items). */
  skillGate: EffectiveGate = emptyGate()

  /** agentId(string) → workspaceId. Written only by workspace.ts on agent/created. */
  /** Nudge threshold (in memory): a click on the settings page takes effect immediately; persistence is asynchronous. */
  nudgeEvery = 15

  readonly agentWorkspace = new Map<string, string>()
  /** Full tool snapshot before restrict; **grow-only**, so disabled tools stay visible in the UI. */
  readonly internalTools = new Map<string, ToolCatalogEntry>()
  /** Cache of original skill descriptions before shadowing; also grow-only. */
  readonly skillDescCache = new Map<string, SkillCatalogEntry>()

  /** Rebuild the lists and both gates on config change. */
  sync(input: StateInput): void {
    this.policy = new Policy({
      toolBuiltin: input.builtinDisabled,
      toolNonDisableable: input.nonDisableable,
      skillNonDisableable: input.skillNonDisableable,
    })
    this.gate = buildEffective(input.tools, this.policy.builtinTool)
    this.skillGate = buildEffective(input.skills, new Set<string>())
  }

  /** Tool catalog (grow-only, updating descriptions when they change). */
  updateInternalTools(entries: readonly { name: string; description?: string }[]): void {
    for (const entry of entries) {
      const description = entry.description ?? ''
      const previous = this.internalTools.get(entry.name)
      if (previous === undefined || previous.description !== description) {
        this.internalTools.set(entry.name, { name: entry.name, description })
      }
    }
  }

  /** Cache original skill descriptions (grow-only). */
  updateSkillDesc(entries: readonly SkillSummary[]): void {
    for (const entry of entries) {
      if (this.skillDescCache.has(entry.name)) continue
      this.skillDescCache.set(entry.name, {
        name: entry.name,
        description: entry.description ?? '',
        ...(entry.source === undefined ? {} : { source: entry.source }),
      })
    }
  }

  /** Guard hot path: whether this agent disables this **tool name**. Protected names are always false. */
  denied(agentId: string | undefined, name: string): boolean {
    if (this.policy.toolProtected(name)) return false
    return resolve(this.gate, this.workspaceOf(agentId)).has(name)
  }

  /** Guard hot path: whether this agent disables this **skill name**. Protected names are always false. */
  isSkillDenied(agentId: string | undefined, name: string): boolean {
    if (this.policy.skillProtected(name)) return false
    return resolve(this.skillGate, this.workspaceOf(agentId)).has(name)
  }

  /** For restrict: this agent's currently effective tool deny set that is **allowed to be restricted**. */
  restrictableNamesFor(agentId: string | undefined): string[] {
    const names: string[] = []
    for (const name of resolve(this.gate, this.workspaceOf(agentId))) {
      if (this.policy.toolProtected(name)) continue
      names.push(name)
    }
    return names
  }

  /** For assemble filtering: this agent's currently effective tool deny set (same source as restrict). */
  effectiveNamesFor(agentId: string | undefined): ReadonlySet<string> {
    return new Set(this.restrictableNamesFor(agentId))
  }

  /** For skill shadowing: this agent's currently effective skill deny set. */
  effectiveSkillNames(agentId: string | undefined): string[] {
    const names: string[] = []
    for (const name of resolve(this.skillGate, this.workspaceOf(agentId))) {
      if (this.policy.skillProtected(name)) continue
      names.push(name)
    }
    return names
  }

  /**
   * All tool names **disabled** in config (global ∪ every workspace).
   *
   * Purpose: a fallback for the catalog API. On 0.2.1 the plugin remounts when config is written;
   * after a remount the `internalTools` snapshot is empty and `tools.schemas()` is already a
   * **restricted view** — disabled names cannot be seen. Without this fallback, after the user
   * disables a tool in the UI it **disappears from the list** and can never be clicked back.
   */
  allDeniedNames(): string[] {
    const names = new Set<string>(resolve(this.gate, undefined))
    for (const workspaceId of this.gate.workspaces.keys()) {
      for (const name of resolve(this.gate, workspaceId)) names.add(name)
    }
    return [...names]
  }
  private workspaceOf(agentId: string | undefined): string | undefined {
    return agentId === undefined ? undefined : this.agentWorkspace.get(agentId)
  }
}

function resolve(gate: EffectiveGate, workspaceId: string | undefined): ReadonlySet<string> {
  if (workspaceId === undefined) return gate.global
  return gate.workspaces.get(workspaceId) ?? gate.global
}
