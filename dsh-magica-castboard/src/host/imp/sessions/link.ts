/**
 * Read-only view of castboard's relation table (`castboard-link.json`).
 *
 * It is the sole authority for `issueId → sessionId`; imp never persists sessions itself (docs §5).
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

/** Read the relation table; missing / unparseable / unknown version all return undefined (the caller keeps the old state). */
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

/** Get an issue's execution session (assignee); undefined when absent. */
export function assigneeSessionOf(table: LinkTable, issueId: string): string | undefined {
  const session = table.links[issueId]?.assigneeSessionId
  return typeof session === 'string' && session !== '' ? session : undefined
}
