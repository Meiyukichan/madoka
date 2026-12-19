/**
 * i18n dictionaries: zh / en key sets must match exactly (AGENTS.md section 4.5).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { en, zh } from '../src/client/locales.ts'

test('zh / en 字典键集一致且无空值', () => {
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort())
  for (const [key, value] of Object.entries(zh)) {
    assert.ok(value.trim() !== '', `zh.${key} is empty`)
  }
  for (const [key, value] of Object.entries(en)) {
    assert.ok(value.trim() !== '', `en.${key} is empty`)
  }
})
