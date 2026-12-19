/**
 * Skill arguments submitted by the settings page: name and description must travel together into `skills.json`.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { skillsOf } from '../src/http/api.ts'

test('技能带描述原样保留，空白被裁掉', () => {
  const skills = skillsOf([
    { name: ' web-search ', description: ' Search the web for current information. ' },
    { name: 'hindsight', description: 'memory pages' },
  ])
  assert.deepEqual(skills, [
    { name: 'web-search', description: 'Search the web for current information.' },
    { name: 'hindsight', description: 'memory pages' },
  ])
})

test('旧客户端只传名字时描述留空，不丢技能', () => {
  assert.deepEqual(skillsOf([' web-search ', 'hindsight']), [
    { name: 'web-search', description: '' },
    { name: 'hindsight', description: '' },
  ])
})

test('没有名字的条目被丢弃', () => {
  assert.deepEqual(skillsOf([{ description: 'no name' }, '', { name: '   ' }, null, 42]), [])
})
