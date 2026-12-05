/**
 * 助手会话的提权审批：一律拒绝。
 *
 * 为什么由 imp 自己认领：审批**没有待决投影**（pending 活在抢到请求的那个 answerer 的 Promise
 * 里），所以只能靠 answerer。以前只有 agent-dsh 在它的会话句柄上装，DSH 自己恢复的会话没人装，
 * 审批就静静挂着直到超时。
 *
 * 为什么不怕和 agent-dsh 抢：imp 的策略是「助手会话只读，要写就派子 issue」，结果恒为
 * `rejected`。两边认领同一个请求时行为完全一致，不会出现「谁赢谁不一样」。
 *
 * 非助手会话一律 `next()` 放行，绝不干扰普通任务会话。
 *
 * @module dsh-magica-castboard/host/imp/interactions/approval-source
 */
import { claimWaterfallOnScopes, type ScopeClaims } from './scopes.ts'

/** DSH 的审批答复（只有这四种，没有理由通道）。 */
const REJECTED = 'rejected'

export interface ApprovalSourceOptions {
  /** 助手会话清单（实时读取）。 */
  readonly sessionIds: () => readonly string[]
  readonly log?: (level: 'info' | 'warn', event: string, detail: string) => void
}

export interface ApprovalSource extends ScopeClaims {}

/**
 * 建「助手会话审批一律拒绝」的认领。
 *
 * @param options - 助手会话清单与日志。
 * @returns 认领句柄（attach / attachGlobal / dispose）。
 */
export function createApprovalDenier(options: ApprovalSourceOptions): ApprovalSource {
  return claimWaterfallOnScopes({
    event: 'approval/request',
    sessionIds: options.sessionIds,
    sessionOf: request => (request as { agent?: { session?: { id?: string } } } | undefined)?.agent?.session?.id,
    log: options.log,
    handle: async (request, _next, sessionId) => {
      const toolName = (request as { toolName?: unknown }).toolName
      options.log?.('warn', 'escalation-denied',
        `${sessionId}: ${typeof toolName === 'string' ? toolName : 'approval'}（助手会话只读，要写就派子 issue）`)
      // DSH 的审批答复没有理由通道：说明只进日志，模型看到的是 DSH 的默认文案。
      return REJECTED
    },
  })
}
