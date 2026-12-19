/**
 * Structured event logging: reuse spellbook's NDJSON logger; do not build a custom logger and do not write to stdout/stderr.
 * @module dsh-magica-pwa/log
 */
import { createEventLogger, type LogLevel } from '@meiyukichan/dsh-magica-spellbook'

const logger = createEventLogger('dsh-magica-pwa')

export function eventLog(level: LogLevel, event: string, detail = ''): void {
  try {
    logger.logEvent(level, event, detail)
  } catch {
    // Logging is strictly diagnostic; a failure must never take down the host.
  }
}
