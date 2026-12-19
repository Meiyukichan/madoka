import test from 'node:test'
import assert from 'node:assert/strict'

import { authorOf, speakerOf } from '../../src/host/context/speaker.ts'

test('speakerOf: reads the name from the current `[id (Name) HH:mm]` prefix', () => {
  assert.equal(speakerOf('[on_example (Alice) 02:10] 吃饭没'), 'Alice')
  assert.equal(speakerOf('[on_example (Bob) 23:25] hi'), 'Bob')
})

test('speakerOf: still reads older `[id Name HH:mm]` comments already in history', () => {
  assert.equal(speakerOf('[ou_example Alice 02:10] 吃饭没'), 'Alice')
  assert.equal(speakerOf('[ou_example Bob 23:25] hi'), 'Bob')
})

test('speakerOf: falls back to the id when there is no name, never invents one', () => {
  assert.equal(speakerOf('[on_dev 22:54] 无名字'), 'on_dev')
})

test('speakerOf: returns undefined for anything that is not the format (system comments)', () => {
  assert.equal(speakerOf('[系统] 执行失败：未观察到 turn/end'), undefined)
  assert.equal(speakerOf('普通正文'), undefined)
})

test('authorOf: 姓名与身份一起渲染，前缀缺失时退回云端账号', () => {
  // People with the same name cannot be told apart, so the identity key is what is unique;
  // giving only the identity is hard to read, so both are provided.
  assert.equal(authorOf('[on_example (Alice) 02:10] 吃饭没', 'demo-account'), 'Alice on_example')
  assert.equal(authorOf('[系统] 执行失败', 'demo-account'), 'demo-account')
  assert.equal(authorOf('普通正文', undefined), undefined)
})
