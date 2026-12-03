import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { LarkClient } from '../src/lark/client.ts'
import { downloadAttachment, safeFileName } from '../src/store/attachments.ts'
import { attachmentDir } from '../src/store/paths.ts'

let roots: string[] = []
afterEach(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
  roots = []
})

describe('safeFileName', () => {
  it('strips path separators and control chars', () => {
    assert.equal(safeFileName('..\\evil/../a.md', 'fallback'), '.._evil_.._a.md'.replace(/^\.+/, ''))
    assert.equal(safeFileName('a\u0000b.md', 'fallback'), 'a_b.md')
  })

  it('falls back when empty', () => {
    assert.equal(safeFileName('', 'fallback'), 'fallback')
  })
})

describe('downloadAttachment', () => {
  it('writes bytes into attachments/<chatId>/<fileKey>/', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lark-att-'))
    roots.push(root)
    const fetchImpl = (async (url: string | URL) => {
      if (String(url).includes('tenant_access_token')) {
        return { json: async () => ({ code: 0, msg: 'ok', tenant_access_token: 't', expire: 3600 }) } as Response
      }
      return {
        ok: true,
        arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
        headers: { get: () => 'text/markdown' },
      } as unknown as Response
    }) as unknown as typeof fetch
    const client = new LarkClient({ baseUrl: 'https://example.test', appId: 'a', appSecret: 's', fetchImpl })
    const saved = await downloadAttachment({
      client, root, chatId: 'oc_1', messageId: 'om_1', key: 'file_1', kind: 'file', name: 'a.md', fetchImpl,
    })
    assert.equal(saved.bytes, 3)
    assert.equal(saved.contentType, 'text/markdown')
    assert.ok(saved.path.startsWith(attachmentDir(root, 'oc_1', 'file_1')))
    assert.equal(readFileSync(saved.path).length, 3)
  })
})
