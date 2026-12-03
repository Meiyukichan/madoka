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
    return next.size
  }

  resolve(sessionId: string): SessionRoute | undefined {
    return this.bySession.get(sessionId)
  }

  isOurs(sessionId: string): boolean {
    return this.bySession.has(sessionId)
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
