/**
 * Local credential store: AES-256-GCM envelope + separate key file.
 *
 * Plaintext holds the long-term credential `accountToken`, account info, and the most recent
 * `/auth/token` `auth.headers` / `expiresAt`; header names are entirely decided by the server.
 *
 * Directory: `$DSH_TEAMWORK_HOME` (default `~/.dsh/storages/teamwork`)
 *   .credentials.key   base64url of the 32-byte raw key (0600)
 *   .credentials.json  AES-256-GCM envelope
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export interface StoredAuth {
  headers: Record<string, string>
  expiresAt: number | null
  obtainedAt: string
}

export interface StoredCredential {
  v: 2
  server: string
  accountId: string
  displayName: string | null
  accountToken: string
  ttlSeconds: number
  auth: StoredAuth | null
  savedAt: string
}

interface Envelope {
  v: 1
  alg: 'aes-256-gcm'
  kid: string
  iv: string
  tag: string
  ct: string
}

export class CredentialError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'CredentialError'
    this.code = code
  }
}

export function defaultHome(): string {
  return process.env.DSH_TEAMWORK_HOME ?? join(homedir(), '.dsh', 'storages', 'teamwork')
}

export class CredentialStore {
  private readonly keyPath: string
  private readonly filePath: string

  constructor(private readonly home: string = defaultHome()) {
    this.keyPath = join(home, '.credentials.key')
    this.filePath = join(home, '.credentials.json')
  }

  get paths(): { key: string; file: string } {
    return { key: this.keyPath, file: this.filePath }
  }

  /** Read credentials; a missing file returns null (not an error) */
  load(): StoredCredential | null {
    if (!existsSync(this.filePath)) return null
    const key = this.readKey()
    let envelope: Envelope
    try {
      envelope = JSON.parse(readFileSync(this.filePath, 'utf8')) as Envelope
    } catch (err) {
      throw new CredentialError('credential_corrupt', `凭据文件不是合法 JSON：${(err as Error).message}`)
    }
    try {
      const iv = Buffer.from(envelope.iv, 'base64url')
      const tag = Buffer.from(envelope.tag, 'base64url')
      const ct = Buffer.from(envelope.ct, 'base64url')
      const decipher = createDecipheriv('aes-256-gcm', key, iv)
      decipher.setAAD(Buffer.from(`dsh-teamwork/credential/v1|${envelope.kid}`, 'utf8'))
      decipher.setAuthTag(tag)
      const plain = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8')
      return normalizeStored(JSON.parse(plain) as unknown)
    } catch {
      throw new CredentialError('credential_corrupt', '凭据解密失败（密钥变了或文件被篡改）')
    }
  }

  /** Atomic write (tmp + rename), creating the file with 0600 */
  save(credential: StoredCredential): void {
    mkdirSync(dirname(this.filePath), { recursive: true })
    const key = this.ensureKey()
    const kid = fingerprint(key)
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    cipher.setAAD(Buffer.from(`dsh-teamwork/credential/v1|${kid}`, 'utf8'))
    const ct = Buffer.concat([cipher.update(JSON.stringify(credential), 'utf8'), cipher.final()])
    const envelope: Envelope = {
      v: 1,
      alg: 'aes-256-gcm',
      kid,
      iv: iv.toString('base64url'),
      tag: cipher.getAuthTag().toString('base64url'),
      ct: ct.toString('base64url'),
    }

    // No file lock needed: temp filenames are unique (pid + random suffix) and rename itself is atomic.
    // Concurrent saves are last-writer-wins, but the file on disk is always complete — simpler than a
    // lock that leaves stale files after a crash and needs busy-waiting, and it never blocks the host event loop.
    const tmp = `${this.filePath}.${String(process.pid)}.${randomBytes(4).toString('hex')}.tmp`
    writeFileSync(tmp, JSON.stringify(envelope, null, 2), { mode: 0o600 })
    renameSync(tmp, this.filePath)
    try {
      chmodSync(this.filePath, 0o600)
    } catch {
      /* chmod does nothing on Windows; relies on the user-directory ACL */
    }
  }

  /** Sign out / reset: delete the credential file, keep the key (when switching users call reset to delete the key too) */
  clear(alsoKey = false): void {
    if (existsSync(this.filePath)) unlinkSync(this.filePath)
    if (alsoKey && existsSync(this.keyPath)) unlinkSync(this.keyPath)
  }

  private ensureKey(): Buffer {
    if (existsSync(this.keyPath)) return this.readKey()
    const key = randomBytes(32)
    writeFileSync(this.keyPath, key.toString('base64url'), { mode: 0o600 })
    try {
      chmodSync(this.keyPath, 0o600)
    } catch {
      /* ignore */
    }
    return key
  }

  private readKey(): Buffer {
    try {
      const key = Buffer.from(readFileSync(this.keyPath, 'utf8').trim(), 'base64url')
      if (key.length !== 32) throw new Error('长度不是 32 字节')
      return key
    } catch (err) {
      throw new CredentialError('credential_key_invalid', `密钥文件不可用：${(err as Error).message}`)
    }
  }

}

function fingerprint(key: Buffer): string {
  return key.subarray(0, 4).toString('hex')
}

/** v1 auto-upgrade: keep the account / long-term credential, clear cached auth headers, and refresh on the first request. */
function normalizeStored(value: unknown): StoredCredential {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new CredentialError('credential_corrupt', '凭据明文不是对象')
  }
  const raw = value as Record<string, unknown>
  const accountId = typeof raw.accountId === 'string' ? raw.accountId : ''
  const accountToken = typeof raw.accountToken === 'string' ? raw.accountToken : ''
  const server = typeof raw.server === 'string' ? raw.server : ''
  if (accountId === '' || accountToken === '' || server === '') {
    throw new CredentialError('credential_corrupt', '凭据缺少 accountId / accountToken / server')
  }
  const auth = normalizeAuth(raw.auth)
  return {
    v: 2,
    server,
    accountId,
    displayName: typeof raw.displayName === 'string' ? raw.displayName : null,
    accountToken,
    ttlSeconds: typeof raw.ttlSeconds === 'number' && raw.ttlSeconds > 0 ? raw.ttlSeconds : 259_200,
    auth,
    savedAt: typeof raw.savedAt === 'string' ? raw.savedAt : new Date(0).toISOString(),
  }
}

function normalizeAuth(value: unknown): StoredAuth | null {
  if (value === null || value === undefined) return null
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new CredentialError('credential_corrupt', 'auth 字段不是对象')
  }
  const raw = value as Record<string, unknown>
  if (raw.headers === null || typeof raw.headers !== 'object' || Array.isArray(raw.headers)) {
    throw new CredentialError('credential_corrupt', 'auth.headers 不是对象')
  }
  const headers: Record<string, string> = {}
  for (const [key, item] of Object.entries(raw.headers as Record<string, unknown>)) {
    if (typeof item !== 'string') throw new CredentialError('credential_corrupt', `auth.headers.${key} 不是字符串`)
    headers[key] = item
  }
  return {
    headers,
    expiresAt: typeof raw.expiresAt === 'number' && Number.isFinite(raw.expiresAt) ? raw.expiresAt : null,
    obtainedAt: typeof raw.obtainedAt === 'string' ? raw.obtainedAt : new Date(0).toISOString(),
  }
}
