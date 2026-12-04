import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { IntegrationRegistry, type ImpIntegration } from '../../src/host/imp/integrations/registry.ts'

function integration(overrides: Partial<ImpIntegration> = {}): ImpIntegration {
  return {
    id: 'lark',
    label: { zh: '飞书', en: 'Lark' },
    description: { zh: '飞书助手' },
    capabilities: ['p2p', 'group'],
    async status() { return { state: 'ready' as const } },
    async listAccounts() { return [{ id: 'cli_a', label: 'DSH' }] },
    ...overrides,
  }
}

describe('IntegrationRegistry', () => {
  it('registers and disposes', () => {
    const registry = new IntegrationRegistry()
    const dispose = registry.register(integration())
    assert.ok(dispose !== undefined)
    assert.equal(registry.size, 1)
    dispose?.()
    assert.equal(registry.size, 0)
  })

  it('rejects invalid or duplicate ids', () => {
    const registry = new IntegrationRegistry()
    assert.equal(registry.register(integration({ id: 'Bad Id' })), undefined)
    assert.ok(registry.register(integration()) !== undefined)
    assert.equal(registry.register(integration()), undefined)
  })

  it('lists sorted by id', () => {
    const registry = new IntegrationRegistry()
    registry.register(integration({ id: 'zeta' }))
    registry.register(integration({ id: 'alpha' }))
    assert.deepEqual(registry.list().map(item => item.id), ['alpha', 'zeta'])
  })
})
