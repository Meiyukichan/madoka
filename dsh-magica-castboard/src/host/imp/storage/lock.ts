/**
 * Directory lock: `mkdir` is atomic, so losing the race means EEXIST.
 *
 * Used only for short "read → modify → atomic write" critical sections (registries, ledger, queue
 * compaction), **not a long-lived lease**: DSH guarantees only one process runs a given assistant's
 * session, so no heartbeat renewal is needed — only "after the holder crashes, someone else can
 * take over".
 *
 * @module dsh-magica-castboard/host/imp/storage/lock
 */
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** Lock acquisition failed: the caller decides whether to "skip this tick" or "return busy". */
export class LockTimeoutError extends Error {
  readonly code = 'busy' as const
  readonly lockDir: string
  readonly waitedMs: number
  constructor(lockDir: string, waitedMs: number) {
    super(`lock busy after ${String(waitedMs)}ms: ${lockDir}`)
    this.name = 'LockTimeoutError'
    this.lockDir = lockDir
    this.waitedMs = waitedMs
  }
}

export interface LockOptions {
  /** Maximum wait; throws {@link LockTimeoutError} on timeout. Default 5s. */
  readonly timeoutMs?: number
  /** An owner not updated for longer than this is stale and takeable. Default 30s. */
  readonly staleMs?: number
  /** Retry interval. Default 25ms. */
  readonly pollMs?: number
  readonly now?: () => number
  readonly sleep?: (ms: number) => Promise<void>
}

const DEFAULT_TIMEOUT_MS = 5_000
const DEFAULT_STALE_MS = 30_000
const DEFAULT_POLL_MS = 25

interface LockOwner {
  readonly pid: number
  readonly at: number
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, ms)
  })
}

/** Read the lock owner; returns undefined when unreadable (just created, not written yet). */
function readOwner(lockDir: string): LockOwner | undefined {
  try {
    const parsed = JSON.parse(readFileSync(join(lockDir, 'owner.json'), 'utf8')) as Partial<LockOwner>
    if (typeof parsed.pid !== 'number' || typeof parsed.at !== 'number') return undefined
    return { pid: parsed.pid, at: parsed.at }
  } catch {
    return undefined
  }
}

/** Directory mtime (used in the window before owner.json is written). */
function dirMtime(lockDir: string): number {
  try {
    return statSync(lockDir).mtimeMs
  } catch {
    return 0
  }
}

/**
 * Acquire a lock and run `fn`; always released, success or failure.
 *
 * Staleness: `owner.at` (or directory mtime when there is no owner) is more than `staleMs` old.
 * Takeover works by **renaming the whole lock directory out of the way** — rename is atomic, so
 * two processes never both believe they hold the lock.
 */
export async function withDirLock<T>(
  lockDir: string,
  fn: () => T | Promise<T>,
  options: LockOptions = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const staleMs = options.staleMs ?? DEFAULT_STALE_MS
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS
  const now = options.now ?? (() => Date.now())
  const sleep = options.sleep ?? defaultSleep

  const startedAt = now()
  for (;;) {
    try {
      mkdirSync(lockDir)
      break
    } catch (error) {
      if (!isEexist(error)) throw error
      const owner = readOwner(lockDir)
      const heldSince = owner?.at ?? dirMtime(lockDir)
      if (now() - heldSince > staleMs) {
        takeOver(lockDir, now())
        continue
      }
      if (now() - startedAt >= timeoutMs) throw new LockTimeoutError(lockDir, now() - startedAt)
      await sleep(pollMs)
    }
  }

  try {
    writeFileSync(join(lockDir, 'owner.json'), `${JSON.stringify({ pid: process.pid, at: now() })}\n`, 'utf8')
  } catch {
    // Failing to write owner.json only affects staleness detection, not mutual exclusion
  }

  try {
    return await fn()
  } finally {
    release(lockDir)
  }
}

/** Rename a stale lock out of the way; a failed rename (someone else took over first) also counts as success. */
function takeOver(lockDir: string, now: number): void {  const stale = `${lockDir}.stale-${String(now)}-${String(process.pid)}`
  try {
    renameSync(lockDir, stale)
  } catch {
    return
  }
  try {
    rmSync(stale, { recursive: true, force: true })
  } catch {
    // Left for startup cleanup
  }
}

function release(lockDir: string): void {
  try {
    rmSync(lockDir, { recursive: true, force: true })
  } catch {
    // A gone lock directory (taken over as stale) also counts as released
  }
}

/** Busy-wait 1~5ms; does not block the thread pool outside the event loop. */
function spinWait(ms: number): void {
  const signal = new Int32Array(new SharedArrayBuffer(4))
  Atomics.wait(signal, 0, 0, ms)
}

/**
 * Synchronous version: for low-write-frequency ledgers called from synchronous methods (e.g.
 * `imp-tracks.json`). Same semantics as {@link withDirLock}, just busy-waiting.
 */
export function withDirLockSync<T>(
  lockDir: string,
  fn: () => T,
  options: Omit<LockOptions, 'sleep'> = {},
): T {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const staleMs = options.staleMs ?? DEFAULT_STALE_MS
  const now = options.now ?? (() => Date.now())
  const startedAt = now()

  for (;;) {
    try {
      mkdirSync(lockDir)
      break
    } catch (error) {
      if (!isEexist(error)) throw error
      const owner = readOwner(lockDir)
      const heldSince = owner?.at ?? dirMtime(lockDir)
      if (now() - heldSince > staleMs) {
        takeOver(lockDir, now())
        continue
      }
      if (now() - startedAt >= timeoutMs) throw new LockTimeoutError(lockDir, now() - startedAt)
      spinWait(2)
    }
  }

  try {
    writeFileSync(join(lockDir, 'owner.json'), `${JSON.stringify({ pid: process.pid, at: now() })}\n`, 'utf8')
  } catch {
    // Failing to write owner.json only affects staleness detection, not mutual exclusion
  }

  try {
    return fn()
  } finally {
    release(lockDir)
  }
}

/**
 * Startup cleanup: move real lock directories under `parentDir` older than `staleMs` out of the
 * way; returns how many were cleaned. Only directories ending in `.lock` are touched so data
 * directories are not hit by mistake.
 */
export function cleanStaleLocks(parentDir: string, staleMs: number, now: () => number = () => Date.now()): number {
  let entries: string[]
  try {
    entries = readdirSync(parentDir)
  } catch {
    return 0
  }
  let cleaned = 0
  for (const name of entries) {
    if (!name.endsWith('.lock')) continue
    const lockDir = join(parentDir, name)
    const owner = readOwner(lockDir)
    const heldSince = owner?.at ?? dirMtime(lockDir)
    if (now() - heldSince <= staleMs) continue
    takeOver(lockDir, now())
    cleaned += 1
  }
  return cleaned
}

function isEexist(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'EEXIST'
}
