import test from 'node:test'
import assert from 'node:assert/strict'

import { ContextReinjector, type ReinjectEntry } from '../../src/host/context/reinject.ts'

const entries: readonly ReinjectEntry[] = [
  { name: 'imp-lark-persona', text: '<persona/>', form: 'instructions' },
  { name: 'imp-lark-protocol', text: '<protocol/>', form: 'instructions' },
]

function make(options: { inject?: boolean; ours?: boolean } = {}) {
  const calls: string[][] = []
  const logs: string[] = []
  const reinjector = new ContextReinjector({
    routeOf: sessionId => (options.ours === false ? undefined : { appId: 'app-1', trackId: sessionId }),
    render: () => entries,
    agentOf: () => ({ injectContext: list => {
      calls.push(list.map(entry => entry.name))
      return options.inject ?? true
    } }),
    log: (level, event) => { logs.push(`${level}:${event}`) },
  })
  return { reinjector, calls, logs }
}

test('agent-created 每会话只重投一次', () => {
  const { reinjector, calls } = make()
  assert.equal(reinjector.onAgentCreated('s-1'), true)
  assert.equal(reinjector.onAgentCreated('s-1'), false)
  assert.deepEqual(calls, [['imp-lark-persona', 'imp-lark-protocol']])
})

test('每次压缩都能再重投一次', () => {
  const { reinjector, calls } = make()
  assert.equal(reinjector.onCompaction('s-1'), true)
  assert.equal(reinjector.onCompaction('s-1'), true)
  assert.equal(calls.length, 2)
})

test('不是我们的会话一律不投', () => {
  const { reinjector, calls } = make({ ours: false })
  assert.equal(reinjector.onAgentCreated('s-x'), false)
  assert.equal(calls.length, 0)
})

test('注入被拒时不记账，下次还能再试', () => {
  const { reinjector, calls, logs } = make({ inject: false })
  assert.equal(reinjector.onAgentCreated('s-1'), false)
  assert.ok(logs.includes('info:context-reinject-deferred'))
  assert.equal(calls.length, 1)
  assert.equal(reinjector.onAgentCreated('s-1'), false)
  assert.equal(calls.length, 2)
})
