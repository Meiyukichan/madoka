/**
 * 交互桥：把 castboard 的待决项翻译成事件送出去，把用户答复送回去。
 *
 * 策略（docs §7.6）：
 * - **提权审批一律拒绝**，并说明"助手会话只读"，不推卡片；
 * - 其它审批与提问推给接入插件；
 * - 超时（10 分钟）自动取消 / 拒绝，避免会话一直挂着。
 *
 * 只读 HTTP 列表，不 import 任何 magica 实现（模块级 bridges 在多副本下读不到）。
 *
 * @module dsh-magica-imp/host/interactions/bridge
 */
import type { SessionRoute, SessionRegistry } from '../sessions/registry.ts'

export interface InteractionQuestion {
  readonly id?: string
  readonly question?: string
  readonly options?: readonly { readonly label: string; readonly description?: string }[]
  readonly multiSelect?: boolean
}

export type InteractionRecord =
  | {
      readonly kind: 'question'
      readonly id: string
      readonly sessionId: string
      readonly since: number
      readonly questions: readonly InteractionQuestion[]
    }
  | {
      readonly kind: 'approval'
      readonly id: string
      readonly sessionId: string
      readonly since: number
      readonly toolName: string
      readonly reason?: string
    }

export interface InteractionClient {
  list(): Promise<readonly InteractionRecord[]>
  answerApproval(id: string, approved: boolean, note?: string): Promise<void>
  answerQuestion(id: string, answer?: string, selected?: readonly string[]): Promise<void>
  cancelQuestion(id: string): Promise<void>
  /**
   * 这条 id 是不是本来源发出来的。
   *
   * 多个来源可以并起来用（宿主自己的待决表 + 其它来源）：id 互不相干，
   * 组合器靠它把答复路由回正确的来源。省略表示「兜底来源」，认领别人没认领的 id。
   */
  readonly owns?: (id: string) => boolean
  /**
   * 本来源现在是否可读。
   *
   * **未就绪 ≠ 没有待决项**：混为一谈会让桥把已经推出去的卡片判成「已处理」，
   * 于是用户点了没反应。未就绪的来源由组合器直接跳过，一个就绪的都没有时整拍跳过。
   */
  readonly ready?: () => boolean
}

export interface ImpInteractionEvent {
  readonly event: 'requested' | 'closed'
  readonly sessionId?: string
  readonly appId?: string
  readonly trackId?: string
  readonly label?: string
  readonly interaction: {
    readonly id: string
    readonly kind: 'approval' | 'question'
    readonly title: string
    readonly body: string
    readonly options?: readonly { readonly label: string; readonly description?: string }[]
    readonly multiSelect?: boolean
    readonly createdAt: number
  }
  readonly outcome?: 'answered' | 'rejected' | 'cancelled' | 'expired'
}

export type ImpInteractionDeliver = (event: ImpInteractionEvent) => Promise<void> | void

export interface InteractionBridgeOptions {
  readonly client: InteractionClient
  readonly sessions: SessionRegistry
  readonly now?: () => number
  /** 提问/审批挂多久算超时（毫秒），缺省 10 分钟。 */
  readonly ttlMs?: number
  readonly log?: (level: 'info' | 'warn', event: string, detail: string) => void
}

export interface InteractionPollSummary {
  readonly requested: number
  readonly closed: number
  readonly denied: number
  readonly expired: number
}

const DEFAULT_TTL_MS = 10 * 60_000

export class InteractionBridge {
  private readonly options: InteractionBridgeOptions
  private readonly deliverers = new Map<string, ImpInteractionDeliver>()
  private readonly known = new Map<string, { sessionId: string; kind: 'approval' | 'question'; at: number }>()
  private readonly ttlMs: number
  private lastTickLog = 0

  constructor(options: InteractionBridgeOptions) {
    this.options = options
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS
  }

  onInteraction(label: string, deliver: ImpInteractionDeliver): () => void {
    if (this.deliverers.has(label)) throw new Error(`interaction deliverer already registered: ${label}`)
    this.deliverers.set(label, deliver)
    return () => {
      if (this.deliverers.get(label) === deliver) this.deliverers.delete(label)
    }
  }

  /** 一拍：列表 → 过滤自己的会话 → 提权拒绝 / 其它投递 / 消失则 closed / 超时取消。 */
  async poll(): Promise<InteractionPollSummary> {
    let items: readonly InteractionRecord[]
    try {
      items = await this.options.client.list()
    } catch (error) {
      this.log('warn', 'interaction-poll-failed', errorText(error))
      return { requested: 0, closed: 0, denied: 0, expired: 0 }
    }

    // 一次分拣：审批直接拒绝（助手会话只读，要写就派子 issue），提问走投递。
    // 归属来自 castboard 关系表（issueId → assigneeSessionId，见 SessionRegistry.rebuild），
    // 别人的会话不替它拒绝、也不投递。
    const ours = new Map<string, InteractionRecord>()
    const approvals: Array<Extract<InteractionRecord, { kind: 'approval' }>> = []
    for (const item of items) {
      if (!this.options.sessions.isOurs(item.sessionId)) continue
      if (item.kind === 'approval') approvals.push(item)
      else ours.set(item.id, item)
    }

    {
      // 每 30s 一次心跳（含 items=0）：否则「轮询没跑」和「没有待决项」在日志上无法区分。
      const at = (this.options.now ?? (() => Date.now()))()
      if (at - this.lastTickLog >= 30_000 || items.length > 0) {
        this.lastTickLog = at
        this.log('info', 'interaction-seen', `items=${String(items.length)} ours=${String(ours.size + approvals.length)} known=${String(this.known.size)}`)
      }
    }
    let requested = 0
    let closed = 0
    let denied = 0
    let expired = 0

    for (const item of approvals) {
      try {
        // DSH 的审批答复只有 `allowed-once | rejected | cancelled | unavailable`，
        // **没有拒绝理由通道**：传说明也到不了模型（它看到的是 DSH 的默认文案）。
        // 「助手会话只读、要写就派子 issue」这条纪律由 protocol 的 <permission> 承担。
        await this.options.client.answerApproval(item.id, false)
        denied += 1
        this.log('warn', 'escalation-denied', `${item.toolName}: ${item.reason ?? ''}`)
      } catch (error) {
        this.log('warn', 'interaction-answer-failed', `${item.id}: ${errorText(error)}`)
      }
    }

    for (const [id, item] of ours) {
      // `known` 只服务提问：去重投递 + pending 消失时补发 closed。
      if (this.known.has(id)) continue
      const delivered = await this.deliver(item, 'requested')
      if (!delivered) continue
      this.known.set(id, { sessionId: item.sessionId, kind: item.kind, at: item.since })
      requested += 1
    }

    const now = this.options.now ?? (() => Date.now())
    for (const [id, record] of [...this.known]) {
      const item = ours.get(id)
      if (item !== undefined) {
        if (now() - record.at > this.ttlMs) {
          await this.expire(item)
          this.known.delete(id)
          expired += 1
        }
        continue
      }
      this.known.delete(id)
      await this.deliverRecord(id, record, 'answered')
      closed += 1
    }

    return { requested, closed, denied, expired }
  }

  /** 用户答复：审批给 `approved`，提问给 `answer` 或 `selected`。 */
  async answer(input: {
    interactionId: string
    approved?: boolean
    answer?: string
    selected?: readonly string[]
  }): Promise<'answered' | 'not-found' | 'invalid'> {
    const record = await this.recordOf(input.interactionId)
    if (record === undefined) return 'not-found'
    try {
      if (record.kind === 'approval') {
        if (typeof input.approved !== 'boolean') return 'invalid'
        await this.options.client.answerApproval(input.interactionId, input.approved)
      } else {
        if ((input.answer ?? '') === '' && (input.selected ?? []).length === 0) return 'invalid'
        await this.options.client.answerQuestion(input.interactionId, input.answer, input.selected)
      }
      this.log('info', 'interaction-answered', input.interactionId)
      return 'answered'
    } catch (error) {
      this.log('warn', 'interaction-answer-failed', `${input.interactionId}: ${errorText(error)}`)
      return 'not-found'
    }
  }

  /**
   * 取一条待决项；内存里没有时**先向服务端重拉一次**。
   *
   * `known` 只记「本进程投递过」的条目，插件重载 / DSH 重启后是空的，而飞书上的旧卡片
   * 按钮仍然可以点。只在内存里找会让这种点击立刻变成 `not-found`（用户看到「已过期」），
   * 哪怕服务端这条提问还好好挂着。
   *
   * @param interactionId - 交互 id。
   * @returns 待决项；服务端也没有时为 undefined。
   */
  private async recordOf(interactionId: string): Promise<{ sessionId: string; kind: 'approval' | 'question'; at: number } | undefined> {
    const cached = this.known.get(interactionId)
    if (cached !== undefined) return cached
    const items = await this.options.client.list().catch(() => undefined)
    const found = items?.find(item => item.id === interactionId)
    if (found === undefined) return undefined
    const entry = { sessionId: found.sessionId, kind: found.kind, at: Date.now() }
    this.known.set(found.id, entry)
    this.log('info', 'interaction-recovered', interactionId)
    return entry
  }

  async cancel(interactionId: string): Promise<'cancelled' | 'not-found'> {
    const record = await this.recordOf(interactionId)
    if (record === undefined) return 'not-found'
    try {
      if (record.kind === 'question') await this.options.client.cancelQuestion(interactionId)
      this.known.delete(interactionId)
      await this.deliverRecord(interactionId, record, 'cancelled')
      return 'cancelled'
    } catch {
      return 'not-found'
    }
  }

  private async expire(item: InteractionRecord): Promise<void> {
    try {
      if (item.kind === 'question') await this.options.client.cancelQuestion(item.id)
      else await this.options.client.answerApproval(item.id, false, 'timeout')
      this.log('warn', 'interaction-timeout', item.id)
    } catch (error) {
      this.log('warn', 'interaction-expire-failed', `${item.id}: ${errorText(error)}`)
    }
    await this.deliver(item, 'closed', 'expired')
  }

  private async deliver(
    item: InteractionRecord,
    event: 'requested' | 'closed',
    outcome?: ImpInteractionEvent['outcome'],
  ): Promise<boolean> {
    const route = this.options.sessions.resolve(item.sessionId)
    return await this.deliverTo(route, item, event, outcome)
  }

  private async deliverRecord(
    id: string,
    record: { sessionId: string; kind: 'approval' | 'question' },
    outcome: ImpInteractionEvent['outcome'],
  ): Promise<void> {
    const route = this.options.sessions.resolve(record.sessionId)
    await this.deliverTo(route, undefined, 'closed', outcome, { id, ...record })
  }

  private async deliverTo(
    route: SessionRoute | undefined,
    item: InteractionRecord | undefined,
    event: 'requested' | 'closed',
    outcome?: ImpInteractionEvent['outcome'],
    record?: { id: string; sessionId: string; kind: 'approval' | 'question' },
  ): Promise<boolean> {
    if (route === undefined) return false
    const deliver = this.deliverers.get(route.label)
    if (deliver === undefined) {
      this.log('warn', 'interaction-unbound', route.label)
      return false
    }
    const payload: ImpInteractionEvent = {
      event,
      sessionId: route.sessionId,
      appId: route.appId,
      trackId: route.trackId,
      label: route.label,
      interaction: {
        id: item?.id ?? record?.id ?? 'unknown',
        kind: item?.kind ?? record?.kind ?? 'question',
        title: item === undefined ? 'closed' : interactionTitle(item),
        body: item === undefined ? '' : interactionBody(item),
        // 选项必须单独传：接入插件要用它渲染可点的单选/多选控件。
        // 之前只把选项拼进了 body，卡片就没有按钮（真机踩过）。
        ...(item?.kind === 'question' && item.questions[0]?.options !== undefined
          ? {
              options: item.questions[0].options.map(option => ({
                label: option.label,
                ...(option.description === undefined ? {} : { description: option.description }),
              })),
            }
          : {}),
        ...(item?.kind === 'question' && item.questions[0]?.multiSelect === true ? { multiSelect: true } : {}),
        createdAt: item?.since ?? 0,
      },
      ...(outcome === undefined ? {} : { outcome }),
    }
    try {
      await deliver(payload)
      this.log('info', event === 'requested' ? 'interaction-requested' : 'interaction-closed', payload.interaction.id)
      return true
    } catch (error) {
      this.log('warn', 'interaction-deliver-failed', errorText(error))
      return false
    }
  }

  private log(level: 'info' | 'warn', event: string, detail: string): void {
    this.options.log?.(level, event, detail)
  }
}

function interactionTitle(item: InteractionRecord): string {
  return item.kind === 'approval' ? `approval: ${item.toolName}` : (item.questions[0]?.question ?? 'question')
}

function interactionBody(item: InteractionRecord): string {
  if (item.kind === 'approval') return item.reason ?? ''
  // 只放问题本体：选项走 `options` 字段（拼进正文会让卡片重复一遍，且没有按钮）。
  return item.questions[0]?.question ?? ''
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
