import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { LarkClient } from '../src/lark/client.ts'
import { LarkOutbound, MAX_TEXT_CHARS, splitText } from '../src/lark/outbound.ts'

function clientWithFake(fetchImpl: typeof fetch): LarkClient {
  return new LarkClient({ baseUrl: 'https://example.test', appId: 'a', appSecret: 's', fetchImpl })
}

describe('splitText', () => {
  it('keeps short text as one chunk', () => {
    assert.deepEqual(splitText('hi'), ['hi'])
  })

  it('splits long text without losing characters', () => {
    const text = '段落。'.repeat(2_000)
    const chunks = splitText(text, 100)
    assert.ok(chunks.length > 1)
    assert.equal(chunks.join(''), text)
    assert.ok(chunks.every(chunk => chunk.length <= 100))
  })

  it('uses default max', () => {
    assert.ok(MAX_TEXT_CHARS >= 1_000)
  })
})

describe('LarkOutbound', () => {
  it('sends chunked text with at prefix', async () => {
    const calls: Array<{ url: string; body: string | undefined }> = []
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      const body = typeof init?.body === 'string' ? init.body : undefined
      calls.push({ url: String(url), body })
      if (String(url).endsWith('/tenant_access_token/internal')) {
        return { json: async () => ({ code: 0, msg: 'ok', tenant_access_token: 't', expire: 3600 }) } as Response
      }
      return { json: async () => ({ code: 0, msg: 'ok', data: { message_id: `om_${String(calls.length)}` } }) } as Response
    }) as unknown as typeof fetch
    const outbound = new LarkOutbound({ client: clientWithFake(fetchImpl), baseUrl: 'https://example.test', fetchImpl })
    const ids = await outbound.sendText({ chatId: 'oc_1', at: ['ou_a'] }, 'hello')
    assert.deepEqual(ids, [`om_${String(calls.length)}`])
    const messageCall = calls.find(call => call.url.includes('/im/v1/messages'))
    const parsed = JSON.parse(String(messageCall?.body)) as { content: string }
    const content = JSON.parse(parsed.content) as { text: string }
    assert.ok(content.text.includes('<at user_id="ou_a"></at>'))
    assert.ok(content.text.includes('hello'))
  })

  it('mentions only once when long text is split into several messages', async () => {
    const texts: string[] = []
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      if (String(url).endsWith('/tenant_access_token/internal')) {
        return { json: async () => ({ code: 0, msg: 'ok', tenant_access_token: 't', expire: 3600 }) } as Response
      }
      const body = typeof init?.body === 'string' ? init.body : '{}'
      const parsed = JSON.parse(body) as { content?: string }
      if (parsed.content !== undefined) {
        texts.push((JSON.parse(parsed.content) as { text: string }).text)
      }
      return { json: async () => ({ code: 0, msg: 'ok', data: { message_id: `om_${String(texts.length)}` } }) } as Response
    }) as unknown as typeof fetch
    const outbound = new LarkOutbound({ client: clientWithFake(fetchImpl), baseUrl: 'https://example.test', fetchImpl })
    const long = 'x'.repeat(MAX_TEXT_CHARS + 10)
    await outbound.sendText({ chatId: 'oc_1', at: ['ou_a'] }, long)
    assert.equal(texts.length, 2)
    assert.ok(texts[0]?.includes('<at user_id="ou_a"></at>'))
    assert.ok(!texts[1]?.includes('<at '))
    assert.equal(texts.join(''), `<at user_id="ou_a"></at> ${long}`)
  })

  it('replies to a message when replyTo is set', async () => {
    const urls: string[] = []
    const fetchImpl = (async (url: string | URL) => {
      urls.push(String(url))
      if (String(url).endsWith('/tenant_access_token/internal')) {
        return { json: async () => ({ code: 0, msg: 'ok', tenant_access_token: 't', expire: 3600 }) } as Response
      }
      return { json: async () => ({ code: 0, msg: 'ok', data: { message_id: 'om_r' } }) } as Response
    }) as unknown as typeof fetch
    const outbound = new LarkOutbound({ client: clientWithFake(fetchImpl), baseUrl: 'https://example.test', fetchImpl })
    assert.deepEqual(await outbound.sendText({ chatId: 'oc_1', replyTo: 'om_src' }, 'hi'), ['om_r'])
    assert.ok(urls.some(url => url.includes('/messages/om_src/reply')))
  })
})
