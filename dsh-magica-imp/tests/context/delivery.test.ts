/**
 * 上下文投递的单测：钉死“只给我们的会话注入、压缩后重推、宿主级监听不炸”。
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { buildContextMessage, installContextDelivery, type ImpContextMessage } from '../../src/host/context/delivery.ts'

interface FakeAgent {
  id: string
  status?: string
  injected: unknown[]
  inject: (message: unknown) => void
}

function fakeCtx(): {
  ctx: unknown
  handlers: Map<string, (...args: unknown[]) => void>
  agents: Map<string, FakeAgent>
  emit: (name: string, ...args: unknown[]) => void
} {
  const handlers = new Map<string, (...args: unknown[]) => void>()
  const agents = new Map<string, FakeAgent>()
  const ctx = {
    on(name: string, handler: (...args: unknown[]) => void) {
      handlers.set(name, handler)
      return () => handlers.delete(name)
    },
    get(name: string) {
      if (name !== 'agents') return undefined
      return { get: (id: string) => agents.get(id) }
    },
  }
  return {
    ctx,
    handlers,
    agents,
    emit: (name, ...args) => handlers.get(name)?.(...args),
  }
}

function agentOf(id: string): FakeAgent {
  const injected: unknown[] = []
  return { id, injected, inject: message => { injected.push(message) } }
}

const persona = (): readonly ImpContextMessage[] => [
  { name: 'imp-qq-persona', text: '<imp_qq_persona>…</imp_qq_persona>' },
  { name: 'imp-qq-protocol', text: '<imp_qq_protocol>…</imp_qq_protocol>' },
]

describe('installContextDelivery', () => {
  it('injects on agent/created for our sessions', () => {
    const { ctx, agents, emit } = fakeCtx()
    const agent = agentOf('s1')
    agents.set('s1', agent)
    const handle = installContextDelivery({ ctx, isOurs: id => id === 's1', build: persona })

    emit('agent/created', { agent: { id: 's1' } })

    assert.equal(agent.injected.length, 2)
    const first = agent.injected[0] as { source: { kind: string } }
    assert.equal(first.source.kind, 'imp-qq-persona')
    handle.dispose()
  })

  it('ignores foreign sessions', () => {
    const { ctx, agents, emit } = fakeCtx()
    const agent = agentOf('other')
    agents.set('other', agent)
    const handle = installContextDelivery({ ctx, isOurs: id => id === 's1', build: persona })

    emit('agent/created', { agent: { id: 'other' } })

    assert.equal(agent.injected.length, 0)
    handle.dispose()
  })

  it('re-injects after compaction/end', () => {
    const { ctx, agents, emit } = fakeCtx()
    const agent = agentOf('s1')
    agents.set('s1', agent)
    const handle = installContextDelivery({ ctx, isOurs: id => id === 's1', build: persona })

    emit('agent/created', { agent: { id: 's1' } })
    emit('session/event', { id: 's1' }, { type: 'compaction/end' })
    assert.equal(agent.injected.length, 4)

    emit('session/event', { id: 's1' }, { type: 'user/message' })
    assert.equal(agent.injected.length, 4)
    handle.dispose()
  })

  it('injects through the agent carried by the agent/created payload', () => {
    const { ctx, emit } = fakeCtx()
    const injected: unknown[] = []
    const events: string[] = []
    const handle = installContextDelivery({
      ctx,
      isOurs: () => true,
      build: persona,
      log: (level, event) => { if (!event.startsWith("context-listen")) events.push(`${level}:${event}`) },
    })
    // 注册表里查不到也没关系：payload 里的 agent 就是活的。
    const payloadAgent = { id: 's1', inject: (message: unknown) => { injected.push(message) } }
    emit('agent/created', { agent: payloadAgent })
    // persona 构建器产出两条（persona + protocol）。
    assert.equal(injected.length, 2)
    assert.deepEqual(events, ['info:context-installed'])
    handle.dispose()
  })

  it('appends through the agent-scoped pre-step waterfall when the agent exposes ctx', async () => {
    const { ctx, emit } = fakeCtx()
    const events: string[] = []
    let listener: ((payload: unknown, next: () => Promise<{ kind: string; messages: unknown[] }>) => Promise<unknown>) | undefined
    const agent = {
      id: 's1',
      inject: () => { throw new Error('inject must not be used when ctx exists') },
      ctx: {
        on(name: string, fn: typeof listener, options?: { prepend?: boolean }) {
          assert.equal(name, 'agent/pre-step')
          assert.deepEqual(options, { prepend: true })
          listener = fn
          return () => { listener = undefined }
        },
      },
    }
    const handle = installContextDelivery({
      ctx,
      isOurs: () => true,
      build: persona,
      log: (level, event) => { if (!event.startsWith("context-listen")) events.push(`${level}:${event}`) },
    })
    emit('agent/created', { agent })
    assert.ok(listener !== undefined, 'pre-step listener installed')
    const decision = await listener!({}, async () => ({ kind: 'accept', messages: [{ role: 'system' }] }))
    // 追加在最后：persona + protocol 两条都排进本次请求的消息末尾。
    assert.equal((decision as { messages: unknown[] }).messages.length, 3)
    assert.equal(events.filter(item => item === 'info:context-queued').length, 1)
    handle.dispose()
  })

  it('refreshes the link table before deciding whether the session is ours', () => {
    const { ctx, agents, emit } = fakeCtx()
    agents.set('s1', agentOf('s1'))
    let known = false
    const events: string[] = []
    const handle = installContextDelivery({
      ctx,
      refresh: () => { known = true },
      isOurs: () => known,
      build: persona,
      log: (level, event) => { if (!event.startsWith("context-listen")) events.push(`${level}:${event}`) },
    })

    // 没有 refresh 的话这里会被判成"不是我们的会话"，第一轮就跑没有 persona。
    emit('agent/created', { agent: { id: 's1' } })
    assert.deepEqual(events, ['info:context-installed'])
    handle.dispose()
  })

  it('logs and skips when the session is offline', () => {
    const { ctx, emit } = fakeCtx()
    const events: string[] = []
    const handle = installContextDelivery({
      ctx,
      isOurs: () => true,
      build: persona,
      log: (level, event) => { if (!event.startsWith("context-listen")) events.push(`${level}:${event}`) },
    })

    emit('agent/created', { agent: { id: 'gone' } })
    assert.deepEqual(events, ['warn:session-missing'])
    handle.dispose()
  })

  it('never throws out of a listener when build fails', () => {
    const { ctx, agents, emit } = fakeCtx()
    agents.set('s1', agentOf('s1'))
    const events: string[] = []
    const handle = installContextDelivery({
      ctx,
      isOurs: () => true,
      build: () => {
        throw new Error('boom')
      },
      log: (_level, event) => {
        if (!event.startsWith('context-listen')) events.push(event)
      },
    })

    assert.doesNotThrow(() => {
      emit('agent/created', { agent: { id: 's1' } })
    })
    assert.deepEqual(events, ['context-render-failed'])
    handle.dispose()
  })

  it('throttles the agent/status fallback', () => {
    const { ctx, agents, emit } = fakeCtx()
    const agent = agentOf('s1')
    agents.set('s1', agent)
    let clock = 1_000_000
    const handle = installContextDelivery({
      ctx,
      isOurs: () => true,
      build: persona,
      now: () => clock,
      statusThrottleMs: 60_000,
    })

    emit('agent/status', { agent: { id: 's1' }, status: 'running' })
    assert.equal(agent.injected.length, 2)

    clock += 1_000
    emit('agent/status', { agent: { id: 's1' }, status: 'running' })
    assert.equal(agent.injected.length, 2)

    clock += 60_000
    emit('agent/status', { agent: { id: 's1' }, status: 'running' })
    assert.equal(agent.injected.length, 4)
    handle.dispose()
  })
})

describe('buildContextMessage', () => {
  it('uses the context name as source kind', () => {
    const message = buildContextMessage({ name: 'imp-qq-persona', text: 'x' }) as {
      source: { kind: string; form: string }
    }
    assert.equal(message.source.kind, 'imp-qq-persona')
    assert.equal(message.source.form, 'snapshot')
  })

  it('requires a summary for notice', () => {
    assert.throws(() => buildContextMessage({ name: 'n', text: 'x', form: 'notice' }))
  })
})
