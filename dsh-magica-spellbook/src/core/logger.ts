/**
 * Redacted diagnostic log: in-memory ring buffer + weekly-rotated NDJSON + bug-report export.
 *
 * Design points (see `docs/design/01-core-utils.zh.md` §1):
 * - The write path is **fully synchronous, zero await** (no disk I/O on the hot path);
 * - Disk writes are async and batched, and fail once then trip the breaker (no retries, no log spam);
 * - Three layers of capacity control: weekly rotation (keep 4 weeks) / 256 KiB per week / 200 entries in memory.
 *
 * @module dsh-magica-spellbook/core/logger
 */

import { appendFile, readFile, writeFile } from 'node:fs/promises'
import { appendFileSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { dshHomePath, userHome } from './home.ts'

/** Log level (deliberately no `debug`: the diagnostic log is for users, not developers). */
export type LogLevel = 'info' | 'warn' | 'error'

/** One in-memory entry. */
interface LogEntry {
  at: string
  level: LogLevel
  event: string
  detail: string
}

/** Diagnostic log handle. */
export interface EventLogger {
  /** Record an event: push to the memory buffer and the pending queue synchronously (flush asynchronously once 50 lines are queued). */
  logEvent(level: LogLevel, event: string, detail: string): void
  /** Build a plain-text bug report. */
  exportLogs(header: Record<string, string>, snapshot?: string[], priorSessions?: string[]): string
  /** Read the last N lines of this week's NDJSON, including pending lines not yet flushed. */
  readPersistentLog(maxLines?: number): string[]
  /** Force pending lines to disk (never rejects). */
  flush(): Promise<void>
  /** Stop the timer + best-effort flush; the ring buffer stays readable until the process exits. */
  dispose(): void
}

const MAX_ENTRIES = 200
const DETAIL_MAX = 600
const PERSISTENT_MAX_BYTES = 256 * 1024
const KEEP_WEEKS = 4
const FLUSH_INTERVAL_MS = 5_000
const FLUSH_THRESHOLD = 50

const LOG_FILE_PATTERN = /^log-(\d{4})-(\d{2})-(\d{2})\.ndjson$/
const DAY_MS = 24 * 60 * 60 * 1000
const WEEK_MS = 7 * DAY_MS

/** General redaction: any string written to disk or logs should pass through this first. */
export function sanitize(text: string): string {
  let out = text
  const home = (() => {
    try {
      return userHome()
    } catch {
      return undefined
    }
  })()
  if (home !== undefined && home.length > 0) out = out.split(home).join('~')
  out = out.replace(/[\u0000-\u001f\u007f]/g, '')
  out = out.replace(/sk-[A-Za-z0-9_-]{8,}/g, 'sk-***')
  out = out.replace(/gh[pousr]_[A-Za-z0-9]{16,}/g, 'gh*_***')
  out = out.replace(/npm_[A-Za-z0-9]{16,}/g, 'npm_***')
  out = out.replace(/bearer\s+\S+/gi, 'Bearer ***')
  // Cookies must be redacted to **end of line** (c.md:182 "remaining content"): a cookie is a multi-part string like "a=1; b=2"; \S+ would only redact the first part, leaving "b=2" to leak into bug reports
  out = out.replace(/(cookie|set-cookie)(\s*:\s*)[^\r\n]*/gi, '$1$2***')
  out = out.replace(/eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}/g, 'jwt.***')
  // Putting the national ID before the phone number only expresses intent: both regexes assert numeric bounds,
  // and an 18-digit string never matches `1[3-9]\d{9}` (digit 12 is still a digit, blocked by `(?![\d])`), so their order is interchangeable.
  out = out.replace(/(?<![\dXx])\d{17}[\dXx](?![\dXx])/g, '******************')
  out = out.replace(/(?<![\d])1[3-9]\d{9}(?![\d])/g, '1**********')
  out = out.replace(
    /(authorization|token|apikey|api-key|password|mtoken|x-auth-token)(\s*[=:]\s*)(?!Bearer \*\*\*)\S+/gi,
    '$1$2***',
  )
  return out
}

/** This week's Monday as `YYYY-MM-DD` (week key: the filename stays the same within a week). */
function weekKey(date: Date): string {
  const tmp = new Date(date.getTime())
  tmp.setHours(0, 0, 0, 0)
  const day = (tmp.getDay() + 6) % 7
  tmp.setDate(tmp.getDate() - day)
  return localDay(tmp)
}

function localDay(date: Date): string {
  const y = date.getFullYear().toString().padStart(4, '0')
  const m = (date.getMonth() + 1).toString().padStart(2, '0')
  const d = date.getDate().toString().padStart(2, '0')
  return `${y}-${m}-${d}`
}

function timezoneNote(): string {
  try {
    const offsetMinutes = -new Date().getTimezoneOffset()
    const sign = offsetMinutes >= 0 ? '+' : '-'
    const abs = Math.abs(offsetMinutes)
    const hh = Math.floor(abs / 60).toString().padStart(2, '0')
    const mm = (abs % 60).toString().padStart(2, '0')
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
    const base = `timestamps: UTC - this machine is UTC${sign}${hh}:${mm}`
    return zone === undefined || zone === ''
      ? base
      : `${base} (${zone}), so add ${sign}${hh}h for local time`
  } catch {
    return 'timestamps: UTC'
  }
}

/** Default log root: `$DSH_HOME/logs/<pluginName>` (`$DSH_HOME` defaults to `os.homedir()/.dsh`). */
function defaultLogRoot(pluginName: string): string {
  return dshHomePath('logs', pluginName)
}

/** The directory name must be a single segment: separators would turn `logs/<name>` into nested directories (real bug: `logs/pkg/questions/` once appeared). */
function assertSingleSegment(pluginName: string): void {
  if (pluginName === '' || /[/\\]/.test(pluginName) || pluginName === '.' || pluginName === '..') {
    throw new Error(
      `createEventLogger: pluginName must be one path segment (got ${JSON.stringify(pluginName)}); `
        + 'use the package name and distinguish events by their `event` field',
    )
  }
}

/**
 * Create a plugin-specific diagnostic log instance.
 * @param pluginName - Directory name (`~/.dsh/logs/<pluginName>/`), **one segment**, no separators.
 * @param rootDir - Override the log root (the host passes `dshHomePath('logs', name)`; tests use it too).
 */
export function createEventLogger(pluginName: string, rootDir?: string): EventLogger {
  assertSingleSegment(pluginName)
  const dir = rootDir ?? defaultLogRoot(pluginName)
  const entries: LogEntry[] = []
  const pendingLines: string[] = []

  let currentWeek = ''
  let currentFile = ''
  let persistentBytes = 0
  let persistenceEnabled = true
  let flushing = false
  let timer: ReturnType<typeof setInterval> | null = null
  let disposed = false

  function refreshWeek(): void {
    if (!persistenceEnabled) return
    try {
      const key = weekKey(new Date())
      if (key === currentWeek && currentFile !== '') return
      mkdirSync(dir, { recursive: true })
      currentWeek = key
      currentFile = join(dir, `log-${key}.ndjson`)
      try {
        persistentBytes = statSync(currentFile).size
      } catch {
        persistentBytes = 0
      }
      cleanupOldFiles()
    } catch {
      persistenceEnabled = false
    }
  }

  function cleanupOldFiles(): void {
    try {
      const cutoff = Date.now() - KEEP_WEEKS * WEEK_MS
      for (const name of readdirSync(dir)) {
        const matched = LOG_FILE_PATTERN.exec(name)
        const y = matched?.[1]
        const m = matched?.[2]
        const d = matched?.[3]
        if (y === undefined || m === undefined || d === undefined) continue
        const at = new Date(Number(y), Number(m) - 1, Number(d)).getTime()
        if (Number.isNaN(at) || at >= cutoff) continue
        try {
          unlinkSync(join(dir, name))
        } catch {
          // A single file that cannot be deleted does not affect the others
        }
      }
    } catch {
      // Cleanup is best-effort
    }
  }

  async function trimAsync(): Promise<void> {
    const target = Math.floor(PERSISTENT_MAX_BYTES / 2)
    const text = await readFile(currentFile, 'utf8')
    if (text.length <= PERSISTENT_MAX_BYTES) return
    // Keep the second half **by line** (c.md:211): slicing by bytes would cut the first line in half,
    // making that NDJSON unparseable and leaving corrupt lines in bug reports
    const lines = text.split('\n')
    const kept: string[] = []
    let bytes = 0
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index] ?? ''
      const size = line.length + 1
      if (bytes + size > target && kept.length > 0) break
      kept.unshift(line)
      bytes += size
    }
    const trimmed = kept.join('\n')
    await writeFile(currentFile, trimmed.endsWith('\n') ? trimmed : `${trimmed}\n`, 'utf8')
    persistentBytes = trimmed.length + 1
  }

  async function flushPending(): Promise<void> {
    if (!persistenceEnabled || flushing || pendingLines.length === 0 || currentFile === '') return
    flushing = true
    const batch = pendingLines.splice(0, pendingLines.length)
    try {
      const payload = `${batch.join('\n')}\n`
      await appendFile(currentFile, payload, 'utf8')
      persistentBytes += payload.length
      if (persistentBytes > PERSISTENT_MAX_BYTES) await trimAsync()
    } catch {
      // Write failed: replay the batch (nothing lost) and trip the breaker (no retries)
      pendingLines.unshift(...batch)
      persistenceEnabled = false
    } finally {
      flushing = false
    }
  }

  if (persistenceEnabled) {
    refreshWeek()
    if (persistenceEnabled) {
      timer = setInterval(() => {
        void flushPending()
      }, FLUSH_INTERVAL_MS)
      timer.unref?.()
    }
  }

  return {
    logEvent(level, event, detail) {
      const clean = sanitize(detail).slice(0, DETAIL_MAX)
      const entry: LogEntry = { at: new Date().toISOString(), level, event, detail: clean }
      entries.push(entry)
      if (entries.length > MAX_ENTRIES) entries.splice(0, entries.length - MAX_ENTRIES)
      if (!persistenceEnabled) return
      refreshWeek()
      if (!persistenceEnabled || currentFile === '') return
      pendingLines.push(JSON.stringify(entry))
      if (pendingLines.length >= FLUSH_THRESHOLD) void flushPending()
    },

    exportLogs(header, snapshot, priorSessions) {
      const lines: string[] = [`# ${pluginName} log export`]
      for (const [key, value] of Object.entries(header)) lines.push(`${key}: ${sanitize(value)}`)
      lines.push(timezoneNote())
      lines.push('## profile state')
      lines.push(...(snapshot === undefined || snapshot.length === 0 ? ['(none)'] : snapshot.map(sanitize)))
      lines.push('## previous sessions (persisted log)')
      lines.push(
        ...(priorSessions === undefined || priorSessions.length === 0
          ? ['(none)']
          : priorSessions.map(sanitize)),
      )
      lines.push('## events this session')
      if (entries.length === 0) {
        lines.push('(none - the buffer starts empty on every start)')
      } else {
        for (const entry of entries) lines.push(`${entry.at} [${entry.level}] ${entry.event}: ${entry.detail}`)
      }
      return lines.join('\n')
    },

    readPersistentLog(maxLines = 80) {
      const limit = maxLines > 0 ? maxLines : 80
      const collected: string[] = []
      if (currentFile !== '') {
        try {
          const text = readFileSync(currentFile, 'utf8')
          for (const line of text.split('\n')) {
            if (line !== '') collected.push(line)
          }
        } catch {
          // The file does not exist yet: return only the pending lines in memory
        }
      }
      for (const line of pendingLines) collected.push(line)
      return collected.length <= limit ? collected : collected.slice(collected.length - limit)
    },

    async flush() {
      await flushPending()
    },

    dispose() {
      if (disposed) return
      disposed = true
      if (timer !== null) {
        clearInterval(timer)
        timer = null
      }
      // Finalization must be **synchronous**: async flush often does not finish before the process/test exits,
      // dropping the last batch (up to 5 s / 50 lines) (real bug: the file was empty after dispose).
      if (persistenceEnabled && pendingLines.length > 0 && currentFile !== '') {
        try {
          const batch = pendingLines.splice(0, pendingLines.length)
          const payload = `${batch.join('\n')}\n`
          appendFileSync(currentFile, payload, 'utf8')
          persistentBytes += payload.length
        } catch {
          pendingLines.length = 0
        }
      }
      // **No more disk writes** after dispose (C-035): otherwise a collected logger instance could still flush as pendingLines accumulates
      persistenceEnabled = false
      void flushPending()
    },
  }
}
