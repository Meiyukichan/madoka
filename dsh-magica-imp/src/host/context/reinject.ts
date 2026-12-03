/**
 * 具名上下文的重投（§6.5）：**imp 自己的策略**，不依赖 castboard 的会话生命周期。
 *
 * 「具名上下文」是历史消息，压缩会被摘要掉、系统提示词重建后也会与 section 不同步。
 * 所以 imp 盯自己的会话，只在两个时机重投一次：
 *
 * - `agent-created`：会话第一次被拉起（含进程重启后的冷拉起），每会话每进程一次；
 * - `compaction-end`：上下文被压缩掉的当下，每次压缩一次。
 *
 * 投递用宿主 agent 的 `injectContext`（插件上下文消息原语）：追加到当前轮的下一步，
 * 不新开一轮，也不是 steer 那种"插话"。注入被拒（这一轮还没跑起来）就不记账，下次再试。
 *
 * @module dsh-magica-imp/host/context/reinject
 */

export interface ReinjectEntry {
  readonly name: string
  readonly text: string
  readonly form?: 'instructions'
  readonly order?: number
}

/** 宿主 agent 的注入面（只取用得到的部分，便于测试）。 */
export interface AgentInjector {
  readonly injectContext?: (entries: readonly ReinjectEntry[]) => boolean
}

export type ReinjectReason = 'agent-created' | 'compaction-end'

export interface ReinjectOptions {
  /** 会话 → 我们的路由；返回 undefined 表示不是我们的会话。 */
  readonly routeOf: (sessionId: string) => { readonly appId: string; readonly trackId: string } | undefined
  /** 按会话渲染上下文（每次重算，含 bot/owner/issueId/群名等动态值）。 */
  readonly render: (sessionId: string) => readonly ReinjectEntry[]
  /** 宿主 agent 查询（`ctx.get('agents')?.get(sessionId)`）。 */
  readonly agentOf: (sessionId: string) => AgentInjector | undefined
  readonly log: (level: 'info' | 'warn', event: string, detail: string) => void
}

export class ContextReinjector {
  private readonly options: ReinjectOptions
  /** 已投递的键：`<session>:agent-created` 或 `<session>:compaction:<n>`。 */
  private readonly delivered = new Set<string>()
  /** 每个会话收到的压缩次数。 */
  private readonly compactions = new Map<string, number>()

  constructor(options: ReinjectOptions) {
    this.options = options
  }

  /** 会话首次拉起时重投（每会话每进程一次）。 */
  onAgentCreated(sessionId: string): boolean {
    return this.deliver(sessionId, 'agent-created', 'once')
  }

  /** 压缩结束后重投（每次压缩一次）。 */
  onCompaction(sessionId: string): boolean {
    const count = (this.compactions.get(sessionId) ?? 0) + 1
    this.compactions.set(sessionId, count)
    return this.deliver(sessionId, 'compaction-end', String(count))
  }

  private deliver(sessionId: string, reason: ReinjectReason, turnKey: string): boolean {
    const key = `${sessionId}:${reason === 'compaction-end' ? `compaction:${turnKey}` : 'agent-created'}`
    if (this.delivered.has(key)) return false

    if (this.options.routeOf(sessionId) === undefined) return false
    const entries = this.options.render(sessionId)
    if (entries.length === 0) return false

    const inject = this.options.agentOf(sessionId)?.injectContext
    if (inject === undefined) {
      this.options.log('warn', 'context-reinject-skipped', `${sessionId}: 宿主没有 injectContext`)
      return false
    }
    try {
      // 这一轮还没跑起来时宿主会拒绝：不记账，留给下一个时机。
      if (inject(entries) !== true) {
        this.options.log('info', 'context-reinject-deferred', `${sessionId}: ${reason}`)
        return false
      }
    } catch (error) {
      this.options.log('warn', 'context-reinject-failed', `${sessionId}: ${String(error)}`)
      return false
    }
    this.delivered.add(key)
    this.options.log('info', 'context-reinjected',
      `${sessionId}: ${reason} ${entries.map(entry => entry.name).join('、')}`)
    return true
  }
}
