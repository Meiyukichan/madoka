/**
 * castboard 关系表（`castboard-link.json`）的只读视图。
 *
 * 它是 `issueId → sessionId` 的唯一权威来源；imp 不落盘会话（docs §5）。
 *
 * @module dsh-magica-castboard/host/imp/sessions/link
 */
import { readFileSync } from 'node:fs'

export interface LinkRecord {
  readonly assigneeSessionId?: string
  readonly assignerSessionId?: string
  readonly assigneeTaskId?: string
}

export interface LinkTable {
  readonly revision: number
  readonly links: Readonly<Record<string, LinkRecord>>
}

/** 读关系表；不存在 / 解析失败 / 版本不认识都返回 undefined（调用方保留旧状态）。 */
export function readLinkTable(file: string): LinkTable | undefined {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return undefined
  }
  try {
    const parsed = JSON.parse(text) as { revision?: unknown; links?: unknown }
    const revision = typeof parsed.revision === 'number' ? parsed.revision : 0
    const links = parsed.links
    if (typeof links !== 'object' || links === null) return undefined
    return { revision, links: links as Record<string, LinkRecord> }
  } catch {
    return undefined
  }
}

/** 取某个 issue 的执行会话（assignee）；没有就 undefined。 */
export function assigneeSessionOf(table: LinkTable, issueId: string): string | undefined {
  const session = table.links[issueId]?.assigneeSessionId
  return typeof session === 'string' && session !== '' ? session : undefined
}
