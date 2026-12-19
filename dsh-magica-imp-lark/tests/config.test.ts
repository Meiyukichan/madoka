import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'

import { DEFAULT_EVENT_PATH, DEFAULT_LABEL, resolveConfig } from '../src/config.ts'

describe('resolveConfig', () => {
  it('fills defaults and keeps absolute root', () => {
    const config = resolveConfig({ root: 'D:\\tmp\\lark' })
    assert.equal(config.root, 'D:\\tmp\\lark')
    assert.equal(config.domain, 'feishu')
    assert.equal(config.baseUrl, 'https://open.feishu.cn')
    assert.equal(config.label, DEFAULT_LABEL)
    assert.equal(config.eventPath, DEFAULT_EVENT_PATH)
    assert.equal(config.maxAttachments, 10)
  })

  it('defaults periodic reminders to 10 in direct chats and 20 in groups', () => {
    const config = resolveConfig({ root: 'D:\\tmp\\lark' })
    assert.equal(config.reminderP2pEvery, 10)
    assert.equal(config.reminderGroupEvery, 20)
  })

  it('switches domain for lark', () => {
    const config = resolveConfig({ root: 'D:\\tmp\\lark', domain: 'lark' })
    assert.equal(config.baseUrl, 'https://open.larksuite.com')
    assert.equal(config.wsBaseUrl, 'https://open.larksuite.com')
  })

  it('allows a local wsDomain override without changing HTTP baseUrl', () => {
    const config = resolveConfig({ root: 'D:\\tmp\\lark', wsDomain: 'http://127.0.0.1:3999/' })
    assert.equal(config.baseUrl, 'https://open.feishu.cn')
    assert.equal(config.wsBaseUrl, 'http://127.0.0.1:3999')
    const bare = resolveConfig({ root: 'D:\\tmp\\lark', wsDomain: '127.0.0.1:3999' })
    assert.equal(bare.wsBaseUrl, 'http://127.0.0.1:3999')
  })

  it('normalizes event path and rejects non-positive limits', () => {
    const config = resolveConfig({ root: 'D:\\tmp\\lark', eventPath: 'hooks/lark/', maxAttachments: 0, maxAttachmentBytes: -1 })
    assert.equal(config.eventPath, '/hooks/lark')
    assert.equal(config.maxAttachments, 10)
    assert.ok(config.maxAttachmentBytes > 0)
  })

  it('keeps explicit credentials only when present', () => {
    const withCred = resolveConfig({ root: 'D:\\tmp\\lark', appId: 'cli_x', appSecret: 's' })
    assert.equal(withCred.appId, 'cli_x')
    assert.equal(withCred.appSecret, 's')
    const without = resolveConfig({ root: 'D:\\tmp\\lark' })
    assert.equal(without.appId, undefined)
    assert.equal(without.appSecret, undefined)
    assert.ok(join(without.root).length > 0)
  })
})
