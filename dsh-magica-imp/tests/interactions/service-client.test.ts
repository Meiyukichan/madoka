/**
 * 交互的进程内客户端：castboard 服务面 → 交互桥记录。
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { createServiceInteractionClient, toInteractionRecord } from '../../src/host/interactions/service-client.ts'
import type { CastboardInteractionItem } from '../../src/host/interactions/service-client.ts'
import { castboardClientOf } from '../../src/host/assembly.ts'

const approval: CastboardInteractionItem = {
  id: 'i-1',
  kind: 'approval',
  sessionId: 's-1',
  title: 'shell',
  body: '需要写文件',
  createdAt: 100,
}

const question: CastboardInteractionItem = {
  id: 'i-2',
  kind: 'question',
  sessionId: 's-1',
  title: '选一个',
  body: '部署到哪？',
  options: [{ label: 'A', description: '东京' }, { label: 'B' }],
  multiSelect: true,
  createdAt: 200,
}

describe('toInteractionRecord', () => {
  it('maps an approval', () => {
    assert.deepEqual(toInteractionRecord(approval), {
      kind: 'approval', id: 'i-1', sessionId: 's-1', since: 100, toolName: 'shell', reason: '需要写文件',
    })
  })

  it('maps a question with options and multiSelect', () => {
    assert.deepEqual(toInteractionRecord({ ...question, body: '' }), {
      kind: 'question',
      id: 'i-2',
      sessionId: 's-1',
      since: 200,
      questions: [{ id: 'i-2', question: '', options: [{ label: 'A', description: '东京' }, { label: 'B' }], multiSelect: true }],
    })
  })
})

describe('createServiceInteractionClient', () => {
  it('lists and answers through the service', async () => {
    const calls: string[] = []
    const client = createServiceInteractionClient({
      async list() { return [approval, question] },
      async answerApproval(id, approved, note) { calls.push(`approval:${id}:${String(approved)}:${note ?? ''}`); return true },
      async answerQuestion(id, answer, selected) { calls.push(`question:${id}:${answer ?? ''}:${(selected ?? []).join('|')}`); return true },
      async cancelQuestion(id) { calls.push(`cancel:${id}`); return true },
    })

    const records = await client.list()
    assert.equal(records.length, 2)
    assert.equal(records[0]?.kind, 'approval')

    await client.answerApproval('i-1', true, 'note')
    await client.answerQuestion('i-2', 'A', ['A', 'B'])
    await client.cancelQuestion('i-2')
    assert.deepEqual(calls, ['approval:i-1:true:note', 'question:i-2:A:A|B', 'cancel:i-2'])
  })

  it('throws when the service reports the item is gone', async () => {
    const client = createServiceInteractionClient({
      async list() { return [] },
      async answerApproval() { return false },
      async answerQuestion() { return false },
      async cancelQuestion() { return false },
    })
    await assert.rejects(client.answerApproval('gone', true), /not found/)
    await assert.rejects(client.answerQuestion('gone', 'x'), /not found/)
    await assert.rejects(client.cancelQuestion('gone'), /not found/)
  })
})

describe('castboardClientOf', () => {
  it('returns undefined without the service', () => {
    assert.equal(castboardClientOf({ get: () => undefined }), undefined)
    assert.equal(castboardClientOf({ get: () => ({}) }), undefined)
    assert.equal(castboardClientOf({ get: () => { throw new Error('no ctx') } }), undefined)
  })

  it('wraps the service when present', async () => {
    const client = castboardClientOf({
      get: (name: string) => (name === 'castboard'
        ? {
            interactions: {
              async list() { return [approval] },
              async answerApproval() { return true },
              async answerQuestion() { return true },
              async cancelQuestion() { return true },
            },
          }
        : undefined),
    })
    assert.ok(client !== undefined)
    assert.equal((await client.list())[0]?.id, 'i-1')
  })
})
