/**
 * `lark-sessions.json`：对话表（chatId ↔ imp app/track）。
 *
 * 三条铁律：
 * 1. 一个 chatId 只有一个活跃 track；
 * 2. 出向只认当前活跃绑定，旧 issue 的迟到事件查不到；
 * 3. 读表前先 `await store.ready()`（重启后第一条消息可能比加载先到）。
 *
 * @module dsh-magica-imp-lark/store/sessions
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

import { sessionsFile } from './paths.ts'

export type LarkChatType = 'p2p' | 'group'

export interface LarkSession {
  readonly appId: string
  readonly chatId: string
  readonly chatType: LarkChatType
  readonly label: string
  readonly impAppId: string
  readonly impTrackId: string
  readonly currentIssueId?: string
  readonly recentIssueIds: readonly string[]
  readonly userId?: string
  readonly userName?: string
  readonly retired: boolean
  readonly createdAt: number
  readonly updatedAt: number
}

export interface SessionsFile {
  readonly version: 1
  readonly chats: Readonly<Record<string, LarkSession>>
}

export interface SessionKey {
  readonly appId: string
  readonly chatId: string
}

export function sessionKey(key: SessionKey): string {
  return `${key.appId}/${key.chatId}`
}

export class SessionStore {
  private readonly file: string
  private state: Record<string, LarkSession> = {}
  private loaded = false
  private loading: Promise<void> | undefined

  constructor(root: string) {
    this.file = sessionsFile(root)
  }

  /** 异步加载一次；并发调用共享同一个 promise。 */
  ready(): Promise<void> {
    if (this.loaded) return Promise.resolve()
    this.loading ??= this.load()
    return this.loading
  }

  private async load(): Promise<void> {
    try {
      if (existsSync(this.file)) {
        const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<SessionsFile>
        this.state = { ...(parsed.chats ?? {}) }
      }
    } catch {
      this.state = {}
    }
    this.loaded = true
  }

  get(key: SessionKey): LarkSession | undefined {
    return this.state[sessionKey(key)]
  }

  /** 按 imp trackId 反查（after 上下文渲染用）。 */
  byTrack(impTrackId: string, appId?: string): LarkSession | undefined {
    return Object.values(this.state).find(session =>
      session.impTrackId === impTrackId && (appId === undefined || session.appId === appId))
  }

  list(appId?: string): readonly LarkSession[] {
    return Object.values(this.state)
      .filter(session => appId === undefined || session.appId === appId)
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }

  /** 新建或更新一次绑定；同 chatId 只保留一个活跃 track。 */
  upsert(input: {
    appId: string
    chatId: string
    chatType: LarkChatType
    label: string
    impAppId: string
    impTrackId: string
    userId?: string
    userName?: string
  }): LarkSession {
    const key = sessionKey(input)
    const now = Date.now()
    const previous = this.state[key]
    const next: LarkSession = {
      appId: input.appId,
      chatId: input.chatId,
      chatType: input.chatType,
      label: input.label,
      impAppId: input.impAppId,
      impTrackId: input.impTrackId,
      ...(previous?.currentIssueId === undefined ? {} : { currentIssueId: previous.currentIssueId }),
      recentIssueIds: previous?.recentIssueIds ?? [],
      ...((input.userId ?? previous?.userId) === undefined ? {} : { userId: input.userId ?? previous?.userId }),
      ...((input.userName ?? previous?.userName) === undefined ? {} : { userName: input.userName ?? previous?.userName }),
      retired: false,
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
    }
    this.state = { ...this.state, [key]: next }
    this.flush()
    return next
  }

  /** 记录当前主 issue；旧 issue 进 recent（最多 5 条）。 */
  bindIssue(key: SessionKey, issueId: string): void {
    const current = this.state[sessionKey(key)]
    if (current === undefined) return
    const recent = [current.currentIssueId, ...current.recentIssueIds]
      .filter((value): value is string => typeof value === 'string' && value !== '' && value !== issueId)
      .slice(0, 5)
    this.state = {
      ...this.state,
      [sessionKey(key)]: { ...current, currentIssueId: issueId, recentIssueIds: recent, updatedAt: Date.now() },
    }
    this.flush()
  }

  /** 退役（换绑/退群）；保留历史但不再活跃。 */
  retire(key: SessionKey): void {
    const current = this.state[sessionKey(key)]
    if (current === undefined) return
    this.state = { ...this.state, [sessionKey(key)]: { ...current, retired: true, updatedAt: Date.now() } }
    this.flush()
  }

  /** 删除某个应用下的全部对话绑定（删除助手时用）。 */
  removeApp(appId: string): number {
    const next: Record<string, LarkSession> = {}
    let removed = 0
    for (const [key, session] of Object.entries(this.state)) {
      if (session.appId === appId) {
        removed += 1
        continue
      }
      next[key] = session
    }
    if (removed > 0) {
      this.state = next
      this.flush()
    }
    return removed
  }

  /** 落盘：先写临时文件再 rename，避免半截 JSON。 */
  private flush(): void {
    const payload: SessionsFile = { version: 1, chats: this.state }
    mkdirSync(dirname(this.file), { recursive: true })
    const tmp = `${this.file}.tmp-${String(process.pid)}`
    writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    renameSync(tmp, this.file)
  }
}
