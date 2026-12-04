/**
 * 会话注册表：`sessionId → (appId, trackId, issueId, label)`。
 *
 * 每次重建都**从零开始**（旧 sessionId 自动消失）；只收录我们自己的 issue。
 * 这份表是 `imp_response` 路由、`imp_note` 归属与 persona 注入白名单的共同来源。
 *
 * @module dsh-magica-imp/host/sessions/registry
 */
import type { AppRegistry } from '../apps/registry.ts'
import type { TemplateRegistry } from '../templates/registry.ts'
import type { TrackRegistry } from '../tracks/registry.ts'
import type { LinkTable } from './link.ts'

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
  /** 关系表里出现过的 issueId（含会话还没起来的）。 */
  private linked = new Set<string>()
  /**
   * 关系表里出现过的「执行会话」（ssigneeSessionId），**不要求 tracks 认识这条 issue**。
   *
   * 归属判断只认这份集合：link 是唯一权威，快照里漏掉 tracks 会让审批被误判成别人的。
   */
  private ownedSessions = new Set<string>()
  private bySession = new Map<string, SessionRoute>()
  private byIssue = new Map<string, string>()

  constructor(options: {
    readonly apps: Pick<AppRegistry, 'get'>
    readonly templates: Pick<TemplateRegistry, 'get'>
    readonly tracks: Pick<TrackRegistry, 'trackOfIssue'>
  }) {
    this.apps = options.apps
    this.templates = options.templates
    this.tracks = options.tracks
  }

  /** 用一份关系表整体替换（只保留我们的 issue）。返回收录条数。 */
  rebuild(table: LinkTable): number {
    const next = new Map<string, SessionRoute>()
    const nextByIssue = new Map<string, string>()
    const linked = new Set<string>()
    const owned = new Set<string>()
    for (const [issueId, record] of Object.entries(table.links)) {
      linked.add(issueId)
      const sessionId = record.assigneeSessionId
      if (typeof sessionId !== 'string' || sessionId === '') continue
      // 归属只认 link：哪怕 tracks 还没写这条 issue，这个会话也是我们的。
      owned.add(sessionId)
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
    this.ownedSessions = owned
    return next.size
  }

  resolve(sessionId: string): SessionRoute | undefined {
    return this.bySession.get(sessionId)
  }

  isOurs(sessionId: string): boolean {
    return this.ownedSessions.has(sessionId)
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
