/**
 * Session and auth: only store the long-term credential and the headers from the most recent `/auth/token` exchange.
 *
 * Iron rules:
 *  1. `accountToken` is the only long-term secret (in the local sample it = SHA256(account:password));
 *  2. Request headers are entirely determined by the server's `/auth/token`; the SDK does not sign JWTs or assume header names;
 *  3. When headers expire or the API returns 401, exchange again with `accountToken`, single-flight and retrying only once;
 *  4. `/auth/token` explicitly rejects account credentials → login_required; network/5xx → auth_refresh_failed.
 */

import { CredentialStore, CredentialError, defaultHome, type StoredAuth, type StoredCredential } from './credentials.js'
import { isCastboardGlobalRole, type CastboardGlobalRole } from './types.js'

export type CastboardAuthState = 'authenticated' | 'login_required' | 'anonymous'

/** Auth grant returned by the server's `/auth/token`. */
export interface CastboardAuthGrant {
  accountId: string
  headers: Record<string, string>
  expiresAt: number | null
  displayName?: string | null
  globalRole?: CastboardGlobalRole
}

/** Optional device info in `/auth/token` requests; IP is not an identity. */
export interface CastboardAuthDevice {
  id?: string
  host?: string
  port?: number
  os?: string
}

export interface CastboardAuthExchangeInput {
  accountId: string
  accountToken: string
  device?: CastboardAuthDevice
}

export type CastboardAuthExchange = (input: CastboardAuthExchangeInput) => Promise<CastboardAuthGrant>

/** Session snapshot (long-term credential; `accountToken` never leaves the SDK). */
export interface CastboardSession {
  accountId: string
  accountToken: string
  ttlSeconds: number
  displayName?: string | null
  globalRole?: CastboardGlobalRole
}

/** Minimal auth surface needed by the transport. */
export interface CastboardAuthLike {
  /** All auth headers to send with this request; `null` = no session. */
  headers(): Promise<Record<string, string> | null>
  /** Force a re-exchange with `/auth/token`; concurrent calls share one Promise. */
  refresh(): Promise<void>
  /** Known global role (local blocking for `admin` endpoints; `undefined` when unknown) */
  globalRole(): CastboardGlobalRole | undefined
  /** Server says the current headers are invalid: clear only the headers, keep the long-term credential. */
  onUnauthorized(): void
}

export type CastboardAuthErrorCode = 'login_required' | 'auth_exchange_missing' | 'auth_refresh_failed'

export class CastboardAuthError extends Error {
  readonly code: CastboardAuthErrorCode
  readonly status: number

  constructor(code: CastboardAuthErrorCode, message: string, status = 0) {
    super(message)
    this.name = 'CastboardAuthError'
    this.code = code
    this.status = status
  }
}

export interface CastboardAuthOptions {
  /** Credential directory; defaults to `~/.dsh/storages/teamwork` */
  home?: string
  /** Inject the session directly (CI / tests); takes precedence over `tokenProvider` */
  credentials?: CastboardSession
  /** Asynchronously resolve a session (tests / custom credential source); called once only when there is no persisted session */
  tokenProvider?: () => Promise<CastboardSession | null>
  /** `/auth/token` exchange; implemented by the client using a transport public request. */
  authExchange?: CastboardAuthExchange
  /** Optional device info (function form to get the latest value on each refresh). */
  device?: CastboardAuthDevice | (() => CastboardAuthDevice | undefined)
  /** Notify the caller to clear its own cache on 401 / rejected credentials */
  onTokenInvalid?: () => void
  /** Reused server identity (`baseUrl`); when it differs from the persisted value, **do not reuse** the credential */
  serverKey?: string
}

/** These headers must not be injected from the auth response, to avoid breaking requests or switching protocols. */
const RESERVED_AUTH_HEADERS = new Set([
  'host',
  'content-length',
  'content-type',
  'transfer-encoding',
  'connection',
  'upgrade',
  'set-cookie',
])

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/

export class CastboardAuth implements CastboardAuthLike {
  private readonly store: CredentialStore
  private readonly tokenProvider: CastboardAuthOptions['tokenProvider']
  private readonly authExchange: CastboardAuthExchange | undefined
  private readonly device: CastboardAuthOptions['device']
  private readonly onTokenInvalid: CastboardAuthOptions['onTokenInvalid']
  private readonly serverKey: string | undefined
  private session: CastboardSession | null = null
  private auth: StoredAuth | null = null
  private refreshPromise: Promise<void> | null = null
  private loginRequired = false
  /** Session generation: during login/logout/token rotation, stale refresh results must not overwrite the new session. */
  private generation = 0
  private providerTried = false
  /** Disable automatic restore after 401 / logout, to avoid restoring just-invalidated credentials. */
  private restoreDisabled = false

  constructor(options: CastboardAuthOptions = {}) {
    this.store = new CredentialStore(options.home ?? defaultHome())
    this.tokenProvider = options.tokenProvider
    this.authExchange = options.authExchange
    this.device = options.device
    this.onTokenInvalid = options.onTokenInvalid
    this.serverKey = options.serverKey

    if (options.credentials !== undefined) {
      this.session = options.credentials
      this.providerTried = true
    } else {
      this.restore()
    }
  }

  get state(): CastboardAuthState {
    this.ensureRestored()
    if (this.session !== null) return this.loginRequired ? 'login_required' : 'authenticated'
    return this.readSavedAccountId() !== null ? 'login_required' : 'anonymous'
  }

  get accountId(): string | null {
    this.ensureRestored()
    return this.session?.accountId ?? this.readSavedAccountId()
  }

  get accountDisplayName(): string | null {
    this.ensureRestored()
    return this.session?.displayName ?? this.readSavedDisplayName()
  }

  /** Known global role (local blocking for `admin` endpoints) */
  globalRole(): CastboardGlobalRole | undefined {
    this.ensureRestored()
    return this.session?.globalRole
  }

  /** For troubleshooting only: treat `accountToken` as password-level secret; never log it */
  get accountToken(): string | null {
    this.ensureRestored()
    return this.session?.accountToken ?? null
  }

  /** Accept the long-term credential issued by the server after login/registration; headers are obtained by the subsequent `refresh()`. */
  acceptSession(session: CastboardSession): void {
    this.restoreDisabled = false
    this.loginRequired = false
    this.session = session
    this.auth = null
    this.refreshPromise = null
    this.generation += 1
    this.providerTried = true
    this.persist()
  }

  /** After a password change, rotate the long-term credential; old auth headers are invalid immediately and refreshed on the next request. */
  rotateAccountToken(accountToken: string, ttlSeconds?: number): void {
    if (this.session === null) return
    this.session = {
      ...this.session,
      accountToken,
      ...(ttlSeconds === undefined ? {} : { ttlSeconds }),
    }
    this.auth = null
    this.generation += 1
    this.persist()
  }

  /** Clear the in-memory session (keep the credential file; use `clearStored` on logout) */
  clearMemory(): void {
    this.restoreDisabled = true
    this.session = null
    this.auth = null
    this.refreshPromise = null
    this.generation += 1
    this.providerTried = true
  }

  /** Clear the credential file + memory (`alsoKey` deletes the key too) */
  clearStored(alsoKey = false): void {
    this.restoreDisabled = true
    try {
      this.store.clear(alsoKey)
    } catch {
      /* deletion failure does not affect memory cleanup */
    }
    this.session = null
    this.auth = null
    this.refreshPromise = null
    this.loginRequired = false
    this.generation += 1
    this.providerTried = true
  }

  // ── CastboardAuthLike ────────────────────────────────────────────────────

  async headers(): Promise<Record<string, string> | null> {
    this.ensureRestored()
    if (this.needsProvider()) await this.ensureSession()
    if (this.session === null || this.loginRequired) return null
    if (this.auth !== null && this.authValid(this.auth)) return { ...this.auth.headers }
    await this.refresh()
    if (this.session === null || this.loginRequired || this.auth === null) return null
    return { ...this.auth.headers }
  }

  async refresh(): Promise<void> {
    this.ensureRestored()
    if (this.needsProvider()) await this.ensureSession()
    if (this.session === null) throw new CastboardAuthError('login_required', '需要先登录')
    if (this.authExchange === undefined) {
      throw new CastboardAuthError('auth_exchange_missing', 'SDK 缺少 /auth/token 交换实现')
    }
    if (this.refreshPromise !== null) return this.refreshPromise

    const generation = this.generation
    const refresh = this.doRefresh(generation)
    const tracked = refresh.finally(() => {
      if (this.refreshPromise === tracked) this.refreshPromise = null
    })
    this.refreshPromise = tracked
    return tracked
  }

  onUnauthorized(): void {
    this.auth = null
    this.loginRequired = true
    this.refreshPromise = null
    this.generation += 1
    this.persistBestEffort()
    this.notifyInvalid()
  }

  // ── Internal ─────────────────────────────────────────────────────────────

  /**
   * When there is no persisted session, allow an external `tokenProvider` to provide one.
   * A failure must not be mistaken for "not logged in", or callers would think they only need to log in again.
   */
  private needsProvider(): boolean {
    return this.session === null
      && this.tokenProvider !== undefined
      && !this.providerTried
      && !this.restoreDisabled
  }

  private async ensureSession(): Promise<void> {
    if (
      this.session !== null
      || this.restoreDisabled
      || this.tokenProvider === undefined
      || this.providerTried
    ) return

    this.providerTried = true
    let provided: CastboardSession | null
    try {
      provided = await this.tokenProvider()
    } catch (error) {
      // Source temporarily unavailable: allow the next request to retry instead of staying anonymous forever.
      this.providerTried = false
      throw new CastboardAuthError('auth_refresh_failed', `tokenProvider 失败：${authErrorMessage(error)}`)
    }
    if (provided === null || this.restoreDisabled) return
    this.session = provided
    this.auth = null
    this.loginRequired = false
    this.generation += 1
    this.persist()
  }

  private async doRefresh(generation: number): Promise<void> {
    const session = this.session
    if (session === null) throw new CastboardAuthError('login_required', '需要先登录')
    const exchange = this.authExchange
    if (exchange === undefined) throw new CastboardAuthError('auth_exchange_missing', 'SDK 缺少 /auth/token 交换实现')
    const device = this.deviceOf()
    try {
      const grant = await exchange({
        accountId: session.accountId,
        accountToken: session.accountToken,
        ...(device === undefined ? {} : { device }),
      })
      // A new account may have logged in or a logout may have happened during refresh: stale results must be discarded, not overwrite new state.
      if (generation !== this.generation || this.session !== session) return
      this.applyGrant(grant)
    } catch (error) {
      if (generation !== this.generation || this.session !== session) return
      this.auth = null
      if (isAuthRejected(error)) {
        this.loginRequired = true
        this.generation += 1
        this.persistBestEffort()
        this.notifyInvalid()
        throw new CastboardAuthError('login_required', authErrorMessage(error), authErrorStatus(error))
      }
      this.persistBestEffort()
      throw new CastboardAuthError('auth_refresh_failed', authErrorMessage(error), authErrorStatus(error))
    }
  }

  private applyGrant(grant: CastboardAuthGrant): void {
    if (grant === null || typeof grant !== 'object') {
      throw new CastboardAuthError('auth_refresh_failed', '/auth/token 响应不是对象')
    }
    if (grant.accountId !== this.session?.accountId) {
      throw new CastboardAuthError('auth_refresh_failed', '/auth/token 返回的 accountId 与当前会话不一致')
    }
    const headers = normalizeAuthHeaders(grant.headers)
    if (headers === null) {
      throw new CastboardAuthError('auth_refresh_failed', '/auth/token 没有返回可用的 headers')
    }
    const expiresAt = grant.expiresAt === null || (typeof grant.expiresAt === 'number' && Number.isFinite(grant.expiresAt))
      ? grant.expiresAt
      : null
    this.auth = {
      headers,
      expiresAt,
      obtainedAt: new Date().toISOString(),
    }
    this.loginRequired = false
    if (grant.displayName !== undefined) {
      this.session = { ...this.session!, displayName: grant.displayName }
    }
    if (isCastboardGlobalRole(grant.globalRole)) {
      this.session = { ...this.session!, globalRole: grant.globalRole }
    }
    this.persist()
  }

  private authValid(auth: StoredAuth): boolean {
    if (auth.expiresAt === null) return true
    return Date.now() + 30_000 < auth.expiresAt
  }

  private deviceOf(): CastboardAuthDevice | undefined {
    return typeof this.device === 'function' ? this.device() : this.device
  }

  private notifyInvalid(): void {
    try {
      this.onTokenInvalid?.()
    } catch {
      /* caller cleanup failure must not affect the SDK */
    }
  }

  private persistBestEffort(): void {
    try {
      this.persist()
    } catch {
      /* the auth failure path must not be masked by a disk write failure */
    }
  }

  /**
   * The credential file may appear after the SDK is constructed (login writes it, another host instance writes it).
   * When the session is empty, read it again on demand; after 401/logout, `restoreDisabled` blocks re-reading.
   */
  private ensureRestored(): void {
    if (this.restoreDisabled || this.session !== null) return
    this.restore()
  }

  private restore(): void {
    let saved: StoredCredential | null
    try {
      saved = this.store.load()
    } catch {
      // `credential_corrupt` etc.: do not auto-delete (the user may want to salvage it manually)
      return
    }
    if (saved === null) return
    const serverKey = this.serverKey
    if (serverKey !== undefined && saved.server !== serverKey) return
    this.session = {
      accountId: saved.accountId,
      accountToken: saved.accountToken,
      ttlSeconds: saved.ttlSeconds,
      displayName: saved.displayName,
    }
    this.auth = normalizeStoredAuth(saved.auth)
  }

  private readSavedAccountId(): string | null {
    try {
      return this.store.load()?.accountId ?? null
    } catch {
      return null
    }
  }

  private readSavedDisplayName(): string | null {
    try {
      return this.store.load()?.displayName ?? null
    } catch {
      return null
    }
  }

  private persist(): void {
    const session = this.session
    if (session === null) return
    const credential: StoredCredential = {
      v: 2,
      server: this.serverKey ?? '',
      accountId: session.accountId,
      displayName: session.displayName ?? null,
      accountToken: session.accountToken,
      ttlSeconds: session.ttlSeconds,
      auth: this.auth,
      savedAt: new Date().toISOString(),
    }
    try {
      this.store.save(credential)
    } catch (err) {
      // Write failures are only recorded in the error message; the caller (login) folds them into a credential_* envelope
      throw new CredentialError('credential_save_failed', `凭据写入失败：${(err as Error).message}`)
    }
  }
}

function normalizeStoredAuth(auth: StoredAuth | null): StoredAuth | null {
  if (auth === null) return null
  const headers = normalizeAuthHeaders(auth.headers)
  return headers === null ? null : { ...auth, headers }
}

function normalizeAuthHeaders(value: unknown): Record<string, string> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const out: Record<string, string> = {}
  const seen = new Set<string>()
  for (const [name, raw] of Object.entries(value as Record<string, unknown>)) {
    const key = name.toLowerCase()
    if (!HEADER_NAME.test(name) || RESERVED_AUTH_HEADERS.has(key) || seen.has(key)) continue
    if (typeof raw !== 'string' || /[\r\n]/.test(raw)) continue
    seen.add(key)
    out[name] = raw
  }
  return Object.keys(out).length === 0 ? null : out
}

function authErrorStatus(error: unknown): number {
  if (typeof error === 'object' && error !== null && 'status' in error && typeof (error as { status?: unknown }).status === 'number') {
    return (error as { status: number }).status
  }
  return 0
}

function authErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isAuthRejected(error: unknown): boolean {
  const status = authErrorStatus(error)
  if (status === 401 || status === 403) return true
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code
    return code === 'invalid_credentials' || code === 'account_disabled' || code === 'unauthorized' || code === 'login_required'
  }
  return false
}
