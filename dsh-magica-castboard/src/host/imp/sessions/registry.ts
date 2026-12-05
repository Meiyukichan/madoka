/**
 * 会话注册表：`sessionId → (appId, trackId, issueId, label)`。
 *
 * 每次重建都**从零开始**（旧 sessionId 自动消失）；只收录我们自己的 issue。
 * 这份表是 `imp_response` 路由、`imp_note` 归属与 persona 注入白名单的共同来源。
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
  /** 模板 label（投递器按它找）。 */
  readonly label: string
}

export class SessionRegistry {
  private readonly apps: Pick<AppRegistry, 'get'>
  private readonly templates: Pick<TemplateRegistry, 'get'>
  private readonly tracks: Pick<TrackRegistry, 'trackOfIssue'>
  /** 实时列出「我们自己的 issueId」（imp-tracks 的内存投影）。 */
  private readonly issueIdsOf: (() => readonly string[]) | undefined
  /** 实时读 castboard 关系表；读不到时返回 undefined。 */
  private readonly linkTableOf: (() => LinkTable | undefined) | undefined
  /** 最近一次 `rebuild` 的关系表快照：实时读取失败时兜底。 */
  private table: LinkTable | undefined
  /** 关系表里出现过的 issueId（含会话还没起来的）。 */
  private linked = new Set<string>()
  /** 关系表里出现过的 issueId（含会话还没起来的）。 */
  private bySession = new Map<string, SessionRoute>()
  private byIssue = new Map<string, string>()

  constructor(options: {
    readonly apps: Pick<AppRegistry, 'get'>
    readonly templates: Pick<TemplateRegistry, 'get'>
    readonly tracks: Pick<TrackRegistry, 'trackOfIssue'>
    /** 实时列出「我们自己的 issueId」（imp-tracks 的内存投影）。 */
    readonly issueIdsOf?: () => readonly string[]
    /** 实时读 castboard 关系表（不存在/解析失败返回 undefined，调用方退回上次快照）。 */
    readonly linkTableOf?: () => LinkTable | undefined
  }) {
    this.apps = options.apps
    this.templates = options.templates
    this.tracks = options.tracks
    this.issueIdsOf = options.issueIdsOf
    this.linkTableOf = options.linkTableOf
  }

  /** 用一份关系表整体替换（只保留我们的 issue）。返回收录条数。 */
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
   * 归属 = 「我们的 issueId」（imp-tracks）∩「link 里该 issue 的 assigneeSessionId」。
   *
   * 两个来源都在调用时取：imp-tracks 是内存投影（随建单实时更新），关系表由
   * `linkTableOf` 现读文件；任一来源缺失时退回上一次 `rebuild` 的快照。
   */
  isOurs(sessionId: string): boolean {
    if (sessionId === '') return false
    const issueIds = this.issueIdsOf
    const table = this.linkTableOf?.() ?? this.table
    if (issueIds === undefined || table === undefined) return this.bySession.has(sessionId)
    return issueIds().some(issueId => assigneeSessionOf(table, issueId) === sessionId)
  }

  /** 关系表里是否认识这条 issue（与会话是否已创建无关）。 */
  hasLink(issueId: string): boolean {
    return this.linked.has(issueId)
  }

  sessionOf(issueId: string): string | undefined {
    return this.byIssue.get(issueId)
  }

  /** 当前全部会话 id（按加入顺序）。 */
  ids(): readonly string[] {
    return [...this.bySession.keys()]
  }

  get size(): number {
    return this.bySession.size
  }
}
