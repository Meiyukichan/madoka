/**
 * File group (F1–F3): raw body upload, authenticated download, delete.
 *
 * Differences from the old castboard (as per the protocol):
 *  - Upload is **raw `application/octet-stream` + `X-File-Name` (percent-encoded)**,
 *    no more hand-built multipart; `contentType` is only used for local hints, the protocol only accepts octet-stream;
 *  - The server **stores no file metadata table**, so `fileName`/`size`/`sha256` are returned only in the **upload response**;
 *  - Download only needs signed headers (no resource-level authorization); `downloadPublic()` is an alias of `download()` (the protocol has no anonymous endpoint, D14).
 */

import type { CastboardTransport } from './transport.js'
import { castboardFail, castboardOk, type CastboardResult } from './result.js'
import type { CastboardFileInfo } from './types.js'
import { CASTBOARD_FILE_TIMEOUT_MS } from './transport.js'

/** fileId shape (server F2/F3 both validate UUID v4) */
const FILE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface CastboardFileUploadInput {
  /** Filename (protocol requires ≤255; percent-encoded into the header after UTF-8 encoding) */
  name: string
  data: string | Uint8Array
  /** Local hint only; the protocol accepts only `application/octet-stream` */
  contentType?: string
  /** Optional: 64-char lowercase hex; when given, the server computes while writing and compares (mismatch → 400 sha256_mismatch) */
  sha256?: string
}

export class CastboardFileApi {
  constructor(private readonly transport: CastboardTransport) {}

  /** F1 `POST /files`: upload (returns `fileId` and other metadata; the server keeps no records before the original name) */
  async upload(input: CastboardFileUploadInput): Promise<CastboardResult<CastboardFileInfo>> {
    const name = typeof input.name === 'string' ? input.name.trim() : ''
    if (name === '') {
      return castboardFail({ status: 400, code: 'invalid_file_name', reason: 'fileName 必填', field: 'fileName' })
    }
    if (input.contentType !== undefined && !input.contentType.startsWith('application/octet-stream')) {
      // Not blocked (the protocol only accepts octet-stream, so the caller's contentType is ignored),
      // but make the behavior known; see the file header comment
    }
    const bytes = typeof input.data === 'string' ? new TextEncoder().encode(input.data) : input.data
    if (bytes.byteLength === 0) {
      return castboardFail({
        status: 400,
        code: 'invalid_file_name',
        reason: '文件是 0 字节：服务端会拒收',
        field: 'data',
      })
    }
    const result = await this.transport.callRaw('fileUpload', {}, {
      body: bytes,
      headers: {
        'content-type': 'application/octet-stream',
        'x-file-name': encodeURIComponent(name),
        ...(input.sha256 === undefined ? {} : { 'x-file-sha256': input.sha256 }),
      },
      timeoutMs: Math.max(this.transport.timeoutMs, CASTBOARD_FILE_TIMEOUT_MS),
    })
    if (!result.ok) return result
    try {
      const info = (await result.data.json()) as CastboardFileInfo
      return castboardOk(result.status, info)
    } catch (err) {
      return castboardFail({
        status: result.status,
        code: 'network_error',
        reason: `上传响应不是合法 JSON：${(err as Error).message}`,
      })
    }
  }

  /** F2 `GET /files/{fileId}`: authenticated download (returns a Buffer; no overall timeout for large files) */
  async download(fileId: string): Promise<CastboardResult<Buffer>> {
    const checked = this.checkFileId(fileId)
    if (checked !== null) return checked
    const result = await this.transport.callRaw('fileDownload', { fileId }, { noTimeout: true })
    if (!result.ok) return result
    try {
      const buffer = Buffer.from(await result.data.arrayBuffer())
      return castboardOk(result.status, buffer)
    } catch (err) {
      return castboardFail({
        status: result.status,
        code: 'network_error',
        reason: `下载响应读取失败：${(err as Error).message}`,
      })
    }
  }

  /** Alias of F2: **the protocol has no anonymous download endpoint** (D14); behaves exactly like `download()` */
  async downloadPublic(fileId: string): Promise<CastboardResult<Buffer>> {
    return this.download(fileId)
  }

  /** F3 `DELETE /files/{fileId}`: delete (administrator; clears attachment references first, idempotent) */
  async remove(fileId: string): Promise<CastboardResult<void>> {
    const checked = this.checkFileId(fileId)
    if (checked !== null) return checked
    return this.transport.call<void>('fileDelete', { fileId })
  }

  private checkFileId(fileId: string): ReturnType<typeof castboardFail> | null {
    if (typeof fileId !== 'string' || !FILE_ID_PATTERN.test(fileId)) {
      return castboardFail({
        status: 400,
        code: 'invalid_file_id',
        reason: 'fileId 必须是 UUID v4（服务端 F2/F3 都校验这个形状）',
        field: 'fileId',
        value: String(fileId),
      })
    }
    return null
  }
}
