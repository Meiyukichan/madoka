/**
 * dsh-magica-spellbook — a plugin SDK for DSH 0.2.0-rc.2 (the single host-side entry point).
 *
 * Top-level modules:
 * - `core`: zero-dependency utility layer (diagnostic log / field encryption / HTTP routing / private-network outbound / pricing / workspace);
 * - `agent`: AgentExecutor contract and process-wide registry (session implementations come from agent packages);
 * - `shared`: wire contract shared by host and browser.
 *
 * The browser side imports from `dsh-magica-spellbook/client`.
 *
 * @module dsh-magica-spellbook
 */

// ── core: diagnostic log ───────────────────────────────────────
export { createEventLogger, sanitize } from './core/logger.ts'
export type { EventLogger, LogLevel } from './core/logger.ts'
export { dshHomePath, resolveDshHome, userHome } from './core/home.ts'

// ── core: inbound HTTP routing ──────────────────────────────────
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

// ── core: private-network outbound ──────────────────────────────
export { createLimitedFetch, createProxyFetch } from './core/net.ts'
export type { ProxyFetchHandle, ProxyFetchInit, ProxyFetchOptions } from './core/net.ts'

// ── workspace helper (host-side, no session runtime) ───────────
export * from './core/ensure-workspace.ts'
