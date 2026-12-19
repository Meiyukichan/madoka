import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

  it('records the open-to-everyone choice made at creation time', () => {
    const root = mkdtempRoot()
    const store = new LarkAppsStore(root)
    // "Open to everyone" was chosen in the creation wizard: no later confirmation click on the settings page is needed.
    store.upsert({ appId: 'cli_open', secret: 's1', openToEveryone: true })
    assert.equal(store.get('cli_open')?.allowlistAcknowledged, true)
    // Default ("allowlist only" chosen, or manual /connect): leaves the decision to the user, no on-the-spot allowance.
    store.upsert({ appId: 'cli_restricted', secret: 's2' })
    assert.notEqual(store.get('cli_restricted')?.allowlistAcknowledged, true)
  })

  it('grandfathers assistants created before the opt-in existed', () => {
    const root = mkdtempRoot()
    const key = readOrCreateKey(root)
    // Simulate a record written by an older version: no allowlistAcknowledged field.
    const legacy = {
      version: 1,
      apps: {
        cli_old: {
          appId: 'cli_old',
          domain: 'feishu',
          secret: encryptField('s1', key),
          createdAt: 1,
          updatedAt: 1,
        },
      },
    }
    writeFileSync(appsFile(root), `${JSON.stringify(legacy)}\n`, 'utf8')
    const store = new LarkAppsStore(root)
    // It has long run under "empty allowlist = unrestricted", and the upgrade must not lock it out.
    assert.equal(store.get('cli_old')?.allowlistAcknowledged, true)
  })
})
