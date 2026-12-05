import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { normalizeMessage, renderMentions } from '../src/lark/normalize.ts'

const base = {
  sender: { sender_id: { open_id: 'ou_sender' } },
}

describe('normalizeMessage', () => {
  it('normalizes a group text with mention', () => {
    const message = normalizeMessage({
      ...base,
      message: {
        message_id: 'om_1',
        chat_id: 'oc_1',
        chat_type: 'group',
        message_type: 'text',
        content: JSON.stringify({ text: '@_user_1 晚上好' }),
        mentions: [{ key: '@_user_1', name: 'DSH 助手', id: { open_id: 'ou_bot' } }],
      },
    })
    assert.equal(message?.chatType, 'group')
    assert.equal(message?.text, '@DSH 助手 晚上好')
    assert.equal(message?.senderId, 'ou_sender')
    assert.equal(message?.attachments.length, 0)
  })

  it('keys the sender on union_id and keeps open_id for per-app APIs', () => {
    // open_id differs per app; union_id is the only id that matches the same person
    // in a direct chat, a group chat, and under another bot.
    const message = normalizeMessage({
      sender: { sender_id: { open_id: 'ou_per_app', union_id: 'on_stable' } },
      message: { message_id: 'om_u', chat_id: 'oc_1', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: 'hi' }) },
    })
    assert.equal(message?.senderId, 'on_stable')
    assert.equal(message?.senderOpenId, 'ou_per_app')
  })

  it('falls back to open_id only when the event carries no union_id', () => {
    const message = normalizeMessage({
      ...base,
      message: { message_id: 'om_f', chat_id: 'oc_1', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: 'hi' }) },
    })
    assert.equal(message?.senderId, 'ou_sender')
  })

  it('normalizes an image', () => {
    const message = normalizeMessage({
      ...base,
      message: {
        message_id: 'om_2',
        chat_id: 'oc_1',
        chat_type: 'p2p',
        message_type: 'image',
        content: JSON.stringify({ image_key: 'img_1' }),
      },
    })
    assert.deepEqual(message?.attachments, [{ kind: 'image', key: 'img_1' }])
  })

  it('normalizes a file', () => {
    const message = normalizeMessage({
      ...base,
      message: {
        message_id: 'om_3',
        chat_id: 'oc_1',
        chat_type: 'group',
        message_type: 'file',
        content: JSON.stringify({ file_key: 'file_1', file_name: 'a.md' }),
      },
    })
    assert.deepEqual(message?.attachments, [{ kind: 'file', key: 'file_1', name: 'a.md' }])
  })

  it('normalizes rich text with images and files', () => {
    const message = normalizeMessage({
      ...base,
      message: {
        message_id: 'om_4',
        chat_id: 'oc_1',
        chat_type: 'group',
        message_type: 'post',
        content: JSON.stringify({
          title: '标题',
          content: [[{ tag: 'text', text: '看这个：' }, { tag: 'a', text: '链接', href: 'https://x' }], [{ tag: 'img', image_key: 'img_2' }]],
          files: [{ file_key: 'file_2', file_name: 'b.md' }],
        }),
      },
    })
    assert.equal(message?.text, '标题\n看这个：链接(https://x)')
    assert.deepEqual(message?.attachments, [
      { kind: 'image', key: 'img_2' },
      { kind: 'file', key: 'file_2', name: 'b.md' },
    ])
  })

  it('returns undefined without message id', () => {
    assert.equal(normalizeMessage({ message: { chat_id: 'oc_1' } }), undefined)
  })

  it('renderMentions handles at tags and placeholders', () => {
    assert.equal(renderMentions('<at user_id="ou_x">Tom</at> 你好', []), '@Tom 你好')
    assert.equal(renderMentions('@_user_2 在吗', [{ key: '@_user_2', name: '小明' }]), '@小明 在吗')
  })
})
