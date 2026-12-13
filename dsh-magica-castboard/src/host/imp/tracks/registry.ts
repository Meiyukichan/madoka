/**
 * 助手频道账本：`imp-tracks.json`。
 *
 * 只做三件事：
 * - 建频道（`createTrack`，trackId 由 imp 生成）；
 * - 保证频道的主 issue（`ensureIssue`：复用优先，404 / 终态 / 会话报错才换代）；
 * - 记消息去重游标与最后活跃时间。
 *
 * 会话不在这张表里：`sessionId` 由 castboard 关系表按 issue 反查（docs §5）。
 *
 * @module dsh-magica-castboard/host/imp/tracks/registry
 */
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { statSync } from 'node:fs'

import { backupCorrupt, readJson, writeJsonAtomic } from '../storage/atomic.ts'
import { withDirLockSync } from '../storage/lock.ts'
import { tracksFile } from '../storage/paths.ts'
import type { ImpTrackReminder } from '@meiyukichan/dsh-magica-imp'
import type { AppRegistry } from '../apps/registry.ts'
import {
  MAX_PREVIOUS_ISSUES,
  MAX_RECENT_MSG_IDS,
  REPLAY_WINDOW_MS,
  SESSION_GRACE_MS,
  TRACKS_VERSION,
  compareMsgIds,
  isTerminal,
  type CreateTrackResult,
  type EnsureIssueOutcome,
  type ImpTrack,
  type IssueGateway,
  type RetitleResult,
  type TracksFile,
} from './schema.ts'

export interface TrackRegistryOptions {
  readonly root: string
  readonly apps: Pick<AppRegistry, 'get' | 'setOwner'>
  /** 本机设备标识（`ip:port`），作为 issue 的 `assigneeInstance`。 */
  readonly device: () => string
  /** 关系表按 issue 反查会话；缺省/查不到表示"sessions unknown/gone"。 */
  readonly sessionOf?: (issueId: string) => string | undefined
  readonly now?: () => number
  readonly log?: (level: 'info' | 'warn', event: string, detail: string) => void
}

export class TrackRegistry {
  private readonly root: string
  private readonly apps: Pick<AppRegistry, 'get' | 'setOwner'>
  private readonly device: () => string
  private sessionOf: ((issueId: string) => string | undefined) | undefined
  private hasLink: ((issueId: string) => boolean) | undefined
  private isArchivedSession: ((sessionId: string) => boolean) | undefined
  /** 会话能不能真的打开（注入的探针；缺省不探，保持旧行为）。 */
  private sessionOpenable: ((sessionId: string) => Promise<boolean>) | undefined
  private renameSession: ((issueId: string, title: string) => void) | undefined
  private readonly now: () => number
  private readonly log: (level: 'info' | 'warn', event: string, detail: string) => void
  private gateway: IssueGateway | undefined
  private tracks = new Map<string, Map<string, ImpTrack>>()
  private loaded = false
  /** 上次读盘时文件的 mtime（0 = 文件不存在）。 */
  private loadedMtime = 0

  constructor(options: TrackRegistryOptions) {
    this.root = options.root
    this.apps = options.apps
    this.device = options.device
    this.now = options.now ?? (() => Date.now())
    this.log = options.log ?? (() => undefined)
  }

  /** 接入插件装配时注入共享库客户端；没有它时 `ensureIssue` 明确报错。 */
  setGateway(gateway: IssueGateway): void {
    this.gateway = gateway
  }

  /** castboard 的关系表里是否认识这条 issue（哪怕会话还没起来）。 */
  setHasLink(hasLink: (issueId: string) => boolean): void {
    this.hasLink = hasLink
  }

  /** 装配后注入「会话是否已归档」：归档=关掉，castboard 恢复不了，必须换单。 */
  /** 注入「会话能不能打开」的探针：会话 id 在、没归档，但续跑失败的场景要靠它换单。 */
  setSessionOpenable(probe: (sessionId: string) => Promise<boolean>): void {
    this.sessionOpenable = probe
  }

  setSessionOf(sessionOf: (issueId: string) => string | undefined): void {
    this.sessionOf = sessionOf
  }

  setIsArchivedSession(isArchivedSession: (sessionId: string) => boolean): void {
    this.isArchivedSession = isArchivedSession
  }

  /**
   * 装配后注入「把新标题同步到会话」。
   *
   * 为什么需要：`retitle` 改的是共享库里的 **issue 标题**，而用户在 DSH 侧栏看到的是
   * **会话标题**（建会话时按当时的 issue 标题钉住，之后不会自己变）。群名改了却只改 issue，
   * 侧栏就一直是旧群名。
   */
  setRenameSession(rename: (issueId: string, title: string) => void): void {
    this.renameSession = rename
  }

  ready(): void {
    if (this.loaded) return
    this.loaded = true
    this.tracks = this.load()
    this.loadedMtime = mtimeOf(tracksFile(this.root))
  }

  /**
   * 外部（IM 接入插件）可能在本宿主 `ready()` 之后才写 `imp-tracks.json`：插件 `apply`
   * 的先后顺序不保证，读一次就锁死的实现会一直 `track-not-found`。这里按 mtime 补读一次。
   *
   * 文件被写成空 / 坏的时候**保留内存**：不能因为一次坏写把正在跑的助手频道抹掉。
   */
  refreshIfChanged(): void {
    this.ready()
    const mtime = mtimeOf(tracksFile(this.root))
    if (mtime === this.loadedMtime) return
    const next = this.load()
    this.loadedMtime = mtime
    if (next.size === 0 && this.tracks.size > 0) {
      this.log('warn', 'tracks-reload-empty', '文件为空或不可读，保留内存中的频道表')
      return
    }
    this.tracks = next
  }

  /** 新建一条频道；同一个 (app, 外部会话) 不要建两次——那是接入插件的责任。 */
  createTrack(appId: string, input: { label?: string } = {}): CreateTrackResult {
    this.ready()
    const trackId = randomUUID()
    const now = this.now()
    const track: ImpTrack = {
      trackId,
      label: input.label?.trim() === undefined || input.label.trim() === '' ? 'default' : input.label.trim(),
      previousIssueIds: [],
      recentMsgIds: [],
      createdAt: now,
      updatedAt: now,
    }
    const byApp = this.tracks.get(appId) ?? new Map<string, ImpTrack>()
    byApp.set(trackId, track)
    this.tracks.set(appId, byApp)
    this.save()
    this.log('info', 'track-created', `${appId}/${trackId}`)
    return { appId, trackId, label: track.label, createdAt: now }
  }

  getTrack(appId: string, trackId: string): ImpTrack | undefined {
    this.ready()
    return this.tracks.get(appId)?.get(trackId)
  }

  tracksOf(appId: string): readonly ImpTrack[] {
    this.ready()
    return [...(this.tracks.get(appId)?.values() ?? [])]
  }

  /** issue → 频道（一个 issue 只属于一个频道）。 */
  trackOfIssue(issueId: string): { appId: string; track: ImpTrack } | undefined {
    this.ready()
    for (const [appId, byApp] of this.tracks) {
      for (const track of byApp.values()) {
        if (track.issueId === issueId) return { appId, track }
        if (track.previousIssueIds.includes(issueId)) return { appId, track }
      }
    }
    return undefined
  }

  /** 列出全部 issueId（当前 + 历史），给会话发现与 `issues.json` 投影用。 */
  allIssueIds(): readonly string[] {    this.ready()
    const out: string[] = []
    for (const byApp of this.tracks.values()) {
      for (const track of byApp.values()) {
        if (track.issueId !== undefined) out.push(track.issueId)
        out.push(...track.previousIssueIds)
      }
    }
    return out
  }

  /**
   * 频道的主 issue：复用优先。
   * - 没有 → 新建；
   * - 有且状态可复用（查不到瞬时错误也算复用）→ 直接返回；
   * - 404 / 终态 → 新建一条，旧的压进 `previousIssueIds`（≤5）。
   */
  async ensureIssue(appId: string, trackId: string): Promise<EnsureIssueOutcome> {
    this.ready()
    const app = this.apps.get(appId)
    if (app === undefined) return { ok: false, error: 'app-not-found' }
    const track = this.tracks.get(appId)?.get(trackId)
    if (track === undefined) return { ok: false, error: 'track-not-found' }
    const gateway = this.gateway
    if (gateway === undefined) return { ok: false, error: 'gateway-unavailable' }

    if (track.issueId !== undefined) {
      let reusable = true
      try {
        const status = await gateway.status(track.issueId)
        reusable = status !== null && !isTerminal(status.status)
      } catch (error) {
        // 查询瞬时失败：复用当前 issue，避免因一次网络抖动换代
        this.log('warn', 'issue-status-failed', `${track.issueId}: ${errorText(error)}`)
      }
      if (reusable) {
        // 重启不换 issue（设计文档 5.2 的铁律）：关系表里还认识这条 issue 就一律复用。
        // 但「复用」的前提是会话真能打开——会话 id 在、也没归档，却 awake/续跑都失败时，
        // 旧逻辑会一直复用它，消息永远投不进去。所以每种失效各有明确分支。
        const hasHistory = track.lastTurnAt !== undefined
        const sessionId = this.sessionOf?.(track.issueId)
        if (sessionId === undefined) {
          // 关系表里还没有会话：有历史时看关系表认不认识 + 是否过了宽限期。
          const known = this.hasLink?.(track.issueId) ?? true
          const graceOver = this.now() - (track.lastTurnAt ?? 0) > SESSION_GRACE_MS
          if (hasHistory && !known && graceOver) {
            // castboard 完全不认识它，且已过宽限期：会话真的接不上了。
            this.log('warn', 'session-missing', `${appId}/${trackId} ${track.issueId}: 关系表里已不存在，换单`)
            reusable = false
          }
        } else if (this.isArchivedSession?.(sessionId) === true) {
          // 会话被**归档**等于关掉：castboard 恢复不了它，只能换单重开。
          this.log('warn', 'session-archived', `${appId}/${trackId} ${track.issueId}: 会话 ${sessionId} 已归档，换单`)
          reusable = false
        } else if (this.sessionOpenable !== undefined && hasHistory) {
          // 会话 id 在、没归档，但可能根本打不开：探一次。探针抛错当作「能」——
          // 不能因为一次抖动就把好好的会话换掉。
          let openable = true
          try {
            openable = await this.sessionOpenable(sessionId)
          } catch (error) {
            this.log('warn', 'session-openable-probe-failed', `${sessionId}: ${errorText(error)}`)
          }
          if (!openable) {
            this.log('warn', 'session-unopenable', `${appId}/${trackId} ${track.issueId}: 会话 ${sessionId} 打不开，换单`)
            reusable = false
          }
        }
      }
      if (reusable) {
        this.log('info', 'issue-reused', `${appId}/${trackId} ${track.issueId}`)
        return { ok: true, result: { issueId: track.issueId, created: false, previousIssueIds: track.previousIssueIds } }
      }
      // 要换单了：先把旧 issue 收口成终态，否则它没有会话却还挂着，调度器会当成待办再拉一次。
      await this.abandonQuietly(appId, trackId, track.issueId)
    }

    const title = `${app.name} - ${track.label}`
    const issueId = randomUUID()
    // assignee 只能是共享库账号。`account.owner` 是给协议展示用的「名字 (open_id)」，
    // 不是共享库账号，拿它建单会被共享库拒绝（account_not_found）。
    const assignee = gateway.ownerAccount?.() ?? ''
    if (assignee === '') {
      this.log('warn', 'issue-ensure-failed', `${appId}/${trackId}: owner-account-missing`)
      return { ok: false, error: 'issue-failed', detail: 'owner-account-missing' }
    }
    // 派给哪台机器 / 谁发起的：与 castboard 一致，用「本机实例」`ip:port`。
    // 配置（`device` / `DSH_IMP_DEVICE`）优先；否则问共享库；`127.0.0.1:0` 这类占位值
    // 没有任何实例会认领，按 castboard 的规矩补成 `:3080`。
    const configured = this.device().trim()
    const usable = configured !== '' && !/:0$/.test(configured)
    const instance = normalizeInstance(usable ? configured : gateway.ownerInstance?.() ?? configured)
    if (instance === undefined) {
      this.log('warn', 'issue-ensure-failed', `${appId}/${trackId}: device-missing`)
      return { ok: false, error: 'issue-failed', detail: 'device-missing' }
    }
    const submitted = await gateway.submit({
      issueId,
      title,
      assignerMetaTitle: title,
      // 待机说明：正文固定，真正的用户消息以评论逐条到达（与老版本同义，改成英文）。
      detail: 'Standby. The user\'s messages arrive one by one as comments on this issue; '
        + 'wait for a comment and work from what it says.',
      assignee,
      assigneeInstance: instance,
      source: 'im',
      sourceInstance: instance,
      urgency: 'direct',
      permission: 'read-only',
      cwd: app.libraryDir,
    })
    if (!submitted.ok) {
      this.log('warn', 'issue-ensure-failed', `${appId}/${trackId}: ${submitted.error}`)
      return { ok: false, error: 'issue-failed', detail: submitted.error }
    }

    const previous = track.issueId === undefined
      ? track.previousIssueIds
      : [track.issueId, ...track.previousIssueIds].slice(0, MAX_PREVIOUS_ISSUES)
    const updated: ImpTrack = {
      ...track,
      issueId: submitted.issueId,
      previousIssueIds: previous,
      updatedAt: this.now(),
    }
    this.writeTrack(appId, updated)
    if (track.issueId === undefined) {
      this.log('info', 'issue-created', `${appId}/${trackId} ${submitted.issueId}`)
    } else {
      this.log('warn', 'issue-rotated', `${appId}/${trackId} ${track.issueId} → ${submitted.issueId}`)
    }
    return { ok: true, result: { issueId: submitted.issueId, created: true, previousIssueIds: previous } }
  }

  /**
   * 只判重、不记账：`send()` 先用它挡掉重复投递，等评论真的写成功后再 `markSeen`。
   * 这样一次失败的 ingest（网关没就绪、写评论失败）不会把这条消息永久吞掉。
   *
   * 判重顺序（§7.3）：
   * 1. 最近集合精确命中 → 重复；
   * 2. **纯数字** id 才用单调游标（18 位 id 用 BigInt 比；`om_xxx` 这类字符串比大小会错）；
   * 3. 平台时间戳比见过的最新消息早 `REPLAY_WINDOW_MS` 以上 → 视为历史重放。
   */
  hasSeen(appId: string, trackId: string, msgId: string, at?: number): boolean {
    this.ready()
    const track = this.tracks.get(appId)?.get(trackId)
    if (track === undefined) return false
    if (track.recentMsgIds.includes(msgId)) return true
    if (isNumericId(msgId) && track.lastMsgId !== undefined && isNumericId(track.lastMsgId)) {
      if (compareMsgIds(msgId, track.lastMsgId) <= 0) return true
    }
    if (at !== undefined && track.lastMsgAt !== undefined && at <= track.lastMsgAt - REPLAY_WINDOW_MS) return true
    return false
  }

  /**
   * 记一条入向消息：命中已见 → 返回 false（重复）。
   * 新消息进最近集合、推进平台时间戳；只有纯数字 id 才推进 `lastMsgId` 游标。
   */
  markSeen(appId: string, trackId: string, msgId: string, at?: number): boolean {
    this.ready()
    const track = this.tracks.get(appId)?.get(trackId)
    if (track === undefined) return true
    if (this.hasSeen(appId, trackId, msgId, at)) return false

    const recent = [...track.recentMsgIds, msgId].slice(-MAX_RECENT_MSG_IDS)
    const lastMsgId = isNumericId(msgId) ? msgId : track.lastMsgId
    const lastMsgAt = at === undefined ? track.lastMsgAt : Math.max(track.lastMsgAt ?? at, at)
    this.writeTrack(appId, {
      ...track,
      ...(lastMsgId === undefined ? {} : { lastMsgId }),
      ...(lastMsgAt === undefined ? {} : { lastMsgAt }),
      recentMsgIds: recent,
      updatedAt: this.now(),
    })
    return true
  }

  /** `send()` 成功写完评论后调用。 */
  touchTurn(appId: string, trackId: string): void {
    this.ready()
    const track = this.tracks.get(appId)?.get(trackId)
    if (track === undefined) return
    this.writeTrack(appId, { ...track, lastTurnAt: this.now() })
  }

  /** 只改可读标签（不碰 issue、不碰标题）。 */
  relabel(appId: string, trackId: string, label: string): void {
    this.ready()
    const track = this.tracks.get(appId)?.get(trackId)
    if (track === undefined) return
    this.writeTrack(appId, { ...track, label: label.trim(), updatedAt: this.now() })
  }

  /**
   * 设定一条频道的提醒节奏/文案；传 `undefined` 清掉，恢复宿主默认。
   *
   * 按频道存（不是按助手）：单聊和群的消息密度差一个量级，同一个周期在群里会刷屏。
   */
  setReminder(appId: string, trackId: string, reminder: ImpTrackReminder | undefined): void {
    this.ready()
    const track = this.tracks.get(appId)?.get(trackId)
    if (track === undefined) return
    const { reminderEvery: _every, reminderText: _text, ...rest } = track
    const next: ImpTrack = reminder === undefined
      ? { ...rest, updatedAt: this.now() }
      : {
          ...rest,
          ...(reminder.every === undefined ? {} : { reminderEvery: reminder.every }),
          ...(reminder.text === undefined || reminder.text.trim() === '' ? {} : { reminderText: reminder.text }),
          updatedAt: this.now(),
        }
    this.writeTrack(appId, next)
    this.log('info', 'track-reminder', `${appId}/${trackId} every=${String(next.reminderEvery ?? 'default')}`)
  }

  /** 读一条频道的提醒设置；没设过返回 `undefined`（= 用默认）。 */
  reminderOf(appId: string, trackId: string): ImpTrackReminder | undefined {
    this.ready()
    const track = this.tracks.get(appId)?.get(trackId)
    if (track === undefined) return undefined
    if (track.reminderEvery === undefined && track.reminderText === undefined) return undefined
    return {
      ...(track.reminderEvery === undefined ? {} : { every: track.reminderEvery }),
      ...(track.reminderText === undefined ? {} : { text: track.reminderText }),
    }
  }

  /**
   * 用当前的 `助手名 - 频道标签` 重写 issue 标题（§4.4）。
   * 建单之后 imp 不会自己改标题；要不要调、什么时候调由接入插件决定。
   */
  async retitle(appId: string, trackId: string): Promise<RetitleResult> {
    this.ready()
    const app = this.apps.get(appId)
    const track = this.tracks.get(appId)?.get(trackId)
    if (app === undefined || track === undefined || track.issueId === undefined) {
      // 记下来：这条以前是静默 not-found，群名改了却看不到标题变化时完全无从排查。
      this.log('warn', 'issue-retitle-skipped',
        `${appId}/${trackId}: app=${app === undefined ? 'missing' : 'ok'} track=${track === undefined ? 'missing' : 'ok'} issue=${track?.issueId ?? 'none'}`)
      return { ok: false, error: 'not-found' }
    }
    const gateway = this.gateway
    if (gateway === undefined || gateway.retitle === undefined) {
      return { ok: false, error: 'rejected', detail: 'gateway-without-retitle' }
    }
    const title = `${app.name} - ${track.label}`
    const result = await gateway.retitle(track.issueId, title)
    if (!result.ok) return { ok: false, error: result.error, ...(result.detail === undefined ? {} : { detail: result.detail }) }
    // issue 标题改完，还要把会话标题一起改：侧栏显示的是后者。
    this.renameSession?.(track.issueId, title)
    this.log('info', 'issue-retitled', `${appId}/${trackId} ${track.issueId}`)
    return { ok: true, title }
  }

  /** 删除某个助手的全部频道（删助手时调用）。 */
  removeApp(appId: string): void {
    this.ready()
    if (!this.tracks.delete(appId)) return
    this.save()
  }

  /**
   * 换单时把旧 issue 置为 `abandoned`（失败只记日志，绝不挡住换单）。
   *
   * 为什么必须做：旧 issue 对应的会话已经不在了，但 issue 本身还挂在共享库的待办里，
   * 调度器下一拍可能又给它拉起一个会话——「换单」就白换了。
   */
  private async abandonQuietly(appId: string, trackId: string, issueId: string): Promise<void> {
    const abandon = this.gateway?.abandon
    if (abandon === undefined) return
    try {
      const result = await abandon(issueId)
      if (result.ok) {
        this.log('info', 'issue-abandoned', `${appId}/${trackId} ${issueId}`)
        return
      }
      this.log('warn', 'issue-abandon-failed', `${appId}/${trackId} ${issueId}: ${result.error}`)
    } catch (error) {
      this.log('warn', 'issue-abandon-failed', `${appId}/${trackId} ${issueId}: ${errorText(error)}`)
    }
  }

  private writeTrack(appId: string, track: ImpTrack): void {
    const byApp = this.tracks.get(appId) ?? new Map<string, ImpTrack>()
    byApp.set(track.trackId, track)
    this.tracks.set(appId, byApp)
    this.save()
  }

  private save(): void {
    const file: TracksFile = {
      version: TRACKS_VERSION,
      updatedAt: this.now(),
      tracks: Object.fromEntries(
        [...this.tracks.entries()].map(([appId, byApp]) => [appId, Object.fromEntries(byApp)]),
      ),
    }
    // 短锁 + 原子写：账本写频率低，同步更简单
    withDirLockSync(join(this.root, '.imp-tracks.lock'), () => {
      writeJsonAtomic(tracksFile(this.root), file)
      // 记下自己写出去的 mtime：否则下一次 send 会把这次写入当成外部改动重载一遍。
      this.loadedMtime = mtimeOf(tracksFile(this.root))
    })
  }

  private load(): Map<string, Map<string, ImpTrack>> {
    const file = tracksFile(this.root)
    const result = readJson<TracksFile>(file)
    const out = new Map<string, Map<string, ImpTrack>>()
    if (!result.ok) {
      if (result.reason === 'invalid') {
        const backup = backupCorrupt(file, this.now())
        this.log('warn', 'tracks-corrupt', `${file}${backup === undefined ? '' : ` → ${backup}`}`)
      }
      return out
    }
    for (const [appId, byApp] of Object.entries(result.value.tracks ?? {})) {
      const map = new Map<string, ImpTrack>()
      for (const [trackId, track] of Object.entries(byApp ?? {})) {
        if (typeof track?.trackId !== 'string' || track.trackId !== trackId) {
          this.log('warn', 'track-invalid', `${appId}/${trackId}`)
          continue
        }
        map.set(trackId, { ...track, previousIssueIds: track.previousIssueIds ?? [], recentMsgIds: track.recentMsgIds ?? [] })
      }
      out.set(appId, map)
    }
    return out
  }
}

/** 只有纯数字 id 才谈「先后」；其余（如 `om_xxx`）只能精确判重。 */
function isNumericId(id: string): boolean {
  return /^\d+$/.test(id)
}

/** `127.0.0.1:0` / 空串这类占位值：没有任何实例会认领，按 castboard 的规矩补成 `:3080`。 */
function normalizeInstance(raw: string | undefined): string | undefined {
  const value = (raw ?? '').trim()
  if (value === '') return undefined
  if (/:\d+$/.test(value) && !/:0$/.test(value)) return value
  return `${value.replace(/:0$/, '')}:3080`
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 文件 mtime（毫秒）；不存在或不可读返回 0。 */
function mtimeOf(file: string): number {
  try {
    return statSync(file).mtimeMs
  } catch {
    return 0
  }
}