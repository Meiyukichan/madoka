/**
 * `lark-apps.json`：本机飞书应用凭据。
 *
 * 只加密 `secret` 字段（AES-256-GCM），其余字段明文，便于查看与排错。
 *
 * @module dsh-magica-imp-lark/store/apps
 */
import { mkdirSync, writeFileSync, renameSync } from 'node:fs'
import { dirname } from 'node:path'

import { decryptField, encryptField, readOrCreateKey, type EncryptedValue } from './crypto.ts'
import { appsFile } from './paths.ts'
import { readJson } from './atomic.ts'

export interface LarkAppRecord {
  readonly appId: string
  readonly label?: string
  readonly domain: 'feishu' | 'lark'
  readonly allowlist?: readonly string[]
  /** 人格设定（创建助手时填写）。 */
  readonly persona?: string
  /** 技能名列表（技能库）。 */
  readonly skills?: readonly string[]
  /** 这个飞书助手在 imp 侧的助手应用 id（首次来消息时创建）。 */
  readonly impAppId?: string
  readonly secret: EncryptedValue
  readonly createdAt: number
  readonly updatedAt: number
}

interface AppsFile {
  readonly version: 1
  readonly apps: Readonly<Record<string, LarkAppRecord>>
}

export class LarkAppsStore {
  private readonly file: string
  private readonly key: Buffer
  private state: Record<string, LarkAppRecord> = {}

  constructor(root: string) {
    this.file = appsFile(root)
    this.key = readOrCreateKey(root)
    const loaded = readJson<AppsFile>(this.file)
    if (loaded !== undefined && typeof loaded.apps === 'object' && loaded.apps !== null) {
      this.state = { ...loaded.apps }
    }
  }

  get(appId: string): LarkAppRecord | undefined {
    return this.state[appId]
  }

  list(): readonly LarkAppRecord[] {
    return Object.values(this.state)
  }

  /** 解密某个应用的 secret（只在需要调 API 时用）。 */
  secretOf(appId: string): string | undefined {
    const record = this.state[appId]
    return record === undefined ? undefined : decryptField(record.secret, this.key)
  }

  /** 写入/更新；secret 自动加密，磁盘上不会出现明文。 */
  upsert(input: {
    appId: string
    secret: string
    label?: string
    domain?: 'feishu' | 'lark'
    persona?: string
    skills?: readonly string[]
  }): LarkAppRecord {
    const now = Date.now()
    const previous = this.state[input.appId]
    const record: LarkAppRecord = {
      appId: input.appId,
      ...((input.label ?? previous?.label) === undefined ? {} : { label: input.label ?? previous?.label }),
      domain: input.domain ?? previous?.domain ?? 'feishu',
      ...(previous?.allowlist === undefined ? {} : { allowlist: previous.allowlist }),
      ...((input.persona ?? previous?.persona) === undefined ? {} : { persona: input.persona ?? previous?.persona }),
      ...((input.skills ?? previous?.skills) === undefined ? {} : { skills: input.skills ?? previous?.skills }),
      ...(previous?.impAppId === undefined ? {} : { impAppId: previous.impAppId }),
      secret: encryptField(input.secret, this.key),
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
    }
    this.state = { ...this.state, [input.appId]: record }
    this.flush()
    return record
  }

  remove(appId: string): void {
    const next = { ...this.state }
    delete next[appId]
    this.state = next
    this.flush()
  }

  /** 记录该助手对应的 imp 应用 id（首次建，之后复用）。 */
  setImpAppId(appId: string, impAppId: string): void {
    const current = this.state[appId]
    if (current === undefined) return
    this.state = { ...this.state, [appId]: { ...current, impAppId, updatedAt: Date.now() } }
    this.flush()
  }

  /** 设置白名单（空数组表示不限制）。 */
  setAllowlist(appId: string, ids: readonly string[]): void {
    const current = this.state[appId]
    if (current === undefined) return
    this.state = {
      ...this.state,
      [appId]: { ...current, allowlist: [...new Set(ids.map(id => id.trim()).filter(id => id !== ''))], updatedAt: Date.now() },
    }
    this.flush()
  }

  private flush(): void {
    const payload: AppsFile = { version: 1, apps: this.state }
    mkdirSync(dirname(this.file), { recursive: true })
    const tmp = `${this.file}.tmp-${String(process.pid)}`
    writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    renameSync(tmp, this.file)
  }
}
