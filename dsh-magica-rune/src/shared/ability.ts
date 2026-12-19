/**
 * Pure data layer for ability config: schema shape, defaults, effective-state computation, and
 * toggle write-back.
 *
 * This file **imports no dsh runtime**, so it can be shared by host, client, and unit tests
 * (the client bundle inlines it as literals; the purity gate does not block same-package relative imports).
 * @module dsh-magica-rune/shared/ability
 */

/** One gate layer: `disabled` = newly disabled in this layer; `enabled` = restores upper-layer disables (relative delta). */
export interface AbilityLayer {
  disabled: string[]
  enabled: string[]
}

/**
 * Read-only view (**used by the host Config side**).
 *
 * schemastery's `.volatile()` infers arrays as `readonly string[]`, while the UI / transform
 * functions need to `push`/`splice` on copies, so two types coexist:
 * - Write side (applyToggle / cloneSettings / components) uses mutable `AbilityLayer`;
 * - Read side (Config declaration, buildEffective, GuardState.sync) uses the read-only version here.
 */
export interface ReadonlyAbilityLayer {
  readonly disabled: readonly string[]
  readonly enabled: readonly string[]
}

/** One ability kind: global layer + per-workspaceId override layers. */
export interface AbilityKindSettings {
  global: AbilityLayer
  workspaces: Record<string, AbilityLayer>
}

/** Read-only view of `AbilityKindSettings`. */
export interface ReadonlyAbilityKindSettings {
  readonly global: ReadonlyAbilityLayer
  readonly workspaces: Readonly<Record<string, ReadonlyAbilityLayer>>
}

/** The two subtrees of the whole config (only tools and skills). */
export interface AbilitySettingsValue {
  tools: AbilityKindSettings
  skills: AbilityKindSettings
}

/** Ability kind identifier (only two). */
export type AbilityKind = 'tools' | 'skills'

/** Scope: global or one workspace. */
export type ScopeKind = 'global' | 'workspace'

/** An empty layer. */
export function emptyLayer(): AbilityLayer {
  return { disabled: [], enabled: [] }
}

/** An empty kind. */
export function emptyKind(): AbilityKindSettings {
  return { global: emptyLayer(), workspaces: {} }
}

/** An empty full config. */
export function emptySettings(): AbilitySettingsValue {
  return { tools: emptyKind(), skills: emptyKind() }
}

/** Fill in an external input that may lack fields (settings values come from the wire, so be defensive). */
export function normalizeKind(raw: unknown): AbilityKindSettings {
  const source = (raw ?? {}) as Partial<AbilityKindSettings>
  return {
    global: normalizeLayer(source.global),
    workspaces: normalizeWorkspaces(source.workspaces),
  }
}

/** Same as above, for the full config. */
export function normalizeSettings(raw: unknown): AbilitySettingsValue {
  const source = (raw ?? {}) as Partial<AbilitySettingsValue>
  return { tools: normalizeKind(source.tools), skills: normalizeKind(source.skills) }
}

function normalizeLayer(raw: unknown): AbilityLayer {
  const source = (raw ?? {}) as Partial<AbilityLayer>
  return {
    disabled: strings(source.disabled),
    enabled: strings(source.enabled),
  }
}

function normalizeWorkspaces(raw: unknown): Record<string, AbilityLayer> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, AbilityLayer> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) out[key] = normalizeLayer(value)
  return out
}

function strings(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  for (const item of raw) if (typeof item === 'string' && item !== '') out.push(item)
  return out
}

/** Whether this layer explicitly mentions this name. */
export function layerMentions(layer: AbilityLayer, name: string): boolean {
  return layer.disabled.includes(name) || layer.enabled.includes(name)
}

/** Get the layer for a scope (returns undefined when the workspace has never been written). */
export function layerFor(kind: AbilityKindSettings, scope: ScopeKind, workspaceId?: string): AbilityLayer | undefined {
  if (scope === 'global') return kind.global
  if (workspaceId === undefined) return undefined
  return kind.workspaces[workspaceId]
}

/**
 * Compute the **effective state** of a name in a scope.
 *
 * When `builtin` matches it is always `builtin` (not editable); otherwise it falls back in the
 * order workspace → global → enabled by default.
 */
export function effectiveState(
  kind: AbilityKindSettings,
  scope: ScopeKind,
  name: string,
  builtin: ReadonlySet<string>,
  workspaceId?: string,
): 'enabled' | 'disabled' | 'builtin' {
  if (builtin.has(name)) return 'builtin'
  const local = layerFor(kind, scope, workspaceId)
  if (local !== undefined) {
    if (local.disabled.includes(name)) return 'disabled'
    if (local.enabled.includes(name)) return 'enabled'
  }
  if (scope === 'global') return 'enabled'
  // Workspace never written → inherit global
  return kind.global.disabled.includes(name) ? 'disabled' : 'enabled'
}

/**
 * Write back one switch click to config (**mutates the given kind in place**).
 *
 * Semantics match the raw design:
 * - global: enabled → push to disabled; disabled → remove from disabled.
 * - workspace: enabled → push to disabled and remove from enabled;
 *              disabled → remove from disabled, and if globally disabled too, push to enabled
 *              (rescue), otherwise clean up the stale entry.
 *
 * @returns Whether anything changed (used to decide whether to persist during optimistic updates)
 */
export function applyToggle(
  kind: AbilityKindSettings,
  scope: ScopeKind,
  name: string,
  builtin: ReadonlySet<string>,
  workspaceId?: string,
): boolean {
  if (builtin.has(name)) return false
  const next = effectiveState(kind, scope, name, builtin, workspaceId)
  if (scope === 'global') {
    if (next === 'enabled') {
      if (!kind.global.disabled.includes(name)) kind.global.disabled.push(name)
      remove(kind.global.enabled, name)
      return true
    }
    remove(kind.global.disabled, name)
    return true
  }
  if (workspaceId === undefined) return false
  const layer = kind.workspaces[workspaceId] ?? { disabled: [], enabled: [] }
  kind.workspaces[workspaceId] = layer
  if (next === 'enabled') {
    if (!layer.disabled.includes(name)) layer.disabled.push(name)
    remove(layer.enabled, name)
    return true
  }
  remove(layer.disabled, name)
  if (kind.global.disabled.includes(name)) {
    if (!layer.enabled.includes(name)) layer.enabled.push(name)
  } else {
    remove(layer.enabled, name)
  }
  return true
}

/** Batch: unless all are enabled, enable all; otherwise disable all. */
export function batchTarget(
  kind: AbilityKindSettings,
  scope: ScopeKind,
  names: readonly string[],
  builtin: ReadonlySet<string>,
  workspaceId?: string,
): boolean {
  const allEnabled = names.every(name => effectiveState(kind, scope, name, builtin, workspaceId) === 'enabled')
  return !allEnabled
}

function remove(list: string[], value: string): void {
  const index = list.indexOf(value)
  if (index >= 0) list.splice(index, 1)
}

/** Deep-copy a config for a snapshot before optimistic updates. */
export function cloneSettings(value: AbilitySettingsValue): AbilitySettingsValue {
  return normalizeSettings(JSON.parse(JSON.stringify(value)))
}
