/**
 * `lark-sessions.json`: conversation table (chatId ↔ imp app/track).
 *
 * Three hard rules:
 * 1. A chatId has only one active track;
 * 2. Outbound only recognizes the current active binding, so late events for old issues find nothing;
 * 3. Always `await store.ready()` before reading (after a restart, the first message can arrive before loading finishes).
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

  /** Load once asynchronously; concurrent calls share the same promise. */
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

  /** Look up by imp trackId (used for rendering after-contexts). */
  byTrack(impTrackId: string, appId?: string): LarkSession | undefined {
    return Object.values(this.state).find(session =>
      session.impTrackId === impTrackId && (appId === undefined || session.appId === appId))
  }

  list(appId?: string): readonly LarkSession[] {
    return Object.values(this.state)
      .filter(session => appId === undefined || session.appId === appId)
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }

  /** Create or update a binding; only one active track is kept per chatId. */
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

  /** Record the current main issue; old issues go into recent (at most 5). */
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

  /** Retire (rebind/leave group); history is kept but the binding is no longer active. */
  retire(key: SessionKey): void {
    const current = this.state[sessionKey(key)]
    if (current === undefined) return
    this.state = { ...this.state, [sessionKey(key)]: { ...current, retired: true, updatedAt: Date.now() } }
    this.flush()
  }

  /** Delete all conversation bindings for an app (used when deleting an assistant). */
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

  /** Persist: write a temp file then rename, avoiding half-written JSON. */
  private flush(): void {
    const payload: SessionsFile = { version: 1, chats: this.state }
    mkdirSync(dirname(this.file), { recursive: true })
    const tmp = `${this.file}.tmp-${String(process.pid)}`
    writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    renameSync(tmp, this.file)
  }
}
