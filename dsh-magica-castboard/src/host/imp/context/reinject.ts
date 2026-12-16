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
 * @module dsh-magica-castboard/host/imp/context/reinject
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

/** 关系表还没写入时的重试节奏（毫秒）：总量约 1.3 秒，够跨过引擎那几十毫秒的时序差。 */
export const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [0, 30, 100, 300, 800]

export interface ReinjectOptions {
  /** 会话 → 我们的路由；undefined 表示不是我们的会话。 */
  readonly routeOf: (sessionId: string) => { readonly appId: string; readonly trackId: string } | undefined
  /** 关系表还没写入时的重试节奏；缺省 `DEFAULT_RETRY_DELAYS_MS`。 */
  readonly retryDelaysMs?: readonly number[]
  /**
   * 按会话渲染上下文（每次重算，含 bot/owner/issueId/群名等动态值）。
   * `afterCompaction` 只在压缩完成后的重投时为 true：此时额外带上助手用
   * imp_response remember:true 记住的回复（首次注入 / 恢复不需要，历史里已有）。
   */
  readonly render: (
    sessionId: string,
    options?: { readonly afterCompaction?: boolean },
  ) => readonly DeliveryEntry[]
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
  private readonly sessions = new Map<string, SessionDelivery>
  /** 关系表还没写入时的重试计数与定时器（按会话）。 */
  private readonly retries = new Map<string, number>()
  private readonly retryTimers = new Map<string, unknown>()
  private readonly exhausted = new Set<string>()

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
   * @param sessionId - 会话 id。
   * @param options - `force` 跳过历史判断（会话恢复时用，保证恢复后上下文一定在）。
   * @returns 这次是否真的投出去了（非本会话 / agent 未就绪 / 已有则为 false）。
   */
  attach(sessionId: string, options: { readonly force?: boolean } = {}): boolean {
    if (this.sessions.has(sessionId)) return false
    if (this.options.routeOf(sessionId) === undefined) {
      // 引擎的顺序是「会话开跑 → 再写 assigneeSessionId」，而会话刚建好就触发本函数，
      // 两者差几十毫秒。只等下一个事件的话，一轮「你好」可能只有一步，等到下一事件时首轮
      // 已经结束了。这里按节奏重试几次（总量约 1.3 秒，对普通会话只是几次空判断）。
      this.retryLater(sessionId, options)
      return false
    }
    const agent = this.options.agentOf(sessionId)
    if (agent?.ctx?.on === undefined) {
      // 静默返回会让「为什么这次没投」无从判断：时序问题与配置问题的处理方向完全不同。
      this.options.log('info', 'imp-context-skipped', `${sessionId}: agent 作用域还没就绪（没有 ctx.on）`)
      return false
    }
    const entries = this.options.render(sessionId)
    if (entries.length === 0) {
      this.options.log('info', 'imp-context-skipped', `${sessionId}: 渲染不出任何上下文（助手/频道查不到）`)
      return false
    }
    this.retries.delete(sessionId)
    this.clearRetry(sessionId)

    const handle = installContextDelivery(agent.ctx, [])
    // 判重放在**第一个 step 之前**算：建会话交进来的那批此刻还没进历史快照，当场判会得出
    // 「没有」，于是同一个会话被投两遍。会话恢复（force）例外，见 `recheck`。
    if (options.force === true) {
      handle.push(entries)
      this.options.log('info', 'imp-context-delivered', `${sessionId}: ${entries.map(entry => entry.name).join('、')}`)
    } else {
      handle.ensure(() => {
        const missing = entries.filter(entry => !deliveredKinds(agent).has(entry.name))
        this.options.log('info', missing.length === 0 ? 'imp-context-present' : 'imp-context-delivered',
          `${sessionId}: ${(missing.length === 0 ? entries : missing).map(entry => entry.name).join('、')}`)
        return missing
      })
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
   * 会话恢复时**强制重投一次**（`agent/created`）。
   *
   * 为什么这里不看历史：会话恢复会让宿主重建系统提示词，用户要的是「恢复后这一轮确实有」，
   * 而历史判断只能说明「投过」，不能说明「当前生效」。恢复是低频事件（点开会话、进程重启），
   * 宁可再投一次——`snapshot` 语义下后写的同 kind 取代先写的，模型以最新为准。
   *
   * 普通轮次走 `attach` 的历史判断，所以不会每轮堆积。
   *
   * @returns 是否投出。
   */
  recheck(sessionId: string, source?: string): boolean {
    if (this.options.routeOf(sessionId) === undefined) {
      this.retryLater(sessionId, { force: source === 'resume' })
      return false
    }
    const entries = this.options.render(sessionId)
    if (entries.length === 0) return false
    const delivery = this.sessions.get(sessionId)
    // 口径是「每次 agent/created 投一次，不是每轮」。新建会话的内容已由创建腿交进去了，
    // 再推一遍就是同一轮两份（实测踩过）；只有 resume（重新打开会话 / 重启后点开）必须
    // 无条件补一次 —— 用户要的是「恢复后这一轮确实有」。
    const force = source === 'resume'
    if (delivery === undefined) {
      this.retries.delete(sessionId)
      this.clearRetry(sessionId)
      return this.attach(sessionId, { force })
    }
    if (!force) return true
    delivery.handle.push(entries)
    this.options.log('info', 'imp-context-restored',
      `${sessionId}: ${entries.map(entry => entry.name).join('、')}`)
    return true
  }

  /** 关系表还没写入时的重试节奏：总量约 1.3 秒，够跨过引擎那几十毫秒的时序差。 */
  private retryLater(sessionId: string, options: { readonly force?: boolean }): void {
    const delays = this.options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS
    const used = this.retries.get(sessionId) ?? 0
    if (used >= delays.length) {
      if (!this.exhausted.has(sessionId)) {
        this.exhausted.add(sessionId)
        this.options.log('warn', 'imp-context-route-missing',
          `${sessionId}: 重试 ${String(delays.length)} 次仍查不到路由，放弃本会话`)
      }
      return
    }
    this.retries.set(sessionId, used + 1)
    this.clearRetry(sessionId)
    const timer = setTimeout(() => {
      this.retryTimers.delete(sessionId)
      this.attach(sessionId, options)
    }, delays[used])
    // 不拖住进程退出。
    ;(timer as { unref?: () => void }).unref?.()
    this.retryTimers.set(sessionId, timer)
  }

  private clearRetry(sessionId: string): void {
    const timer = this.retryTimers.get(sessionId)
    if (timer === undefined) return
    clearTimeout(timer as never)
    this.retryTimers.delete(sessionId)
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
    // 先确认投递器已挂上再渲染：`afterCompaction` 的渲染会消费 remember 窗口，
    // 不能消费完才发现没地方投。
    if (delivery === undefined) return this.attach(sessionId)
    const entries = this.options.render(sessionId, { afterCompaction: true })
    if (entries.length === 0) return false
    delivery.handle.push(entries)
    this.options.log('info', 'imp-context-reinjected',
      `${sessionId}: ${reason} → ${entries.map(entry => entry.name).join('、')}`)
    return true
  }
}
