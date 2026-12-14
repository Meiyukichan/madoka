/**
 * 结构化事件日志：复用 spellbook 的 NDJSON 日志器，不自己造 logger、不写 stdout/stderr。
 * @module dsh-magica-pwa/log
 */
import { createEventLogger, type LogLevel } from '@meiyukichan/dsh-magica-spellbook'

const logger = createEventLogger('dsh-magica-pwa')

export function eventLog(level: LogLevel, event: string, detail = ''): void {
  try {
    logger.logEvent(level, event, detail)
  } catch {
    // 日志永远只是诊断，失败不能拖垮宿主。
  }
}
