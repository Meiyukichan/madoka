import test from 'node:test'
import assert from 'node:assert/strict'

import { ContextReinjector, type PreStepDecision, type ReinjectEntry } from '../../src/host/context/reinject.ts'

const entries: readonly ReinjectEntry[] = [
  { name: 'imp-lark-persona', text: '<persona/>', form: 'instructions' },
  { name: 'imp-lark-protocol', text: '<protocol/>', form: 'instructions' },
]

/** 假 agent ctx：记录 `agent/pre-step` 监听，可手动触发一次 step。 */
function make(options: { ours?: boolean } = {}) {
  const logs: string[] = []
  const listeners: Array<(payload: unknown, next: () => Promise<PreStepDecision>) => Promise<PreStepDecision>> = []
  const reinjector = new ContextReinjector({
    routeOf: sessionId => (options.ours === false ? undefined : { appId: 'app-1', trackId: sessionId }),
    render: () => entries,
    agentOf: () => ({
      ctx: {
        on: (name, listener, opts) => {
          assert.equal(name, 'agent/pre-step')
          assert.deepEqual(opts, { prepend: true })
          listeners.push(listener)
          return () => { listeners.splice(listeners.indexOf(listener), 1) }
        },
      },
    }),
    log: (level, event) => { logs.push(`${level}:${event}`) },
  })
  return { reinjector, logs, listeners }
}

test('agent-created 注册 agent/pre-step 监听，且每会话一次', () => {
  const { reinjector, listeners } = make()
  assert.equal(reinjector.onAgentCreated('s-1'), true)
  assert.equal(reinjector.onAgentCreated('s-1'), false)
  assert.equal(listeners.length, 1)
})

test('step 决策里追加三条具名上下文消息（kind = section 名）', async () => {
  const { reinjector, listeners } = make()
  reinjector.onAgentCreated('s-1')
  const decision = await listeners[0]!({}, async () => ({ kind: 'continue', messages: [{ id: 'base' }] }))
  const messages = (decision.messages ?? []) as Array<{ id?: string; source?: { kind: string; form: string } }>
  assert.equal(messages.length, 3)
  assert.equal(messages[0]?.id, 'base')
  assert.deepEqual(messages.slice(1).map(m => m.source?.kind), ['imp-lark-persona', 'imp-lark-protocol'])
  assert.deepEqual(messages.slice(1).map(m => m.source?.form), ['snapshot', 'snapshot'])
})

test('被 reject 的 step 不消费上下文，留给下一个 step', async () => {
  const { reinjector, listeners } = make()
  reinjector.onAgentCreated('s-1')
  const rejected = await listeners[0]!({}, async () => ({ kind: 'reject' }))
  assert.equal((rejected.messages ?? []).length, 0)
  const next = await listeners[0]!({}, async () => ({ kind: 'continue', messages: [] }))
  assert.equal((next.messages ?? []).length, 2)
})

test('不是我们的会话一律不投', () => {
  const { reinjector, listeners } = make({ ours: false })
  assert.equal(reinjector.onAgentCreated('s-x'), false)
  assert.equal(listeners.length, 0)
})

test('每次压缩都能再投一次', () => {
  const { reinjector, listeners } = make()
  assert.equal(reinjector.onCompaction('s-1'), true)
  assert.equal(reinjector.onCompaction('s-1'), true)
  assert.equal(listeners.length, 2)
})
