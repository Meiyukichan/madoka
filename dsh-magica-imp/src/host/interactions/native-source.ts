/**
 * DSH 原生提问来源：直接读会话投影、直接调用原生应答接口。
 *
 * 为什么需要第二个来源：助手会话有两种驱动方式。
 * - castboard / agent-dsh 驱动的轮次 → 待决项在它们的表里（`service-client` 那一路）；
 * - **DSH 自己恢复的会话**（重启后从侧栏点开）→ 没有那层包装，提问只留在 DSH 原生服务里。
 *
 * 原生服务的待决提问记录在会话投影 `userQuestions` 上（任何驱动方式都会写），
 * 答复走公开的 `userQuestions.answer(agent, callId, answer)`。这样不管这一轮是谁起的，
 * 提问都能推到飞书，答复也能回到会话。
 *
 * @module dsh-magica-imp/host/interactions/native-source
 */
import type { InteractionClient, InteractionQuestion, InteractionRecord } from './bridge.ts'

/** 原生提问项（结构类型，不 import DSH 的实现）。 */
interface NativeQuestionItem {
  readonly id: string
  readonly question: string
  readonly header?: string
  readonly detail?: string
  readonly options?: readonly { readonly label: string; readonly description?: string }[]
  readonly multiSelect?: boolean
}

interface NativePending {
  readonly callId: string
  readonly questions: readonly NativeQuestionItem[]
}

/** `ctx.get('sessionProjections')` 的窄面：按会话读投影状态。 */
interface ProjectionsFace {
  stateOf?(session: unknown, name: string): { readonly questions?: { readonly active?: readonly NativePending[] } } | undefined
}

/** `ctx.get('userQuestions')` 的窄面：只需要回答这一条。 */
interface QuestionsFace {
  answer?(agent: unknown, callId: string, answer: {
    answers: readonly { id: string; selected: string[]; custom?: string }[]
  }): boolean
}

interface AgentsFace {
  get?(sessionId: string): { readonly session?: unknown } | undefined
}

export interface NativeClientOptions {
  readonly ctx: unknown
  /** 只查这些会话（imp 已知的助手会话）。 */
  readonly sessionIds: () => readonly string[]
  readonly now?: () => number
  readonly log?: (level: 'warn', event: string, detail: string) => void
}

const PREFIX = 'native:'

/** `native:<sessionId>:<callId>`：与 castboard 的 uuid 不会撞。 */
function encodeId(sessionId: string, callId: string): string {
  return `${PREFIX}${sessionId}:${callId}`
}

function decodeId(id: string): { sessionId: string; callId: string } | undefined {
  if (!id.startsWith(PREFIX)) return undefined
  const rest = id.slice(PREFIX.length)
  const cut = rest.indexOf(':')
  if (cut <= 0) return undefined
  return { sessionId: rest.slice(0, cut), callId: rest.slice(cut + 1) }
}

export function createNativeInteractionClient(options: NativeClientOptions): InteractionClient {
  const now = options.now ?? (() => Date.now())
  // 投影不带时间：第一次见到某条提问的时刻记下来，超时取消才有依据。
  const firstSeen = new Map<string, number>()

  const service = <T>(name: string): T | undefined => {
    try {
      return (options.ctx as { get?: (key: string) => unknown } | undefined)?.get?.(name) as T | undefined
    } catch {
      return undefined
    }
  }

  /** 某个会话当前的原生待决提问（投影为空就是没有）。 */
  const pendingOf = (sessionId: string): readonly NativePending[] => {
    const agent = service<AgentsFace>('agents')?.get?.(sessionId)
    if (agent?.session === undefined) return []
    const projections = service<ProjectionsFace>('sessionProjections')
    if (projections?.stateOf === undefined) return []
    return projections.stateOf(agent.session, 'userQuestions')?.questions?.active ?? []
  }

  const agentOf = (sessionId: string): unknown => service<AgentsFace>('agents')?.get?.(sessionId)

  return {
    owns: id => id.startsWith(PREFIX),

    async list() {
      const out: InteractionRecord[] = []
      const live = new Set<string>()
      for (const sessionId of options.sessionIds()) {
        for (const pending of pendingOf(sessionId)) {
          const id = encodeId(sessionId, pending.callId)
          live.add(id)
          if (!firstSeen.has(id)) firstSeen.set(id, now())
          const questions: InteractionQuestion[] = pending.questions.map(item => ({
            id: item.id,
            question: item.question,
            ...(item.options === undefined ? {} : { options: item.options }),
            ...(item.multiSelect === undefined ? {} : { multiSelect: item.multiSelect }),
          }))
          out.push({
            kind: 'question',
            id,
            sessionId,
            since: firstSeen.get(id) ?? now(),
            questions,
          })
        }
      }
      // 已经不在投影里的：忘掉它的首次时间，避免长期占用。
      for (const id of [...firstSeen.keys()]) {
        if (!live.has(id)) firstSeen.delete(id)
      }
      return out
    },

    async answerApproval(id) {
      // 原生审批不在本来源（这里是提问投影）；组合器不会把审批路由过来。
      throw new Error(`native questions source cannot answer approval ${id}`)
    },

    async answerQuestion(id, answer, selected) {
      const decoded = decodeId(id)
      if (decoded === undefined) throw new Error(`unreadable native interaction id: ${id}`)
      const agent = agentOf(decoded.sessionId)
      if (agent === undefined) throw new Error(`session ${decoded.sessionId} is not live`)
      const questions = service<QuestionsFace>('userQuestions')
      if (questions?.answer === undefined) throw new Error('no native user-questions service')

      // 原生要求「每个问题恰好回答一次」：用户选的答在第一个问题上（飞书卡片按单问题呈现），
      // 其余问题给空选择，不替用户编答案。
      const pending = pendingOf(decoded.sessionId).find(item => item.callId === decoded.callId)
      const items = pending?.questions ?? []
      if (items.length === 0) throw new Error(`question ${decoded.callId} is no longer pending`)
      const answers = items.map((item, index) => (index === 0
        ? {
            id: item.id,
            selected: [...(selected ?? [])],
            ...((answer ?? '') === '' ? {} : { custom: answer }),
          }
        : { id: item.id, selected: [] }))

      const ok = questions.answer(agent, decoded.callId, { answers })
      if (!ok) throw new Error(`native answer rejected for ${decoded.callId}`)
      firstSeen.delete(id)
    },

    async cancelQuestion(id) {
      // 原生没有「取消提问」的入口：让它自然超时，这里只忘掉首次时间。
      firstSeen.delete(id)
    },
  }
}
