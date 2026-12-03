import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { answeredCard, approvalCard, questionCard } from '../src/lark/cards.ts'

function tags(card: Record<string, unknown>): string[] {
  const body = card.body as { elements: Array<{ tag: string }> }
  return body.elements.map(element => element.tag)
}

describe('cards', () => {
  it('builds a single-select question card with custom input', () => {
    const card = questionCard({
      title: '请选择',
      question: '部署到哪？',
      options: [{ label: 'A', value: 'A' }, { label: 'B', value: 'B' }],
      allowCustom: true,
    })
    assert.equal(card.schema, '2.0')
    assert.deepEqual((card.config as { update_multi: boolean }).update_multi, true)
    assert.ok(tags(card).includes('button'))
    assert.ok(tags(card).includes('form'))
  })

  it('builds a multi-select card with checkers', () => {
    const card = questionCard({
      title: '多选',
      question: '选哪些？',
      options: [{ label: 'A', value: 'A' }, { label: 'B', value: 'B' }],
      multiple: true,
    })
    const body = card.body as { elements: Array<{ tag: string; elements?: Array<{ tag?: string }> }> }
    const form = body.elements.find(element => element.tag === 'form')
    assert.ok(form?.elements?.some(element => element.tag === 'checker'))
  })

  it('builds an approval card with three decisions', () => {
    const card = approvalCard({ toolName: 'shell', reason: '需要写文件' })
    const body = card.body as { elements: Array<{ tag: string; behaviors?: Array<{ value?: { decision?: string } }> }> }
    const decisions = body.elements
      .flatMap(element => element.behaviors ?? [])
      .map(behavior => behavior.value?.decision)
      .filter(Boolean)
    assert.deepEqual(decisions, ['once', 'always', 'reject'])
  })

  it('builds a result card without interactive elements', () => {
    const card = answeredCard({ title: '已收到', lines: ['选择：A'] })
    assert.deepEqual(tags(card), ['div'])
  })
})
