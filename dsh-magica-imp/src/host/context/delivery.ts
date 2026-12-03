/**
 * 上下文投递：把 persona / protocol 作为**具名上下文**注入助手会话。
 *
 * 为什么不是 systemPrompt.section：助手会话由 castboard 拉起，imp 拿不到它的 agent scope；
 * `AssembleContext.scope` 是不透明对象，映射不回 sessionId（详见 docs §6.2）。
 *
 * 所以走宿主级事件（0.2 公开面）：
 * - `agent/created`  → 会话一建立就注入，早于第一轮；
 * - `session/event`  → 命中我们的会话且 `compaction/end` 时重推；
 * - `agent/status`   → 进入 running 时兜底补一次（带节流）。
 *
 * 宿主级监听是“每个会话的每条事件”，**必须先查白名单**再做事。
 *
 * @module dsh-magica-imp/host/context/delivery
 */
import { randomUUID } from 'node:crypto'

/** 一条具名上下文（name 就是 GUI 上下文行显示的名字）。 */
export interface ImpContextMessage {
  readonly name: string
  readonly text: string
  readonly form?: 'snapshot' | 'instructions' | 'notice'
  readonly summary?: string
}

export interface ImpAgentFace {
  readonly id: string
  readonly status?: string
  inject?: (message: unknown) => void
  /** agent 作用域上下文：`agent/pre-step` 与 `systemPrompt.section` 都挂在它上面。 */
  readonly ctx?: unknown
}

export interface ImpAgentsRegistry {
  get?: (id: string) => ImpAgentFace | undefined
}

export interface ContextDeliveryOptions {
  readonly ctx: unknown
  /**
   * 注入前先同步一次「关系表 → 会话」。`agent/created` 与 castboard 建会话几乎同时发生，
   * 只靠定时轮询会晚一拍，第一轮就跑在没有 persona 的情况下。
   */
  readonly refresh?: () => void
  /** 只处理这些会话（我们自己的助手会话）。 */
  readonly isOurs: (sessionId: string) => boolean
  /** 生成要注入的上下文；返回空数组 = 这次不注入。 */
  readonly build: (sessionId: string) => readonly ImpContextMessage[] | undefined
  readonly log?: (level: 'info' | 'warn', event: string, detail: string) => void
  /** `agent/status` 这条兜底路的节流（毫秒），默认 60s。 */
  readonly statusThrottleMs?: number
  readonly now?: () => number
}

export interface ContextDeliveryHandle {
  /** 主动给某个会话补一次（测试与手动恢复用）。 */
  deliver(sessionId: string, reason?: 'created' | 'compaction' | 'status'): boolean
  dispose(): void
}

const DEFAULT_STATUS_THROTTLE_MS = 60_000

/** 每个会话一个追加器：把上下文排进进入的 step 的消息末尾。 */
interface ContextAppender {
  push(message: unknown): void
  dispose(): void
}

/** 造一条具名上下文消息（0.2 的 v4 源格式：kind + form + snapshot.sections）。 */
export function buildContextMessage(message: ImpContextMessage): unknown {
  const kind = message.name
  const form = message.form ?? 'snapshot'
  if (form === 'notice') {
    const summary = message.summary?.trim()
    if (summary === undefined || summary === '') {
      throw new Error(`context '${kind}' uses form 'notice' but has no summary`)
    }
    return {
      id: `msg-${randomUUID()}`,
      role: 'user',
      content: [{ type: 'text', text: message.text }],
      source: { kind, form, summary },
    }
  }
  if (form === 'instructions') {
    return {
      id: `msg-${randomUUID()}`,
      role: 'user',
      content: [{ type: 'text', text: message.text }],
      source: { kind, form },
    }
  }
  return {
    id: `msg-${randomUUID()}`,
    role: 'user',
    content: [{ type: 'text', text: message.text }],
    source: { kind, form: 'snapshot', sections: [{ name: kind, text: message.text }] },
  }
}

/**
 * 装好三条宿主级监听，返回句柄。
 *
 * 监听器**绝不 throw**：`agent/created` 是 serial 监听器，throw 会让 agent 创建失败。
 */
export function installContextDelivery(options: ContextDeliveryOptions): ContextDeliveryHandle {
  const now = options.now ?? (() => Date.now())
  const throttleMs = options.statusThrottleMs ?? DEFAULT_STATUS_THROTTLE_MS
  const lastInjected = new Map<string, number>()
  const offs: Array<() => void> = []
  let disposed = false

  const log = (level: 'info' | 'warn', event: string, detail: string): void => {
    options.log?.(level, event, detail)
  }

  /** 每个会话一个 `agent/pre-step` 追加器（装在 agent 作用域上，跟着会话走）。 */
  const appenders = new Map<string, ContextAppender>()

  const ensureAppender = (sessionId: string, agentCtx: unknown): ContextAppender | undefined => {
    const existing = appenders.get(sessionId)
    if (existing !== undefined) return existing
    const scope = agentCtx as {
      on?: (name: string, listener: (...args: never[]) => unknown, options?: { prepend?: boolean }) => unknown
    } | undefined
    if (scope === undefined || typeof scope.on !== 'function') return undefined

    let pending: unknown[] = []
    const listener = async (...args: never[]): Promise<unknown> => {
      const next = args[1] as (() => Promise<{ kind?: string; messages?: readonly unknown[] }>) | undefined
      const decision = typeof next === 'function' ? await next() : undefined
      if (pending.length === 0 || decision === undefined) return decision
      if (decision.kind === 'reject') return decision
      const batch = pending
      pending = []
      return { ...decision, messages: [...(decision.messages ?? []), ...batch] }
    }

    let off: unknown
    try {
      // `prepend: true`：挂在瀑布最外层，`await next()` 之后追加 → 位置是本次请求的最后。
      off = scope.on('agent/pre-step', listener, { prepend: true })
    } catch (error) {
      log('warn', 'context-watch-failed', `${sessionId}: ${errorText(error)}`)
      return undefined
    }
    const appender: ContextAppender = {
      push: message => { pending.push(message) },
      dispose() {
        appenders.delete(sessionId)
        if (typeof off === 'function') {
          try {
            (off as () => void)()
          } catch {
            // 作用域已释放
          }
        }
      },
    }
    appenders.set(sessionId, appender)
    log('info', 'context-watch-installed', sessionId)
    return appender
  }

  const registryOf = (): ImpAgentsRegistry | undefined => {
    const face = options.ctx as { get?: (name: string) => unknown }
    if (typeof face.get !== 'function') return undefined
    try {
      return face.get('agents') as ImpAgentsRegistry | undefined
    } catch {
      return undefined
    }
  }

  const deliver = (
    sessionId: string,
    reason: 'created' | 'compaction' | 'status' = 'created',
    agentHint?: ImpAgentFace,
  ): boolean => {
    if (disposed) return false
    // 先对齐一次关系表：新会话的 link 行通常先于 agent 事件落盘。
    try {
      options.refresh?.()
    } catch (error) {
      log('warn', 'session-poll-failed', errorText(error))
    }
    if (!options.isOurs(sessionId)) return false
    let messages: readonly ImpContextMessage[] | undefined
    try {
      messages = options.build(sessionId)
    } catch (error) {
      log('warn', 'context-render-failed', `${sessionId}: ${errorText(error)}`)
      return false
    }
    if (messages === undefined || messages.length === 0) {
      // 会话不在账本里（或助手/频道查不到）时给出明确原因；否则注入静默失败很难查。
      log('warn', 'context-skip', `${sessionId}: no-context（isOurs=${String(options.isOurs(sessionId))}）`)
      return false
    }

    // `agent/created` 的 payload 里就带着活着的 agent：优先用它，避免"事件已到、注册表还查不到"的竞态。
    const agent = agentHint !== undefined && typeof agentHint.inject === 'function'
      ? agentHint
      : registryOf()?.get?.(sessionId)
    if (agent === undefined) {
      log('warn', 'session-missing', `${sessionId}: 会话不在线，跳过注入`)
      return false
    }

    // 首选：装在**本会话 agent 作用域**里的 `agent/pre-step` 追加器（welink 同款）。
    // 它把消息接在当前 step 的消息末尾，所以只要排在第一 step 之前，第一轮就看得见；
    // 与 `inject()` 的区别是：位置确定在最后，且我们自己控制何时清空。
    const appender = ensureAppender(sessionId, (agent as { ctx?: unknown }).ctx)
    if (appender !== undefined) {
      try {
        for (const message of messages) appender.push(buildContextMessage(message))
        lastInjected.set(sessionId, now())
        const sections = messages.map(m => m.name).join(', ')
        log(reason === 'created' ? 'info' : 'info',
          reason === 'created' ? 'context-queued' : 'context-requeued',
          `${reason} ${sessionId}: ${sections}`)
        return true
      } catch (error) {
        log('warn', 'context-queue-failed', `${sessionId}: ${errorText(error)}`)
      }
    }

    if (typeof agent.inject !== 'function') {
      log('warn', 'session-missing', `${sessionId}: 会话没有可用的注入通道`)
      return false
    }
    try {
      for (const message of messages) agent.inject(buildContextMessage(message))
      lastInjected.set(sessionId, now())
      const sections = messages.map(m => m.name).join(', ')
      if (reason === 'created') {
        log('info', 'context-installed', `${sessionId}: ${sections}`)
      } else {
        log('info', 'context-reinjected', `${reason} ${sessionId}: ${sections}`)
      }
      return true
    } catch (error) {
      log('warn', 'context-inject-failed', `${sessionId}: ${errorText(error)}`)
      return false
    }
  }

  const on = (name: string, listener: (...args: unknown[]) => void): void => {
    const face = options.ctx as {
      on?: (event: string, handler: (...args: unknown[]) => void, options?: { global?: boolean }) => unknown
    }
    if (typeof face.on !== 'function') return
    try {
      const off = face.on(name, (...args: unknown[]) => {
        try {
          listener(...args)
        } catch (error) {
          log('warn', 'context-listener-failed', `${name}: ${errorText(error)}`)
        }
      }, { global: true })
      if (typeof off === 'function') offs.push(off as () => void)
      log('info', 'context-listen-armed', name)
    } catch (error) {
      // 监听装不上就等于永远不会注入：必须说出来，不能静默。
      log('warn', 'context-listen-failed', `${name}: ${errorText(error)}`)
    }
  }

  on('agent/created', (...args) => {
    const payload = args[0] as { agent?: ImpAgentFace & { id?: unknown } } | undefined
    const sessionId = payload?.agent?.id
    if (typeof sessionId === 'string') deliver(sessionId, 'created', payload?.agent)
  })

  on('session/event', (...args) => {
    const event = args.find(item => typeof item === 'object' && item !== null && 'type' in item) as
      | { type?: unknown }
      | undefined
    if (event?.type !== 'compaction/end') return
    const session = args[0] as { id?: unknown } | undefined
    const sessionId = typeof session?.id === 'string' ? session.id : undefined
    if (sessionId !== undefined) deliver(sessionId, 'compaction')
  })

  on('agent/status', (...args) => {
    const payload = args[0] as { agent?: { id?: unknown }; status?: unknown } | undefined
    if (payload?.status !== 'running') return
    const sessionId = payload.agent?.id
    if (typeof sessionId !== 'string') return
    // 从没注入过的会话不节流：续跑（resume）不一定会再发 `agent/created`，
    // 等 60s 兜底就意味着第一轮跑在没有 persona 的情况下（§6.2 的"早于第一轮"）。
    const injected = lastInjected.get(sessionId)
    if (injected !== undefined && now() - injected < throttleMs) return
    deliver(sessionId, 'status')
  })

  return {
    deliver,
    dispose() {
      if (disposed) return
      disposed = true
      for (const off of offs.splice(0)) {
        try {
          off()
        } catch {
          // 已经拆掉了
        }
      }
      lastInjected.clear()
    },
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
