/**
 * 飞书助手的存储布局：唯一真源。
 *
 * ```
 * <storages>/lark/
 * ├── lark-apps.json                 # 本机飞书应用（appId + secret 引用）
 * ├── lark-sessions.json             # 对话表：chatId → imp app/track
 * ├── attachments/<chatId>/<fileKey>/<filename>
 * └── logs/
 * ```
 *
 * `root` 只认 `DSH_HOME`（`resolveDshHome`），**永不返回相对路径**。
 *
 * @module dsh-magica-imp-lark/store/paths
 */
import { join } from 'node:path'

import { resolveDshHome } from '@meiyukichan/dsh-magica-spellbook'

/** 全局根：`<dsh home>/storages/lark`。 */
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

/** 单个会话的附件目录：`attachments/<chatId>/`。 */
export function chatAttachmentsDir(root: string, chatId: string): string {
  return join(attachmentsDir(root), safeSegment(chatId))
}

/** 单个附件的目录：`attachments/<chatId>/<fileKey>/`。 */
export function attachmentDir(root: string, chatId: string, fileKey: string): string {
  return join(chatAttachmentsDir(root, chatId), safeSegment(fileKey))
}

export function logsDir(root: string): string {
  return join(root, 'logs')
}

/** 把外部 id 变成安全目录名（禁路径分隔符与控制字符）。 */
export function safeSegment(value: string): string {
  const cleaned = value.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim()
  return cleaned === '' ? 'unknown' : cleaned.slice(0, 120)
}
