/**
 * 两个交互来源并起来用：castboard 的待决表 + DSH 原生的提问投影。
 *
 * 助手会话有两种驱动方式，各自只会写其中一边；并起来才能"不管谁驱动都收得到"。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import type { InteractionClient, InteractionRecord } from '../../src/host/interactions/bridge.ts'
import { composeInteractionClients } from '../../src/host/interactions/compose.ts'
import { createNativeInteractionClient } from '../../src/host/interactions/native-source.ts'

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
  const items = await client.list()
  assert.deepEqual(items.map(item => item.id), ['native:a:1', 'uuid-2'])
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
  const items = await client.list()
  assert.deepEqual(items.map(item => item.id), ['uuid-2'])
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

/** 造一个只读懂我们用法的最小宿主：agents / sessionProjections / userQuestions。 */
function host(options: { sessions: readonly string[]; active: Record<string, unknown[]> }) {
  const answered: Array<{ callId: string; answers: unknown }> = []
  const projections = {
    stateOf: (session: { id: string }) => ({ questions: { active: options.active[session.id] ?? [] } }),
  }
  const agents = {
    get: (sessionId: string) => (options.sessions.includes(sessionId) ? { session: { id: sessionId } } : undefined),
  }
  const questions = {
    answer: (_agent: unknown, callId: string, answer: unknown) => {
      answered.push({ callId, answers: answer })
      return true
    },
  }
  const ctx = {
    get: (name: string) => (name === 'agents' ? agents : name === 'sessionProjections' ? projections : name === 'userQuestions' ? questions : undefined),
  }
  return { ctx, answered }
}

test('原生来源：从会话投影读出待决提问', async () => {
  const { ctx } = host({
    sessions: ['s-im'],
    active: { 's-im': [{ callId: 'call-1', questions: [{ id: 'q1', question: '今晚吃啥', options: [{ label: '在家做' }] }] }] },
  })
  const client = createNativeInteractionClient({ ctx, sessionIds: () => ['s-im'], now: () => 100 })
  const items = await client.list()
  assert.equal(items.length, 1)
  assert.equal(items[0]?.id, 'native:s-im:call-1')
  assert.equal(items[0]?.sessionId, 's-im')
  assert.deepEqual(items[0]?.kind === 'question' ? items[0].questions[0]?.options : undefined, [{ label: '在家做' }])
})

test('原生来源：不碰没在清单里的会话', async () => {
  const { ctx } = host({
    // 投影里有一条普通任务会话的提问，但它不在助手会话清单里。
    sessions: ['s-normal'],
    active: { 's-normal': [{ callId: 'call-9', questions: [{ id: 'q1', question: 'x' }] }] },
  })
  const client = createNativeInteractionClient({ ctx, sessionIds: () => [], now: () => 100 })
  assert.deepEqual(await client.list(), [])
})

test('原生来源：答复走原生 answer，并补齐每个问题的答案', async () => {
  const { ctx, answered } = host({
    sessions: ['s-im'],
    active: { 's-im': [{ callId: 'call-1', questions: [{ id: 'q1', question: 'a' }, { id: 'q2', question: 'b' }] }] },
  })
  const client = createNativeInteractionClient({ ctx, sessionIds: () => ['s-im'], now: () => 100 })
  await client.answerQuestion('native:s-im:call-1', undefined, ['在家做'])
  assert.deepEqual(answered, [{
    callId: 'call-1',
    answers: { answers: [{ id: 'q1', selected: ['在家做'] }, { id: 'q2', selected: [] }] },
  }])
})

test('原生来源：超时基准取第一次见到的时刻，不是每拍重算', async () => {
  let clock = 1000
  const { ctx } = host({
    sessions: ['s-im'],
    active: { 's-im': [{ callId: 'call-1', questions: [{ id: 'q1', question: 'a' }] }] },
  })
  const client = createNativeInteractionClient({ ctx, sessionIds: () => ['s-im'], now: () => clock })
  const first = await client.list()
  clock = 9000
  const second = await client.list()
  assert.equal(first[0]?.kind === 'question' ? first[0].since : undefined, 1000)
  assert.equal(second[0]?.kind === 'question' ? second[0].since : undefined, 1000)
})
