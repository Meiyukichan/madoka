import test from 'node:test'
import assert from 'node:assert/strict'

import { targetForReply } from '../src/lark/outbound.ts'

test('targetForReply turns the at parameter into a group mention only', () => {
  assert.deepEqual(targetForReply({ chatId: 'oc_1', chatType: 'group', at: 'ou_a' }), {
    chatId: 'oc_1',
    at: ['ou_a'],
  })
  assert.deepEqual(targetForReply({ chatId: 'oc_1', chatType: 'group', at: ' all ' }), {
    chatId: 'oc_1',
    at: ['all'],
  })
  assert.deepEqual(targetForReply({ chatId: 'oc_1', chatType: 'group' }), { chatId: 'oc_1' })
  assert.deepEqual(targetForReply({ chatId: 'oc_1', chatType: 'group', at: '   ' }), { chatId: 'oc_1' })
  // Never @ anyone in a direct chat.
  assert.deepEqual(targetForReply({ chatId: 'oc_1', chatType: 'p2p', at: 'ou_a' }), { chatId: 'oc_1' })
})
