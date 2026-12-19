/**
 * Directory lock unit tests: mutual exclusion, stale takeover, timeout, and startup cleanup.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { cleanStaleLocks, LockTimeoutError, withDirLock } from '../../../src/host/imp/storage/lock.ts'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'imp-lock-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('withDirLock', () => {
  it('serializes two holders', async () => {
    const lock = join(dir, 'a.lock')
    const order: string[] = []
    const first = withDirLock(lock, async () => {
      order.push('first-in')
      await new Promise(resolve => setTimeout(resolve, 30))
      order.push('first-out')
    })
    const second = withDirLock(lock, () => {
      order.push('second-in')
    })
    await Promise.all([first, second])
    assert.deepEqual(order, ['first-in', 'first-out', 'second-in'])
  })

  it('times out when the holder is fresh', async () => {
    const lock = join(dir, 'b.lock')
    let release: () => void = () => undefined
    const held = withDirLock(lock, () => new Promise<void>(resolve => {
      release = resolve
    }))
    await assert.rejects(
      () => withDirLock(lock, () => 'never', { timeoutMs: 80, staleMs: 60_000, pollMs: 10 }),
      (error: unknown) => error instanceof LockTimeoutError && error.code === 'busy',
    )
    release()
    await held
  })

  it('takes over a stale lock', async () => {
    const lock = join(dir, 'c.lock')
    mkdirSync(lock)
    writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: 999_999, at: Date.now() - 120_000 }))
    const result = await withDirLock(lock, () => 'ok', { staleMs: 30_000, timeoutMs: 1_000 })
    assert.equal(result, 'ok')
  })

  it('releases the directory after both success and failure', async () => {
    const lock = join(dir, 'd.lock')
    await withDirLock(lock, () => 'done')
    await assert.rejects(() => withDirLock(lock, () => {
      throw new Error('boom')
    }))
    // Can acquire again after release
    assert.equal(await withDirLock(lock, () => 'again'), 'again')
  })
})

describe('cleanStaleLocks', () => {
  it('removes only stale .lock directories', () => {
    const stale = join(dir, 'old.lock')
    const fresh = join(dir, 'new.lock')
    const data = join(dir, 'data')
    mkdirSync(stale)
    writeFileSync(join(stale, 'owner.json'), JSON.stringify({ pid: 1, at: Date.now() - 600_000 }))
    mkdirSync(fresh)
    writeFileSync(join(fresh, 'owner.json'), JSON.stringify({ pid: 2, at: Date.now() }))
    mkdirSync(data)

    const cleaned = cleanStaleLocks(dir, 30_000)
    assert.equal(cleaned, 1)
  })
})
