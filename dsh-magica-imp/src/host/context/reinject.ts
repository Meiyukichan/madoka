import { randomUUID } from 'node:crypto'

/**
 * 具名上下文的重投（§6.5），照抄 WeLink 的成熟机制：**运行时追加到 `agent/pre-step`**。
 *
 * 为什么不用宿主的 `injectContext`：会话不是我们建的（castboard 建），拿到的 agent 未必
 * 暴露注入面；WeLink 的做法是拿 **agent 作用域的 ctx**，在 `agent/pre-step` 瀑布上以
 * `prepend: true` 注册监听，`await next()` 之后再追加消息 —— 于是必然排在
 * skill-catalog / runtime-context / castboard 那些之后，且只对**下一个进入的 step** 生效。
 *
 * 时机：**只在压缩结束后重投一次**（agent scope 上的 `session/event`）。
 * 
 * persona / protocol 本身是系统提示词 section，新会话与冷续跑时宿主会把 section 重新挂上，
 * 再发一条消息只会让会话开头多出重复内容；压缩换了窗口才需要补一次。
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
    readonly systemPrompt?: PromptService
    readonly get?: (name: string) => unknown
  }
}

/** agent 作用域的 `systemPrompt` 服务窄面（只用到 `section`）。 */
export interface PromptService {
  section?: (input: { name: string; order: number; text: string }) => unknown
}

/**
 * 段落排序：与 castboard 给外部提供方的默认档一致（persona 一档），
 * 这样两种挂法不会因为 order 不同而互相覆盖。
 */
const SECTION_ORDER = 120

export type ReinjectReason = 'compaction-end'

export interface ReinjectOptions {
  /** 会话 → 我们的路由；undefined 表示不是我们的会话。 */
  readonly routeOf: (sessionId: string) => { readonly appId: string; readonly trackId: string } | undefined
  /** 按会话渲染上下文（每次重算，含 bot/owner/issueId/群名等动态值）。 */
  readonly render: (sessionId: string) => readonly ReinjectEntry[]
  /** 宿主 agent（`agents.get(sessionId)`）。 */
  readonly agentOf: (sessionId: string) => AgentScope | undefined
  /** 本插件已知的全部会话 id（系统提示词重建是全局事件，需要逐个补挂）。 */
  readonly sessionIds: () => readonly string[]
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
  /** 助手会话的常驻 pre-step 自查（会话 id → 注销函数）。 */
  private readonly watched = new Map<string, () => void>()

  constructor(options: ReinjectOptions) {
    this.options = options
  }

  /** 会话首次拉起时重投（每会话每进程一次）。 */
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

  /**
   * 把本会话的系统提示词段落重新挂一遍（已在的跳过）。
   *
   * 段落挂在 agent 作用域上，系统提示词一重建就没了。以前这一步交给 castboard 的
   * `watchPromptSections`，但它只在部分重建路径上触发，正式会话里实测会漏。段落是 imp 自己的
   * 内容，就由 imp 自己按事件补齐，不依赖别的插件。
   *
   * @returns 这次补挂了几段。
   */
  remountSections(sessionId: string): number {
    if (this.options.routeOf(sessionId) === undefined) return 0
    const prompt = this.promptOf(sessionId)
    if (prompt?.section === undefined) return 0
    const entries = this.options.render(sessionId)
    let mounted = 0
    for (const entry of entries) {
      try {
        prompt.section({ name: entry.name, order: SECTION_ORDER, text: entry.text })
        mounted += 1
      } catch {
        // 已经挂着了：这一段没丢，跳过。
      }
    }
    if (mounted > 0) {
      this.options.log('info', 'imp-sections-remounted',
        `${sessionId}: ${String(mounted)} 段 ${entries.map(entry => entry.name).join('、')}`)
    }
    return mounted
  }

  /** 对全部本会话补挂一次（`system-prompt/change` 是全局事件，不指名会话）。 */
  remountAllSessions(): number {
    let total = 0
    for (const sessionId of this.options.sessionIds()) total += this.remountSections(sessionId)
    return total
  }

  /**
   * 给一个助手会话挂常驻自查：**每轮开跑前**把丢掉的段落补回来。
   *
   * 事件（重建、压缩）覆盖不到所有情况——DSH 自己恢复的会话既不发重建事件，也没人给它挂段落。
   * 每个 step 前查一次是唯一不依赖「谁驱动」的时机；段落还在时只是一次会抛错的注册尝试，
   * 开销可忽略。只对 imp 自己的助手会话挂，普通任务会话一律不碰。
   *
   * @returns 这次是否新挂上了监听（已挂或拿不到 agent 作用域时 false）。
   */
  ensureSectionsWatch(sessionId: string): boolean {
    if (this.watched.has(sessionId)) return false
    if (this.options.routeOf(sessionId) === undefined) return false
    const ctx = this.options.agentOf(sessionId)?.ctx
    if (ctx?.on === undefined) return false
    const listener: PreStepListener = async (_payload, next) => {
      this.remountSections(sessionId)
      return await next()
    }
    const off = ctx.on('agent/pre-step', listener, { prepend: true })
    if (off === undefined) return false
    this.watched.set(sessionId, off)
    this.options.log('info', 'imp-sections-watched', sessionId)
    return true
  }

  /** 卸载：撤销全部常驻监听。 */
  dispose(): void {
    for (const off of this.watched.values()) {
      try {
        off()
      } catch {
        // 已随作用域回收
      }
    }
    this.watched.clear()
  }

  /** agent 作用域上的系统提示词服务：新宿主放属性上，老宿主只能 `get`。 */
  private promptOf(sessionId: string): PromptService | undefined {
    const scope = this.options.agentOf(sessionId)?.ctx as
      | { systemPrompt?: PromptService; get?: (name: string) => unknown }
      | undefined
    if (scope === undefined) return undefined
    const direct = scope.systemPrompt
    if (direct?.section !== undefined) return direct
    try {
      return scope.get?.('systemPrompt') as PromptService | undefined
    } catch {
      return undefined
    }
  }
}
