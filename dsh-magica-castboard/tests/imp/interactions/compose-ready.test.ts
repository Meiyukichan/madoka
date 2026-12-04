/**
 * 交互来源的「就绪」语义：未就绪不能当成「没有待决项」。
 *
 * 这条曾经真出过问题：服务还没建好时返回空表，桥据此把已经推到飞书的卡片判成已处理，
 * 用户点了没反应。这里把三条边界钉住。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import type { InteractionClient, InteractionRecord } from '../../../src/host/imp/interactions/bridge.ts'
import { composeInteractionClients } from '../../../src/host/imp/interactions/compose.ts'
import { createCastboardInteractionSource } from '../../../src/host/imp/interactions/castboard-service.ts'
import type { InteractionService } from '../../../src/host/exec/interactions.ts'

const question = (id: string, sessionId = 's-1'): InteractionRecord => ({
  kind: 'question',
  id,
  sessionId,
  since: 1,
  questions: [{ question: 'pick' }],
})

function source(items: readonly InteractionRecord[], ready?: () => boolean): InteractionClient {
  return {
    ...(ready === undefined ? {} : { ready }),
    owns: id => id.startsWith('native:'),
    async list() { return items },
    async answerApproval() {},
    async answerQuestion() {},
    async cancelQuestion() {},
  }
}

test('未就绪的来源被跳过，不算「空表」', async () => {
  const client = composeInteractionClients([
    source([question('native:1')], () => true),
    source([], () => false),
  ])
  // 未就绪那个既不贡献条目，也不把整体拖成失败。
  assert.deepEqual((await client.list()).map(item => item.id), ['native:1'])
})

test('所有来源都未就绪时抛错（让桥跳过这一拍，而不是撤卡片）', async () => {
  const client = composeInteractionClients([
    source([], () => false),
    source([], () => false),
  ])
  await assert.rejects(() => client.list(), /no interaction source is readable/)
})

test('就绪但确实为空时返回空表', async () => {
  const client = composeInteractionClients([source([], () => true)])
  assert.deepEqual(await client.list(), [])
})

test('castboard 来源读的是 refresh（最新），不是 list（快照）', async () => {
  const calls: string[] = []
  const service = {
    async refresh() { calls.push('refresh'); return [question('cb-1')] },
    list() { calls.push('list'); return [] },
    async answerApproval() { return true },
    async answerQuestion() { return true },
    async cancelQuestion() { return true },
  } as unknown as InteractionService

  const client = createCastboardInteractionSource(() => service)
  const items = await client.list()
  assert.equal(items.length, 1)
  assert.deepEqual(calls, ['refresh'], '必须刷新，否则看板没在刷时会读到空快照')
})

test('runtime 未建好时 castboard 来源报告未就绪', async () => {
  const client = createCastboardInteractionSource(() => undefined)
  assert.equal(client.ready?.(), false)
  // 就绪后才开始读；未就绪时组合器会跳过它。
  const later = createCastboardInteractionSource(() => ({ async refresh() { return [] } } as unknown as InteractionService))
  assert.equal(later.ready?.(), true)
})
