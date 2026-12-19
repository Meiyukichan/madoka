/**
 * Atomic file operations: read JSON, atomic write, `wx` first-write.
 *
 * Rule (AGENTS.md §2.1): atomic writes use `tmp + fsync + rename` and stay **synchronous** — they
 * guarantee file integrity, not throughput. Reads are lock-free: rename is atomic, so a read
 * always sees a complete file.
 *
 * @module dsh-magica-castboard/host/imp/storage/atomic
 */
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'

/** Result of reading JSON: missing file and broken JSON are distinct, so the caller decides whether to back up. */
export type ReadJsonResult<T> =
  | { ok: true; value: T }
  | { ok: false; reason: 'missing' }
  | { ok: false; reason: 'invalid'; error: string }

/** Create directories recursively; already existing is not an error. */
export function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true })
}

/** Read JSON; missing → `missing`, parse failure → `invalid` (never throws). */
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
 * Atomic text write: same-directory `tmp` → `fsync` → `rename`.
 * Any failing step cleans up tmp and the target keeps its old content.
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
        // The fd may already be closed; cleaning up tmp is what matters
      }
    }
    try {
      unlinkSync(tmp)
    } catch {
      // tmp was never created or was already renamed; ignore
    }
    throw error
  }
}

/** Atomic JSON write (2-space indent + trailing newline, easy to read and diff). */
export function writeJsonAtomic(file: string, value: unknown): void {
  writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`)
}

/**
 * `wx` first-write: returns `false` when the file already exists (**no overwrite**), `true` on success.
 * When two processes first-write at once, only one lands.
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
        // Already closed
      }
    }
  }
}

/** Back up an unreadable file as `<file>.corrupt-<ts>`; on failure just returns undefined. */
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
