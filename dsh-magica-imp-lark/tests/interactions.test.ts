import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { parseCardAction } from '../src/imp/interactions.ts'

describe('parseCardAction', () => {
  it('parses a single-choice pick', () => {
    const parsed = parseCardAction({
      operator: { open_id: 'ou_u' },
      context: { open_message_id: 'om_1' },
      action: { value: { action: 'imp_pick', choice: 'A' } },
    })
    assert.equal(parsed.kind, 'pick')
    assert.equal(parsed.choice, 'A')
    assert.equal(parsed.messageId, 'om_1')
    assert.equal(parsed.operatorId, 'ou_u')
  })

  it('parses custom input', () => {
    const parsed = parseCardAction({
      action: { value: { action: 'imp_pick', source: 'custom' }, form_value: { custom: 'hello' } },
    })
    assert.equal(parsed.custom, 'hello')
  })

  it('parses approvals', () => {
    assert.equal(parseCardAction({ action: { value: { action: 'imp_approve', decision: 'always' } } }).decision, 'always')
    assert.equal(parseCardAction({ action: { value: { action: 'imp_approve', decision: 'nope' } } }).decision, 'reject')
  })

  it('returns unknown for other actions', () => {
    assert.equal(parseCardAction({ action: { value: { action: 'other' } } }).kind, 'unknown')
    assert.equal(parseCardAction(undefined).kind, 'unknown')
  })
})
