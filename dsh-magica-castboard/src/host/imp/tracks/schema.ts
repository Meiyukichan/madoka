/**
 * Field conventions for the assistant channel ledger (`imp-tracks.json`).
 *
 * One assistant channel = one conversation line (one direct chat or one group); `trackId` never
 * changes, while `issueId` is consumable — when replaced it is pushed into `previousIssueIds` (≤5).
 *
 * @module dsh-magica-castboard/host/imp/tracks/schema
 */
export const TRACKS_VERSION = 1 as const

/** Terminal states: only these two make an issue unusable (`success` is not terminal). */
export const TERMINAL_STATUSES: readonly string[] = ['abandoned', 'failed']

export const MAX_PREVIOUS_ISSUES = 5
export const MAX_RECENT_MSG_IDS = 200

/**
 * Grace period between reuse and replacement: when the relation table temporarily lacks this
 * issue, treat it as "the scheduler has not written it back yet" (docs record link entries with
 * ≤3s delay, and sessions are lazily started after restart); only after this time is it really gone.
 *
 * The hard rule is "never replace the issue on restart"; replacement should happen only when the
 * session **truly cannot be reached**.
 */
export const SESSION_GRACE_MS = 2 * 60_000

/**
 * History replay window: a platform timestamp earlier than the newest seen by this much is
 * treated as a replay (not a new message).
 *
 * Why needed: platform ids are often not numeric (e.g. `om_xxx`), so order cannot be judged by
 * magnitude; and the recent set alone cannot stop a plugin that replays the whole history from
 * the start after a restart.
 */
export const REPLAY_WINDOW_MS = 10 * 60_000

export interface ImpTrack {
  readonly trackId: string
  readonly label: string
  /** Current main issue; undefined before the issue is created. */
  readonly issueId?: string
  readonly previousIssueIds: readonly string[]
  /** Monotonic cursor for numeric ids (18-digit ids compared with BigInt); not written for non-numeric ids. */
  readonly lastMsgId?: string
  /** Newest platform timestamp ever seen (ms); paired with `REPLAY_WINDOW_MS` to block history replays. */
  readonly lastMsgAt?: number
  readonly recentMsgIds: readonly string[]
  readonly createdAt: number
  readonly updatedAt: number
  /** Time of the last successful `send()` that wrote a comment. */
  readonly lastTurnAt?: number
  /**
   * This channel's reminder cadence: attach a `<reminder>` annotation to a comment every N user messages.
   *
   * When never set, use the host default (the 1st + every 10 after); `0` means no reminders on
   * this channel. Per-channel because direct chats are sparse and group chats dense, so one
   * cadence would flood the group.
   */
  readonly reminderEvery?: number
  /** Custom reminder text (without the `<reminder>` tag); defaults to the host's built-in copy. */
  readonly reminderText?: string
}

/**
 * One channel's reminder settings (the input to `setReminder`).
 *
 * Reuses `ImpTrackReminder` from the contract directly: the dependency is already linked to the
 * local imp, so both sides always stay in sync and no duplicate shape declaration is needed.
 */
export type { ImpTrackReminder } from '@meiyukichan/dsh-magica-imp'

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

/** Issue submit parameters (decided by imp; integration plugins and users never pass them directly). */
export interface SubmitIssueInput {
  /** Client-generated idempotency key (retries reuse the same id). */
  readonly issueId: string
  readonly title: string
  /** Title castboard uses when creating the session (`assignerMeta.title`). */
  readonly assignerMetaTitle: string
  readonly detail: string
  readonly assignee: string
  /** Which machine receives the work (`ip:port`); same value as `sourceInstance`; castboard writes both fields. */
  readonly assigneeInstance: string
  readonly source: string
  /** Machine that initiated the issue (castboard's `remoteInputOf` always fills the local instance). */
  readonly sourceInstance: string
  readonly urgency: 'direct'
  readonly permission: 'read-only'
  readonly cwd?: string
}

/** Minimal shared-library face: submit and check status. Implemented by the teamwork client. */
export interface IssueGateway {
  submit(input: SubmitIssueInput): Promise<{ ok: true; issueId: string } | { ok: false; error: string }>
  /** Returns `null` when not found (404). */
  status(issueId: string): Promise<{ status: string } | null>
  /** Optional: rewrite the issue title (used only when a plugin calls `retitle()`). */
  retitle?(issueId: string, title: string): Promise<{ ok: true } | { ok: false; error: 'issue-gone' | 'rejected'; detail?: string }>
  /**
   * Optional: mark the issue terminal `abandoned`.
   * After replacement the old issue has no session, and keeping it would make the scheduler pull it again as pending.
   */
  abandon?(issueId: string): Promise<{ ok: true } | { ok: false; error: string }>
  /**
   * Optional: the shared library's "local login account".
   * The assignee at issue creation can only be it — `account.owner` is the display "name (open_id)",
   * not a shared-library account. When unavailable, issue creation fails outright (`owner-account-missing`).
   */
  ownerAccount?(): string | undefined
  /**
   * Optional: the shared library's "local instance" (`ip:port`), used as the issue's `assigneeInstance`.
   * `DSH_IMP_DEVICE` / `device` in config are overrides; otherwise this is used, since the shared
   * library would not know where to dispatch (`127.0.0.1:0` placeholders are never claimed).
   */
  ownerInstance?(): string | undefined
}

/** Result of `retitle()` (§4.4). */
export type RetitleResult =
  | { ok: true; title: string }
  | { ok: false; error: 'not-found' | 'issue-gone' | 'rejected'; detail?: string }

export function isTerminal(status: string): boolean {
  return TERMINAL_STATUSES.includes(status)
}

/**
 * Outbound guard (§7.2): the issue bound to this session in the relation table must be the channel's **current** main issue.
 * After replacement the old issue receives no replies; better to error than to send to the wrong place.
 */
export function isStaleIssue(track: ImpTrack | undefined, issueId: string): boolean {
  return track === undefined || track.issueId !== issueId
}

/** 18-digit message ids compare with BigInt; non-numeric ones fall back to string comparison. */export function compareMsgIds(a: string, b: string): number {
  if (/^\d+$/.test(a) && /^\d+$/.test(b)) {
    const left = BigInt(a)
    const right = BigInt(b)
    return left < right ? -1 : left > right ? 1 : 0
  }
  return a < b ? -1 : a > b ? 1 : 0
}
