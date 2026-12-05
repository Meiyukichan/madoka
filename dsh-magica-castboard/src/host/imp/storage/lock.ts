/**
 * 目录锁：`mkdir` 是原子的，抢不到就是 EEXIST。
 *
 * 只用于"读 → 改 → 原子写"的短临界区（注册表、台账、队列压缩），**不是长期租约**：
 * DSH 保证同一个助手的会话只有一个进程在跑，所以这里不需要心跳续约，只需要
 * "持锁者崩了以后别人能接管"。
 *
 * @module dsh-magica-castboard/host/imp/storage/lock
 */
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** 抢锁失败：调用方据此决定"这一拍跳过"还是"直接返回 busy"。 */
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
  /** 最长等待；超时抛 {@link LockTimeoutError}。默认 5s。 */
  readonly timeoutMs?: number
  /** 超过这个时长没更新 owner 就视为陈旧、可接管。默认 30s。 */
  readonly staleMs?: number
  /** 重试间隔。默认 25ms。 */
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

/** 读锁的 owner；读不到（刚建、还没写）时返回 undefined。 */
function readOwner(lockDir: string): LockOwner | undefined {
  try {
    const parsed = JSON.parse(readFileSync(join(lockDir, 'owner.json'), 'utf8')) as Partial<LockOwner>
    if (typeof parsed.pid !== 'number' || typeof parsed.at !== 'number') return undefined
    return { pid: parsed.pid, at: parsed.at }
  } catch {
    return undefined
  }
}

/** 目录的 mtime（owner.json 还没写出来的那个窗口用它判断）。 */
function dirMtime(lockDir: string): number {
  try {
    return statSync(lockDir).mtimeMs
  } catch {
    return 0
  }
}

/**
 * 抢一把锁并执行 `fn`；无论成败都会释放。
 *
 * 陈旧判定：`owner.at`（没有 owner 时用目录 mtime）距现在超过 `staleMs`。
 * 接管方式是**把整个锁目录改名挪走**——rename 原子，不会出现"两个进程都以为自己持锁"。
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
    // owner.json 写不进去只影响陈旧判定，不影响互斥
  }

  try {
    return await fn()
  } finally {
    release(lockDir)
  }
}

/** 把陈旧锁改名挪走；改名失败（别人先接管了）也算成功。 */
function takeOver(lockDir: string, now: number): void {  const stale = `${lockDir}.stale-${String(now)}-${String(process.pid)}`
  try {
    renameSync(lockDir, stale)
  } catch {
    return
  }
  try {
    rmSync(stale, { recursive: true, force: true })
  } catch {
    // 留给启动清理
  }
}

function release(lockDir: string): void {
  try {
    rmSync(lockDir, { recursive: true, force: true })
  } catch {
    // 锁目录消失（被当陈旧接管）也算释放
  }
}

/** 忙等 1~5ms；不阻塞事件循环之外的线程池。 */
function spinWait(ms: number): void {
  const signal = new Int32Array(new SharedArrayBuffer(4))
  Atomics.wait(signal, 0, 0, ms)
}

/**
 * 同步版：给"写频率低、调用方是同步方法"的账本用（如 `imp-tracks.json`）。
 * 语义与 {@link withDirLock} 一致，只是等待用忙等。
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
    // owner.json 写不进去只影响陈旧判定，不影响互斥
  }

  try {
    return fn()
  } finally {
    release(lockDir)
  }
}

/**
 * 启动清理：把 `parentDir` 下超过 `staleMs` 的真实锁目录挪走，返回清掉的数量。
 * 只处理以 `.lock` 结尾的目录，避免误伤数据目录。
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
