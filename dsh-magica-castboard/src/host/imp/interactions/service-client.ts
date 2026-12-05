/**
 * 交互的进程内客户端：直接调 castboard 通过 Cordis 暴露的服务面。
 *
 * 为什么不走 HTTP：castboard 的 `/api/castboard/*` 走 DSH 的连接守卫（浏览器凭据），
 * 宿主插件没有凭据；而 `ctx.get('castboard')` 是同进程调用，没有 host、端口与鉴权问题。
 * 结构类型写在 imp 这边，imp 不 import castboard 的实现（§7.6）。
 *
 * @module dsh-magica-castboard/host/imp/interactions/service-client
 */
import type { InteractionClient, InteractionRecord } from './bridge.ts'

/** castboard 暴露的待决项（扁平结构，与 spellbook 记录解耦）。 */
export interface CastboardInteractionItem {
  readonly id: string
  readonly kind: 'approval' | 'question'
  readonly sessionId: string
  readonly title: string
  readonly body: string
  /**
   * 选项：**两种形态都可能出现**。
   *
   * castboard 的 `PendingInteraction.options` 是纯 label 字符串数组，而带描述的一版在
   * `optionDetails`。消费方不能假定是对象——曾经按对象透传，结果卡片选项渲染成空白框，
   * 用户点了还提交不出有效答案（服务端按「答案为空」拒绝，卡片提示已过期）。
   */
  readonly options?: readonly (string | { readonly label: string; readonly description?: string })[]
  readonly optionDetails?: readonly { readonly label: string; readonly description?: string }[]
  readonly multiSelect?: boolean
  readonly createdAt: number
}

/**
 * 把两种选项形态归一成 `{ label, description? }[]`，丢掉空 label。
 *
 * @param item - 待决项。
 * @returns 可渲染的选项行。
 */
function optionRowsOf(item: CastboardInteractionItem): { label: string; description?: string }[] {
  const rows: { label: string; description?: string }[] = []
  for (const entry of item.optionDetails ?? item.options ?? []) {
    if (typeof entry === 'string') {
      const label = entry.trim()
      if (label !== '') rows.push({ label })
      continue
    }
    const label = typeof entry.label === 'string' ? entry.label.trim() : ''
    if (label === '') continue
    rows.push({ label, ...(typeof entry.description === 'string' && entry.description !== '' ? { description: entry.description } : {}) })
  }
  return rows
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
  // 审批的 `body` 由接入层自行填充，出现过对象/undefined 的形态；这里统一归一成字符串。
  // 否则 `body.trim()` 会在轮询里抛错，整份列表（含提问）一起被丢掉。
  const body = typeof item.body === 'string' ? item.body : ''
  const title = typeof item.title === 'string' ? item.title : ''
  if (item.kind === 'approval') {
    return {
      kind: 'approval',
      id: item.id,
      sessionId: item.sessionId,
      since: item.createdAt,
      toolName: title,
      ...(body.trim() === '' ? {} : { reason: body }),
    }
  }
  // 选项必须转成 `{ label, description? }`：宿主给的是纯 label 数组，
  // 直接透传会让接入方读 `option.label` 得到 undefined（卡片渲染成空白框），
  // 用户点了也提交不出有效的 `selected`（服务端按「答案为空」拒绝，卡片显示已过期）。
  const optionRows = optionRowsOf(item)
  return {
    kind: 'question',
    id: item.id,
    sessionId: item.sessionId,
    since: item.createdAt,
    questions: [{
      id: item.id,
      question: body,
      ...(optionRows.length === 0 ? {} : { options: optionRows }),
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

export type InteractionSource = 'service' | 'http'

/**
 * 每次调用时才决定走哪条路：castboard 的服务是懒创建的（它的 runtime 要等存储租约），
 * 装配时未必已经 provide，所以不能把选择固化在 apply 阶段。
 */
export function createPreferringInteractionClient(input: {
  readonly service: () => InteractionClient | undefined
  /** HTTP 兜底；延迟求值（装配时 web 服务可能还没 listen）。 */
  readonly fallback?: () => InteractionClient | undefined
  readonly onChange?: (source: InteractionSource) => void
}): InteractionClient | undefined {
  /** `ctx.get` 在宿主未就绪时可能抛错：当成"服务还不在"。 */
  const lookup = (): InteractionClient | undefined => {
    try {
      return input.service()
    } catch {
      return undefined
    }
  }
  const fallbackOf = (): InteractionClient | undefined => {
    try {
      return input.fallback?.()
    } catch {
      return undefined
    }
  }

  if (input.fallback === undefined && lookup() === undefined) return undefined
  let last: InteractionSource | undefined

  const pick = (): InteractionClient => {
    const service = lookup()
    const source: InteractionSource = service === undefined ? 'http' : 'service'
    if (source !== last) {
      last = source
      input.onChange?.(source)
    }
    const client = service ?? fallbackOf()
    if (client === undefined) throw new Error('interaction-unavailable')
    return client
  }

  return {
    async list() {
      return await pick().list()
    },
    async answerApproval(id, approved, note) {
      await pick().answerApproval(id, approved, note)
    },
    async answerQuestion(id, answer, selected) {
      await pick().answerQuestion(id, answer, selected)
    },
    async cancelQuestion(id) {
      await pick().cancelQuestion(id)
    },
  }
}
