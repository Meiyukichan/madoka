import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { decryptField, encryptField, readOrCreateKey } from '../src/store/crypto.ts'
import { LarkAppsStore } from '../src/store/apps.ts'
import { appsFile } from '../src/store/paths.ts'

let roots: string[] = []
afterEach(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
  roots = []
})

describe('field crypto', () => {
  it('round-trips a secret', () => {
    const key = readOrCreateKey(mkdtempRoot())
    const value = encryptField('super-secret', key)
    assert.equal(decryptField(value, key), 'super-secret')
  })
})

function mkdtempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'lark-key-'))
  roots.push(root)
  return root
}

describe('LarkAppsStore', () => {
  it('stores secrets encrypted, never plaintext on disk', () => {
    const root = mkdtempRoot()
    const store = new LarkAppsStore(root)
    store.upsert({ appId: 'cli_a', secret: 'shh-123', label: 'DSH', domain: 'feishu' })
    const raw = readFileSync(appsFile(root), 'utf8')
    assert.ok(!raw.includes('shh-123'))
    assert.ok(raw.includes('"v": 1'))
    assert.equal(store.secretOf('cli_a'), 'shh-123')
  })

  it('persists across reopen and supports removal', () => {
    const root = mkdtempRoot()
    const store = new LarkAppsStore(root)
    store.upsert({ appId: 'cli_a', secret: 's1' })
    store.upsert({ appId: 'cli_b', secret: 's2' })
    store.remove('cli_a')
    const reopened = new LarkAppsStore(root)
    assert.equal(reopened.list().length, 1)
    assert.equal(reopened.secretOf('cli_b'), 's2')
    assert.equal(reopened.secretOf('cli_a'), undefined)
  })
})
