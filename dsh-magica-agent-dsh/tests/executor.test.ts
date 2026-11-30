import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { ensureAgentExecutors } from '@meiyukichan/dsh-magica-spellbook/agent'
import { apply } from '../src/index.ts'
import { AGENT_ALIASES, AGENT_ID } from '../src/identity.ts'

function fakeCtx(): {
  root: { get(name: string): unknown; provide(name: string, value: unknown): void }
  effect(callback: () => unknown): unknown
} {
  const services = new Map<string, unknown>()
  const root = {
    get: (name: string) => services.get(name),
    provide: (name: string, value: unknown) => { services.set(name, value) },
  }
  return {
    root,
    effect: (callback: () => unknown) => callback(),
  }
}

describe('dsh executor registration', () => {
  it('registers itself under its own id and aliases', () => {
    const ctx = fakeCtx()
    apply(ctx)
    const registry = ensureAgentExecutors(ctx)
    assert.deepEqual(registry.list().map(item => item.id), [AGENT_ID])
    assert.deepEqual(registry.list()[0]?.aliases, [...AGENT_ALIASES])
    assert.equal(registry.require(AGENT_ID).descriptor.label, 'DSH')
    // The short name is resolved by the registry, not by a spellbook constant.
    assert.equal(registry.require('dsh'), registry.require(AGENT_ID))
  })

  it('double-loading the bundle keeps one executor instead of throwing', () => {
    const ctx = fakeCtx()
    apply(ctx)
    const registry = ensureAgentExecutors(ctx)
    const first = registry.require(AGENT_ID)
    apply(ctx)
    assert.equal(registry.require(AGENT_ID), first)
  })
})
