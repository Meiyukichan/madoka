/**
 * 在**根作用域**与**会话的 agent 作用域**上认领某一个 waterfall 请求。
 *
 * 提问和审批都是 `ctx.waterfall(...)` + scope 过滤：只有作用域内的监听才收得到请求，
 * 而返回值就是「认领」。两层同时挂的理由不同——
 * - agent 作用域（主）：会话一出现就挂，与 agent-dsh 的做法一致；
 * - 根作用域（兜底）：会话还没被看见就发请求时，上面那份还没挂上。
 *
 * waterfall 语义保证两层不打架：前一份返回答案后，后一份根本不会被调用，所以不会重复认领。
 * 只对**助手（IM）会话**生效，其它会话一律 `next()` 放行，绝不干扰普通任务会话。
 *
 * @module dsh-magica-castboard/host/imp/interactions/scopes
 */
import type { ClaimHandler, CordisScopeLike } from './scope-types.ts'

export interface ScopeClaimsOptions {
  /** 事件名，例如 `user-questions/request`。 */
  readonly event: string
  /** 助手会话清单（实时读取）。 */
  readonly sessionIds: () => readonly string[]
  /** 从请求里取会话 id；取不到就当作别人的请求放行。 */
  readonly sessionOf: (request: unknown) => string | undefined
  /** 认领后的处理：只处理助手会话，取答案/做决定都在这儿。 */
  readonly handle: ClaimHandler
  readonly log?: (level: 'info' | 'warn', event: string, detail: string) => void
}

export interface ScopeClaims {
  /**
   * 在某个会话的 agent 作用域上挂认领（主路径）。
   *
   * @returns 这次是否新挂上（已挂、非助手会话、作用域不支持 `on` 时 false）。
   */
  attach(sessionId: string, agentCtx: unknown): boolean
  /**
   * 在根作用域上挂同一套认领（兜底）。
   *
   * @returns 是否挂上（已挂或作用域不支持 `on` 时 false）。
   */
  attachGlobal(ctx: unknown): boolean
  dispose(): void
}

/**
 * 建一套两层认领。
 *
 * @param options - 事件名、助手会话清单、会话提取与处理函数。
 * @returns 认领句柄（attach / attachGlobal / dispose）。
 */
export function claimWaterfallOnScopes(options: ScopeClaimsOptions): ScopeClaims {
  const watched = new Map<string, () => void>()
  let globalOff: (() => void) | undefined
  let disposed = false

  const isAssistant = (sessionId: string): boolean => options.sessionIds().includes(sessionId)

  const guard = async (request: unknown, next: () => Promise<unknown>): Promise<unknown> => {
    const sessionId = options.sessionOf(request)
    // 非助手会话（普通任务卡片、开发会话）：不认领，原样交给下一个 answerer。
    if (disposed || sessionId === undefined || !isAssistant(sessionId)) return await next()
    return await options.handle(request, next, sessionId)
  }

  return {
    attach(sessionId, agentCtx) {
      if (disposed || watched.has(sessionId)) return false
      if (!isAssistant(sessionId)) return false
      // `prepend`: cordis 按注册顺序执行 waterfall，而 DSH 的浏览器转发器先于本插件注册。
      // 不抢先认领，浏览器接管后本层根本不会被调用，IM 卡片和看板待决表就收不到这条提问。
      const off = (agentCtx as CordisScopeLike | undefined)?.on?.(options.event, guard, { prepend: true })
      if (off === undefined) return false
      watched.set(sessionId, off)
      options.log?.('info', `${options.event}-attached`, sessionId)
      return true
    },

    attachGlobal(ctx) {
      if (disposed || globalOff !== undefined) return false
      // `global` 无视上下文过滤：根作用域本来就在所有 agent 作用域之上，再加一条兜住过滤差异；
      // `prepend` 同 `attach`，必须排在浏览器转发器之前。
      const off = (ctx as CordisScopeLike | undefined)?.on?.(options.event, guard, { global: true, prepend: true })
      if (off === undefined) return false
      globalOff = off
      options.log?.('info', `${options.event}-attached-global`, '根作用域兜底已挂')
      return true
    },

    dispose() {
      disposed = true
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
