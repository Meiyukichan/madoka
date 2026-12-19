/**
 * Save inbound attachments: `attachments/<chatId>/<fileKey>/<sanitized filename>`.
 *
 * @module dsh-magica-imp-lark/store/attachments
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import type { LarkClient } from '../lark/client.ts'
import { attachmentDir } from './paths.ts'

export interface SavedAttachment {
  readonly path: string
  readonly bytes: number
  readonly contentType: string
}

/** Sanitize a filename: disallow path separators/control characters while keeping the extension. */
export function safeFileName(name: string | undefined, fallback: string): string {
  const raw = name ?? fallback
  const cleaned = raw.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/^\.+/, '').trim()
  return cleaned === '' ? fallback : cleaned.slice(0, 120)
}

export async function downloadAttachment(input: {
  client: LarkClient
  root: string
  chatId: string
  messageId: string
  key: string
  kind: 'image' | 'file'
  name?: string
  fetchImpl?: typeof fetch
}): Promise<SavedAttachment> {
  const token = await input.client.tenantToken()
  const type = input.kind === 'image' ? 'image' : 'file'
  const url = `${(input.client as unknown as { options?: { baseUrl?: string } }).options?.baseUrl ?? 'https://open.feishu.cn'}/open-apis/im/v1/messages/${input.messageId}/resources/${input.key}?type=${type}`
  const response = await (input.fetchImpl ?? fetch)(url, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(60_000),
  })
  if (!response.ok) throw new Error(`download failed: HTTP ${String(response.status)}`)
  const bytes = Buffer.from(await response.arrayBuffer())
  const contentType = response.headers.get('content-type') ?? 'application/octet-stream'
  const fallback = input.kind === 'image'
    ? `${input.key}.${contentType.includes('png') ? 'png' : contentType.includes('gif') ? 'gif' : 'jpg'}`
    : input.key
  const dir = attachmentDir(input.root, input.chatId, input.key)
  mkdirSync(dir, { recursive: true })
  const path = join(dir, safeFileName(input.name, fallback))
  writeFileSync(path, bytes)
  return { path, bytes: bytes.length, contentType }
}
