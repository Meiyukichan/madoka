/**
 * 原子文件操作：读 JSON、原子写、`wx` 首发。
 *
 * 纪律（AGENTS.md 二.1）：原子写用 `tmp + fsync + rename`，**保留同步**——它保证的是
 * 文件完整性，不是吞吐。读侧无锁：rename 原子，读到的永远是完整文件。
 *
 * @module dsh-magica-castboard/host/imp/storage/atomic
 */
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'

/** 读 JSON 的结果：缺文件与坏 JSON 分开，调用方决定是否备份。 */
export type ReadJsonResult<T> =
  | { ok: true; value: T }
  | { ok: false; reason: 'missing' }
  | { ok: false; reason: 'invalid'; error: string }

/** 递归建目录；已存在不算错。 */
export function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true })
}

/** 读 JSON；不存在 → `missing`，解析失败 → `invalid`（不抛）。 */
export function readJson<T>(file: string): ReadJsonResult<T> {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    if (isEnoent(error)) return { ok: false, reason: 'missing' }
    return { ok: false, reason: 'invalid', error: errorText(error) }
  }
  try {
    return { ok: true, value: JSON.parse(text) as T }
  } catch (error) {
    return { ok: false, reason: 'invalid', error: errorText(error) }
  }
}

/**
 * 原子写文本：同目录 `tmp` → `fsync` → `rename`。
 * 任何一步失败都清掉 tmp，目标文件保持旧内容。
 */
export function writeFileAtomic(file: string, data: string): void {
  ensureDir(dirname(file))
  const tmp = `${file}.tmp-${String(process.pid)}-${randomUUID()}`
  let fd: number | undefined
  try {
    fd = openSync(tmp, 'w')
    writeFileSync(fd, data, 'utf8')
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameSync(tmp, file)
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // fd 可能已关闭；清理 tmp 才是重点
      }
    }
    try {
      unlinkSync(tmp)
    } catch {
      // tmp 没建出来或已被 rename，忽略
    }
    throw error
  }
}

/** 原子写 JSON（2 空格缩进 + 末尾换行，方便人读与 diff）。 */
export function writeJsonAtomic(file: string, value: unknown): void {
  writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`)
}

/**
 * `wx` 首发：文件已存在返回 `false`（**不覆盖**），成功返回 `true`。
 * 两个进程同时首发时，只有一个能落盘。
 */
export function createFileExclusive(file: string, data: string): boolean {
  ensureDir(dirname(file))
  let fd: number | undefined
  try {
    fd = openSync(file, 'wx')
    writeFileSync(fd, data, 'utf8')
    fsyncSync(fd)
    return true
  } catch (error) {
    if (isEexist(error)) return false
    throw error
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // 已关闭
      }
    }
  }
}

/** 备份一个读不动的文件：`<file>.corrupt-<ts>`；失败只返回 undefined。 */
export function backupCorrupt(file: string, now: number = Date.now()): string | undefined {
  const target = `${file}.corrupt-${String(now)}`
  try {
    renameSync(file, target)
    return target
  } catch {
    return undefined
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isEnoent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT'
}

function isEexist(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'EEXIST'
}
