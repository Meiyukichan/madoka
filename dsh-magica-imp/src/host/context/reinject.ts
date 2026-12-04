import { randomUUID } from 'node:crypto'

/**
 * 具名上下文的重投（§6.5），照抄 WeLink 的成熟机制：**运行时追加到 `agent/pre-step`**。
 *
 * 为什么不用宿主的 `injectContext`：会话不是我们建的（castboard 建），拿到的 agent 未必
 * 暴露注入面；WeLink 的做法是拿 **agent 作用域的 ctx**，在 `agent/pre-step` 瀑布上以
 * `prepend: true` 注册监听，`await next()` 之后再追加消息 —— 于是必然排在
 * skill-catalog / runtime-context / castboard 那些之后，且只对**下一个进入的 step** 生效。
 *
 * 时机：
 * - `agent-created`：会话第一次被拉起（含进程重启后的冷拉起）；
 * - `compaction-end`：压缩结束（agent scope 上的 `session/event`），重投一次。
 *
 * 同一个会话同一次原因只投一次：先占位再投，拿不到 agent ctx 就撤占位、等下次事件重试。
 *
 * @module dsh-magica-imp/host/context/reinject
 */

export interface ReinjectEntry {
  readonly name: string
  readonly text: string
  readonly form?: 'instructions'
  readonly order?: number
}

/** 一条 `agent/pre-step` 消费的插件上下文消息（shape 对齐 spellbook 的 `MessageSourceMap`）。 */
export interface PluginContextMessage {
  readonly id: string
  readonly role: 'user'
  readonly content: readonly { readonly type: 'text'; readonly text: string }[]
  readonly source: {
    readonly kind: string
    readonly form: 'snapshot'
    readonly sections: readonly { readonly name: string; readonly text: string }[]
  }
}

export interface PreStepDecision {
  readonly kind?: string
  readonly messages?: readonly unknown[]
}

export type PreStepListener = (payload: unknown, next: () => Promise<PreStepDecision>) => Promise<PreStepDecision>

/** 宿主 agent 的窄面：只需要它的作用域 ctx。 */
export interface AgentScope {
  readonly ctx?: {
    readonly on?: (name: string, listener: PreStepListener, options?: { prepend?: boolean }) => (() => void) | undefined
  }
}

export type ReinjectReason = 'agent-created' | 'compaction-end'

export interface ReinjectOptions {
  /** 会话 → 我们的路由；undefined 表示不是我们的会话。 */
  readonly routeOf: (sessionId: string) => { readonly appId: string; readonly trackId: string } | undefined
  /** 按会话渲染上下文（每次重算，含 bot/owner/issueId/群名等动态值）。 */
  readonly render: (sessionId: string) => readonly ReinjectEntry[]
  /** 宿主 agent（`agents.get(sessionId)`）。 */
  readonly agentOf: (sessionId: string) => AgentScope | undefined
  readonly log: (level: 'info' | 'warn', event: string, detail: string) => void
}

/** 一条具名上下文 → 一条插件上下文消息：`kind` = section 名，**每条都不一样**才不会被 snapshot 语义互相取代。 */
export function toPluginMessage(entry: ReinjectEntry, id: string): PluginContextMessage {
  return {
    id,
    role: 'user',
    content: [{ type: 'text', text: entry.text }],
    source: {
      kind: entry.name,
      form: 'snapshot',
      sections: [{ name: entry.name, text: entry.text }],
    },
  }
}

export class ContextReinjector {
  private readonly options: ReinjectOptions
  /** 已投递的会话键：`<session>:<reason>:<turn>`。 */
  private readonly delivered = new Set<string>()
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
    const key = `${sessionId}:${reason}:${turnKey}`
    if (this.delivered.has(key)) return false
    if (this.options.routeOf(sessionId) === undefined) return false

    const entries = this.options.render(sessionId)
    if (entries.length === 0) return false

    const ctx = this.options.agentOf(sessionId)?.ctx
    if (ctx?.on === undefined) {
      // agent ctx 还没就绪：不占位，等下一次事件。
      this.options.log('info', 'context-reinject-deferred', `${sessionId}: ${reason}（agent ctx 未就绪）`)
      return false
    }

    // 先占位再投（WeLink 同样做法），保证同一会话不会被并发投两次。
    this.delivered.add(key)
    // 一条 entry 一条消息、id 各异：宿主逐条 append，kind 不同才不会被 snapshot 互相作废。
    const batch = entries.map(entry => toPluginMessage(entry, randomUUID()))
    const listener: PreStepListener = async (_payload, next) => {
      const decision = await next()
      // 没真正进入的 step（reject）不消费，留给下一个 step。
      if (decision.kind === 'reject' || batch.length === 0) return decision
      const messages = batch.splice(0)
      return { ...decision, messages: [...(decision.messages ?? []), ...messages] }
    }
    try {
      const off = ctx.on('agent/pre-step', listener, { prepend: true })
      if (off === undefined) {
        this.delivered.delete(key)
        this.options.log('warn', 'context-reinject-skipped', `${sessionId}: agent ctx 不支持 agent/pre-step`)
        return false
      }
      this.options.log('info', 'context-reinjected',
        `${sessionId}: ${reason} ${entries.map(entry => entry.name).join('、')}`)
      return true
    } catch (error) {
      this.delivered.delete(key)
      this.options.log('warn', 'context-reinject-failed', `${sessionId}: ${String(error)}`)
      return false
    }
  }
}
