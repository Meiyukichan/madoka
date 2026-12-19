/**
 * Auth extension point: the sample service only speaks HTTP, and organizations can replace
 * the whole service; this interface is used internally by the sample to split "issuing headers"
 * from "verifying headers", so routes no longer hardcode the two JWT headers.
 */
import type { CurrentUser } from './guard.js'

/** Optional device info for `/auth/token`; IP is not an identity, device binding uses the stable `id`. */
export interface AuthDevice {
  id?: string
  host?: string
  port?: number
  os?: string
}

/** Result of one auth exchange; `headers` is passed to the SDK as-is, with no fixed header names. */
export interface AuthGrant {
  accountId: string
  headers: Record<string, string>
  /** epoch ms; `null` = expiration can only be detected via a later 401. */
  expiresAt: number | null
  displayName?: string | null
  globalRole?: CurrentUser['globalRole']
}

export interface AuthTokenInput {
  accountId: string
  accountToken: string
  device?: AuthDevice
}

export type RequestHeaders = Record<string, string | string[] | undefined>

export interface AuthProvider {
  /** Account + long-term credential → short-lived request headers. */
  issue(input: AuthTokenInput): Promise<AuthGrant> | AuthGrant
  /** Any request headers → current user; failure throws a 401/403 BusinessError. */
  authenticate(input: { headers: RequestHeaders }): Promise<CurrentUser> | CurrentUser
  /** Revoke / clear cache; a stateless implementation may do nothing. */
  logout(input: { headers: RequestHeaders }): void | Promise<void>
}
