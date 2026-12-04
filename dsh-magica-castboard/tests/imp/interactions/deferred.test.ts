/**
 * 延迟解析来源的边界：装配时来源还不存在，也不能因此把整条路砍掉。
 *
 * 这条曾经真出过问题：构造期判断「来源不存在」→ 该来源从组合器里消失 →
 * DSH 侧能看到卡片、飞书一条也推不出去（imp 的 poll 永远是空表）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import type { InteractionClient, InteractionRecord } from '../../../src/host/imp/interactions/bridge.ts'
import { composeInteractionClients } from '../../../src/host/imp/interactions/compose.ts'
import { deferredInteractionClient } from '../../../src/host/imp/interactions/deferred.ts'

const question = (id: string): InteractionRecord => ({
  kind: 'question',
  id,
  sessionId: 's-1',
  since: 1,
  questions: [{ question: 'pick' }],
})

function client(items: readonly InteractionRecord[], calls: string[] = []): InteractionClient {
  return {
    async list() { return items },
    async answerApproval(id) { calls.push(`approval:${id}`) },
    async answerQuestion(id) { calls.push(`question:${id}`) },
    async cancelQuestion(id) { calls.push(`cancel:${id}`) },
  }
}

test('装配时来源为空，之后出现也能读到（不是永久砍掉）', async () => {
  let source: InteractionClient | undefined
  const deferred = deferredInteractionClient(() => source)
  const composed = composeInteractionClients([client([]), deferred])

  // 还没就绪：组合器跳过它，但不能因此报错。
  assert.equal(deferred.ready?.(), false)
  assert.deepEqual(await composed.list(), [])

  // 出现之后立刻能读到——这是曾经缺失的行为。
  source = client([question('cb-1')])
  assert.equal(deferred.ready?.(), true)
  assert.deepEqual((await composed.list()).map(item => item.id), ['cb-1'])
})

test('答复会转给就绪后的来源', async () => {
  const calls: string[] = []
  const deferred = deferredInteractionClient(() => client([question('cb-1')], calls))
  await deferred.answerQuestion('cb-1', undefined, ['a'])
  await deferred.cancelQuestion('cb-1')
  assert.deepEqual(calls, ['question:cb-1', 'cancel:cb-1'])
})

test('未就绪时调用答复会抛错（让调用方按失败处理，而不是静默成功）', async () => {
  const deferred = deferredInteractionClient(() => undefined)
  await assert.rejects(() => deferred.answerQuestion('x', undefined, []), /not ready/)
})
