import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { larkTemplateDraft } from '../src/imp/template.ts'

describe('larkTemplateDraft', () => {
  it('publishes one template labelled lark', () => {
    const draft = larkTemplateDraft()
    assert.equal(draft.templateId, 'lark-assistant')
    assert.equal(draft.label, 'lark')
    assert.equal(draft.name.zh, '飞书助手')
    assert.ok(draft.persona.includes('Never answer private questions'))
    assert.ok(draft.plugin.includes('dsh-magica-imp-lark'))
  })
})
