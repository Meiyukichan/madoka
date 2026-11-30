/**
 * Process-level agent registry.
 *
 * The service lives on the Cordis root context (`ctx.root`), so it is shared by
 * every plugin in the DSH process even when spellbook is bundled more than once.
 * It stores executor references owned by agent plugins; it never constructs one.
 *
 * @module dsh-magica-spellbook/agent/registry
 */
import {
  type AgentAlias,
  type AgentDescriptor,
  type AgentExecutor,
  type AgentId,
  type AgentRegistration,
  type AgentResolution,
} from './contract.ts'

export const AGENT_EXECUTORS_SERVICE = 'agentExecutors'

interface ContextLike {
  readonly root?: ContextLike
  get(name: string): unknown
  provide(name: string, value: unknown): unknown
}

export class AgentRegistryError extends Error {
  readonly code = 'agent_registry'
  constructor(message: string) {
    super(message)
    this.name = 'AgentRegistryError'
  }
}

export class AgentExecutorRegistry {
  private readonly registrations = new Map<AgentId, AgentRegistration>()
  /** Alias → canonical id. Populated by each plugin's own descriptor. */
  private readonly aliases = new Map<AgentAlias, AgentId>()

  register(registration: AgentRegistration): () => void {
    const { descriptor, source, executor } = registration
    const id = descriptor.id.trim()
    if (id === '') throw new AgentRegistryError('agent id must not be empty')
    const existing = this.registrations.get(id)
    if (existing !== undefined) {
      throw new AgentRegistryError(
        `agent "${id}" is already registered by ${existing.source}`,
      )
    }
    const claimed = (descriptor.aliases ?? []).map(alias => alias.trim()).filter(alias => alias !== '')
    for (const alias of claimed) {
      const owner = this.aliases.get(alias)
      if (owner !== undefined || this.registrations.has(alias)) {
        throw new AgentRegistryError(
          `agent alias "${alias}" (from "${id}") is already taken by ${owner ?? alias}`,
        )
      }
    }
    this.registrations.set(id, registration)
    for (const alias of claimed) this.aliases.set(alias, id)
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      if (this.registrations.get(id) === registration) {
        this.registrations.delete(id)
        for (const alias of claimed) {
          if (this.aliases.get(alias) === id) this.aliases.delete(alias)
        }
      }
      void executor
      void source
    }
  }

  /** Resolve a canonical id or an alias to the canonical id. */
  private canonical(idOrAlias: AgentId): AgentId | undefined {
    if (this.registrations.has(idOrAlias)) return idOrAlias
    return this.aliases.get(idOrAlias)
  }

  /** Canonical id for an id-or-alias (`undefined` when unknown). */
  idOf(idOrAlias: AgentId): AgentId | undefined {
    return this.canonical(idOrAlias)
  }

  has(idOrAlias: AgentId): boolean {
    return this.canonical(idOrAlias) !== undefined
  }

  list(): readonly AgentDescriptor[] {
    return [...this.registrations.values()].map(entry => entry.descriptor)
  }

  get(idOrAlias: AgentId): AgentExecutor | undefined {
    const id = this.canonical(idOrAlias)
    return id === undefined ? undefined : this.registrations.get(id)?.executor
  }

  require(idOrAlias: AgentId): AgentExecutor {
    const executor = this.get(idOrAlias)
    if (executor === undefined) {
      const installed = this.list()
        .map(entry => (entry.aliases === undefined || entry.aliases.length === 0
          ? entry.id
          : `${entry.id} (${entry.aliases.join(', ')})`))
        .join(', ')
      throw new AgentRegistryError(
        `agent "${idOrAlias}" is not registered; installed agents: ${installed === '' ? '(none)' : installed}`,
      )
    }
    return executor
  }
}

function rootOf(ctx: unknown): ContextLike {
  const candidate = ctx as Partial<ContextLike> | null
  if (candidate === null || candidate.root === undefined) {
    throw new AgentRegistryError(
      'agentExecutors requires a Cordis context with ctx.root; refusing to create a per-plugin registry',
    )
  }
  return candidate.root
}

export function ensureAgentExecutors(ctx: unknown): AgentExecutorRegistry {
  const root = rootOf(ctx)
  const existing = root.get(AGENT_EXECUTORS_SERVICE)
  if (existing !== undefined) return existing as AgentExecutorRegistry
  const registry = new AgentExecutorRegistry()
  root.provide(AGENT_EXECUTORS_SERVICE, registry)
  return registry
}

export function registerAgentExecutor(ctx: unknown, registration: AgentRegistration): () => void {
  return ensureAgentExecutors(ctx).register(registration)
}

export function getAgentExecutor(ctx: unknown, id: AgentId): AgentExecutor {
  return ensureAgentExecutors(ctx).require(id)
}

export function ensureAgentExecutor(
  ctx: unknown,
  requested: AgentId,
  fallback?: AgentId,
): AgentResolution {
  const registry = ensureAgentExecutors(ctx)
  const direct = registry.get(requested)
  if (direct !== undefined) {
    // `actual` is always the canonical id: the caller may have asked by alias.
    return { requested, actual: registry.idOf(requested) ?? requested, executor: direct, fellBack: false }
  }
  if (fallback !== undefined) {
    const fallbackExecutor = registry.get(fallback)
    if (fallbackExecutor !== undefined) {
      return {
        requested,
        actual: registry.idOf(fallback) ?? fallback,
        executor: fallbackExecutor,
        fellBack: true,
      }
    }
  }
  // Keep the same diagnostic shape as require(), but mention the requested and fallback.
  const installed = registry.list().map(entry => entry.id).join(', ')
  const suffix = fallback === undefined ? '' : `; fallback "${fallback}" is not registered either`
  throw new AgentRegistryError(
    `agent "${requested}" is not registered; installed agents: ${installed === '' ? '(none)' : installed}${suffix}`,
  )
}

export function listAgentExecutors(ctx: unknown): readonly AgentDescriptor[] {
  return ensureAgentExecutors(ctx).list()
}
