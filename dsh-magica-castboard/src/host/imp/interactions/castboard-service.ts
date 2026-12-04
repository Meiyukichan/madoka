/**
 * 交互来源：直接读 castboard 自己的 `InteractionService`（同包内调用）。
 *
 * 合并之前 imp 要通过 `ctx.get('castboard')` 拿服务，拿不到还得退回 HTTP——那条路会被
 * DSH 的连接鉴权挡成 401，而且轮询有延迟。现在两者在同一个包里，直接调用即可：
 * 实时、没有鉴权问题、也不会因为多副本而读到空表。
 *
 * @module dsh-magica-castboard/host/imp/interactions/castboard-service
 */
import type { InteractionService } from '../../exec/interactions.ts'
import { createServiceInteractionClient } from './service-client.ts'
import type { InteractionClient } from './bridge.ts'

/**
 * 把 castboard 的交互服务包成 imp 认识的客户端。
 *
 * 服务稍后就绪也没关系：每次调用都重新取（`InteractionService` 在 runtime 建好后才有）。
 *
 * @param service - 延迟求值：取当前的交互服务（未就绪返回 undefined）。
 * @returns imp 用的交互客户端。
 */
export function createCastboardInteractionSource(
  service: () => InteractionService | undefined,
): InteractionClient {
  const face = {
    // 服务未就绪时给空列表：调用方据此认为"暂时没有待决项"，下一拍再取。
    list: async () => service()?.list() ?? [],
    answerApproval: async (id: string, approved: boolean, note?: string) =>
      await (service()?.answerApproval(id, approved, note) ?? false),
    answerQuestion: async (id: string, answer: string, selected?: readonly string[]) =>
      await (service()?.answerQuestion(id, answer, selected) ?? false),
    cancelQuestion: async (id: string) => await (service()?.cancelQuestion(id) ?? false),
  }
  return createServiceInteractionClient(face as never)
}
