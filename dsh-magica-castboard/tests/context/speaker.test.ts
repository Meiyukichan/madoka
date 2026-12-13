import test from 'node:test'
import assert from 'node:assert/strict'

import { authorOf, speakerOf } from '../../src/host/context/speaker.ts'

test('speakerOf: reads the name from the current `[id (Name) HH:mm]` prefix', () => {
  assert.equal(speakerOf('[on_77de (Yuki) 02:10] 吃饭没'), 'Yuki')
  assert.equal(speakerOf('[on_6986 (snowMiku) 23:25] hi'), 'snowMiku')
})

test('speakerOf: still reads older `[id Name HH:mm]` comments already in history', () => {
  assert.equal(speakerOf('[ou_77de Yuki 02:10] 吃饭没'), 'Yuki')
  assert.equal(speakerOf('[ou_6986 snowMiku 23:25] hi'), 'snowMiku')
})

test('speakerOf: falls back to the id when there is no name, never invents one', () => {
  assert.equal(speakerOf('[on_dev 22:54] 无名字'), 'on_dev')
})

test('speakerOf: returns undefined for anything that is not the format (system comments)', () => {
  assert.equal(speakerOf('[系统] 执行失败：未观察到 turn/end'), undefined)
  assert.equal(speakerOf('普通正文'), undefined)
})

test('authorOf: 姓名与身份一起渲染，前缀缺失时退回云端账号', () => {
  // 同名的人无法区分，身份键才唯一；只给身份又不好读，所以两个都给。
  assert.equal(authorOf('[on_77de (Yuki) 02:10] 吃饭没', 'yukino'), 'Yuki on_77de')
  assert.equal(authorOf('[系统] 执行失败', 'yukino'), 'yukino')
  assert.equal(authorOf('普通正文', undefined), undefined)
})
