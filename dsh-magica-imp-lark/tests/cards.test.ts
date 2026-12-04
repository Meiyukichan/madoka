import test from 'node:test'
import assert from 'node:assert/strict'

import { answeredCard, approvalCard, questionCard } from '../src/lark/cards.ts'

function elementsOf(card: Record<string, unknown>): Array<Record<string, unknown>> {
  return ((card.body as { elements?: Array<Record<string, unknown>> } | undefined)?.elements) ?? []
}

/** 递归收集所有按钮的 `behaviors[].value`（2.0 按钮可能在 form 里）。 */
function buttonValues(card: Record<string, unknown>): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = []
  const walk = (elements: readonly Record<string, unknown>[]): void => {
    for (const element of elements) {
      const behaviors = element.behaviors as Array<{ value?: Record<string, unknown> }> | undefined
      for (const behavior of behaviors ?? []) if (behavior.value !== undefined) out.push(behavior.value)
      const nested = element.elements as readonly Record<string, unknown>[] | undefined
      if (Array.isArray(nested)) walk(nested)
    }
  }
  walk(elementsOf(card))
  return out
}

test('cards are 2.0 (schema + body.elements)', () => {
  const card = questionCard({ interactionId: 'int-1', title: '选一个', question: '做哪件？', options: [{ label: 'A', value: 'A' }] })
  assert.equal(card.schema, '2.0')
  assert.deepEqual((card.config as { update_multi: boolean }).update_multi, true)
  assert.ok(elementsOf(card).length > 0)
})

test('single-select buttons carry the interaction id and the choice', () => {
  const card = questionCard({
    interactionId: 'int-1',
    title: '选一个',
    question: '做哪件？',
    options: [{ label: 'A 选项', value: 'A' }, { label: 'B 选项', value: 'B' }],
  })
  const values = buttonValues(card)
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
  assert.ok(json.includes('"tag":"checker"'))
  assert.ok(json.includes('"name":"chk_0"'))
  assert.ok(json.includes('"form_action_type":"submit"'))
  const values = buttonValues(card)
  assert.equal(values.at(-1)?.['submit'], true)
  assert.equal(values.at(-1)?.['interaction_id'], 'int-2')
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
