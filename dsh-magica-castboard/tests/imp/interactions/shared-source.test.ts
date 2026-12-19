/**
 * One data set, multiple entry points: questions claimed by the assistant host merge into
 * castboard's pending table.
 *
 * Thus the DSH-side session card / interaction overview / sidebar badge and the IM-side card see
 * the same entries; whoever answers first, `settle()` removes that entry from the cache and the
 * other side disappears naturally on its next tick.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  EXTERNAL_ID_PREFIX,
  InteractionService,
  type ExternalInteractionSource,
  type PendingInteraction,
} from '../../../src/host/exec/interactions.ts'

const claimed = (id: string, sessionId = 'session-im'): PendingInteraction => ({
  id,
  kind: 'question',
  sessionId,
  title: '今晚吃啥',
  body: '今晚吃啥',
  options: ['在家做', '点外卖'],
  createdAt: 10,
})

function external(items: readonly PendingInteraction[], calls: string[] = []): ExternalInteractionSource {
  return {
    async list() { return items },
    async answer(id) { calls.push(`answer:${id}`); return true },
    async cancel(id) { calls.push(`cancel:${id}`); return true },
  }
}

function service(externalSource?: ExternalInteractionSource) {
  return new InteractionService({
    now: () => 1,
    ...(externalSource === undefined ? {} : { external: externalSource }),
  })
}

test('助手认领的提问出现在同一份待决表里', async () => {
  const interactions = service(external([claimed(`${EXTERNAL_ID_PREFIX}session-im:1`)]))
  const { items, ok } = await interactions.refreshResult()
  assert.equal(ok, true)
  assert.deepEqual(items.map(item => item.id), [`${EXTERNAL_ID_PREFIX}session-im:1`])
  // The interaction overview / sidebar badge reads the same list()
  assert.equal(interactions.list().length, 1)
})

test('在 DSH 里回答时路由回认领方，并把它从表里删掉', async () => {
  const calls: string[] = []
  const id = `${EXTERNAL_ID_PREFIX}session-im:1`
  const interactions = service(external([claimed(id)], calls))
  await interactions.refreshResult()

  assert.equal(await interactions.answerQuestion(id, '', ['在家做']), true)
  assert.deepEqual(calls, [`answer:${id}`])
  assert.equal(interactions.list().length, 0, '答完立刻消失（飞书那张卡下一拍也会撤）')
})

test('取消同样路由回认领方', async () => {
  const calls: string[] = []
  const id = `${EXTERNAL_ID_PREFIX}session-im:1`
  const interactions = service(external([claimed(id)], calls))
  await interactions.refreshResult()
  assert.equal(await interactions.cancelQuestion(id), true)
  assert.deepEqual(calls, [`cancel:${id}`])
  assert.equal(interactions.list().length, 0)
})

test('没有外部来源时，普通 id 仍走原来的 face 路径', async () => {
  const answered: string[] = []
  const interactions = new InteractionService({
    now: () => 1,
    face: {
      listPendingQuestions: async () => [{ ...claimed('uuid-1'), id: 'uuid-1' }],
      answerQuestion: async input => { answered.push(input.id) },
    },
  })
  await interactions.refreshResult()
  assert.equal(await interactions.answerQuestion('uuid-1', 'yes'), true)
  assert.deepEqual(answered, ['uuid-1'])
})

test('外部来源读失败时不把整表清空', async () => {
  let fail = false
  const items = [claimed(`${EXTERNAL_ID_PREFIX}session-im:1`)]
  const interactions = service({
    async list() {
      if (fail) throw new Error('boom')
      return items
    },
    async answer() { return true },
    async cancel() { return true },
  })
  await interactions.refreshResult()
  fail = true
  const result = await interactions.refreshResult()
  assert.equal(result.ok, false, '失败要上报，调用方据此不做 diff')
  assert.equal(result.items.length, 1, '保留上一次快照，UI 不会瞬间清空')
})
