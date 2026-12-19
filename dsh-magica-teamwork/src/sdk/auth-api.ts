/**
 * Account group (A1–A6): register / login / current account / logout / change password / look up account.
 *
 * Three conventions:
 *  - Password fields are **always base64(UTF-8)**: this layer accepts plaintext and encodes before sending; **never** write plaintext or base64 into logs or envelopes;
 *  - After login / registration **immediately** call `auth.acceptSession()` (memory + encrypted disk), and never leave a failed attempt "pretending to be logged in";
 *  - `logout()` clears the in-memory session and credential file (the server has no session table; at most it clears the auth cache).
 */

import type { CastboardAuth } from './auth.js'
import { CastboardAuthError } from './auth.js'
import type { CastboardTransport } from './transport.js'
import { castboardOk, type CastboardResult, type CastboardFail } from './result.js'
import type { CastboardAccount, CastboardAuthSession, CastboardGlobalRole } from './types.js'
import { isCastboardGlobalRole } from './types.js'
import { toAccount } from './wire.js'

export interface CastboardRegisterInput {
  accountId: string
  /** Plaintext; this layer handles base64 */
  password: string
  displayName?: string
}

export interface CastboardLoginInput {
  accountId: string
  /** Plaintext; this layer handles base64 */
  password: string
}

function encodePassword(plain: string): string {
  return Buffer.from(plain, 'utf8').toString('base64')
}

export class CastboardAuthApi {
  constructor(
    private readonly transport: CastboardTransport,
    private readonly auth: CastboardAuth,
  ) {}

  /** A1 `POST /auth/register`: registering logs you in (the first account automatically becomes administrator) */
  async register(input: CastboardRegisterInput): Promise<CastboardResult<CastboardAuthSession>> {
    const account = toAccount(input.accountId, 'accountId', '账号 3..64 个字符')
    if (!account.ok) return account.fail
    const body: Record<string, unknown> = {
      accountId: account.value,
      password: encodePassword(input.password),
    }
    if (input.displayName !== undefined) body['displayName'] = input.displayName
    const result = await this.transport.call<CastboardAuthSession>('authRegister', {}, { body })
    return this.accept(result)
  }

  /** A2 `POST /auth/login`: login (the same account always gets the same `accountToken`) */
  async login(input: CastboardLoginInput): Promise<CastboardResult<CastboardAuthSession>> {
    const account = toAccount(input.accountId, 'accountId', '')
    if (!account.ok) return account.fail
    const result = await this.transport.call<CastboardAuthSession>('authLogin', {}, {
      body: { accountId: account.value, password: encodePassword(input.password) },
    })
    return this.accept(result)
  }

  /**
   * A3 `GET /auth/me`: current account.
   *
   * The server returns `{ account }` (`api-design` §1.3 says bare `AccountVo`; **follow the code**);
   * this layer accepts both shapes.
   */
  async me(): Promise<CastboardResult<CastboardAccount>> {
    const result = await this.transport.call<CastboardAccount | { account?: CastboardAccount }>('authMe')
    if (!result.ok) return result
    const data = result.data
    const account = isAccountLike(data) ? data : isAccountLike((data as { account?: CastboardAccount }).account) ? (data as { account: CastboardAccount }).account : null
    if (account === null) {
      return {
        ok: false,
        status: result.status,
        code: 'internal_error',
        reason: 'authMe 响应里没有 account（服务端形状变了？）',
      }
    }
    return castboardOk(result.status, account)
  }

  /** A4 `POST /auth/logout`: clear the server auth cache + clear the local session (keep the key file) */
  async logout(options: { allDevices?: boolean } = {}): Promise<CastboardResult<void>> {
    const result = await this.transport.call<void>('authLogout', {}, {
      body: options.allDevices === undefined ? {} : { allDevices: options.allDevices },
    })
    // Logout means "this machine no longer carries credentials": clear locally even if the server fails, so stale headers do not linger.
    this.auth.clearStored(false)
    return result
  }

  /** A5 `PUT /auth/password`: change password (the response carries the **new secret**, applied locally directly; no re-login needed) */
  async changePassword(input: { oldPassword: string; newPassword: string }): Promise<CastboardResult<{ accountToken: string; ttlSeconds: number }>> {
    const result = await this.transport.call<{ accountToken: string; ttlSeconds: number }>('authPassword', {}, {
      body: {
        oldPassword: encodePassword(input.oldPassword),
        newPassword: encodePassword(input.newPassword),
      },
    })
    if (!result.ok) return result
    if (typeof result.data?.accountToken === 'string') {
      this.auth.rotateAccountToken(result.data.accountToken, result.data.ttlSeconds)
    }
    return result
  }

  /** A6 `GET /auth/accounts?accountId=`: look up whether an account exists (administrator) */
  async lookupAccount(accountId: string): Promise<CastboardResult<{ exists: boolean; account: CastboardAccount | null }>> {
    const account = toAccount(accountId, 'accountId', '')
    if (!account.ok) return account.fail
    const result = await this.transport.call<{ exists?: boolean; account?: CastboardAccount | null }>('authAccountLookup', {}, {
      query: { accountId: account.value },
    })
    if (!result.ok) return result
    return castboardOk(result.status, {
      exists: result.data?.exists === true,
      account: result.data?.account ?? null,
    })
  }

  /** A6 supplement: only needed for role changes (M4); kept in the admin group */
  static isRole(value: unknown): value is CastboardGlobalRole {
    return isCastboardGlobalRole(value)
  }

  private async accept(result: CastboardResult<CastboardAuthSession>): Promise<CastboardResult<CastboardAuthSession>> {
    if (!result.ok) return result
    const session = result.data
    if (session === null || typeof session !== 'object' || typeof session.accountToken !== 'string' || session.account === undefined) {
      const fail: CastboardFail = {
        ok: false,
        status: result.status,
        code: 'internal_error',
        reason: '登录响应缺少 account / accountToken（服务端形状变了？）',
      }
      return fail
    }
    this.auth.acceptSession({
      accountId: session.account.accountId,
      accountToken: session.accountToken,
      ttlSeconds: session.ttlSeconds,
      displayName: session.account.displayName,
      globalRole: session.account.globalRole,
    })
    try {
      // Login only returns the long-lived credential; headers come from /auth/token.
      await this.auth.refresh()
    } catch (error) {
      const code = error instanceof CastboardAuthError ? error.code : 'auth_refresh_failed'
      return {
        ok: false,
        status: error instanceof CastboardAuthError ? error.status : 0,
        code,
        reason: `登录成功但换取鉴权 headers 失败：${error instanceof Error ? error.message : String(error)}`,
      }
    }
    return result
  }
}

function isAccountLike(value: unknown): value is CastboardAccount {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as { accountId?: unknown }).accountId === 'string' &&
    typeof (value as { globalRole?: unknown }).globalRole === 'string'
  )
}
