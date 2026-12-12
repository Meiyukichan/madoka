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
  /**
   * 用户是否已明确知晓「白名单为空 = 任意飞书用户都能驱动本机 Agent」。
   *
   * 为 `false` 时空白名单**不生效**：入站消息被拒并记 `allowlist-unconfirmed`。默认因此
   * 不是「静默开放」，而是「明确告知并确认后才开放」——群里所有人自由发言的设计保留，
   * 但一个刚装上的助手不会在用户不知情时对全飞书开放。
   */
  readonly allowlistAcknowledged?: boolean
  /** 这个飞书助手在 imp 侧的助手应用 id（首次来消息时创建）；设定全在 imp，lark 不存。 */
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
      // 早于这个字段的助手是在「空白名单 = 不限制」的行为下建的，也已经那样用了很久：
      // 给它们补成已确认，免得升级后被自己的默认值锁死。新助手走创建向导里的选择。
      this.state = Object.fromEntries(Object.entries(loaded.apps).map(([appId, record]) => [
        appId,
        record.allowlistAcknowledged === undefined ? { ...record, allowlistAcknowledged: true } : record,
      ]))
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
    /** 创建时用户就选定了「所有人可用」：直接记为已确认，不再要求事后再点一次。 */
    openToEveryone?: boolean
  }): LarkAppRecord {
    const now = Date.now()
    const previous = this.state[input.appId]
    const acknowledged = input.openToEveryone === true ? true : previous?.allowlistAcknowledged
    const record: LarkAppRecord = {
      appId: input.appId,
      ...((input.label ?? previous?.label) === undefined ? {} : { label: input.label ?? previous?.label }),
      domain: input.domain ?? previous?.domain ?? 'feishu',
      ...(previous?.allowlist === undefined ? {} : { allowlist: previous.allowlist }),
      ...(acknowledged === undefined ? {} : { allowlistAcknowledged: acknowledged }),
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

  /** 设置白名单（空数组表示不限制；但空数组要等 `acknowledgeAllowlist` 后才会真的放行）。 */
  setAllowlist(appId: string, ids: readonly string[]): void {
    const current = this.state[appId]
    if (current === undefined) return
    this.state = {
      ...this.state,
      [appId]: { ...current, allowlist: [...new Set(ids.map(id => id.trim()).filter(id => id !== ''))], updatedAt: Date.now() },
    }
    this.flush()
  }

  /**
   * 用户确认「白名单为空时任意飞书用户都能驱动本机 Agent」。
   *
   * 空白名单在这一步之前是不放行的：入站被拒并记 `allowlist-unconfirmed`。确认之后行为
   * 回到原来的「不限制」，所以群成员自由发言的用法完全保留。
   */
  acknowledgeAllowlist(appId: string): void {
    const current = this.state[appId]
    if (current === undefined) return
    this.state = { ...this.state, [appId]: { ...current, allowlistAcknowledged: true, updatedAt: Date.now() } }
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
