/**
 * Assistant session context injection (tier ③): deliver once when the session appears, reinject
 * once after compaction, and only for our own sessions.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  ContextReinjector,
  type DeliveryEntry,
  type PreStepDecision,
} from '../../../src/host/imp/context/reinject.ts'

const entries: readonly DeliveryEntry[] = [
  { name: 'imp-lark-persona', text: '<persona/>' },
  { name: 'imp-lark-protocol', text: '<protocol/>' },
]

/** Fake agent scope: records `agent/pre-step` and `session/event` listeners and can be triggered manually. */
function make(options: { ours?: boolean; history?: readonly string[] } = {}) {
  const logs: string[] = []
  const preSteps: Array<(payload: unknown, next: () => Promise<PreStepDecision>) => Promise<PreStepDecision>> = []
  const sessionEvents: Array<(session: unknown, event: unknown) => void> = []
  const ctx = {
    on: (name: string, listener: (payload: unknown, next: () => Promise<PreStepDecision>) => Promise<PreStepDecision>, opts?: { prepend?: boolean }) => {
      if (name === 'agent/pre-step') {
        assert.deepEqual(opts, { prepend: true })
        preSteps.push(listener)
        return () => { preSteps.splice(preSteps.indexOf(listener), 1) }
      }
      assert.equal(name, 'session/event')
      sessionEvents.push(listener as never)
      return () => { sessionEvents.splice(sessionEvents.indexOf(listener as never), 1) }
    },
  }
  // Context messages already present in history (to simulate "history survives plugin reload / DSH restart").
  const history = (options.history ?? []).map(kind => ({
    type: 'user/message',
    data: { source: { kind, form: 'snapshot' } },
  }))
  const reinjector = new ContextReinjector({
    routeOf: sessionId => (options.ours === false ? undefined : { appId: 'app-1', trackId: sessionId }),
    render: () => entries,
    agentOf: () => ({ ctx, session: { snapshotEvents: () => history } }),
    log: (level, event) => { logs.push(`${level}:${event}`) },
  })
  return { reinjector, logs, preSteps, sessionEvents }
}

const continueStep = async (): Promise<PreStepDecision> => ({ kind: 'continue', messages: [] })

test('会话出现时投一次：两条上下文各一条消息', async () => {
  const { reinjector, logs, preSteps } = make()
  assert.equal(reinjector.attach('s-1'), true)
  assert.equal(preSteps.length, 1, '每个会话只装一个投递器')

  const decision = await preSteps[0]!({}, continueStep)
  // Dedupe moved before the first step, so the "what was delivered" log is also written only then.
  assert.ok(logs.includes('info:imp-context-delivered'))
  const messages = (decision.messages ?? []) as Array<{ source?: { kind: string; form: string } }>
  assert.equal(messages.length, 2)
  assert.deepEqual(messages.map(m => m.source?.kind), ['imp-lark-persona', 'imp-lark-protocol'])
  assert.deepEqual(messages.map(m => m.source?.form), ['snapshot', 'snapshot'])
})

test('同一会话重复出现不会投第二遍', async () => {
  const { reinjector, preSteps } = make()
  assert.equal(reinjector.attach('s-1'), true)
  assert.equal(reinjector.attach('s-1'), false)
  assert.equal(preSteps.length, 1)
  await preSteps[0]!({}, continueStep)
  const second = await preSteps[0]!({}, continueStep)
  assert.equal((second.messages ?? []).length, 0, '投过就不再重复投')
})

test('错过的 step 不消费消息，留给下一个 step', async () => {
  const { reinjector, preSteps } = make()
  reinjector.attach('s-1')
  const rejected = await preSteps[0]!({}, async () => ({ kind: 'reject' }))
  assert.equal((rejected.messages ?? []).length, 0)
  const next = await preSteps[0]!({}, continueStep)
  assert.equal((next.messages ?? []).length, 2)
})

test('压缩完成后重新组装并重投', async () => {
  const { reinjector, logs, preSteps, sessionEvents } = make()
  reinjector.attach('s-1')
  await preSteps[0]!({}, continueStep)

  assert.equal(sessionEvents.length, 1, '压缩监听装在本会话的 agent 作用域')
  sessionEvents[0]!({}, { type: 'compaction/end', data: {} })
  assert.ok(logs.includes('info:imp-context-reinjected'))

  const decision = await preSteps[0]!({}, continueStep)
  assert.equal((decision.messages ?? []).length, 2, '重投的是新的一批消息')
})

test('压缩失败不重投（什么都没被 shadow）', async () => {
  const { reinjector, preSteps, sessionEvents } = make()
  reinjector.attach('s-1')
  await preSteps[0]!({}, continueStep)
  sessionEvents[0]!({}, { type: 'compaction/end', data: { error: 'aborted' } })
  const decision = await preSteps[0]!({}, continueStep)
  assert.equal((decision.messages ?? []).length, 0)
})

test('不是我们的会话一律不投，也不挂监听', () => {
  const { reinjector, preSteps, sessionEvents } = make({ ours: false })
  assert.equal(reinjector.attach('s-x'), false)
  assert.equal(preSteps.length, 0)
  assert.equal(sessionEvents.length, 0)
})

test('历史里已经有这些上下文时不再重复投（重载/重启后的幂等）', async () => {
  const { reinjector, logs, preSteps } = make({ history: ['imp-lark-persona', 'imp-lark-protocol'] })
  assert.equal(reinjector.attach('s-1'), true, '仍然算挂上了（压缩监听需要装）')
  const decision = await preSteps[0]!({}, continueStep)
  assert.ok(logs.includes('info:imp-context-present'))
  assert.ok(!logs.includes('info:imp-context-delivered'))
  assert.equal((decision.messages ?? []).length, 0, '一条都不该重复投')
})

test('历史里只缺一条时只补那一条', async () => {
  const made = make({ history: ['imp-lark-persona'] })
  made.reinjector.attach('s-1')
  const decision = await made.preSteps[0]!({}, continueStep)
  const messages = (decision.messages ?? []) as Array<{ source?: { kind: string } }>
  assert.deepEqual(messages.map(m => m.source?.kind), ['imp-lark-protocol'])
})

test('压缩后即使历史里有也重投（压缩会把它们 shadow 掉）', async () => {
  const { reinjector, preSteps, sessionEvents } = make({ history: ['imp-lark-persona', 'imp-lark-protocol'] })
  reinjector.attach('s-1')
  await preSteps[0]!({}, continueStep)
  sessionEvents[0]!({}, { type: 'compaction/end', data: {} })
  const decision = await preSteps[0]!({}, continueStep)
  assert.equal((decision.messages ?? []).length, 2)
})

test('会话恢复时无条件重投（跟着系统提示词重建走）', async () => {
  // The first pass delivered only the item missing from history (protocol).
  const { reinjector, logs, preSteps } = make({ history: ['imp-lark-persona'] })
  reinjector.attach('s-1')
  await preSteps[0]!({}, continueStep)
  logs.length = 0

  // Resume: history does not matter — after resuming, this turn must have the full context.
  assert.equal(reinjector.recheck('s-1', 'resume'), true)
  assert.ok(logs.includes('info:imp-context-restored'))
  const decision = await preSteps[0]!({}, continueStep)
  const kinds = ((decision.messages ?? []) as Array<{ source?: { kind: string } }>).map(m => m.source?.kind)
  assert.deepEqual(kinds, ['imp-lark-persona', 'imp-lark-protocol'])
})

test('历史齐全的会话恢复时也重投（用户要的是「恢复后确实有」）', () => {
  const { reinjector, preSteps } = make({ history: ['imp-lark-persona', 'imp-lark-protocol'] })
  reinjector.attach('s-1')
  assert.equal(preSteps.length, 1)
  assert.equal(reinjector.recheck('s-1', 'resume'), true)
})

test('卸载后监听全部撤销', () => {
  const { reinjector, preSteps, sessionEvents } = make()
  reinjector.attach('s-1')
  assert.equal(preSteps.length, 1)
  assert.equal(sessionEvents.length, 1)
  reinjector.dispose()
  assert.equal(preSteps.length, 0)
  assert.equal(sessionEvents.length, 0)
})

test('关系表还没写入时按节奏重试，路由出现后补投', async () => {
  // The engine's order is "session starts → then writes assigneeSessionId"; this function is
  // called right after the session is created, so there is a gap of tens of milliseconds:
  // giving up after one empty check would deliver no context at all on the first turn.
  const logs: string[] = []
  const preSteps: Array<(payload: unknown, next: () => Promise<PreStepDecision>) => Promise<PreStepDecision>> = []
  let routed = false
  const ctx = {
    on: (name: string, listener: (payload: unknown, next: () => Promise<PreStepDecision>) => Promise<PreStepDecision>) => {
      if (name === 'agent/pre-step') preSteps.push(listener)
      return () => undefined
    },
  }
  const reinjector = new ContextReinjector({
    // First check is empty → retry; by the retry the route has appeared.
    routeOf: () => (routed ? { appId: 'app-1', trackId: 't-1' } : undefined),
    render: () => entries,
    agentOf: () => ({ ctx, session: { snapshotEvents: () => [] } }),
    log: (level, event) => { logs.push(`${level}:${event}`) },
    retryDelaysMs: [0],
  })
  assert.equal(reinjector.attach('s-1'), false)
  routed = true
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(preSteps.length, 1, '重试时应该真的挂上投递器')
  const decision = await preSteps[0]!({}, continueStep)
  assert.equal((decision.messages ?? []).length, entries.length)
  reinjector.dispose()
})