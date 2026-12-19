/**
 * Diagnostic logging seam: **directly use the published `@meiyukichan/dsh-magica-spellbook` `EventLogger`**;
 * this SDK does not build its own logging framework and writes no files.
 *
 * Division of labor:
 *  - **Who creates it**: the host (dsh plugin / CLI) creates one with spellbook's `createEventLogger(pluginName, rootDir)`
 *    and passes it via `CastboardOptions.logger`; the SDK only calls `logEvent(level, event, detail)`.
 *  - **When not passed**: `warn` / `error` go to `console`, `info` is silent (a library SDK should not spam).
 *  - **Level semantics**: spellbook intentionally has only `info | warn | error` (no debug).
 *
 * Why this seam: the SDK is a library; the log sink belongs to whoever owns `ctx`; grabbing it would make `name` / level uncontrollable.
 * See design doc §11.6.
 */

import { createEventLogger } from '@meiyukichan/dsh-magica-spellbook'

/** Structurally compatible with the published package; declared locally to avoid a .d.ts reverse dependency on spellbook's type entry. */
export type LogLevel = 'info' | 'warn' | 'error'

export interface EventLogger {
  logEvent(level: LogLevel, event: string, detail: string): void
  exportLogs(header: Record<string, string>, snapshot?: string[], priorSessions?: string[]): string
  readPersistentLog(maxLines?: number): string[]
  flush(): Promise<void>
  dispose(): void
}

/** Structurally equivalent to the published `EventLogger` (the host passes its own instance; makes passing a fake easy in tests) */
export type CastboardEventLoggerLike = Pick<EventLogger, 'logEvent'>

/** Currently active logger (`null` = use this SDK's own spellbook logger) */
let current: CastboardEventLoggerLike | null = null

/** Default sink when using the SDK standalone: the same weekly-rotated NDJSON as other plugins. */
const fallback: EventLogger = createEventLogger('dsh-magica-teamwork')

/** Inject / clear the logger (the host calls it once in `apply`; pass `null` on `ctx.effect` disposal) */
export function setCastboardLogger(logger: CastboardEventLoggerLike | null): void {
  current = logger
}

/** Whether a logger has been injected (tests / diagnostics) */
export function hasCastboardLogger(): boolean {
  return current !== null
}

/**
 * Write one event. **Never throws** (a logging failure must not affect business logic).
 *
 * @param level - `info` / `warn` / `error`
 * @param event - stable event name (lowercase with hyphens, e.g. `depends-on` / `auth-expired`)
 * @param detail - details (**never include credentials / passwords / accountToken**)
 */
export function castboardLog(level: LogLevel, event: string, detail: string): void {
  try {
    if (current !== null) {
      current.logEvent(level, event, detail)
      return
    }
    // Test runs must not append to the user's real weekly NDJSON.
    if (process.env['DSH_TEAMWORK_NO_LOG'] === '1') return
    fallback.logEvent(level, event, detail)
  } catch {
    /* Logging is diagnostics, not business: never rethrow failures */
  }
}
