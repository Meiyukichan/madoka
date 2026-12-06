/**
 * 馆长：按时把队列条目蒸馏进三库。
 *
 * 一拍内逐 `(app, channel)` 处理，**一轮只处理一个通道**；成功判定看文件而不是自报
 * （该通道目标有 mtime/size 变化）。失败不回滚游标；同一批连续失败到上限就停车。
 *
 * 会话本身由注入的 `runner` 负责（真实实现走 spellbook agent 契约，测试用假 runner）。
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
  /** 该通道的每轮上下文扩展节点（只有自定义通道会提供）。 */
  readonly extraBlocks?: readonly ImpXmlNode[]
}

export interface CuratorRunner {
  /**
   * 跑一轮。`resumeSessionId` 是台账里上次的会话：续得上就复用，续不上就新建。
   *
   * `onSession` 在会话**打开成功的那一刻**被调用，早于简报是否成功。台账必须在这时
   * 就记下会话 id：等到本轮成功再记的话，一轮失败就会让下一拍因「没有可续的会话」
   * 再新建一条，失败几次就堆出几条「我的助手馆长」。
   */
  run(
    target: CuratorTarget,
    resumeSessionId: string | undefined,
    onSession: (sessionId: string, resumed: boolean) => void,
  ): Promise<CuratorRunResult>
  /** 丢弃当前会话：本轮失败后调用，坏会话不会留到下一拍。 */
  drop(): Promise<void>
}

export interface CuratorRunResult {
  readonly completed: boolean
  /** 会话还活在别的进程里（续跑时才会出现）：调用方据此清掉台账里的会话 id。 */
  readonly code?: 'SESSION_LIVE'
  readonly error?: string
}

export interface CuratorOptions {
  readonly root: string
  readonly apps: Pick<AppRegistry, 'list'>
  readonly templates: Pick<TemplateRegistry, 'get'>
  /**
   * 通道列表，**每次读**。
   *
   * 接入插件在 apply 阶段才注册自定义通道，而馆长在装配时就构造好了；传快照会让后注册的通道
   * 永远不参与蒸馏（工具建好了、库也落了盘，却没人处理它的队列）。
   */
  readonly channels: () => readonly CuratorChannel[]
  readonly runner: CuratorRunner
  readonly now?: () => number
  readonly log?: (level: 'info' | 'warn', event: string, detail: string) => void
  /** 一拍最多跑几轮，防止异常时打爆（缺省 20）。 */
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

  /** 一拍：扫描全部 (app, channel)，顺序处理有待处理的项。 */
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
      // 队列被清空过：夹到实际行数
      this.setConsumed(appId, channel.id, total)
      return { turn: false, ok: false, parked: false, compacted: false }
    }
    if (total === consumed) {
      const compacted = this.maybeCompact(file, appId, channel.id, total)
      return { turn: false, ok: false, parked: false, compacted }
    }
    // 上一轮失败后的退避期内不开会话：失败多半出在会话本身，立刻重试只会再失败一次。
    // 积压留在队列里，退避结束后的下一拍照常处理，不会丢。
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

    // 自定义通道的每轮扩展：抛错只跳过这一块，不拖垮整轮蒸馏。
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
        // 记在打开成功的那一刻，而不是本轮成功之后：见 `CuratorRunner.run` 的说明。
        if (sessionId === this.ledger.sessionId) return
        this.ledger = { ...this.ledger, sessionId }
        this.save()
      })
    } catch (error) {
      result = { completed: false, error: errorText(error) }
    }
    // 续跑的会话还活在别的进程里（SESSION_LIVE）：本进程接管不了，清掉台账里的 id，
    // 下一拍新建一条（与 castboard 肖像会话一致）。不清的话每一拍都会撞在同一个会话上。
    if (result.code === 'SESSION_LIVE') {
      this.ledger = { ...this.ledger, sessionId: '' }
      this.save()
      this.log('warn', 'curator-session-live', `${result.error}；已清空台账会话，下一拍新建`)
    } else if (!result.completed) {
      // 本轮失败：丢弃会话，与 router 的 `discardSession` 一致。失败多半出在会话本身
      // （预热没起来、句柄已过期），留着它下一拍还会失败。台账里的 id 保留：续得上就续，
      // 续不上才新建——这样连续失败不会每一拍都堆出一条新会话。
      await this.runner.drop().catch(() => undefined)
      // 退避，与 router 的 `OPEN_RETRY_MS` 一致：失败后不要下一拍立刻重试。
      this.ledger = { ...this.ledger, retryNotBefore: this.now() + FAILED_OPEN_BACKOFF_MS }
      this.save()
    }

    const changed = diffSnapshot(before, snapshot(targets))
    const attempts = this.attemptsOf(appId, channel.id) + 1

    if (result.completed && changed) {
      this.setAttempts(appId, channel.id, 0)
      this.setConsumed(appId, channel.id, total)
      // 成功即走出退避：会话已被证明可用，下一拍不必再等。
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

  /** 当前这批的连续失败次数；记在台账里，重启后保留。 */
  private attemptsOf(appId: string, channel: string): number {
    return this.ledger.queues[appId]?.[channel]?.attempts ?? 0
  }

  private setAttempts(appId: string, channel: string, attempts: number): void {
    this.writeCursor(appId, channel, { attempts })
  }

  /** 改写一个通道的游标记录（已消费行数 + 失败次数），其余字段保持不变。 */
  private writeCursor(appId: string, channel: string, patch: { consumed?: number; attempts?: number }): void {
    const byApp: Record<string, QueueCursor> = { ...(this.ledger.queues[appId] ?? {}) }
    const current = byApp[channel] ?? { consumed: 0 }
    const next = { ...current, ...patch }
    // 成功或停车后计数归零：不写 `attempts`，台账里就不留这个字段。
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
