/**
 * dsh-magica-spellbook —— 面向 DSH 0.2.0-rc.2 的插件 SDK（host 侧唯一入口）。
 *
 * 一级模块：
 * - `core`：零依赖工具层（诊断日志 / 字段加解密 / HTTP 路由 / 内网出站 / 定价 / 工作区）；
 * - `agent`：AgentExecutor 契约与进程级注册表（会话实现由各 agent 包提供）；
 * - `shared`：host 与 browser 共用的线上契约。
 *
 * 浏览器侧从 `dsh-magica-spellbook/client` 取。
 *
 * @module dsh-magica-spellbook
 */

// ── core：诊断日志 ──────────────────────────────────────────────
export { createEventLogger, sanitize } from './core/logger.ts'
export type { EventLogger, LogLevel } from './core/logger.ts'
export { dshHomePath, resolveDshHome, userHome } from './core/home.ts'

// ── core：进站 HTTP 路由 ────────────────────────────────────────
export {
  HttpRouteError,
  createJsonRouter,
  isLoopbackHost,
  isTrustedHost,
  isTrustedInbound,
  jsonRoute,
  queryOf,
  readJsonBody,
  sameOrigin,
  sendJson,
  sendMethodNotAllowed,
  sendResponse,
  sendText,
} from './core/router.ts'
export type {
  JsonRouteContext,
  JsonRouteOptions,
  JsonRouteResult,
  JsonRouterContext,
  JsonRouterConnection,
  JsonRouterMethod,
  JsonRouterOptions,
  JsonRouterRoute,
  JsonRouterTrust,
} from './core/router.ts'

// ── core：内网出站 ──────────────────────────────────────────────
export { createLimitedFetch, createProxyFetch } from './core/net.ts'
export type { ProxyFetchHandle, ProxyFetchInit, ProxyFetchOptions } from './core/net.ts'

// ── workspace helper (host-side, no session runtime) ───────────
export * from './core/ensure-workspace.ts'
