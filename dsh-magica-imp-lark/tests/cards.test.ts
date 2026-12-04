import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { answeredCard, approvalCard, questionCard } from '../src/lark/cards.ts'

function tags(card: Record<string, unknown>): string[] {
  const body = card.body as { elements: Array<{ tag: string }> }
  return body.elements.map(element => element.tag)
}

function values(card: Record<string, unknown>): Array<Record<string, unknown>> {
  const body = card.body as {
    elements: Array<{
      behaviors?: Array<{ value?: Record<string, unknown> }>
      elements?: Array<{ behaviors?: Array<{ value?: Record<string, unknown> }> }>
    }>
  }
  const flat = body.elements.flatMap(element => [element, ...(element.elements ?? [])])
  return flat.flatMap(element => (element.behaviors ?? []).map(behavior => behavior.value ?? {}))
}

describe('cards', () => {
  it('builds a single-select question card with custom input', () => {
    const card = questionCard({
      interactionId: 'int-1',
      title: '请选择',
      question: '部署到哪？',
      options: [{ label: 'A', value: 'A' }, { label: 'B', value: 'B' }],
      allowCustom: true,
    })
    assert.equal(card.schema, '2.0')
    assert.deepEqual((card.config as { update_multi: boolean }).update_multi, true)
    // 单选按钮放在 `form` 里（与调通的 send-card 样例同构），不再裸放 body.elements。
    assert.ok(tags(card).includes('form'))
    assert.ok(JSON.stringify(card).includes('"tag":"button"'))
  })

  it('builds a multi-select card with checkers', () => {
    const card = questionCard({
      interactionId: 'int-2',
      title: '多选',
      question: '选哪些？',
      options: [{ label: 'A', value: 'A' }, { label: 'B', value: 'B' }],
      multiple: true,
    })
    const body = card.body as { elements: Array<{ tag: string; elements?: Array<{ tag?: string }> }> }
    const form = body.elements.find(element => element.tag === 'form')
    assert.ok(form?.elements?.some(element => element.tag === 'checker'))
  })

  it('carries the interaction id on every callback value', () => {
    const single = questionCard({
      interactionId: 'int-3',
      title: 't',
      question: 'q',
      options: [{ label: 'A', value: 'A' }],
      allowCustom: true,
    })
    const multi = questionCard({
      interactionId: 'int-3',
      title: 't',
      question: 'q',
      options: [{ label: 'A', value: 'A' }],
      multiple: true,
    })
    const approval = approvalCard({ interactionId: 'int-4', toolName: 'shell', reason: '需要写文件' })
    for (const value of [...values(single), ...values(multi), ...values(approval)]) {
      assert.equal(typeof value['interaction_id'], 'string')
    }
    assert.deepEqual(
      values(approval).map(value => value['interaction_id']),
      ['int-4', 'int-4', 'int-4'],
    )
  })

  it('builds an approval card with three decisions', () => {
    const card = approvalCard({ interactionId: 'int-5', toolName: 'shell', reason: '需要写文件' })
    const decisions = values(card).map(value => value['decision']).filter(Boolean)
    assert.deepEqual(decisions, ['once', 'always', 'reject'])
  })

  it('builds a result card without interactive elements', () => {
    const card = answeredCard({ title: '已收到', lines: ['选择：A'] })
    assert.deepEqual(tags(card), ['div'])
  })
})
