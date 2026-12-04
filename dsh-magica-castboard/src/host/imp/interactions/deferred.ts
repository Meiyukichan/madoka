/**
 * 延迟解析的交互来源：装配时不知道它是否存在，调用时才看。
 *
 * 为什么需要它：助手宿主的装配发生在 castboard 的 `apply` 开头，而它的 `InteractionService`
 * 要等 runtime 建好（`ready()`）才有。构造期就判断「来源不存在」会把整条路砍掉——之后
 * 不管 runtime 建没建好，都永远读不到东西（实测表现：DSH 侧有卡片、飞书一条也推不出去）。
 *
 * 未就绪时 `ready()` 返回 false，组合器据此**跳过**它（而不是当成空表）。
 *
 * @module dsh-magica-castboard/host/imp/interactions/deferred
 */
import type { InteractionClient } from './bridge.ts'

/**
 * 包一层延迟解析。
 *
 * @param source - 取当前来源；未就绪返回 undefined。
 * @returns 调用时才解析的交互客户端。
 */
export function deferredInteractionClient(source: () => InteractionClient | undefined): InteractionClient {
  const require = (): InteractionClient => {
    const client = source()
    if (client === undefined) throw new Error('interaction source not ready')
    return client
  }

  return {
    ready: () => source() !== undefined,
    async list() {
      return await require().list()
    },
    async answerApproval(id, approved, note) {
      await require().answerApproval(id, approved, note)
    },
    async answerQuestion(id, answer, selected) {
      await require().answerQuestion(id, answer, selected)
    },
    async cancelQuestion(id) {
      await require().cancelQuestion(id)
    },
  }
}
