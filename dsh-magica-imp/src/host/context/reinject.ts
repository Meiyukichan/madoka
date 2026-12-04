/**
 * 助手会话的上下文注入：**档位 ③ 插件上下文消息**。
 *
 * 一句话流程：会话出现 → 装一个常驻投递器并投一次 → 压缩完成后重新组装再投一次。
 *
 * 为什么不是 `systemPrompt.section`（档位 ①）：档位 ① 必须由**建会话方**注册，而助手会话
 * 可能是 DSH 自己恢复出来的（重启后从侧栏点开），那一刻没人注册；而且它在界面上不可见，
 * 「到底注入没有」根本无法用肉眼验证。
 *
 * 为什么是「每会话一次 + 压缩重投」：消息是历史，不重复投；压缩会把它 shadow 掉，所以
 * `compaction/end` 之后必须重新组装（不能复用旧消息对象，id 要新）。
 *
 * 只处理 imp 自己的助手会话（`routeOf` 判白名单），普通任务会话一律不碰。
 *
 * @module dsh-magica-imp/host/context/reinject
 */
import {
  installContextDelivery,
  type AgentScope,
  type DeliveryHandle,
  type DeliveryEntry,
} from './deliver.ts'

export type {
  AgentScope,
  DeliveryEntry,
  PluginContextMessage,
  PreStepDecision,
  PreStepListener,
} from './deliver.ts'

/** 兼容旧名：一条要注入的具名条目。 */
export type ReinjectEntry = DeliveryEntry

export interface ReinjectOptions {
  /** 会话 → 我们的路由；undefined 表示不是我们的会话。 */
  readonly routeOf: (sessionId: string) => { readonly appId: string; readonly trackId: string } | undefined
  /** 按会话渲染上下文（每次重算，含 bot/owner/issueId/群名等动态值）。 */
  readonly render: (sessionId: string) => readonly DeliveryEntry[]
  /** 宿主 agent（`agents.get(sessionId)`）。 */
  readonly agentOf: (sessionId: string) => AgentScope | undefined
  readonly log: (level: 'info' | 'warn', event: string, detail: string) => void
}

/** 一个助手会话的投递状态。 */
interface SessionDelivery {
  readonly handle: DeliveryHandle
  readonly offCompaction: (() => void) | undefined
}

export class ContextReinjector {
  private readonly options: ReinjectOptions
  private readonly sessions = new Map<string, SessionDelivery>()

  constructor(options: ReinjectOptions) {
    this.options = options
  }

  /**
   * 会话出现时调用：装投递器、立刻投一次、并挂上压缩重投。
   *
   * 幂等——同一会话重复调用不会再投第二遍。
   *
   * @returns 这次是否真的投出去了（非本会话 / agent 未就绪 / 没有内容时为 false，下次事件会重试）。
   */
  attach(sessionId: string): boolean {
    if (this.sessions.has(sessionId)) return false
    if (this.options.routeOf(sessionId) === undefined) return false
    const agent = this.options.agentOf(sessionId)
    if (agent?.ctx?.on === undefined) return false
    const entries = this.options.render(sessionId)
    if (entries.length === 0) return false

    const handle = installContextDelivery(agent.ctx, [])
    handle.push(entries)
    // 压缩把上下文消息 shadow 掉：在本会话的 agent 作用域上监听，重投一次。
    const offCompaction = agent.ctx.on('session/event', ((_session: unknown, event: unknown): void => {
      if ((event as { type?: unknown } | undefined)?.type !== 'compaction/end') return
      if ((event as { data?: { error?: unknown } }).data?.error !== undefined) return
      this.reinject(sessionId, '压缩完成')
    }) as never)
    this.sessions.set(sessionId, { handle, offCompaction })
    this.options.log('info', 'imp-context-delivered',
      `${sessionId}: ${entries.map(entry => entry.name).join('、')}`)
    return true
  }

  /**
   * 重新组装并投一次（压缩后调用；会话还没 attach 时会补一次 attach）。
   *
   * @returns 是否投出。
   */
  onCompaction(sessionId: string): boolean {
    return this.reinject(sessionId, '压缩完成')
  }

  /** 全部会话重新投一次（供宿主全量重建后自愈；只认助手会话）。 */
  reinjectAll(reason: string): number {
    let count = 0
    for (const sessionId of [...this.sessions.keys()]) {
      if (this.reinject(sessionId, reason)) count += 1
    }
    return count
  }

  dispose(): void {
    for (const delivery of this.sessions.values()) {
      try {
        delivery.offCompaction?.()
      } catch {
        // 已随作用域回收
      }
      delivery.handle.dispose()
    }
    this.sessions.clear()
  }

  private reinject(sessionId: string, reason: string): boolean {
    const delivery = this.sessions.get(sessionId)
    const entries = this.options.render(sessionId)
    if (entries.length === 0) return false
    if (delivery === undefined) return this.attach(sessionId)
    delivery.handle.push(entries)
    this.options.log('info', 'imp-context-reinjected',
      `${sessionId}: ${reason} → ${entries.map(entry => entry.name).join('、')}`)
    return true
  }
}
