/**
 * Curator: distills queue entries into the three libraries on schedule.
 *
 * Each tick walks `(app, channel)` pairs, **one channel per turn**; success is judged by the
 * files, not by self-report (a target of that channel changed mtime/size). A failure does not
 * roll back the cursor; a batch that keeps failing up to the limit is parked.
 *
 * The session itself belongs to the injected `runner` (the real implementation uses the
 * spellbook agent contract; tests use a fake runner).
 *
 * @module dsh-magica-castboard/host/imp/curator/service
 */
import { readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'

import type { AppRegistry } from '../apps/registry.ts'
import type { TemplateRegistry } from '../templates/registry.ts'
import { readSince, lineCount, shouldCompact, clearQueue, writeBatch } from '../notes/queue.ts'
import { readJson, backupCorrupt, writeJsonAtomic } from '../storage/atomic.ts'
import { withDirLockSync } from '../storage/lock.ts'
import { appDir, batchFile, curatorFile, queueFile } from '../storage/paths.ts'
import type { ImpXmlNode } from '../context/xml.ts'
import {
  CURATOR_VERSION,
  DEFAULT_MAX_ATTEMPTS,
  FAILED_OPEN_BACKOFF_MS,
  QUEUE_COMPACT_BYTES,
  QUEUE_COMPACT_QUIET_MS,
  channelApplies,
  type CuratorChannel,
  type CuratorFile,
  type QueueCursor,
} from './schema.ts'

export interface CuratorTarget {
  readonly appId: string
  readonly appName: string
  readonly channel: string
  readonly cwd: string
  readonly batchFile: string
  readonly writes: readonly string[]
  readonly pending: number
  readonly guidance: string
  /** Per-turn context extension nodes for this channel (only custom channels provide them). */
  readonly extraBlocks?: readonly ImpXmlNode[]
}

export interface CuratorRunner {
  /**
   * Run one turn. `resumeSessionId` is the last session in the ledger: reuse it when resumable,
   * create a new one otherwise.
   *
   * `onSession` is called **the moment the session opens successfully**, before whether the
   * briefing succeeded. The ledger must record the session id then; waiting for the turn to
   * succeed would leave no id on failure, and the next tick would create another session for
   * lack of a resumable one, piling up "my assistant curator" sessions with every failure.
   */
  run(
    target: CuratorTarget,
    resumeSessionId: string | undefined,
    onSession: (sessionId: string, resumed: boolean) => void,
  ): Promise<CuratorRunResult>
  /** Drop the current session after a failed turn so the bad session does not survive to the next tick. */
  drop(): Promise<void>
}

export interface CuratorRunResult {
  readonly completed: boolean
  /** The session is still live in another process (only on resume); the caller clears the ledger's session id. */
  readonly code?: 'SESSION_LIVE'
  readonly error?: string
}

export interface CuratorOptions {
  readonly root: string
  readonly apps: Pick<AppRegistry, 'list'>
  readonly templates: Pick<TemplateRegistry, 'get'>
  /**
   * Channel list, **read every time**.
   *
   * Integration plugins register custom channels during apply, while the curator is built at
   * assembly time; passing a snapshot would leave later-registered channels out of distillation
   * forever (the tool exists and the library is on disk, but nobody processes its queue).
   */
  readonly channels: () => readonly CuratorChannel[]
  readonly runner: CuratorRunner
  readonly now?: () => number
  readonly log?: (level: 'info' | 'warn', event: string, detail: string) => void
  /** Maximum turns per tick to avoid overload on anomalies (default 20). */
  readonly maxTurnsPerTick?: number
}

export interface TickSummary {
  readonly scanned: number
  readonly turns: number
  readonly succeeded: number
  readonly failed: number
  readonly parked: number
  readonly compacted: number
}

export class Curator {
  private readonly root: string
  private readonly apps: Pick<AppRegistry, 'list'>
  private readonly templates: Pick<TemplateRegistry, 'get'>
  private readonly channels: () => readonly CuratorChannel[]
  private readonly runner: CuratorRunner
  private readonly now: () => number
  private readonly log: (level: 'info' | 'warn', event: string, detail: string) => void
  private readonly maxTurnsPerTick: number
  private ledger: CuratorFile
  private inFlight = false

  constructor(options: CuratorOptions) {
    this.root = options.root
    this.apps = options.apps
    this.templates = options.templates
    this.channels = options.channels
    this.runner = options.runner
    this.now = options.now ?? (() => Date.now())
    this.log = options.log ?? (() => undefined)
    this.maxTurnsPerTick = options.maxTurnsPerTick ?? 20
    this.ledger = this.load()
  }

  status(): CuratorFile {
    return this.ledger
  }

  /** One tick: scan all (app, channel) pairs and process pending items in order. */
  async tick(): Promise<TickSummary> {
    if (this.inFlight) {
      this.log('info', 'curator-skip', '上一拍还没结束')
      return emptySummary()
    }
    this.inFlight = true
    try {
      return await this.tickInner()
    } finally {
      this.inFlight = false
    }
  }

  private async tickInner(): Promise<TickSummary> {
    const apps = this.apps.list()
    let scanned = 0
    let turns = 0
    let succeeded = 0
    let failed = 0
    let parked = 0
    let compacted = 0

    for (const app of apps) {
      const label = this.templates.get(app.templateId)?.label
      if (label === undefined) continue
      for (const channel of this.channels()) {
        if (!channelApplies(channel, label)) continue
        scanned += 1
        const result = await this.drain(app.appId, app.name, app.templateId, channel)
        if (result.turn) turns += 1
        if (result.ok) succeeded += 1
        else if (result.parked) parked += 1
        else if (result.turn) failed += 1
        if (result.compacted) compacted += 1
        if (turns >= this.maxTurnsPerTick) {
          this.log('warn', 'curator-backlog', `一拍已到 ${String(this.maxTurnsPerTick)} 轮，剩下的留到下一拍`)
          return { scanned, turns, succeeded, failed, parked, compacted }
        }
      }
    }

    if (turns > 0) {
      this.ledger = { ...this.ledger, lastDrainAt: this.now(), lastDrainOk: failed === 0 && parked === 0 }
      this.save()
      this.log('info', 'curator-tick', `turns=${String(turns)} ok=${String(succeeded)} failed=${String(failed)} parked=${String(parked)}`)
    } else {
      this.log('info', 'curator-skip', '没有积压')
    }
    return { scanned, turns, succeeded, failed, parked, compacted }
  }

  private async drain(
    appId: string,
    appName: string,
    label: string,
    channel: CuratorChannel,
  ): Promise<{ turn: boolean; ok: boolean; parked: boolean; compacted: boolean }> {
    const file = queueFile(this.root, appId, channel.id)
    const total = lineCount(file)
    const consumed = this.consumedOf(appId, channel.id)

    if (total < consumed) {
      // The queue was cleared: clamp to the actual line count
      this.setConsumed(appId, channel.id, total)
      return { turn: false, ok: false, parked: false, compacted: false }
    }
    if (total === consumed) {
      const compacted = this.maybeCompact(file, appId, channel.id, total)
      return { turn: false, ok: false, parked: false, compacted }
    }
    // No session during the backoff after a failed turn: the failure is usually the session
    // itself, and retrying immediately would just fail again. The backlog stays in the queue and
    // is processed normally on the first tick after the backoff ends; nothing is lost.
    const retryAt = this.ledger.retryNotBefore
    if (retryAt !== undefined && retryAt > this.now()) {
      this.log('info', 'curator-backoff', `${appId}/${channel.id} 距上次失败不足 ${String(FAILED_OPEN_BACKOFF_MS / 1000)} 秒，稍后再试`)
      return { turn: false, ok: false, parked: false, compacted: false }
    }

    const lines = readSince(file, consumed)
    const batch = batchFile(this.root, appId, channel.id, this.now())
    writeBatch(batch, lines)

    const targets = channel.writes.map(item => join(appDir(this.root, appId), ...item.split('/')))
    const before = snapshot(targets)

    // Per-turn extension of a custom channel: an error skips only this block, not the whole distillation.
    const cwd = appDir(this.root, appId)
    let extraBlocks: readonly ImpXmlNode[] = []
    if (channel.renderContext !== undefined) {
      try {
        extraBlocks = channel.renderContext({ appId, appName, cwd }) ?? []
      } catch (error) {
        this.log('warn', 'channel-context-failed', `${appId}/${channel.id}: ${errorText(error)}`)
      }
    }

    let result: CuratorRunResult
    try {
      result = await this.runner.run({
        appId,
        appName,
        channel: channel.id,
        cwd,
        batchFile: batch,
        writes: channel.writes,
        pending: lines.length,
        guidance: channel.guidance,
        ...(extraBlocks.length === 0 ? {} : { extraBlocks }),
      }, this.ledger.sessionId === '' ? undefined : this.ledger.sessionId, sessionId => {
        // Recorded when the session opens, not after the turn succeeds: see the note on `CuratorRunner.run`.
        if (sessionId === this.ledger.sessionId) return
        this.ledger = { ...this.ledger, sessionId }
        this.save()
      })
    } catch (error) {
      result = { completed: false, error: errorText(error) }
    }
    // The resumed session is still live in another process (SESSION_LIVE): this process cannot
    // take it over, so clear the ledger id and create a new one on the next tick (same as
    // castboard portrait sessions). Otherwise every tick would hit the same session.
    if (result.code === 'SESSION_LIVE') {
      this.ledger = { ...this.ledger, sessionId: '' }
      this.save()
      this.log('warn', 'curator-session-live', `${result.error}；已清空台账会话，下一拍新建`)
    } else if (!result.completed) {
      // This turn failed: drop the session, consistent with the router's `discardSession`. The
      // failure is usually the session itself (warmup did not start, handle expired), and
      // keeping it would fail again next tick. The ledger id stays: resume when possible,
      // create only when not — so consecutive failures do not pile up a new session each tick.
      await this.runner.drop().catch(() => undefined)
      // Back off, consistent with the router's `OPEN_RETRY_MS`: do not retry on the very next tick after a failure.
      this.ledger = { ...this.ledger, retryNotBefore: this.now() + FAILED_OPEN_BACKOFF_MS }
      this.save()
    }

    const changed = diffSnapshot(before, snapshot(targets))
    const attempts = this.attemptsOf(appId, channel.id) + 1

    if (result.completed && changed) {
      this.setAttempts(appId, channel.id, 0)
      this.setConsumed(appId, channel.id, total)
      // Success ends the backoff: the session has proven usable, so the next tick need not wait.
      if (this.ledger.retryNotBefore !== undefined) {
        const { retryNotBefore: _expired, ...rest } = this.ledger
        void _expired
        this.ledger = rest as CuratorFile
      }
      rmSync(batch, { force: true })
      this.log('info', 'curator-done', `${appId}/${channel.id} ${String(lines.length)} 条`)
      return { turn: true, ok: true, parked: false, compacted: false }
    }

    this.setAttempts(appId, channel.id, attempts)
    this.ledger = {
      ...this.ledger,
      failureCount: this.ledger.failureCount + 1,
      lastError: result.completed ? 'completed but nothing changed' : (result.error ?? 'unknown'),
    }
    this.log('warn', result.completed ? 'curator-noop' : 'curator-failed', `${appId}/${channel.id}: ${result.completed ? '没有文件变化' : (result.error ?? 'unknown')}`)

    if (attempts >= (channel.maxAttempts ?? DEFAULT_MAX_ATTEMPTS)) {
      this.park(batch, appId, channel.id)
      this.setAttempts(appId, channel.id, 0)
      this.setConsumed(appId, channel.id, total)
      this.log('warn', 'curator-parked', `${appId}/${channel.id} 连续失败 ${String(attempts)} 次`)
      return { turn: true, ok: false, parked: true, compacted: false }
    }

    rmSync(batch, { force: true })
    return { turn: true, ok: false, parked: false, compacted: false }
  }

  private park(batch: string, appId: string, channel: string): void {
    const target = `${batch}.failed-${String(this.now())}`
    try {
      renameSync(batch, target)
    } catch {
      rmSync(batch, { force: true })
    }
    this.log('warn', 'curator-parked-batch', `${appId}/${channel} → ${target}`)
  }

  private maybeCompact(file: string, appId: string, channel: string, total: number): boolean {
    if (!shouldCompact(file, { consumed: total, total, thresholdBytes: QUEUE_COMPACT_BYTES, quietMs: QUEUE_COMPACT_QUIET_MS }, this.now())) {
      return false
    }
    withDirLockSync(`${file}.lock`, () => clearQueue(file))
    this.setConsumed(appId, channel, 0)
    this.log('info', 'curator-queue-compacted', `${appId}/${channel}`)
    return true
  }

  private consumedOf(appId: string, channel: string): number {
    return this.ledger.queues[appId]?.[channel]?.consumed ?? 0
  }

  private setConsumed(appId: string, channel: string, consumed: number): void {
    this.writeCursor(appId, channel, { consumed })
  }

  /** Consecutive failures for the current batch; stored in the ledger so it survives restarts. */
  private attemptsOf(appId: string, channel: string): number {
    return this.ledger.queues[appId]?.[channel]?.attempts ?? 0
  }

  private setAttempts(appId: string, channel: string, attempts: number): void {
    this.writeCursor(appId, channel, { attempts })
  }

  /** Rewrite a channel's cursor (consumed lines + failure count), leaving other fields untouched. */
  private writeCursor(appId: string, channel: string, patch: { consumed?: number; attempts?: number }): void {
    const byApp: Record<string, QueueCursor> = { ...(this.ledger.queues[appId] ?? {}) }
    const current = byApp[channel] ?? { consumed: 0 }
    const next = { ...current, ...patch }
    // Zero the count after success or parking: do not write `attempts`, so the field is absent from the ledger.
    if (next.attempts === 0) delete next.attempts
    byApp[channel] = next
    this.ledger = { ...this.ledger, queues: { ...this.ledger.queues, [appId]: byApp } }
    this.save()
  }

  private save(): void {
    withDirLockSync(join(this.root, '.curator.lock'), () => {
      writeJsonAtomic(curatorFile(this.root), this.ledger)
    })
  }

  private load(): CuratorFile {
    const file = curatorFile(this.root)
    const result = readJson<CuratorFile>(file)
    if (!result.ok) {
      if (result.reason === 'invalid') backupCorrupt(file, this.now())
      return { version: CURATOR_VERSION, sessionId: '', queues: {}, failureCount: 0 }
    }
    return {
      ...result.value,
      version: CURATOR_VERSION,
      sessionId: typeof result.value.sessionId === 'string' ? result.value.sessionId : '',
      queues: result.value.queues ?? {},
      failureCount: result.value.failureCount ?? 0,
    }
  }
}

type Snapshot = Map<string, string>

function snapshot(paths: readonly string[]): Snapshot {
  const out: Snapshot = new Map()
  for (const path of paths) collect(path, path, out)
  return out
}

function collect(root: string, current: string, out: Snapshot): void {
  let info
  try {
    info = statSync(current)
  } catch {
    return
  }
  if (info.isFile()) {
    out.set(current, `${String(info.mtimeMs)}:${String(info.size)}`)
    return
  }
  if (!info.isDirectory()) return
  let entries: string[]
  try {
    entries = readdirSync(current)
  } catch {
    return
  }
  for (const name of entries) collect(root, join(current, name), out)
}

function diffSnapshot(before: Snapshot, after: Snapshot): boolean {
  if (before.size !== after.size) return true
  for (const [path, value] of after) if (before.get(path) !== value) return true
  for (const path of before.keys()) if (!after.has(path)) return true
  return false
}

function emptySummary(): TickSummary {
  return { scanned: 0, turns: 0, succeeded: 0, failed: 0, parked: 0, compacted: 0 }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
