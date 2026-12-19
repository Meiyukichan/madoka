/**
 * Auth guard: two headers + stateless JWT verification.
 *
 * Validation order (getting it wrong leaks information):
 *  1. Both headers present, else 401
 *  2. Account in the header === `a` inside the token, else token_account_mismatch
 *  3. Look up the account by `a`; a missing account also yields 401 (do not reveal existence)
 *  4. Verify the signature with that account's `accountToken`, then check expiry and the exp cap
 *  5. Account status must be active
 *  6. Roles are read from the DB (**never trust the token**)
 */
import type { DatabaseSync } from 'node:sqlite'
import { errors } from '../errors.js'
import { verifyJwt } from '../crypto/jwt.js'
import { AccountMapper, type AccountRow } from '../modules/account/mapper.js'
import type { AuthCache } from './cache.js'

export const TOKEN_HEADER = 'dsh-teamwork-token'
export const ACCOUNT_HEADER = 'dsh-teamwork-account'

/** Maximum amount the client's exp may lead server time: ttl + this skew */
export const EXP_SKEW_MS = 60_000

export interface CurrentUser {
  accountId: string
  displayName: string | null
  globalRole: AccountRow['globalRole']
  status: AccountRow['status']
}

export interface AuthenticateOptions {
  db: DatabaseSync
  ttlSeconds: number
  authCache?: AuthCache | undefined
  now?: number
}

/**
 * Resolve the current user from request headers; on failure throw BusinessError (401 / 403).
 */
export function authenticateHeaders(
  headers: Record<string, string | string[] | undefined>,
  options: AuthenticateOptions,
): { user: CurrentUser; fromCache: boolean } {
  const rawToken = pick(headers[TOKEN_HEADER])
  const rawAccount = pick(headers[ACCOUNT_HEADER])
  if (!rawToken || !rawAccount) throw errors.unauthorized('缺少鉴权头')

  const now = options.now ?? Date.now()
  const maxTtl = options.ttlSeconds * 1000 + EXP_SKEW_MS

  // Cache hit (by token fingerprint); hits are still bound to accountId
  const cached = options.authCache?.get(rawToken, rawAccount, now)
  if (cached) return { user: cached, fromCache: true }

  const mapper = new AccountMapper(options.db)
  const row = mapper.findByAccountId(rawAccount)

  // Unknown account: run an equivalent verification before returning 401 (avoid a timing oracle)
  if (!row) {
    verifyJwt(rawToken, '0'.repeat(64), now, maxTtl)
    throw errors.unauthorized()
  }

  const result = verifyJwt(rawToken, row.accountToken, now, maxTtl)
  if (!result.ok) {
    if (result.reason === 'expired') throw errors.tokenExpired()
    if (result.reason === 'exp_too_long') throw errors.tokenExpTooLong()
    throw errors.unauthorized()
  }
  if (result.payload.a !== rawAccount) throw errors.tokenAccountMismatch()
  if (row.status !== 'active') throw errors.accountDisabled()

  const user: CurrentUser = {
    accountId: row.accountId,
    displayName: row.displayName,
    globalRole: row.globalRole,
    status: row.status,
  }
  options.authCache?.set(rawToken, user, result.payload.exp, now)
  return { user, fromCache: false }
}

function pick(v: string | string[] | undefined): string | undefined {
  if (Array.isArray(v)) return v[0]
  return v
}

/** Endpoints that require administrator wrap this on top */
export function requireAdministrator(user: CurrentUser): void {
  if (user.globalRole !== 'administrator') throw errors.forbidden('需要 administrator')
}
