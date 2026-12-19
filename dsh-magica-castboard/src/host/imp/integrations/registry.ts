/**
 * Integrator registry: platform plugins register their "client" with imp (for the settings page).
 *
 * imp only knows the "integrator → account → status" abstraction, not platform chat ids.
 *
 * @module dsh-magica-castboard/host/imp/integrations/registry
 */
export interface LocalizedText {
  readonly zh: string
  readonly en?: string
}

export interface ImpIntegrationAccount {
  readonly id: string
  readonly label: string
  readonly detail?: string
}

export interface ImpIntegration {
  readonly id: string
  readonly label: LocalizedText
  readonly description: LocalizedText
  readonly capabilities: readonly string[]
  status(): Promise<{ state: 'ready' | 'degraded' | 'error'; detail?: string }>
  listAccounts(): Promise<readonly ImpIntegrationAccount[]>
}

const ID = /^[a-z0-9][a-z0-9-]{0,31}$/

export class IntegrationRegistry {
  private readonly items = new Map<string, ImpIntegration>()

  register(integration: ImpIntegration): (() => void) | undefined {
    if (!ID.test(integration.id)) return undefined
    if (this.items.has(integration.id)) return undefined
    this.items.set(integration.id, integration)
    return () => {
      if (this.items.get(integration.id) === integration) this.items.delete(integration.id)
    }
  }

  get(id: string): ImpIntegration | undefined {
    return this.items.get(id)
  }

  list(): readonly ImpIntegration[] {
    return [...this.items.values()].sort((a, b) => a.id.localeCompare(b.id))
  }

  get size(): number {
    return this.items.size
  }
}
