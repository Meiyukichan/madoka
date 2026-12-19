/**
 * Session registry: `sessionId → (appId, trackId, issueId, label)`.
 *
 * Every rebuild starts **from zero** (old sessionIds disappear automatically); only our own
 * issues are included. This table is the shared source for `imp_response` routing, `imp_note`
 * ownership, and the persona injection allowlist.
 *
 * @module dsh-magica-castboard/host/imp/sessions/registry
 */
import type { AppRegistry } from '../apps/registry.ts'
import type { TemplateRegistry } from '../templates/registry.ts'
import type { TrackRegistry } from '../tracks/registry.ts'
import { assigneeSessionOf, type LinkTable } from './link.ts'

export interface SessionRoute {
  readonly sessionId: string
  readonly appId: string
  readonly trackId: string
  readonly issueId: string
  /** Template label (the deliverer looks it up by this). */
  readonly label: string
}

export class SessionRegistry {
  private readonly apps: Pick<AppRegistry, 'get'>
  private readonly templates: Pick<TemplateRegistry, 'get'>
  private readonly tracks: Pick<TrackRegistry, 'trackOfIssue'>
  /** List "our own issueIds" live (the imp-tracks in-memory projection). */
  private readonly issueIdsOf: (() => readonly string[]) | undefined
  /** Read castboard's relation table live; returns undefined when unreadable. */
  private readonly linkTableOf: (() => LinkTable | undefined) | undefined
  /** Relation-table snapshot from the last `rebuild`: fallback when a live read fails. */
  private table: LinkTable | undefined
  /** IssueIds that have appeared in the relation table (including those whose session has not started). */
  private linked = new Set<string>()
  /** IssueIds that have appeared in the relation table (including those whose session has not started). */
  private bySession = new Map<string, SessionRoute>()
  private byIssue = new Map<string, string>()

  constructor(options: {
    readonly apps: Pick<AppRegistry, 'get'>
    readonly templates: Pick<TemplateRegistry, 'get'>
    readonly tracks: Pick<TrackRegistry, 'trackOfIssue'>
    /** List "our own issueIds" live (the imp-tracks in-memory projection). */
    readonly issueIdsOf?: () => readonly string[]
    /** Read castboard's relation table live (returns undefined when missing/unparseable; the caller falls back to the last snapshot). */
    readonly linkTableOf?: () => LinkTable | undefined
  }) {
    this.apps = options.apps
    this.templates = options.templates
    this.tracks = options.tracks
    this.issueIdsOf = options.issueIdsOf
    this.linkTableOf = options.linkTableOf
  }

  /** Replace the whole table with one relation table (keeping only our issues). Returns how many were included. */
  rebuild(table: LinkTable): number {
    const next = new Map<string, SessionRoute>()
    const nextByIssue = new Map<string, string>()
    const linked = new Set<string>()
    for (const [issueId, record] of Object.entries(table.links)) {
      linked.add(issueId)
      const sessionId = record.assigneeSessionId
      if (typeof sessionId !== 'string' || sessionId === '') continue
      const owner = this.tracks.trackOfIssue(issueId)
      if (owner === undefined) continue
      const app = this.apps.get(owner.appId)
      if (app === undefined) continue
      const label = this.templates.get(app.templateId)?.label
      if (label === undefined) continue
      next.set(sessionId, { sessionId, appId: owner.appId, trackId: owner.track.trackId, issueId, label })
      nextByIssue.set(issueId, sessionId)
    }
    this.bySession = next
    this.byIssue = nextByIssue
    this.linked = linked
    this.table = table
    return next.size
  }

  resolve(sessionId: string): SessionRoute | undefined {
    return this.bySession.get(sessionId)
  }

  /**
   * Ownership = "our issueIds" (imp-tracks) ∩ "that issue's assigneeSessionId in link".
   *
   * Both sources are read at call time: imp-tracks is an in-memory projection (updated live as
   * issues are created), and the relation table is read from disk by `linkTableOf`; when either
   * source is missing, fall back to the snapshot from the last `rebuild`.
   */
  isOurs(sessionId: string): boolean {
    if (sessionId === '') return false
    const issueIds = this.issueIdsOf
    const table = this.linkTableOf?.() ?? this.table
    if (issueIds === undefined || table === undefined) return this.bySession.has(sessionId)
    return issueIds().some(issueId => assigneeSessionOf(table, issueId) === sessionId)
  }

  /** Whether the relation table knows this issue (regardless of whether its session exists). */
  hasLink(issueId: string): boolean {
    return this.linked.has(issueId)
  }

  sessionOf(issueId: string): string | undefined {
    return this.byIssue.get(issueId)
  }

  /** All current session ids (in insertion order). */
  ids(): readonly string[] {
    return [...this.bySession.keys()]
  }

  get size(): number {
    return this.bySession.size
  }
}
