/**
 * Files (F1–F3): the content lives at `dataDir/files/<fileId>`, **no metadata table**.
 *
 * Therefore:
 *  - Cannot tell "who uploaded it" → F3 is administrator-only
 *  - Cannot restore the original filename → download sets `Content-Disposition` to `fileId`
 *  - Does not check whether fileId exists (only validates the UUID v4 format)
 */
import type { DatabaseSync } from 'node:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync, mkdirSync, renameSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import type { Readable } from 'node:stream'
import { errors, nowIso } from '../../errors.js'
import { row } from '../../db/rows.js'
import type { CurrentUser } from '../../auth/guard.js'

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

export interface FileVo {
  fileId: string
  fileName: string
  size: number
  sha256: string
  createdAt: string
}

export interface FileServiceDeps {
  db: DatabaseSync
  dataDir: string
  maxUploadBytes: number
}

export class FileService {
  private readonly filesDir: string

  constructor(private readonly deps: FileServiceDeps) {
    this.filesDir = join(deps.dataDir, 'files')
    mkdirSync(this.filesDir, { recursive: true })
  }

  /** Format validation only; never touches disk (prevents path traversal) */
  static isFileId(value: string): boolean {
    return UUID_V4_RE.test(value)
  }

  private pathOf(fileId: string): string {
    if (!FileService.isFileId(fileId)) throw errors.invalidFileId()
    return join(this.filesDir, fileId)
  }

  /**
   * F1 upload: stream to disk while computing sha256.
   * Order: write `.tmp` → verify hash → rename to the final name; clean up partial files on any failure.
   */
  async upload(stream: Readable, headers: { fileName?: string; sha256?: string }): Promise<FileVo> {
    const fileName = decodeFileName(headers.fileName)
    const expected = headers.sha256 ? headers.sha256.toLowerCase() : null
    if (expected && !/^[0-9a-f]{64}$/.test(expected)) throw errors.invalidRequest('X-File-Sha256 必须是 64 位小写 hex')

    const fileId = randomUUID()
    const tmp = join(this.filesDir, `${fileId}.tmp`)
    const final = join(this.filesDir, fileId)
    const hash = createHash('sha256')
    let size = 0

    try {
      // Manual pump: computes the hash and can abort immediately on overflow (without reading the whole body into memory)
      const maxBytes = this.deps.maxUploadBytes
      await pipeline(
        stream,
        async function* (source: AsyncIterable<Buffer | string>) {
          for await (const raw of source) {
            const chunk = typeof raw === 'string' ? Buffer.from(raw) : raw
            size += chunk.length
            if (size > maxBytes) throw errors.invalidRequest(`文件超过上限 ${maxBytes} 字节`)
            hash.update(chunk)
            yield chunk
          }
        },
        createWriteStream(tmp),
      )

      const sha256 = hash.digest('hex')
      if (expected && sha256 !== expected) {
        unlinkSync(tmp)
        throw errors.sha256Mismatch()
      }
      renameSync(tmp, final)
      return { fileId, fileName, size, sha256, createdAt: nowIso() }
    } catch (err) {
      try {
        if (existsSync(tmp)) unlinkSync(tmp)
      } catch {
        /* Cleanup failure must not mask the original error */
      }
      throw err
    }
  }

  /** F2 download: login only (no resource-level authorization) */
  openDownload(fileId: string): { stream: ReturnType<typeof createReadStream>; size: number } {
    const path = this.pathOf(fileId)
    if (!existsSync(path)) throw errors.fileNotFoundByFileId(fileId)
    const st = statSync(path)
    return { stream: createReadStream(path), size: st.size }
  }

  /** F3 delete (administrator only): clear attachment references first, then remove the file */
  remove(user: CurrentUser, fileId: string): void {
    if (user.globalRole !== 'administrator') throw errors.forbidden('删除文件需要 administrator')
    if (!FileService.isFileId(fileId)) throw errors.invalidFileId()
    this.deps.db.exec('BEGIN IMMEDIATE')
    try {
      this.deps.db.prepare('DELETE FROM dsh_teamwork_issue_attachment WHERE file_id = ?').run(fileId)
      this.deps.db.exec('COMMIT')
    } catch (err) {
      this.deps.db.exec('ROLLBACK')
      throw err
    }
    const path = join(this.filesDir, fileId)
    try {
      if (existsSync(path)) unlinkSync(path)
    } catch {
      /* Idempotent: a missing file still counts as success */
    }
  }

  /** Shared attachment check: whether a fileId is attached to an issue (not needed by F2 today; kept for future tightening) */
  isAttached(fileId: string): boolean {
    return row<{ ok: number }>(this.deps.db.prepare('SELECT 1 AS ok FROM dsh_teamwork_issue_attachment WHERE file_id = ? LIMIT 1').get(fileId)) !== undefined
  }
}

/** `X-File-Name` is percent-encoded UTF-8; strip path separators, length ≤255 */
function decodeFileName(raw: string | undefined): string {
  if (!raw) throw errors.invalidFileName('缺少 X-File-Name')
  let decoded: string
  try {
    decoded = decodeURIComponent(raw)
  } catch {
    throw errors.invalidFileName('不是合法的 percent-encoding')
  }
  const base = decoded.split(/[\\/]/).pop() ?? ''
  const cleaned = base.replace(/[\u0000-\u001f]/g, '').trim()
  if (!cleaned) throw errors.invalidFileName('为空')
  if (cleaned.length > 255) throw errors.invalidFileName('超过 255 个字符')
  return cleaned
}
