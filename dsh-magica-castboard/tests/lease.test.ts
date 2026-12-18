/**
 * Storage lease: dead-owner immediate takeover, stale fallback, and heartbeat cadence.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  DEFAULT_HEARTBEAT_MS,
  DEFAULT_STALE_MS,
  StorageLease,
  parseHolder,
  pidExists,
} from '../src/host/ledger/lease.ts'
import { tempRoot } from './helpers.ts'

function fakeClock(initial: number) {
  let now = initial
  let next = 0
  const timers = new Map<number, () => void>()
  return {
    now: () => now,
    advance(ms: number): void {
      now += ms
    },
    setTimer(fn: () => void): number {
      const id = ++next
      timers.set(id, fn)
      return id
    },
    clearTimer(handle: unknown): void {
      timers.delete(handle as number)
    },
    tick(): void {
      const callbacks = [...timers.values()]
      timers.clear()
      for (const fn of callbacks) fn()
    },
  }
}

function seat(file: string, instanceId: string, pid: number, heartbeatAt: number): void {
  writeFileSync(file, JSON.stringify({ pid, instanceId, since: heartbeatAt, heartbeatAt }), 'utf8')
}

test('lease defaults: 15s heartbeat with a stale window safely above it', () => {
  assert.equal(DEFAULT_HEARTBEAT_MS, 15_000)
  assert.equal(DEFAULT_STALE_MS, 30_000)
  assert.ok(DEFAULT_HEARTBEAT_MS < DEFAULT_STALE_MS)
})

test('a fresh lease held by a dead pid is claimed immediately', (t) => {
  const root = tempRoot(t)
  const file = join(root, 'castboard.pid')
  const clock = fakeClock(10_000)
  seat(file, 'old-owner', 4242, 9_000)

  let promoted = 0
  const lease = new StorageLease({
    file,
    instanceId: 'new-owner',
    pid: process.pid,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    pidAlive: pid => pid === process.pid,
    onPromoted: () => { promoted += 1 },
  })
  assert.equal(lease.start(), 'owner', 'dead owner pid must be taken over even with a fresh heartbeat')
  assert.equal(parseHolder(readFileSync(file, 'utf8'))?.instanceId, 'new-owner')
  assert.equal(promoted, 0, 'initial acquisition is not a promotion')
  lease.dispose()
})

test('a live pid with a fresh heartbeat stays secondary until the stale window expires', async (t) => {
  const root = tempRoot(t)
  const file = join(root, 'castboard.pid')
  const clock = fakeClock(10_000)
  seat(file, 'old-owner', 4242, 10_000)

  let promoted = 0
  const lease = new StorageLease({
    file,
    instanceId: 'new-owner',
    pid: process.pid,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    pidAlive: () => true,
    onPromoted: () => { promoted += 1 },
  })
  assert.equal(lease.start(), 'secondary')

  clock.advance(DEFAULT_STALE_MS - 1)
  clock.tick()
  assert.equal(lease.isOwner(), false, 'still inside the stale window')

  clock.advance(1)
  clock.tick()
  assert.equal(lease.isOwner(), true, 'stale window expired')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(promoted, 1)
  lease.dispose()
})

test('pidExists recognizes the current process and rejects invalid pids', () => {
  assert.equal(pidExists(process.pid), true)
  assert.equal(pidExists(0), false)
  assert.equal(pidExists(-1), false)
})
