import test from 'node:test'
import assert from 'node:assert/strict'

import { authorOf, speakerOf } from '../../src/host/context/speaker.ts'

test('speakerOf：从 `[id name HH:mm]` 前缀取名字', () => {
  assert.equal(speakerOf('[ou_77de Yuki 02:10] 吃饭没'), 'Yuki')
  assert.equal(speakerOf('[ou_6986 snowMiku 23:25] hi'), 'snowMiku')
})

test('speakerOf：只有 id 时退回 id，不伪造名字', () => {
  assert.equal(speakerOf('[ou_dev 22:54] 无名字'), 'ou_dev')
})

test('speakerOf：不像该格式时返回 undefined（系统评论不受影响）', () => {
  assert.equal(speakerOf('[系统] 执行失败：未观察到 turn/end'), undefined)
  assert.equal(speakerOf('普通正文'), undefined)
})

test('authorOf：前缀优先，其次云端账号', () => {
  assert.equal(authorOf('[ou_77de Yuki 02:10] 吃饭没', 'yukino'), 'Yuki')
  assert.equal(authorOf('[系统] 执行失败', 'yukino'), 'yukino')
  assert.equal(authorOf('普通正文', undefined), undefined)
})
