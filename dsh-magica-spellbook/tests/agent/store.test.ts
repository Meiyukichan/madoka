import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { describe, it } from 'node:test'

import {
  SessionRecordStore,
  getSessionStore,
  resolveStoreDir,
} from '../../src/agent/store.ts'

describe('agent session store', () => {
  it('uses storages/spellbook/sessions, not storages/magica', () => {
    const home = mkdtempSync(join(tmpdir(), 'spellbook-home-'))
    try {
      const ctx = {
        get: (name: string) => name === 'dshHomePath'
          ? (...segments: string[]) => join(home, ...segments)
          : undefined,
      }
      const dir = resolveStoreDir(ctx)
      assert.equal(dir, join(home, 'storages', 'spellbook', 'sessions'))
      assert.ok(!dir.includes(`${sep}magica${sep}`))
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('stores and reloads a record without a DSH session module', () => {
    const dir = mkdtempSync(join(tmpdir(), 'spellbook-store-'))
    try {
      const store = new SessionRecordStore(dir)
      const record = {
        version: 1,
        sessionId: 's-1',
        kind: 'workspace' as const,
        createdAt: 1,
        updatedAt: 1,
      }
      store.put(record)
      const fresh = new SessionRecordStore(dir)
      assert.deepEqual(fresh.get('s-1'), record)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('getSessionStore is idempotent for one directory', () => {
    const dir = mkdtempSync(join(tmpdir(), 'spellbook-store-'))
    try {
      const ctx = { get: () => undefined }
      assert.equal(getSessionStore(ctx, dir), getSessionStore(ctx, dir))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reads and migrates a legacy magica record to spellbook', () => {
    const root = mkdtempSync(join(tmpdir(), 'spellbook-migrate-'))
    try {
      const legacy = join(root, 'magica')
      const current = join(root, 'spellbook')
      const oldStore = new SessionRecordStore(legacy)
      oldStore.put({
        sessionId: 'old-1',
        kind: 'workspace',
        createdAt: 1,
        updatedAt: 1,
      })
      const store = new SessionRecordStore(current, [legacy])
      assert.equal(store.get('old-1')?.sessionId, 'old-1')
      assert.equal(new SessionRecordStore(current).get('old-1')?.sessionId, 'old-1')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
