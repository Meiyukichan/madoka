/**
 * imp 的落盘布局：唯一真源。
 *
 * ```
 * <storages>/imp/
 * ├── imp-apps.json / imp-tracks.json / curator.json / imp.settings.json
 * ├── templates/<templateId>.json
 * ├── scaffold/                 # 随包发布的文档模板，不复制进助手目录
 * └── partner/<appId>/          # 一个助手一个目录 = 主会话 cwd
 * ```
 *
 * `root` 只认 `DSH_HOME`（`resolveDshHome`），**永不返回相对路径**。
 *
 * @module dsh-magica-castboard/host/imp/storage/paths
 */
import { join } from 'node:path'

import { resolveDshHome } from '@meiyukichan/dsh-magica-spellbook'

/** 全局根：`<dsh home>/storages/imp`。 */
export function impRoot(env: Record<string, string | undefined> = process.env): string {
  return join(resolveDshHome(env), 'storages', 'imp')
}

/** 助手库根：`<root>/partner`。也是馆长会话的 cwd。 */
export function partnerRoot(root: string): string {
  return join(root, 'partner')
}

/** 单个助手的库目录：`<root>/partner/<appId>`。 */
export function appDir(root: string, appId: string): string {
  return join(partnerRoot(root), appId)
}

/** 助手模板目录。 */
export function templatesDir(root: string): string {
  return join(root, 'templates')
}

/** 单个模板文件。 */
export function templateFile(root: string, templateId: string): string {
  return join(templatesDir(root), `${templateId}.json`)
}

/** 文档模板（scaffold）目录。 */
export function scaffoldDir(root: string): string {
  return join(root, 'scaffold')
}

export function appsFile(root: string): string {
  return join(root, 'imp-apps.json')
}

export function tracksFile(root: string): string {
  return join(root, 'imp-tracks.json')
}

export function curatorFile(root: string): string {
  return join(root, 'curator.json')
}

export function settingsFile(root: string): string {
  return join(root, 'imp.settings.json')
}

/** 助手库根下的 remember 目录：与 persona/、memory/、queue/ 同级。 */
export function rememberedDir(libraryDir: string): string {
  return join(libraryDir, 'remember')
}

/** 单个 track 的 remember 目录（trackId 永不变；issueId 不参与）。 */
export function rememberTrackDir(libraryDir: string, trackId: string): string {
  return join(rememberedDir(libraryDir), safeFilePart(trackId))
}

/** 某个 track 相对助手库根的路径（正斜杠、带尾斜杠，供 persona 的文档路径使用）。 */
export function rememberTrackRelative(trackId: string): string {
  return `remember/${safeFilePart(trackId)}/`
}

/** 当前压缩区间（尚未被压缩消费）的文件。 */
export function rememberNowFile(libraryDir: string, trackId: string): string {
  return join(rememberTrackDir(libraryDir, trackId), 'now.json')
}

/** 压缩历史归档：按压缩当天本地日期 `archive/YYYY-MM/DD.json`。 */
export function rememberArchiveFile(libraryDir: string, trackId: string, at: number): string {
  const date = new Date(at)
  const month = `${String(date.getFullYear())}-${String(date.getMonth() + 1).padStart(2, '0')}`
  const day = `${String(date.getDate()).padStart(2, '0')}.json`
  return join(rememberTrackDir(libraryDir, trackId), 'archive', month, day)
}

function safeFilePart(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9._-]/g, '_')
  return cleaned === '' || cleaned === '.' || cleaned === '..' ? '_' : cleaned
}

/** 某助手的待蒸馏队列目录。 */
export function queueDir(root: string, appId: string): string {
  return join(appDir(root, appId), 'queue')
}

/** 某通道的队列文件：`queue/<channel>.jsonl`。 */
export function queueFile(root: string, appId: string, channel: string): string {
  return join(queueDir(root, appId), `${channel}.jsonl`)
}

/** 某频道的批次文件（游标 → EOF 物化出来的那一份）。 */
export function batchFile(root: string, appId: string, channel: string, at: number): string {
  return join(queueDir(root, appId), `${channel}.batch-${String(at)}.jsonl`)
}

/** castboard 的关系表：`<dsh home>/storages/castboard/castboard-link.json`。 */
export function castboardLinkFile(root: string): string {
  const home = join(root, '..', '..')
  return join(home, 'storages', 'castboard', 'castboard-link.json')
}
