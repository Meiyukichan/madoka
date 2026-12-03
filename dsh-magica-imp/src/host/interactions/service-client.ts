/**
 * 交互的进程内客户端：直接调 castboard 通过 Cordis 暴露的服务面。
 *
 * 为什么不走 HTTP：castboard 的 `/api/castboard/*` 走 DSH 的连接守卫（浏览器凭据），
 * 宿主插件没有凭据；而 `ctx.get('castboard')` 是同进程调用，没有 host、端口与鉴权问题。
 * 结构类型写在 imp 这边，imp 不 import castboard 的实现（§7.6）。
 *
 * @module dsh-magica-imp/host/interactions/service-client
 */
import type { InteractionClient, InteractionRecord } from './bridge.ts'

/** castboard 暴露的待决项（扁平结构，与 spellbook 记录解耦）。 */
export interface CastboardInteractionItem {
  readonly id: string
  readonly kind: 'approval' | 'question'
  readonly sessionId: string
  readonly title: string
  readonly body: string
  readonly options?: readonly { readonly label: string; readonly description?: string }[]
  readonly multiSelect?: boolean
  readonly createdAt: number
}

/** `ctx.get('castboard')` 的结构类型（castboard 提供；缺失就退回 HTTP）。 */
export interface CastboardInteractionsFace {
  readonly interactions?: {
    list(): Promise<readonly CastboardInteractionItem[]>
    answerApproval(id: string, approved: boolean, note?: string): Promise<boolean>
    answerQuestion(id: string, answer?: string, selected?: readonly string[]): Promise<boolean>
    cancelQuestion(id: string): Promise<boolean>
  }
}

/** 扁平记录 → 交互桥认识的 `InteractionRecord`。 */
export function toInteractionRecord(item: CastboardInteractionItem): InteractionRecord {
  if (item.kind === 'approval') {
    return {
      kind: 'approval',
      id: item.id,
      sessionId: item.sessionId,
      since: item.createdAt,
      toolName: item.title,
      ...(item.body.trim() === '' ? {} : { reason: item.body }),
    }
  }
  return {
    kind: 'question',
    id: item.id,
    sessionId: item.sessionId,
    since: item.createdAt,
    questions: [{
      id: item.id,
      question: item.body,
      ...(item.options === undefined ? {} : { options: item.options }),
      ...(item.multiSelect === undefined ? {} : { multiSelect: item.multiSelect }),
    }],
  }
}

/** 用 castboard 的服务面实现交互桥的客户端。答复失败（false）按抛错处理，由桥记日志。 */
export function createServiceInteractionClient(face: NonNullable<CastboardInteractionsFace['interactions']>): InteractionClient {
  return {
    async list() {
      return (await face.list()).map(toInteractionRecord)
    },
    async answerApproval(id, approved, note) {
      if (!await face.answerApproval(id, approved, note)) throw new Error(`approval not found: ${id}`)
    },
    async answerQuestion(id, answer, selected) {
      if (!await face.answerQuestion(id, answer, selected)) throw new Error(`question not found: ${id}`)
    },
    async cancelQuestion(id) {
      if (!await face.cancelQuestion(id)) throw new Error(`question not found: ${id}`)
    },
  }
}
