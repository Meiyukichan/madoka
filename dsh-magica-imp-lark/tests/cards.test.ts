import test from 'node:test'
import assert from 'node:assert/strict'

import { answeredCard, approvalCard, questionCard } from '../src/lark/cards.ts'

function elementsOf(card: Record<string, unknown>): Array<Record<string, unknown>> {
  return (card.elements ?? []) as Array<Record<string, unknown>>
}

/** 卡片里所有按钮的 `value`（1.0 里按钮在 `action.actions` 内）。 */
function buttonValues(card: Record<string, unknown>): Array<Record<string, unknown>> {
  const values: Array<Record<string, unknown>> = []
  for (const element of elementsOf(card)) {
    const actions = (element.actions ?? []) as Array<{ value?: Record<string, unknown> }>
    for (const action of actions) if (action.value !== undefined) values.push(action.value)
  }
  return values
}

test('cards are 1.0 (top-level elements, no schema 2.0)', () => {
  const card = questionCard({ interactionId: 'int-1', title: '选一个', question: '做哪件？', options: [{ label: 'A', value: 'A' }] })
  assert.equal(card.schema, undefined)
  assert.ok(Array.isArray(card.elements))
  assert.equal(card.body, undefined)
  assert.deepEqual((card.config as { update_multi: boolean }).update_multi, true)
})

test('single-select buttons carry the interaction id and the choice', () => {
  const card = questionCard({
    interactionId: 'int-1',
    title: '选一个',
    question: '做哪件？',
    options: [{ label: 'A 选项', value: 'A' }, { label: 'B 选项', value: 'B' }],
  })
  const values = buttonValues(card)
  assert.equal(values.length, 2)
  assert.deepEqual(values.map(value => value['choice']), ['A', 'B'])
  assert.ok(values.every(value => value['interaction_id'] === 'int-1' && value['action'] === 'imp_pick'))
})

test('multi-select renders a checker form with a submit button', () => {
  const card = questionCard({
    interactionId: 'int-2',
    title: '多选',
    question: '选哪些？',
    options: [{ label: 'A', value: 'A' }, { label: 'B', value: 'B' }],
    multiple: true,
  })
  const json = JSON.stringify(card)
  // 1.0 客户端实测只有 form + checker + submit 这组能渲染出勾选框。
  assert.ok(json.includes('"tag":"checker"'))
  assert.ok(json.includes('"name":"chk_0"'))
  assert.ok(json.includes('"name":"chk_1"'))
  assert.ok(json.includes('"form_action_type":"submit"'))
  assert.ok(json.includes('"submit":true'))
})

test('approval card has three decisions', () => {
  const card = approvalCard({ interactionId: 'int-3', toolName: 'bash' })
  assert.deepEqual(buttonValues(card).map(value => value['decision']), ['once', 'always', 'reject'])
})

test('result card has no interactive elements', () => {
  const card = answeredCard({ title: '✅ 已收到', lines: ['选择：A'] })
  assert.equal(buttonValues(card).length, 0)
  assert.equal(elementsOf(card).length, 1)
})
