/**
 * trackId → sessionId 的解析：issue 从 imp 的 track 取，会话从 castboard 关系表取。
 *
 * 纯函数依赖注入，方便单测；宿主装配时传入 imp.tracks 与关系表读取器。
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
  /** imp track 的 issueId（没有则 undefined）。 */
  readonly issueOfTrack: (trackId: string) => string | undefined
  /** 读 castboard 关系表（同步或异步）。 */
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
