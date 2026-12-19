/**
 * Queue file operations: `queue/<channel>.jsonl`.
 *
 * Rule: **append only**; success only advances the cursor and never deletes the file (docs §8.3).
 * Clearing happens only when "all consumed + >512KB + 5 minutes without writes", as one atomic clear.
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

/** Append one line; over 8KB or a disk failure is reported explicitly, never silently truncated. */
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

/** Total queue lines (missing file = 0). */
export function lineCount(file: string): number {
  if (!existsSync(file)) return 0
  const text = readFileSync(file, 'utf8')
  if (text === '') return 0
  // A trailing newline does not count as a new line
  const lines = text.split('\n')
  return lines[lines.length - 1] === '' ? lines.length - 1 : lines.length
}

/** Read lines after the cursor (the cursor is "consumed line count"). */
export function readSince(file: string, consumed: number): string[] {
  if (!existsSync(file)) return []
  const lines = readFileSync(file, 'utf8').split('\n').filter(line => line !== '')
  return lines.slice(Math.max(0, consumed))
}

/** Materialize a batch file (cursor → EOF); returns how many lines were written. */
export function writeBatch(targetFile: string, lines: readonly string[]): number {
  writeFileAtomic(targetFile, lines.map(line => `${line}\n`).join(''))
  return lines.length
}

export interface CompactPolicy {
  /** Clearing is allowed only when everything is consumed (cursor = line count). */
  readonly consumed: number
  readonly total: number
  /** File size threshold (bytes). */
  readonly thresholdBytes: number
  /** Quiet period since the last write (ms). */
  readonly quietMs: number
}

/**
 * Whether to clear: all consumed + over threshold + quiet.
 * Clearing is an "atomic rewrite to empty"; the caller resets the cursor to zero.
 */
export function shouldCompact(file: string, policy: CompactPolicy, now: number): boolean {
  if (policy.total === 0 || policy.consumed < policy.total) return false
  if (!existsSync(file)) return false
  const info = statSync(file)
  if (info.size < policy.thresholdBytes) return false
  return now - info.mtimeMs >= policy.quietMs
}

/** Atomic clear (the caller already holds the lock). */
export function clearQueue(file: string): void {
  writeFileAtomic(file, '')
}
