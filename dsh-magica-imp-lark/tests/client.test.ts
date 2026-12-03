import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { LarkClient } from '../src/lark/client.ts'

function fakeFetch(handler: (url: string, init?: RequestInit) => unknown): typeof fetch {
  return (async (url: string | URL, init?: RequestInit) => {
    const body = handler(String(url), init)
    return { json: async () => body, ok: true } as Response
  }) as unknown as typeof fetch
}

describe('LarkClient', () => {
  it('caches tenant token until near expiry', async () => {
    let now = 1_000
    let tokenCalls = 0
    const client = new LarkClient({
      baseUrl: 'https://example.test',
      appId: 'cli_x',
      appSecret: 'secret',
      now: () => now,
      fetchImpl: fakeFetch(url => {
        if (url.endsWith('/tenant_access_token/internal')) {
          tokenCalls += 1
          return { code: 0, msg: 'ok', tenant_access_token: `t${String(tokenCalls)}`, expire: 3600 }
        }
        return { code: 0, msg: 'ok', data: { ok: true } }
      }) as unknown as typeof fetch,
    })
    assert.equal(await client.tenantToken(), 't1')
    assert.equal(await client.tenantToken(), 't1')
    assert.equal(tokenCalls, 1)
    now += 3_500_000
    assert.equal(await client.tenantToken(), 't2')
  })

  it('throws on non-zero business code', async () => {
    const client = new LarkClient({
      baseUrl: 'https://example.test',
      appId: 'cli_x',
      appSecret: 'secret',
      fetchImpl: fakeFetch(() => ({ code: 99991663, msg: 'invalid token' })) as unknown as typeof fetch,
    })
    await assert.rejects(() => client.call('GET', '/open-apis/im/v1/chats/oc_1'), /99991663/)
  })

  it('sends token header on authenticated calls', async () => {
    const seen: Array<string | undefined> = []
    const client = new LarkClient({
      baseUrl: 'https://example.test',
      appId: 'cli_x',
      appSecret: 'secret',
      fetchImpl: fakeFetch((url, init) => {
        const headers = init?.headers as Record<string, string> | undefined
        seen.push(headers?.authorization)
        if (url.endsWith('/tenant_access_token/internal')) return { code: 0, msg: 'ok', tenant_access_token: 't', expire: 3600 }
        return { code: 0, msg: 'ok', data: {} }
      }) as unknown as typeof fetch,
    })
    await client.call('GET', '/open-apis/im/v1/chats/oc_1')
    assert.equal(seen.at(-1), 'Bearer t')
  })
})
