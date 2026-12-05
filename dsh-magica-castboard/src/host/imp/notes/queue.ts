/**
 * 队列文件操作：`queue/<channel>.jsonl`。
 *
 * 纪律：**只追加**；处理成功只推进游标，不删文件（docs §8.3）。清理只在
 * "全部消费 + >512KB + 5 分钟无写入"时做一次原子清空。
 *
 * @module dsh-magica-castboard/host/imp/notes/queue
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { appendFileSync } from 'node:fs'

import { ensureDir, writeFileAtomic } from '../storage/atomic.ts'
import { withDirLockSync } from '../storage/lock.ts'
import { queueDir, queueFile } from '../storage/paths.ts'
import { compactEntry, NOTE_MAX_BYTES, type ImpNoteEntry } from './schema.ts'

export interface AppendNoteResult {
  readonly ok: boolean
  readonly error?: 'note-too-large' | 'queue-write-failed'
  readonly detail?: string
}

/** 追加一行；超过 8KB 或写盘失败都明确返回，不静默截断。 */
export function appendNote(root: string, appId: string, entry: ImpNoteEntry): AppendNoteResult {
  const line = JSON.stringify(compactEntry(entry))
  if (Buffer.byteLength(line, 'utf8') > NOTE_MAX_BYTES) return { ok: false, error: 'note-too-large' }

  const file = queueFile(root, appId, entry.channel)
  try {
    ensureDir(queueDir(root, appId))
    withDirLockSync(`${file}.lock`, () => {
      appendFileSync(file, `${line}\n`, 'utf8')
    })
    return { ok: true }
  } catch (error) {
    return { ok: false, error: 'queue-write-failed', detail: error instanceof Error ? error.message : String(error) }
  }
}

/** 队列总行数（文件不存在 = 0）。 */
export function lineCount(file: string): number {
  if (!existsSync(file)) return 0
  const text = readFileSync(file, 'utf8')
  if (text === '') return 0
  // 末尾换行不算新行
  const lines = text.split('\n')
  return lines[lines.length - 1] === '' ? lines.length - 1 : lines.length
}

/** 读取游标之后的行（游标是"已消费行数"）。 */
export function readSince(file: string, consumed: number): string[] {
  if (!existsSync(file)) return []
  const lines = readFileSync(file, 'utf8').split('\n').filter(line => line !== '')
  return lines.slice(Math.max(0, consumed))
}

/** 物化一个批次文件（游标 → EOF），返回写了几行。 */
export function writeBatch(targetFile: string, lines: readonly string[]): number {
  writeFileAtomic(targetFile, lines.map(line => `${line}\n`).join(''))
  return lines.length
}

export interface CompactPolicy {
  /** 全部消费（游标 = 行数）才允许清空。 */
  readonly consumed: number
  readonly total: number
  /** 文件大小阈值（字节）。 */
  readonly thresholdBytes: number
  /** 距最后一次写入的静默期（毫秒）。 */
  readonly quietMs: number
}

/**
 * 是否该清理：全部消费 + 超过阈值 + 已静默。
 * 清理是"原子重写为空"，调用方负责把游标归零。
 */
export function shouldCompact(file: string, policy: CompactPolicy, now: number): boolean {
  if (policy.total === 0 || policy.consumed < policy.total) return false
  if (!existsSync(file)) return false
  const info = statSync(file)
  if (info.size < policy.thresholdBytes) return false
  return now - info.mtimeMs >= policy.quietMs
}

/** 原子清空（调用方已持有锁）。 */
export function clearQueue(file: string): void {
  writeFileAtomic(file, '')
}
