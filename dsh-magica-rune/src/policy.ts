/**
 * Effective-set computation + list matching (pure functions, no ctx, unit-testable).
 *
 * Two lists (both editable in `cordis.patch.yml`, see src/config.ts):
 * - `builtinDisabled`: off out of the box, and the user's `enabled` **cannot** restore it
 * - `nonDisableable`: never disabled (guard allows / restrict skips / UI does not send it)
 *
 * A list item ending in `*` means **prefix matching** (`sandore_*` has this meaning).
 *
 * "restrict cannot name it" does not need a separate list: `restrict` only denies names that
 * **pass** `toolProtected()`, so a name in `nonDisableable` is never named by restrict — the
 * constraint holds naturally.
 *
 * Merge semantics:
 * ```
 * global = builtin ∪ kind.global.disabled
 *        − { n ∈ kind.global.enabled | n ∉ builtin }
 * for each wsId:
 *   effective(ws) = global ∪ ws.disabled
 *                 − { n ∈ ws.enabled | n ∉ builtin }
 * ```
 * **Filtering of never-disable names is not done in the folding stage** but at query time (the
 * `Policy` predicates), because prefix rules cannot be put into a `Set`, while the folding stage
 * only knows the names in the config.
 * @module dsh-magica-rune/policy
 */

import type { AbilityLayer, ReadonlyAbilityKindSettings, ReadonlyAbilityLayer } from './shared/ability.ts'

/** A folded gate (reflects config only, without the protection lists). */
export interface EffectiveGate {
  global: ReadonlySet<string>
  workspaces: ReadonlyMap<string, ReadonlySet<string>>
}

/** List inputs (from the plugin Config). */
export interface PolicyInput {
  toolBuiltin: readonly string[]
  toolNonDisableable: readonly string[]
  skillNonDisableable: readonly string[]
}

/**
 * Protected names that **cannot be lifted through config**.
 *
 * `run_code` is the PTC presentation transport (not an ability tool): `tools.restrict` throws as
 * soon as it is named (`packages/core/tools/src/index.ts:1111-1112`), and registering a tool with
 * the same name is rejected too (`:1080-1081`). So it is hard-protected in code — even if someone
 * removes it from `nonDisableable`, it stays protected.
 */
export const HARD_RESERVED: ReadonlySet<string> = new Set<string>(['run_code'])

/**
 * Schema defaults — kept consistent with `cordis.patch.yml`.
 *
 * The authoritative source is the **patch** (it is the composition-time base layer); the defaults
 * here only serve as a fallback if the whole field is deleted from the patch. Where the two
 * disagree, the patch wins.
 */
export const DEFAULT_TOOL_BUILTIN_DISABLED: readonly string[] = []
/**
 * Default protected list (kept consistent with `cordis.patch.yml`).
 *
 * Why `subagent` is here: it is registered per agent by `tool-subagent` in its **standing
 * form** (`packages/subagent/tool-subagent/src/index.ts:654-683`: `candidate.ctx.inject(...)`
 * registers the tool in the agent's own ctx), so it lands in the **own-layer** — `tools.view()`
 * does not put own registrations into `restrictableNames` and does not filter them
 * (`packages/core/tools/src/index.ts:1204-1208`), so `restrict` naming it throws
 * `unknown global tool`, and it **cannot be removed from the model's tool list**.
 * Since it cannot be hidden, the ability management page should not offer a switch that
 * "looks disableable but only rejects calls".
 */
export const DEFAULT_TOOL_NON_DISABLEABLE: readonly string[] = ['run_code', 'sandore_*', 'subagent']
export const DEFAULT_SKILL_NON_DISABLEABLE: readonly string[] = [
  'dsh-plugins-principles',
  'sandore-workflow-authoring',
  'cordis-plugin-development',
  'editing-cordis-compositions',
]

/** List matcher. */
export class Policy {
  readonly builtinTool: ReadonlySet<string>
  readonly toolNonDisableable: readonly string[]
  readonly skillNonDisableable: readonly string[]

  constructor(input: PolicyInput) {
    this.builtinTool = new Set(input.toolBuiltin)
    this.toolNonDisableable = [...input.toolNonDisableable]
    this.skillNonDisableable = [...input.skillNonDisableable]
  }

  /** Whether this tool is **never disabled** (also means restrict never names it and the UI never sends it). */
  toolProtected(name: string): boolean {
    if (HARD_RESERVED.has(name)) return true
    return matches(this.toolNonDisableable, name)
  }

  /** Whether this skill is never disabled. */
  skillProtected(name: string): boolean {
    return matches(this.skillNonDisableable, name)
  }

  /** Built-in disabled (off out of the box; `enabled` cannot restore it). */
  isBuiltinDisabled(name: string): boolean {
    return this.builtinTool.has(name)
  }
}

/** Trailing `*` = prefix match; otherwise exact match. */
export function matches(patterns: readonly string[], name: string): boolean {
  for (const pattern of patterns) {
    if (pattern === name) return true
    if (pattern.endsWith('*') && name.startsWith(pattern.slice(0, -1))) return true
  }
  return false
}

/** Fold a kind config into an `EffectiveGate` (handles built-in disabled and user overrides only). */
export function buildEffective(kind: ReadonlyAbilityKindSettings, builtin: ReadonlySet<string>): EffectiveGate {
  const global = mergeLayer(builtin, kind.global, builtin)
  const workspaces = new Map<string, ReadonlySet<string>>()
  for (const [workspaceId, layer] of Object.entries(kind.workspaces)) {
    workspaces.set(workspaceId, mergeLayer(global, layer, builtin))
  }
  return { global, workspaces }
}

/** Empty gate (the initial value before config arrives). */
export function emptyGate(): EffectiveGate {
  return { global: new Set<string>(), workspaces: new Map<string, ReadonlySet<string>>() }
}

function mergeLayer(base: ReadonlySet<string>, layer: ReadonlyAbilityLayer, builtin: ReadonlySet<string>): Set<string> {
  const next = new Set(base)
  for (const name of layer.disabled) next.add(name)
  for (const name of layer.enabled) {
    // A built-in disabled item cannot be "rescued" by a workspace
    if (builtin.has(name)) continue
    next.delete(name)
  }
  return next
}
/**
 * Apply `tools.restrict` with per-name fallback and return the names that **cannot be hidden**.
 *
 * Why not pass the whole batch at once: `restrict({ deny })` **throws for the whole batch** if
 * even one name is not in `view(scope).restrictableNames` (`tools/src/index.ts:1114-1118`), and
 * that set contains only names from "inherited layers" — tools registered in the agent's own
 * layer (per-agent registrations such as `subagent` and `subagent_fork`) are not in it; they are
 * visible to the model but cannot be removed by restrict. A whole-batch call is therefore poisoned
 * by one bad name and gives up even the ones that could be hidden.
 *
 * Strategy: try the whole batch first (the common case succeeds in one call with one restriction),
 * and retry per name on failure. Names that cannot be hidden are returned so the caller can log
 * them — guard still rejects them at execution time.
 * @param restrict - Thin wrapper that actually calls `tools.restrict` (injected for unit tests)
 * @param names - Target deny list
 * @returns Names that cannot be restricted (already covered by guard)
 */
export function restrictWithFallback(
  restrict: (names: string[]) => void,
  names: readonly string[],
): string[] {
  if (names.length === 0) return []
  try {
    restrict([...names])
    return []
  } catch {
    // Whole batch rejected: retry per name, hiding as many as possible
  }
  const skipped: string[] = []
  for (const name of names) {
    try {
      restrict([name])
    } catch {
      skipped.push(name)
    }
  }
  return skipped
}
/**
 * How the system prompt should explain tools that are "cannot hide, only reject".
 *
 * This is the design's third fallback layer: `tools.restrict` cannot remove tools registered in
 * the agent's own layer (`view()` does not filter the own layer), so guard rejects them at
 * execution time, but the model still sees the tool definition and wastes a round. This notice
 * follows the tool descriptions and explicitly says not to call them.
 * @param names - Disabled tool names that could not be restricted this time
 * @returns Notice text; empty string when there are no names (the caller then skips injection)
 */
export function disabledToolsNotice(names: readonly string[]): string {
  if (names.length === 0) return ''
  return 'The following tools are disabled by settings and cannot be removed from the tool list: '
    + `${[...names].join(', ')}. Do not call them: every call is rejected before execution. `
    + 'If you need one of them, ask the user to enable it in Settings → 能力管理.'
}
/**
 * Pick the entries from the deny list that **can be named to `tools.restrict`**.
 *
 * `universe` must be the **full snapshot before restrict** (`state.internalTools`), not the live
 * view from `tools.schemas(agent)`: the old mask's `dispose()` is asynchronous and is usually
 * still in effect at refresh time, so tools hidden in the previous round are missing from the
 * live view; the intersection would drop them and the new mask would not contain them — the
 * symptom is "disable category A, then category B, and A comes back".
 * @param denied - Target deny list (protected names already removed)
 * @param universe - Full set of restrict-free tool names
 * @returns The nameable subset, preserving the order of denied
 */
export function knownDenied(
  denied: readonly string[],
  universe: ReadonlySet<string>,
): string[] {
  return denied.filter(name => universe.has(name))
}