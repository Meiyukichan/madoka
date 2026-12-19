/**
 * Option normalization: the host gives a bare label array, and the adapter wants
 * `{ label, description? }`.
 *
 * This actually caused a real problem: passing the string array through as objects → options
 * rendered as blank boxes and clicking submitted no valid answer (the server rejected it as
 * "empty answer", and the card said expired).
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { toInteractionRecord } from '../../../src/host/imp/interactions/service-client.ts'

const base = {
  id: 'i-1',
  kind: 'question' as const,
  sessionId: 's-1',
  title: '今晚吃啥',
  body: '今晚吃啥',
  createdAt: 1,
}

function optionsOf(item: Parameters<typeof toInteractionRecord>[0]) {
  const record = toInteractionRecord(item)
  assert.equal(record.kind, 'question')
  return record.kind === 'question' ? record.questions[0]?.options : undefined
}

test('纯 label 字符串数组转成选项行', () => {
  assert.deepEqual(optionsOf({ ...base, options: ['在家做', '点外卖'] }), [
    { label: '在家做' },
    { label: '点外卖' },
  ])
})

test('带描述的选项保留描述', () => {
  assert.deepEqual(optionsOf({ ...base, optionDetails: [{ label: '在家做', description: '省事' }] }), [
    { label: '在家做', description: '省事' },
  ])
})

test('空 label 与空白字符被丢掉（否则卡片会留一个空白框）', () => {
  assert.deepEqual(optionsOf({ ...base, options: ['  ', '', '点外卖'] }), [{ label: '点外卖' }])
})

test('没有选项时不产生空数组', () => {
  assert.equal(optionsOf({ ...base }), undefined)
})
