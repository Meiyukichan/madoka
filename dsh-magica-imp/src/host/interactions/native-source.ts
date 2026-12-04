/**
 * DSH 原生提问来源：imp 自己当 answerer，不依赖 castboard / agent-dsh。
 *
 * 为什么不能读投影：`userQuestions` 投影只记录 **timed** 模式的提问
 * （投影里 `timed: false` 时 `active` 永远为空），助手用的是 blocking 模式，读不到。
 *
 * 正确入口是 waterfall 事件 `user-questions/request`：返回答案即认领，调用 `next()` 就让给
 * 下一个 answerer。imp 只认领**助手（IM）会话**的请求，其余原样放行；已经有人接管时这条
 * 监听根本不会被调用，所以与 agent-dsh 天然不冲突。
 *
 * @module dsh-magica-imp/host/interactions/native-source
 */
import type { InteractionClient, InteractionQuestion, InteractionRecord } from './bridge.ts'

interface NativeQuestionItem {
  readonly id: string
  readonly question: string
  readonly header?: string
  readonly detail?: string
  readonly options?: readonly { readonly label: string; readonly description?: string }[]
  readonly multiSelect?: boolean
}

interface NativeRequest {
  readonly questions: readonly NativeQuestionItem[]
  readonly agent?: { readonly session?: { readonly id?: string } }
}

interface NativeAnswer {
  readonly answers: readonly { readonly id: string; readonly selected: string[]; readonly custom?: string }[]
}

/** `user-questions/request` 的 waterfall 监听签名。 */
type QuestionListener = (request: NativeRequest, next: () => Promise<NativeAnswer>) => Promise<NativeAnswer>

interface Pending {
  readonly id: string
  readonly sessionId: string
  readonly since: number
  readonly questions: readonly InteractionQuestion[]
  readonly settle: (answer: NativeAnswer) => void
  readonly fail: (error: Error) => void
}

export interface NativeClientOptions {
  /** 只接管这些会话（助手会话）；其它会话原样交给下一个 answerer。 */
  readonly sessionIds: () => readonly string[]
  readonly now?: () => number
  readonly log?: (level: 'info' | 'warn', event: string, detail: string) => void
}

const PREFIX = 'native:'

function encodeId(sessionId: string, callId: string): string {
  return `${PREFIX}${sessionId}:${callId}`
}

export interface NativeQuestionSource {
  readonly client: InteractionClient
  /**
   * 在某个会话的 **agent 作用域**上挂提问接管（主路径）。
   *
   * 事件是 scope-filtered 的（`ctx.waterfall(scopeTarget(agent, agent), ...)`），作用域内的
   * 监听者才稳定收得到——agent-dsh 也是挂在 agent 作用域上。会话一出现调一次即可，幂等。
   *
   * @returns 这次是否新挂上。
   */
  attach(sessionId: string, agentCtx: unknown): boolean
  /**
   * 在**根作用域**上挂同一套接管（兜底）。
   *
   * agent 作用域那份有时间缝隙：会话还没被 imp 看见就提问，那一刻还没挂上。根作用域是从
   * 一开始就存在的，补住这个缝。waterfall 语义保证安全——前面的人返回答案后，后面的人
   * 根本不会被调用，所以两份监听不会重复认领，也不会出现「谁都答两次」。
   *
   * @returns 是否挂上（宿主 ctx 不支持 `on` 时 false）。
   */
  attachGlobal(ctx: unknown): boolean
  dispose(): void
}

/**
 * 挂上提问接管，返回给交互桥用的来源。
 *
 * @param options - 助手会话清单、日志、时钟。
 * @returns 交互来源（含 attach / dispose）。
 */
export function createNativeQuestionSource(options: NativeClientOptions): NativeQuestionSource {
  const now = options.now ?? (() => Date.now())
  const log = options.log
  const pending = new Map<string, Pending>()
  const claimed = new Map<string, number>()
  const watched = new Map<string, () => void>()
  /** 根作用域的兜底监听（只挂一份）。 */
  let globalOff: (() => void) | undefined
  let disposed = false

  const isAssistantSession = (sessionId: string): boolean => options.sessionIds().includes(sessionId)

  const listenerFor = (expected: string): QuestionListener => async (request, next) => {
    const sessionId = request?.agent?.session?.id ?? expected
    // 不是助手会话（普通任务卡片、开发会话）：不认领，原样交给下一个 answerer。
    if (disposed || !isAssistantSession(sessionId)) return await next()
    // blocking 提问不带 callId：用「会话 + 序号」做稳定 id，同一批只登记一次。
    const seq = (claimed.get(sessionId) ?? 0) + 1
    claimed.set(sessionId, seq)
    const id = encodeId(sessionId, String(seq))
    const questions: InteractionQuestion[] = request.questions.map(item => ({
      id: item.id,
      question: item.question,
      ...(item.options === undefined ? {} : { options: item.options }),
      ...(item.multiSelect === undefined ? {} : { multiSelect: item.multiSelect }),
    }))
    log?.('info', 'native-question-claimed', `${sessionId}: ${String(questions.length)} 个问题`)
    return await new Promise<NativeAnswer>((resolve, reject) => {
      pending.set(id, {
        id,
        sessionId,
        since: now(),
        questions,
        settle: value => {
          pending.delete(id)
          resolve(value)
        },
        fail: error => {
          pending.delete(id)
          reject(error)
        },
      })
    })
  }

  const off = undefined as (() => void) | undefined

  const client: InteractionClient = {
    owns: id => id.startsWith(PREFIX),

    async list() {
      return [...pending.values()].map(entry => ({
        kind: 'question' as const,
        id: entry.id,
        sessionId: entry.sessionId,
        since: entry.since,
        questions: entry.questions,
      })) satisfies InteractionRecord[]
    },

    async answerApproval(id) {
      throw new Error(`native questions source cannot answer approval ${id}`)
    },

    async answerQuestion(id, answer, selected) {
      const entry = pending.get(id)
      if (entry === undefined) throw new Error(`question ${id} is no longer pending`)
      // 原生要求「每个问题恰好回答一次」：用户的选择落在第一个问题上（飞书卡片按单问题呈现），
      // 其余问题给空选择，不替用户编答案。
      entry.settle({
        answers: entry.questions.map((item, index) => (index === 0
          ? {
              id: item.id ?? '',
              selected: [...(selected ?? [])],
              ...((answer ?? '') === '' ? {} : { custom: answer }),
            }
          : { id: item.id ?? '', selected: [] })),
      })
      log?.('info', 'native-question-answered', id)
    },

    async cancelQuestion(id) {
      pending.get(id)?.fail(new Error('cancelled'))
    },
  }

  return {
    client,

    attach(sessionId, agentCtx) {
      if (disposed || watched.has(sessionId)) return false
      if (!isAssistantSession(sessionId)) return false
      const on = (agentCtx as { on?: (name: string, fn: QuestionListener) => (() => void) | undefined } | undefined)?.on
      if (typeof on !== 'function') return false
      const off = on('user-questions/request', listenerFor(sessionId))
      if (off === undefined) return false
      watched.set(sessionId, off)
      log?.('info', 'native-questions-attached', sessionId)
      return true
    },

    attachGlobal(hostCtx) {
      if (disposed) return false
      if (globalOff !== undefined) return false
      const on = (hostCtx as {
        on?: (name: string, fn: QuestionListener, options?: { global?: boolean }) => (() => void) | undefined
      } | undefined)?.on
      if (typeof on !== 'function') return false
      // `global` 无视上下文过滤：根作用域本来就在所有 agent 作用域之上，再加这一条兜住过滤差异。
      const off = on('user-questions/request', listenerFor(''), { global: true })
      if (off === undefined) return false
      globalOff = off
      log?.('info', 'native-questions-attached-global', '根作用域兜底已挂')
      return true
    },

    dispose() {
      disposed = true
      for (const entry of [...pending.values()]) entry.fail(new Error('imp is shutting down'))
      pending.clear()
      try {
        globalOff?.()
      } catch {
        // 已随作用域回收
      }
      globalOff = undefined
      for (const off of watched.values()) {
        try {
          off()
        } catch {
          // 已随作用域回收
        }
      }
      watched.clear()
    },
  }
}
