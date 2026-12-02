import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { describe, it } from 'node:test'

import {
  STORE_VERSION,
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
        version: STORE_VERSION,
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

  it('reads a v1 record without an agent field (legacy sessions belong to dsh)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'spellbook-v1-'))
    try {
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'legacy-1.json'), JSON.stringify({
        version: 1,
        sessionId: 'legacy-1',
        kind: 'workspace',
        createdAt: 1,
        updatedAt: 1,
      }), 'utf8')
      const record = new SessionRecordStore(dir).get('legacy-1')
      assert.equal(record?.version, 1)
      assert.equal(record?.agent, undefined)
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
