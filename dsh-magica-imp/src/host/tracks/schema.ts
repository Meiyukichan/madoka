/**
 * 助手频道账本（`imp-tracks.json`）的字段约定。
 *
 * 一个助手频道 = 一条会话线（单聊一个人 / 一个群）；`trackId` 永不变，
 * `issueId` 是消耗品——换了就压进 `previousIssueIds`（≤5）。
 *
 * @module dsh-magica-imp/host/tracks/schema
 */
export const TRACKS_VERSION = 1 as const

/** 终态：只有这两个会让 issue 不可再用（`success` 不是终态）。 */
export const TERMINAL_STATUSES: readonly string[] = ['abandoned', 'failed']

export const MAX_PREVIOUS_ISSUES = 5
export const MAX_RECENT_MSG_IDS = 200

export interface ImpTrack {
  readonly trackId: string
  readonly label: string
  /** 当前主 issue；还没建单时为 undefined。 */
  readonly issueId?: string
  readonly previousIssueIds: readonly string[]
  /** 去重游标：18 位数字 id，用 BigInt 比较。 */
  readonly lastMsgId?: string
  readonly recentMsgIds: readonly string[]
  readonly createdAt: number
  readonly updatedAt: number
  /** 最后一次 `send()` 成功写完评论的时间。 */
  readonly lastTurnAt?: number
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
  readonly assigneeInstance: string
  readonly source: string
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
