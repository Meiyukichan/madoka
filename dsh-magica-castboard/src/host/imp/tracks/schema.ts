/**
 * 助手频道账本（`imp-tracks.json`）的字段约定。
 *
 * 一个助手频道 = 一条会话线（单聊一个人 / 一个群）；`trackId` 永不变，
 * `issueId` 是消耗品——换了就压进 `previousIssueIds`（≤5）。
 *
 * @module dsh-magica-castboard/host/imp/tracks/schema
 */
export const TRACKS_VERSION = 1 as const

/** 终态：只有这两个会让 issue 不可再用（`success` 不是终态）。 */
export const TERMINAL_STATUSES: readonly string[] = ['abandoned', 'failed']

export const MAX_PREVIOUS_ISSUES = 5
export const MAX_RECENT_MSG_IDS = 200

/**
 * 复用与换单之间的宽限期：关系表里暂时查不到这条 issue 时，先当成「调度器还没写回来」
 * （文档记录 link 记录有 ≤3s 延迟，重启后会话也是懒启动的），超过这个时间才认为是真没了。
 *
 * 铁律是「重启不换 issue」，换单只应发生在**确实接不上会话**的时候。
 */
export const SESSION_GRACE_MS = 2 * 60_000

/**
 * 历史重放窗口：平台时间戳比「见过的最新消息」早这么多，就当作重放（不是新消息）。
 *
 * 为什么需要它：平台 id 往往不是数字（飞书 `om_xxx`），没法按大小判断先后；
 * 只靠最近集合又挡不住「重启后从头重放整段历史」的插件。
 */
export const REPLAY_WINDOW_MS = 10 * 60_000

export interface ImpTrack {
  readonly trackId: string
  readonly label: string
  /** 当前主 issue；还没建单时为 undefined。 */
  readonly issueId?: string
  readonly previousIssueIds: readonly string[]
  /** 数字 id 的单调游标（18 位 id 用 BigInt 比）；非数字 id 不写它。 */
  readonly lastMsgId?: string
  /** 见过的最新平台时间戳（毫秒）；配 `REPLAY_WINDOW_MS` 挡历史重放。 */
  readonly lastMsgAt?: number
  readonly recentMsgIds: readonly string[]
  readonly createdAt: number
  readonly updatedAt: number
  /** 最后一次 `send()` 成功写完评论的时间。 */
  readonly lastTurnAt?: number
  /**
   * 这条频道的提醒周期：每 N 条用户消息在评论末尾追一次 `<reminder>`。
   *
   * 没设过时用宿主默认（第 1 条 + 之后每 5 条）；`0` 表示这条频道不提醒。按频道分开是因为
   * 单聊消息稀、群聊消息密，同一个周期在群里会变成刷屏。
   */
  readonly reminderEvery?: number
  /** 自定义提醒正文（不含 `<reminder>` 标签）；缺省用宿主内置文案。 */
  readonly reminderText?: string
}

/**
 * 一条频道的提醒设置（`setReminder` 的入参）。
 *
 * 与 `@meiyukichan/dsh-magica-imp` 的 `ImpTrackReminder` 同形：本包按结构兼容实现，不直接
 * import 那个类型——依赖解析到的是已发布的 imp 版本，而契约会先于它更新。形状一致时
 * TypeScript 的结构检查会把两者视为同一个类型。
 */
export interface TrackReminder {
  /** 每 N 条用户消息提醒一次；`1` = 每条，`0` = 这条频道不提醒。 */
  readonly every?: number
  /** 提醒正文（不含 `<reminder>` 标签）。 */
  readonly text?: string
}

export interface TracksFile {
  readonly version: number
  readonly updatedAt: number
  readonly tracks: Readonly<Record<string, Readonly<Record<string, ImpTrack>>>>
}

export interface CreateTrackResult {
  readonly appId: string
  readonly trackId: string
  readonly label: string
  readonly createdAt: number
  readonly issueId?: string
}

export interface EnsureIssueResult {
  readonly issueId: string
  readonly created: boolean
  readonly previousIssueIds: readonly string[]
}

export type EnsureIssueError =
  | 'app-not-found'
  | 'track-not-found'
  | 'issue-failed'
  | 'gateway-unavailable'

export type EnsureIssueOutcome =
  | { ok: true; result: EnsureIssueResult }
  | { ok: false; error: EnsureIssueError; detail?: string }

/** 提交 issue 的参数（由 imp 决定，接入插件与用户都不直接给）。 */
export interface SubmitIssueInput {
  /** 客户端生成的幂等键（重试复用同一个 id）。 */
  readonly issueId: string
  readonly title: string
  /** castboard 建会话时取它当标题（`assignerMeta.title`）。 */
  readonly assignerMetaTitle: string
  readonly detail: string
  readonly assignee: string
  /** 派给哪台机器（`ip:port`）；与 `sourceInstance` 同值，castboard 两个字段都写。 */
  readonly assigneeInstance: string
  readonly source: string
  /** 发起建单的机器（castboard 的 `remoteInputOf` 里固定填本机实例）。 */
  readonly sourceInstance: string
  readonly urgency: 'direct'
  readonly permission: 'read-only'
  readonly cwd?: string
}

/** 共享库的最小面：提交与查状态。实现由 teamwork 客户端提供。 */
export interface IssueGateway {
  submit(input: SubmitIssueInput): Promise<{ ok: true; issueId: string } | { ok: false; error: string }>
  /** 查不到（404）返回 `null`。 */
  status(issueId: string): Promise<{ status: string } | null>
  /** 可选：改写 issue 标题（插件调 `retitle()` 时才用）。 */
  retitle?(issueId: string, title: string): Promise<{ ok: true } | { ok: false; error: 'issue-gone' | 'rejected'; detail?: string }>
  /**
   * 可选：把 issue 置为终态 `abandoned`。
   * 换单后旧 issue 已经没有会话了，留着只会被调度器当成待办再拉起来。
   */
  abandon?(issueId: string): Promise<{ ok: true } | { ok: false; error: string }>
  /**
   * 可选：共享库认定的「本机登录账号」。
   * 建 issue 时的 assignee 只能是它——`account.owner` 是展示用的「名字 (open_id)」，
   * 不是共享库账号。拿不到时建单直接失败（`owner-account-missing`）。
   */
  ownerAccount?(): string | undefined
  /**
   * 可选：共享库认定的「本机实例」（`ip:port`），作为 issue 的 `assigneeInstance`。
   * 配置里的 `DSH_IMP_DEVICE` / `device` 是覆盖项；没配时用它，否则共享库不知道派给谁
   * （`127.0.0.1:0` 这种占位值没有任何实例会认领）。
   */
  ownerInstance?(): string | undefined
}

/** `retitle()` 的结果（§4.4）。 */
export type RetitleResult =
  | { ok: true; title: string }
  | { ok: false; error: 'not-found' | 'issue-gone' | 'rejected'; detail?: string }

export function isTerminal(status: string): boolean {
  return TERMINAL_STATUSES.includes(status)
}

/**
 * 出向守卫（§7.2）：关系表里这条会话绑的 issue 必须是该频道**当前**的主 issue。
 * 换代后旧单不再接收回复，宁可报错也不发错地方。
 */
export function isStaleIssue(track: ImpTrack | undefined, issueId: string): boolean {
  return track === undefined || track.issueId !== issueId
}

/** 18 位消息 id 用 BigInt 比较；不是纯数字时退回字符串比较。 */export function compareMsgIds(a: string, b: string): number {
  if (/^\d+$/.test(a) && /^\d+$/.test(b)) {
    const left = BigInt(a)
    const right = BigInt(b)
    return left < right ? -1 : left > right ? 1 : 0
  }
  return a < b ? -1 : a > b ? 1 : 0
}
