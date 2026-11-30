import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  AgentExecutorRegistry,
  AgentRegistryError,
  ensureAgentExecutor,
  ensureAgentExecutors,
  getAgentExecutor,
  registerAgentExecutor,
  type AgentExecutor,
} from '../../src/agent/index.ts'

/** The registry carries no agent list: ids/aliases come from the plugins themselves. */
const DSH_ID = '@meiyukichan/dsh-magica-agent-dsh'

function fakeCtx(): { root: { get(name: string): unknown; provide(name: string, value: unknown): void } } {
  const services = new Map<string, unknown>()
  const root = {
    get: (name: string) => services.get(name),
    provide: (name: string, value: unknown) => { services.set(name, value) },
  }
  return { root }
}

function executor(id: string, aliases?: readonly string[]): AgentExecutor {
  return {
    descriptor: { id, label: id, capabilities: {}, ...(aliases === undefined ? {} : { aliases }) },
  } as unknown as AgentExecutor
}

describe('AgentExecutorRegistry', () => {
  it('process registry is created on root and reused', () => {
    const ctx = fakeCtx()
    const first = ensureAgentExecutors(ctx)
    const second = ensureAgentExecutors(ctx)
    assert.equal(first, second)
    assert.equal((ctx.root.get('agentExecutors') as unknown), first)
  })

  it('refuses to create a per-plugin registry without ctx.root', () => {
    assert.throws(
      () => ensureAgentExecutors({ get: () => undefined, provide: () => undefined }),
      /requires a Cordis context with ctx.root/,
    )
  })

  it('child contexts sharing one root share one registry map', () => {
    const ctx = fakeCtx()
    const childA = { root: ctx.root }
    const childB = { root: ctx.root }
    const first = ensureAgentExecutors(childA)
    const second = ensureAgentExecutors(childB)
    assert.equal(first, second)
    assert.equal(first, ensureAgentExecutors(ctx))
  })

  it('different roots have isolated registries', () => {
    const a = ensureAgentExecutors(fakeCtx())
    const b = ensureAgentExecutors(fakeCtx())
    assert.notEqual(a, b)
  })

  it('register keeps the same executor and creates no second instance', () => {
    const ctx = fakeCtx()
    const one = executor(DSH_ID, ['dsh'])
    const dispose = registerAgentExecutor(ctx, {
      descriptor: one.descriptor,
      source: 'test',
      executor: one,
    })
    assert.equal(getAgentExecutor(ctx, DSH_ID), one)
    dispose()
    assert.throws(() => getAgentExecutor(ctx, DSH_ID), AgentRegistryError)
  })

  it('resolves a declared alias to the canonical id', () => {
    const ctx = fakeCtx()
    const one = executor(DSH_ID, ['dsh'])
    registerAgentExecutor(ctx, { descriptor: one.descriptor, source: 'test', executor: one })
    assert.equal(getAgentExecutor(ctx, 'dsh'), one)
    const resolution = ensureAgentExecutor(ctx, 'dsh')
    assert.equal(resolution.actual, DSH_ID)
    assert.equal(resolution.requested, 'dsh')
    assert.equal(resolution.fellBack, false)
  })

  it('duplicate id fails loudly', () => {
    const registry = new AgentExecutorRegistry()
    const one = executor('a')
    registry.register({ descriptor: one.descriptor, source: 'one', executor: one })
    assert.throws(
      () => registry.register({ descriptor: one.descriptor, source: 'two', executor: one }),
      /already registered by one/,
    )
  })

  it('duplicate alias fails loudly', () => {
    const registry = new AgentExecutorRegistry()
    registry.register({ descriptor: executor('a', ['x']).descriptor, source: 'a', executor: executor('a') })
    assert.throws(
      () => registry.register({ descriptor: executor('b', ['x']).descriptor, source: 'b', executor: executor('b') }),
      /alias "x".*already taken/,
    )
  })

  it('disposing a registration releases its alias', () => {
    const registry = new AgentExecutorRegistry()
    const dispose = registry.register({
      descriptor: executor('a', ['x']).descriptor,
      source: 'a',
      executor: executor('a'),
    })
    dispose()
    assert.equal(registry.has('x'), false)
    assert.doesNotThrow(() => registry.register({
      descriptor: executor('b', ['x']).descriptor,
      source: 'b',
      executor: executor('b'),
    }))
  })

  it('ensure falls back only when requested is absent', () => {
    const ctx = fakeCtx()
    const dsh = executor(DSH_ID, ['dsh'])
    registerAgentExecutor(ctx, { descriptor: dsh.descriptor, source: 'test', executor: dsh })
    const resolution = ensureAgentExecutor(ctx, 'claude', 'dsh')
    assert.equal(resolution.actual, DSH_ID)
    assert.equal(resolution.fellBack, true)
    assert.equal(resolution.executor, dsh)
    assert.throws(() => ensureAgentExecutor(ctx, 'claude', 'nope'), AgentRegistryError)
  })
})
