/**
 * imp takes over `user-questions/request` itself: mounted on assistant sessions' agent scope,
 * other sessions untouched.
 *
 * This path does not depend on castboard / agent-dsh, so "a session opened from the sidebar after
 * a restart" can also be pushed to Feishu.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import type { InteractionClient, InteractionRecord } from '../../../src/host/imp/interactions/bridge.ts'
import { composeInteractionClients } from '../../../src/host/imp/interactions/compose.ts'
import { createNativeQuestionSource } from '../../../src/host/imp/interactions/native-source.ts'

const question = (id: string, sessionId: string): InteractionRecord => ({
  kind: 'question',
  id,
  sessionId,
  since: 1,
  questions: [{ question: 'pick one' }],
})

function stub(list: () => Promise<readonly InteractionRecord[]>, calls: string[], owns?: (id: string) => boolean): InteractionClient {
  return {
    ...(owns === undefined ? {} : { owns }),
    list,
    async answerApproval(id) { calls.push(`approval:${id}`) },
    async answerQuestion(id) { calls.push(`question:${id}`) },
    async cancelQuestion(id) { calls.push(`cancel:${id}`) },
  }
}

test('合并两个来源的待决项', async () => {
  const calls: string[] = []
  const client = composeInteractionClients([
    stub(async () => [question('native:a:1', 's-1')], calls, id => id.startsWith('native:')),
    stub(async () => [question('uuid-2', 's-2')], calls),
  ])
  assert.deepEqual((await client.list()).map(item => item.id), ['native:a:1', 'uuid-2'])
})

test('答复按来源路由，不串台', async () => {
  const calls: string[] = []
  const client = composeInteractionClients([
    stub(async () => [], calls, id => id.startsWith('native:')),
    stub(async () => [], calls),
  ])
  await client.answerQuestion('native:a:1', undefined, ['在家做'])
  await client.answerQuestion('uuid-2', undefined, ['点外卖'])
  assert.deepEqual(calls, ['question:native:a:1', 'question:uuid-2'])
})

test('一个来源拉取失败不影响另一个', async () => {
  const calls: string[] = []
  const logs: string[] = []
  const client = composeInteractionClients([
    stub(async () => { throw new Error('castboard down') }, calls, id => id.startsWith('native:')),
    stub(async () => [question('uuid-2', 's-2')], calls),
  ], { log: (_level, event) => { logs.push(event) } })
  assert.deepEqual((await client.list()).map(item => item.id), ['uuid-2'])
  assert.deepEqual(logs, ['interaction-source-failed'])
})

test('同一条记录被两个来源报出来时只留一份', async () => {
  const calls: string[] = []
  const client = composeInteractionClients([
    stub(async () => [question('same', 's-1')], calls, id => id.startsWith('native:')),
    stub(async () => [question('same', 's-1')], calls),
  ])
  assert.equal((await client.list()).length, 1)
})

/** One session's agent scope: provides only `on`, recording question listeners that register. */
function agentScope() {
  const listeners: Array<(request: unknown, next: () => Promise<unknown>) => Promise<unknown>> = []
  return {
    listeners,
    ctx: {
      on: (name: string, listener: (request: unknown, next: () => Promise<unknown>) => Promise<unknown>) => {
        assert.equal(name, 'user-questions/request')
        listeners.push(listener)
        return () => { listeners.splice(listeners.indexOf(listener), 1) }
      },
    },
  }
}

function source(assistantSessions: readonly string[]) {
  return createNativeQuestionSource({ sessionIds: () => assistantSessions, now: () => 100 })
}

const ask = (sessionId: string) => ({
  agent: { session: { id: sessionId } },
  questions: [{ id: 'q1', question: '今晚吃啥', options: [{ label: '在家做' }, { label: '点外卖' }] }],
})

test('助手会话的提问由 imp 认领，并列进待决表', async () => {
  const bridge = source(['s-im'])
  const scope = agentScope()
  assert.equal(bridge.attach('s-im', scope.ctx), true)
  assert.equal(bridge.attach('s-im', scope.ctx), false, 'idempotent: one listener per session')

  const answer = scope.listeners[0]!(ask('s-im'), async () => { throw new Error('must not delegate') })
  const items = await bridge.client.list()
  assert.equal(items.length, 1)
  assert.equal(items[0]?.sessionId, 's-im')
  assert.equal(items[0]?.kind === 'question' ? items[0].questions[0]?.question : undefined, '今晚吃啥')

  await bridge.client.answerQuestion(items[0]!.id, undefined, ['在家做'])
  assert.deepEqual(await answer, { answers: [{ id: 'q1', selected: ['在家做'] }] })
  assert.deepEqual(await bridge.client.list(), [])
})

test('普通任务会话不挂监听', () => {
  const bridge = source(['s-im'])
  const scope = agentScope()
  assert.equal(bridge.attach('s-normal', scope.ctx), false)
  assert.equal(scope.listeners.length, 0)
})

test('多问题时补齐每个问题的答案，其余留空不编造', async () => {
  const bridge = source(['s-im'])
  const scope = agentScope()
  bridge.attach('s-im', scope.ctx)
  const answer = scope.listeners[0]!({
    agent: { session: { id: 's-im' } },
    questions: [{ id: 'q1', question: 'a' }, { id: 'q2', question: 'b' }],
  }, async () => { throw new Error('must not delegate') })
  const [item] = await bridge.client.list()
  await bridge.client.answerQuestion(item!.id, undefined, ['在家做'])
  assert.deepEqual(await answer, { answers: [{ id: 'q1', selected: ['在家做'] }, { id: 'q2', selected: [] }] })
})

test('卸载时把还挂着的提问全部结束掉', async () => {
  const bridge = source(['s-im'])
  const scope = agentScope()
  bridge.attach('s-im', scope.ctx)
  const answer = scope.listeners[0]!(ask('s-im'), async () => { throw new Error('must not delegate') })
  const settled = answer.catch(error => error)
  bridge.dispose()
  assert.match(String(await settled), /shutting down/)
  assert.equal(scope.listeners.length, 0)
})

test('根作用域兜底：会话还没被看见就提问也接得住', async () => {
  const bridge = source(['s-im'])
  const host = agentScope() as ReturnType<typeof agentScope> & { options?: unknown }
  // The root scope's `on` supports a third argument (global); it is recorded here too for assertions.
  const globalCtx = {
    on: (name: string, listener: (request: unknown, next: () => Promise<unknown>) => Promise<unknown>, options?: unknown) => {
      assert.equal(name, 'user-questions/request')
      host.options = options
      host.listeners.push(listener)
      return () => { host.listeners.splice(host.listeners.indexOf(listener), 1) }
    },
  }
  assert.equal(bridge.attachGlobal(globalCtx), true)
  assert.deepEqual(host.options, { global: true })
  // Calling again does not mount a second copy.
  assert.equal(bridge.attachGlobal(globalCtx), false)
  assert.equal(host.listeners.length, 1)

  // No agent scope attached yet; the question is still claimed.
  const answer = host.listeners[0]!(ask('s-im'), async () => { throw new Error('must not delegate') })
  const [item] = await bridge.client.list()
  assert.equal(item?.sessionId, 's-im')
  await bridge.client.answerQuestion(item!.id, undefined, ['点外卖'])
  assert.deepEqual(await answer, { answers: [{ id: 'q1', selected: ['点外卖'] }] })

  // A normal session is not claimed even if received globally.
  let delegated = 0
  await host.listeners[0]!(ask('s-normal'), async () => {
    delegated += 1
    return { answers: [] }
  })
  assert.equal(delegated, 1)
  bridge.dispose()
  assert.equal(host.listeners.length, 0)
})
