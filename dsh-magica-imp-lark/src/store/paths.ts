/**
 * Storage layout for the Feishu assistant: the single source of truth.
 *
 * ```
 * <storages>/lark/
 * ├── lark-apps.json                 # local Feishu apps (appId + secret reference)
 * ├── lark-sessions.json             # conversation table: chatId → imp app/track
 * ├── attachments/<chatId>/<fileKey>/<filename>
 * └── logs/
 * ```
 *
 * `root` only honors `DSH_HOME` (`resolveDshHome`) and **never returns a relative path**.
 *
 * @module dsh-magica-imp-lark/store/paths
 */
import { join } from 'node:path'

import { resolveDshHome } from '@meiyukichan/dsh-magica-spellbook'

/** Global root: `<dsh home>/storages/lark`. */
export function larkRoot(explicit?: string): string {
  return explicit ?? join(resolveDshHome(), 'storages', 'lark')
}

export function appsFile(root: string): string {
  return join(root, 'lark-apps.json')
}

export function sessionsFile(root: string): string {
  return join(root, 'lark-sessions.json')
}

export function attachmentsDir(root: string): string {
  return join(root, 'attachments')
}

/** Attachment directory for one chat: `attachments/<chatId>/`. */
export function chatAttachmentsDir(root: string, chatId: string): string {
  return join(attachmentsDir(root), safeSegment(chatId))
}

/** Attachment directory for one file: `attachments/<chatId>/<fileKey>/`. */
export function attachmentDir(root: string, chatId: string, fileKey: string): string {
  return join(chatAttachmentsDir(root, chatId), safeSegment(fileKey))
}

export function logsDir(root: string): string {
  return join(root, 'logs')
}

/** Turn an external id into a safe directory name (no path separators or control characters). */
export function safeSegment(value: string): string {
  const cleaned = value.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim()
  return cleaned === '' ? 'unknown' : cleaned.slice(0, 120)
}
