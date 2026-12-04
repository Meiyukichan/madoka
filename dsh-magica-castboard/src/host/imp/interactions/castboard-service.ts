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
 * 两个细节都不能省：
 * - `list()` 用 **`refresh()`**：`InteractionService.list()` 只是上一次刷新的快照，
 *   看板面板没在刷的时候会是空的，卡片就永远推不出去；
 * - `ready()`：runtime 建好之前服务还不存在，这时**不能**当成「没有待决项」，
 *   否则桥会把已经推出去的卡片判成已处理（用户点了没反应）。
 *
 * @param service - 延迟求值：取当前的交互服务（未就绪返回 undefined）。
 * @returns imp 用的交互客户端。
 */
export function createCastboardInteractionSource(
  service: () => InteractionService | undefined,
): InteractionClient {
  const face = {
    list: async () => await (service()?.refresh() ?? []),
    answerApproval: async (id: string, approved: boolean, note?: string) =>
      await (service()?.answerApproval(id, approved, note) ?? false),
    answerQuestion: async (id: string, answer: string, selected?: readonly string[]) =>
      await (service()?.answerQuestion(id, answer, selected) ?? false),
    cancelQuestion: async (id: string) => await (service()?.cancelQuestion(id) ?? false),
  }
  const client = createServiceInteractionClient(face as never)
  return { ...client, ready: () => service() !== undefined }
}
