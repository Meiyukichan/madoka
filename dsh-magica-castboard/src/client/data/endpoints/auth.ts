/**
 * Auth surface: login state, login, logout.
 *
 * `password` is sent once over the local HTTP channel only; the SDK stores a derived credential on disk, and the API never returns a token.
 *
 * @module dsh-magica-castboard/client/data/endpoints/auth
 */
import { apiGet, apiPost } from '../api.ts'

export type AuthState = 'authenticated' | 'login_required' | 'anonymous'

export interface AuthSnapshot {
  state: AuthState
  accountId?: string
  displayName?: string
  globalRole?: string
}

export interface DataPlaneStatus {
  ok: boolean
  reason?: string
  configPath?: string
}

export function apiDataPlane(): Promise<DataPlaneStatus> {
  return apiGet<DataPlaneStatus>('/data-plane')
}

export function apiAuthStatus(): Promise<AuthSnapshot> {
  return apiGet<AuthSnapshot>('/auth')
}

export function apiLogin(input: { accountId: string; password: string }): Promise<AuthSnapshot> {
  return apiPost<AuthSnapshot>('/auth/login', input)
}

export function apiRegister(input: {
  accountId: string
  password: string
  displayName?: string
}): Promise<AuthSnapshot> {
  return apiPost<AuthSnapshot>('/auth/register', input)
}

export function apiLogout(): Promise<AuthSnapshot> {
  return apiPost<AuthSnapshot>('/auth/logout')
}
