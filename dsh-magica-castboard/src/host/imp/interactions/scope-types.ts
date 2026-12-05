/**
 * 认领请求时用到的最小宿主类型（不 import DSH / Cordis 的实现）。
 *
 * @module dsh-magica-castboard/host/imp/interactions/scope-types
 */

/** waterfall 监听：返回结果即认领，`next()` 表示让给下一个 answerer。 */
export type ScopeListener = (request: unknown, next: () => Promise<unknown>) => Promise<unknown>

/** 认领处理函数：作用域层已经判定过「这是助手会话」，这里只管业务。 */
export type ClaimHandler = (request: unknown, next: () => Promise<unknown>, sessionId: string) => Promise<unknown>

/** 作用域上可用的 `on`：可带 `{ global }`。 */
export interface CordisScopeLike {
  on?: (
    name: string,
    listener: ScopeListener,
    options?: { prepend?: boolean; global?: boolean },
  ) => (() => void) | undefined
}
