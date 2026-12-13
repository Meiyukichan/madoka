/**
 * 把具名上下文排进会话的**下一个进入的 step**。
 *
 * 这是 dsh 的三档能力里的「档位 ③ 插件上下文消息」：普通历史消息，GUI 里显示为
 * 「上下文注入 · <source.kind>」一行，压缩会被 shadow 掉，所以要自己重投。
 *
 * 为什么选这一档做助手会话：会话不是 imp 建的，只有这一档能在运行时插手；
 * 档位 ①（`systemPrompt.section`）必须由建会话方注册，且在界面上根本看不见。
 *
 * 实现照抄 WeLink 的 `installContextDelivery`：在 **agent 作用域**的 `agent/pre-step`
 * 瀑布上 `prepend: true` 注册，`await next()` 之后追加——于是排在 skill-catalog /
 * runtime-context / castboard 的协议之后，成为模型看到的最后几条。
 *
 * @module dsh-magica-castboard/host/imp/context/deliver
 */
import { randomUUID } from 'node:crypto'

/** 一条要注入的具名条目。 */
export interface DeliveryEntry {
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

export interface DeliveryHandle {
  /** 追加一批消息，等下一个 step 消费。 */
  push(entries: readonly DeliveryEntry[]): void
  /**
   * 在**第一个进入的 step** 之前算一次「要不要补投」。
   *
   * 为什么不在 `attach` 当场算：判据是「会话历史里有没有同名 `source.kind`」，而建会话时就
   * 交进去的那批上下文，在 `attach` 那一刻往往还没进历史快照 —— 那时判必然得出「没有」，
   * 于是同一个会话被投两遍（实测：首轮一次、第一个工具调用之后又一次）。挪到第一个 step 之前，
   * 那批消息已经是这一步的输入，判据才准。决策只跑一次。
   *
   * @param decide - 返回本批要投的条目（空数组 = 不投）。
   */
  ensure(decide: () => readonly DeliveryEntry[]): void
  /** 当前是否还有没被消费的消息。 */
  pending(): boolean
  dispose(): void
}

/** 一条 entry → 一条消息：`source.kind` 就是 section 名，同名快照在语义上互相取代。 */
export function toContextMessage(entry: DeliveryEntry, id: string): PluginContextMessage {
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

/** 组装一批新消息（每次重投都要新的 id，不能复用旧对象）。 */
export function buildContextMessages(entries: readonly DeliveryEntry[]): PluginContextMessage[] {
  return entries.map(entry => toContextMessage(entry, randomUUID()))
}

/**
 * 在 agent 作用域上装一个常驻投递器。
 *
 * @param agentCtx - 会话的 agent 作用域 ctx（要有 `on`）。
 * @param initial - 首批发出的消息。
 * @returns 投递句柄（push / pending / dispose）。
 */
export function installContextDelivery(
  agentCtx: unknown,
  initial: readonly PluginContextMessage[] = [],
): DeliveryHandle {
  let pending: PluginContextMessage[] = [...initial]
  let decide: (() => readonly DeliveryEntry[]) | undefined
  const scope = agentCtx as {
    on?: (name: string, listener: PreStepListener, options?: { prepend?: boolean }) => (() => void) | undefined
  } | undefined

  const listener: PreStepListener = async (_payload, next) => {
    const decision: PreStepDecision = await next()
    // 决策排在 `next()` 之后、消费 pending 之前：此时建会话交进来的那批已经在历史里了。
    if (decide !== undefined) {
      const pick = decide
      decide = undefined
      try {
        const entries = pick()
        if (entries.length > 0) pending.push(...buildContextMessages(entries))
      } catch {
        // 决策抛错只影响「补不补」，不能拖垮这一步。
      }
    }
    if (pending.length === 0) return decision
    // 这一步没真正进入（reject）：消息留给下一个 step，别丢。
    if (decision.kind === 'reject') return decision
    const batch = pending
    pending = []
    return { ...decision, messages: [...(decision.messages ?? []), ...batch] }
  }

  const off = scope?.on?.('agent/pre-step', listener, { prepend: true })

  return {
    push(entries) {
      if (entries.length > 0) pending.push(...buildContextMessages(entries))
    },
    ensure(pick) {
      decide = pick
    },
    pending: () => pending.length > 0 || decide !== undefined,
    dispose() {
      pending = []
      decide = undefined
      try {
        off?.()
      } catch {
        // agent 作用域可能已经拆掉
      }
    },
  }
}
