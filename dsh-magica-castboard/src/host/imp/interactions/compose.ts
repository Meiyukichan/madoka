/**
 * 把多个交互来源并成一个入口。
 *
 * 助手会话有两种驱动方式，待决项也就有两个来源：
 * - castboard / agent-dsh 驱动的轮次 → 它们的待决表（`bridge` 一直在用的那个）；
 * - DSH 自己恢复的会话（重启后从侧栏点开）→ DSH 原生的 `userQuestions` 投影。
 *
 * 两者互斥：agent-dsh 接管提问时，原生服务根本没收到请求，反之亦然。并起来读就能覆盖
 * 两种驱动方式，答复再按 {@link InteractionClient.owns} 路由回来源。
 *
 * @module dsh-magica-castboard/host/imp/interactions/compose
 */
import type { InteractionClient, InteractionRecord } from './bridge.ts'

/** 某个来源拉取失败时的记录口径（一个来源坏掉不能带垮整份列表）。 */
export interface ComposeOptions {
  readonly log?: (level: 'warn', event: string, detail: string) => void
}

export function composeInteractionClients(
  clients: readonly InteractionClient[],
  options: ComposeOptions = {},
): InteractionClient {
  const ownerOf = (id: string): InteractionClient | undefined =>
    clients.find(client => client.owns?.(id) === true)
    // 没声明 `owns` 的来源是兜底：认领所有没人认领的 id（历史行为就是单一兜底来源）。
    ?? clients.find(client => client.owns === undefined)

  return {
    async list() {
      const merged: InteractionRecord[] = []
      const seen = new Set<string>()
      let read = 0
      for (const client of clients) {
        // 未就绪的来源直接跳过：它既不贡献条目，也不代表"没有待决项"。
        if (client.ready?.() === false) continue
        let items: readonly InteractionRecord[] = []
        try {
          items = await client.list()
        } catch (error) {
          // 单个来源失败：记日志并继续，让其它来源仍能贡献条目。
          options.log?.('warn', 'interaction-source-failed', error instanceof Error ? error.message : String(error))
          continue
        }
        read += 1
        for (const item of items) {
          if (seen.has(item.id)) continue
          seen.add(item.id)
          merged.push(item)
        }
      }
      // 一个来源都没读到：这**不能**当成空表，否则桥会把已推出去的卡片判成已处理。
      // 抛错让桥跳过这一拍（它 catch 后不做任何结算）。
      if (read === 0 && clients.length > 0) throw new Error('no interaction source is readable')
      return merged
    },

    async answerApproval(id, approved, note) {
      const client = ownerOf(id)
      if (client === undefined) throw new Error(`no interaction source owns ${id}`)
      await client.answerApproval(id, approved, note)
    },

    async answerQuestion(id, answer, selected) {
      const client = ownerOf(id)
      if (client === undefined) throw new Error(`no interaction source owns ${id}`)
      await client.answerQuestion(id, answer, selected)
    },

    async cancelQuestion(id) {
      const client = ownerOf(id)
      if (client === undefined) throw new Error(`no interaction source owns ${id}`)
      await client.cancelQuestion(id)
    },
  }
}
