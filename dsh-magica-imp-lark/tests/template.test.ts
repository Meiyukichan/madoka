import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { larkTemplateDraft } from '../src/imp/template.ts'

describe('larkTemplateDraft', () => {
  it('publishes one template labelled lark', () => {
    const draft = larkTemplateDraft()
    assert.equal(draft.templateId, 'lark-assistant')
    assert.equal(draft.label, 'lark')
    assert.equal(draft.name.zh, '飞书助手')
    assert.ok(draft.plugin.includes('dsh-magica-imp-lark'))
  })

  it('ships no prefilled persona', () => {
    // 模板只声明平台能力。人格是每个助手自己的事：预填一段通用人格，用户建完还得先删掉它。
    assert.equal('persona' in larkTemplateDraft(), false)
  })
})
