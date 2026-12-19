/**
 * Pure functions shared by the teamwork group: pagination normalization / pagination envelope fallback / affected row count / HTTP code → business code.
 *
 * These functions do not touch the transport and can be run directly in unit tests (design doc §3 `teamwork/shared.ts`).
 */

import { castboardFail, type CastboardErrorCode, type CastboardFail } from '../result.js'
import { pageParams } from '../wire.js'
import type { CastboardTeamworkPage } from '../types.js'

/** Pagination input normalization (invalid values fall back instead of erroring, consistent with the server) */
export { pageParams }

/** Pagination envelope fallback: missing fields / wrong types all normalize to an empty page */
export function normalizePage<T>(data: unknown, fallback: { pageNum: number; pageSize: number }): CastboardTeamworkPage<T> {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    return { total: 0, pageNum: fallback.pageNum, pageSize: fallback.pageSize, items: [] }
  }
  const raw = data as Record<string, unknown>
  const items = Array.isArray(raw['items']) ? (raw['items'] as T[]) : []
  const total = typeof raw['total'] === 'number' && Number.isFinite(raw['total']) ? raw['total'] : items.length
  const pageNum = typeof raw['pageNum'] === 'number' && raw['pageNum'] >= 1 ? raw['pageNum'] : fallback.pageNum
  const pageSize = typeof raw['pageSize'] === 'number' && raw['pageSize'] >= 1 ? raw['pageSize'] : fallback.pageSize
  return { total, pageNum, pageSize, items }
}

/** Wrap a bare array into a pagination envelope (used by non-paginated endpoints like `/projects/mine` and `/devices`) */
export function pageOfArray<T>(items: readonly T[]): CastboardTeamworkPage<T> {
  return { total: items.length, pageNum: 1, pageSize: items.length, items: [...items] }
}

/** Affected row count normalization: bare `int`; `0` is a success result, not a failure */
export function affectedOf(data: unknown): number {
  if (typeof data === 'number' && Number.isFinite(data)) return Math.max(0, Math.floor(data))
  if (data !== null && typeof data === 'object' && !Array.isArray(data)) {
    const raw = data as Record<string, unknown>
    for (const key of ['count', 'affected', 'synced']) {
      const value = raw[key]
      if (typeof value === 'number' && Number.isFinite(value)) return Math.max(0, Math.floor(value))
    }
  }
  return 0
}

/** Only refine `http_error` into a specific business code; keep `status` / `reason` / `body` as-is */
export function mapFailure(result: CastboardFail, overrides: Partial<Record<number, CastboardErrorCode>>): CastboardFail {
  if (result.code !== 'http_error') return result
  const mapped = overrides[result.status]
  return mapped === undefined ? result : { ...result, code: mapped }
}

/** 400 refinement: if it mentions role, classify as role error; otherwise project input error (heuristic; risk noted in the docs) */
export function invalidBodyCode(result: CastboardFail): CastboardErrorCode {
  if (result.status !== 400) return result.code
  return /role/i.test(`${result.reason} ${result.field ?? ''}`) ? 'invalid_role' : 'invalid_project'
}

/** Unified "empty body not allowed" check (`PUT` must give at least one field) */
export function emptyBodyFail(where: string): CastboardFail {
  return castboardFail({
    status: 400,
    code: 'invalid_body',
    reason: `${where} 至少要给一个字段；空 body 只会拿到原样记录`,
  })
}
