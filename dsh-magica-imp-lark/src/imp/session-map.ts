/**
 * trackId → sessionId resolution: the issue comes from the imp track, the session from the castboard relation table.
 *
 * Pure function with injected dependencies for easy unit testing; the host wires in imp.tracks and the relation-table reader.
 *
 * @module dsh-magica-imp-lark/imp/session-map
 */
export interface LinkEntry {
  readonly assigneeSessionId?: string
}

export interface LinkTable {
  readonly revision?: number
  readonly links?: Readonly<Record<string, LinkEntry>>
}

export interface SessionResolverDeps {
  /** The imp track's issueId (undefined if none). */
  readonly issueOfTrack: (trackId: string) => string | undefined
  /** Read the castboard relation table (sync or async). */
  readonly readLinks: () => LinkTable | undefined | Promise<LinkTable | undefined>
}

export interface ResolvedSession {
  readonly trackId: string
  readonly issueId: string
  readonly sessionId: string
}

export function createSessionResolver(deps: SessionResolverDeps) {
  return async (trackId: string): Promise<ResolvedSession | undefined> => {
    const issueId = deps.issueOfTrack(trackId)
    if (issueId === undefined || issueId === '') return undefined
    const links = await deps.readLinks()
    const sessionId = links?.links?.[issueId]?.assigneeSessionId
    if (sessionId === undefined || sessionId === '') return undefined
    return { trackId, issueId, sessionId }
  }
}
