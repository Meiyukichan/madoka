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
 * **为什么不用管「系统提示词重新注入」**：这一档是历史消息，系统提示词重建只换提示词，
 * 历史一条不动。之前那种「重建后就没了」是档位 ①（`systemPrompt.section`）的症状，
 * 换成档位 ③ 之后这个场景自然不存在，不需要额外监听 `system-prompt/change`。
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

/** 宿主 agent 的窄面：作用域 ctx + 读历史用的 session。 */
export interface AgentWithHistory extends AgentScope {
  readonly session?: {
    /** 会话全部事件（含已被压缩 shadow 的）。 */
    readonly snapshotEvents?: () => readonly unknown[]
  }
}

/** 会话历史里已经投过的上下文 kind（用来避免重载后重复投递）。 */
function deliveredKinds(agent: AgentWithHistory | undefined): Set<string> {
  const kinds = new Set<string>()
  let events: readonly unknown[] = []
  try {
    events = agent?.session?.snapshotEvents?.() ?? []
  } catch {
    return kinds
  }
  for (const event of events) {
    const record = event as { type?: unknown; data?: { source?: { kind?: unknown } } }
    if (record.type !== 'user/message') continue
    const kind = record.data?.source?.kind
    if (typeof kind === 'string' && kind !== '') kinds.add(kind)
  }
  return kinds
}

export interface ReinjectOptions {
  /** 会话 → 我们的路由；undefined 表示不是我们的会话。 */
  readonly routeOf: (sessionId: string) => { readonly appId: string; readonly trackId: string } | undefined
  /** 按会话渲染上下文（每次重算，含 bot/owner/issueId/群名等动态值）。 */
  readonly render: (sessionId: string) => readonly DeliveryEntry[]
  /** 宿主 agent（`agents.get(sessionId)`）。 */
  readonly agentOf: (sessionId: string) => AgentWithHistory | undefined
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
   * 会话出现时调用：装投递器、必要时投一次、并挂上压缩重投。
   *
   * **幂等判据是历史，不是内存**：上下文是普通历史消息，插件重载 / DSH 重启之后它还在，
   * 用「本进程投过没有」判断会导致每重载一次就再投一遍（实测）。
   *
   * - 历史里已经有这些 `source.kind` → 不投，只挂压缩监听；
   * - 没有（新会话）→ 投一次；
   * - 压缩后 → 无条件重投（压缩会把它们 shadow 掉，这是唯一必须补的场景）。
   *
   * @returns 这次是否真的投出去了（非本会话 / agent 未就绪 / 已有则为 false）。
   */
  attach(sessionId: string): boolean {
    if (this.sessions.has(sessionId)) return false
    if (this.options.routeOf(sessionId) === undefined) return false
    const agent = this.options.agentOf(sessionId)
    if (agent?.ctx?.on === undefined) return false
    const entries = this.options.render(sessionId)
    if (entries.length === 0) return false

    const handle = installContextDelivery(agent.ctx, [])
    // 历史里已经投过就不重复投：重载/重启后这份内容本来就在会话里。
    const already = deliveredKinds(agent)
    const missing = entries.filter(entry => !already.has(entry.name))
    if (missing.length === 0) {
      this.options.log('info', 'imp-context-present', `${sessionId}: ${entries.map(entry => entry.name).join('、')}`)
    } else {
      handle.push(missing)
      this.options.log('info', 'imp-context-delivered',
        `${sessionId}: ${missing.map(entry => entry.name).join('、')}`)
    }
    // 压缩把上下文消息 shadow 掉：在本会话的 agent 作用域上监听，重投一次。
    const offCompaction = agent.ctx.on('session/event', ((_session: unknown, event: unknown): void => {
      if ((event as { type?: unknown } | undefined)?.type !== 'compaction/end') return
      if ((event as { data?: { error?: unknown } }).data?.error !== undefined) return
      this.reinject(sessionId, '压缩完成')
    }) as never)
    this.sessions.set(sessionId, { handle, offCompaction })
    return true
  }

  /**
   * 会话恢复时重新检查一遍（`agent/created`，`source` 为 resume / startup）。
   *
   * 会话恢复会让宿主重建系统提示词——这是「该检查一次」的时刻。判据仍是历史：
   * 缺就补，不缺就不动，所以恢复多少次都不会重复。
   *
   * @returns 是否补投了内容。
   */
  recheck(sessionId: string): boolean {
    if (this.options.routeOf(sessionId) === undefined) return false
    const delivery = this.sessions.get(sessionId)
    if (delivery === undefined) return this.attach(sessionId)
    const agent = this.options.agentOf(sessionId)
    if (agent === undefined) return false
    const entries = this.options.render(sessionId)
    const already = deliveredKinds(agent)
    const missing = entries.filter(entry => !already.has(entry.name))
    if (missing.length === 0) return false
    delivery.handle.push(missing)
    this.options.log('info', 'imp-context-restored',
      `${sessionId}: ${missing.map(entry => entry.name).join('、')}`)
    return true
  }

  /**
   * 压缩后重投。仅测试与显式调用使用——生产路径由 `attach` 里挂的
   * `session/event` 监听触发，不需要外部再调一次。
   *
   * @returns 是否投出。
   */
  onCompaction(sessionId: string): boolean {
    return this.reinject(sessionId, '压缩完成')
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
