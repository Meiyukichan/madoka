/**
 * 关系表轮询：只在"我们有 issue 还没解析出会话"时加快到 1s，其余 10s。
 *
 * 纪律（照 welink 的 `IssueLinkWatcher`）：
 * - 只索引自己的 issue；
 * - 每次重建从零开始（会话换了，旧 sessionId 必须消失）；
 * - 解析失败保留旧状态，不瞎猜；
 * - `revision` 没变不重算。
 *
 * @module dsh-magica-castboard/host/imp/sessions/watcher
 */
import { readLinkTable, type LinkTable } from './link.ts'
import type { SessionRegistry } from './registry.ts'

export const UNRESOLVED_POLL_MS = 1_000
export const RESOLVED_POLL_MS = 10_000

export interface LinkWatcherOptions {
  readonly file: string
  readonly registry: SessionRegistry
  /** 我们关心的 issueId（当前 + 历史）。 */
  readonly issueIds: () => readonly string[]
  readonly now?: () => number
  readonly log?: (level: 'info' | 'warn', event: string, detail: string) => void
  readonly read?: (file: string) => LinkTable | undefined
  readonly setTimer?: (run: () => void, ms: number) => unknown
  readonly clearTimer?: (handle: unknown) => void
  /** 本次轮询新解析出的会话（给上下文注入用：发现即注入，不等 agent 事件）。 */
  readonly onResolved?: (sessionIds: readonly string[]) => void
}

export interface PollSummary {
  readonly changed: boolean
  readonly resolved: number
  readonly unresolved: number
  readonly nextDelayMs: number
}

export class LinkWatcher {
  private readonly options: LinkWatcherOptions
  private lastRevision = -1
  private handle: unknown
  private stopped = true

  constructor(options: LinkWatcherOptions) {
    this.options = options
  }

  start(): void {
    if (!this.stopped) return
    this.stopped = false
    this.schedule(0)
  }

  stop(): void {
    this.stopped = true
    const clear = this.options.clearTimer ?? clearTimer
    if (this.handle !== undefined) clear(this.handle)
    this.handle = undefined
  }

  /** 一次轮询；测试直接调它，不必等定时器。 */
  poll(): PollSummary {
    const read = this.options.read ?? readLinkTable
    const table = read(this.options.file)
    const ours = new Set(this.options.issueIds())

    if (table === undefined) {
      // 解析失败：保留旧状态
      const resolved = this.options.registry.size
      return { changed: false, resolved, unresolved: Math.max(0, ours.size - resolved), nextDelayMs: UNRESOLVED_POLL_MS }
    }

    if (table.revision === this.lastRevision) {
      const resolved = this.options.registry.size
      const unresolved = Math.max(0, ours.size - resolved)
      return { changed: false, resolved, unresolved, nextDelayMs: unresolved > 0 ? UNRESOLVED_POLL_MS : RESOLVED_POLL_MS }
    }

    this.lastRevision = table.revision
    const before = this.options.registry.ids()
    const after = this.options.registry.rebuild(table)
    const unresolved = [...ours].filter(issueId => this.options.registry.sessionOf(issueId) === undefined).length
    if (after !== before.length) {
      this.options.log?.('info', 'session-resolved', `sessions=${String(after)}`)
      const fresh = this.options.registry.ids().filter(id => !before.includes(id))
      if (fresh.length > 0) this.options.onResolved?.(fresh)
    }
    return { changed: true, resolved: after, unresolved, nextDelayMs: unresolved > 0 ? UNRESOLVED_POLL_MS : RESOLVED_POLL_MS }
  }

  private schedule(ms: number): void {
    if (this.stopped) return
    const set = this.options.setTimer ?? setTimer
    this.handle = set(() => {
      if (this.stopped) return
      let summary: PollSummary
      try {
        summary = this.poll()
      } catch (error) {
        this.options.log?.('warn', 'session-poll-failed', error instanceof Error ? error.message : String(error))
        summary = { changed: false, resolved: this.options.registry.size, unresolved: 0, nextDelayMs: RESOLVED_POLL_MS }
      }
      this.schedule(summary.nextDelayMs)
    }, ms)
  }
}

function setTimer(run: () => void, ms: number): unknown {
  const timer = setTimeout(run, ms)
  if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
    (timer as { unref?: () => void }).unref?.()
  }
  return timer
}

function clearTimer(handle: unknown): void {
  clearTimeout(handle as ReturnType<typeof setTimeout>)
}
