/**
 * `lark-apps.json`: local Feishu app credentials.
 *
 * Only the `secret` field is encrypted (AES-256-GCM); the rest stays plaintext for easy inspection and troubleshooting.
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
   * Whether the user explicitly knows that "an empty allowlist = any Feishu user can drive the local Agent".
   *
   * When `false`, an empty allowlist **does not take effect**: inbound messages are rejected and `allowlist-unconfirmed` is logged. By default this is therefore
   * not "silently open" but "open only after clear notice and acknowledgment" — the design of everyone in the group speaking freely is preserved,
   * but a freshly installed assistant does not open to all of Feishu without the user knowing.
   */
  readonly allowlistAcknowledged?: boolean
  /** This Feishu assistant's assistant app id on the imp side (created on first message); settings all live in imp, lark stores none. */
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
      // Assistants predating this field were created under "empty allowlist = unrestricted" and have used it that way for a long time:
      // backfill them as acknowledged so the new default does not lock them out. New assistants use the choice in the creation wizard.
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

  /** Decrypt an app's secret (only used when calling the API). */
  secretOf(appId: string): string | undefined {
    const record = this.state[appId]
    return record === undefined ? undefined : decryptField(record.secret, this.key)
  }

  /** Insert/update; the secret is encrypted automatically and never appears in plaintext on disk. */
  upsert(input: {
    appId: string
    secret: string
    label?: string
    domain?: 'feishu' | 'lark'
    /** The user chose "open to everyone" at creation: mark it acknowledged directly, no later click required. */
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

  /** Record the imp app id for this assistant (created once, reused afterwards). */
  setImpAppId(appId: string, impAppId: string): void {
    const current = this.state[appId]
    if (current === undefined) return
    this.state = { ...this.state, [appId]: { ...current, impAppId, updatedAt: Date.now() } }
    this.flush()
  }

  /** Set the allowlist (an empty array means unrestricted; but an empty array only takes effect after `acknowledgeAllowlist`). */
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
   * The user acknowledges that "an empty allowlist lets any Feishu user drive the local Agent".
   *
   * Before this step an empty allowlist does not allow anything: inbound messages are rejected and `allowlist-unconfirmed` is logged. After acknowledgment the behavior
   * returns to the original "unrestricted", so the free-speaking group usage is fully preserved.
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
