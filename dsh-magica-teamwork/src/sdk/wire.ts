/**
 * Wire helpers: **all translations where "getting it wrong is a class of production failure" are done once, here** (INV-6/INV-9).
 *
 * Two places that must translate (violating them gets a server 400/500 or silently writes the wrong thing):
 *  1. `*Meta` accepts only a **JSON string** (passing an object → server `unknown_field` / type error);
 *  2. `dependsOn` is `TEXT` on the wire (JSON text, the server **does not parse**); on read it must normalize to `string[]`.
 *
 * There is also input validation: anything invalid returns `CastboardFail` (**zero requests**) and never throws.
 */

import { castboardLog } from './log.js'
import { castboardFail, type CastboardErrorCode, type CastboardFail } from './result.js'
import {
  CASTBOARD_ISSUE_ID_PATTERN,
  type CastboardIssue,
  type CastboardMetaInput,
} from './types.js'

/** Truncation length for `body` in a failure envelope */
export const CASTBOARD_BODY_LIMIT = 2048

/** Path-segment encoding */
export function seg(value: string | number): string {
  return encodeURIComponent(String(value))
}

/** Stringify without throwing (`JSON.stringify` throws on circular references / BigInt) */
export function safeJson(value: unknown): string {
  try {
    const text = JSON.stringify(value)
    if (text !== undefined) return text
  } catch {
    /* fallthrough */
  }
  try {
    return String(value)
  } catch {
    return '<unserializable>'
  }
}

/** Read the response body: returns an empty string on failure, without masking the original error (the caller uses it for `body`) */
export async function safeText(response: Response): Promise<string> {
  try {
    return await response.text()
  } catch {
    return ''
  }
}

/** Compress a server error response into one line (prefer `message` / `errorMessage`) */
export function describeHttpFailure(status: number, text: string): string {
  const raw = text.trim()
  if (raw === '') return `HTTP ${status}`
  try {
    const parsed = JSON.parse(raw) as { message?: unknown; errorMessage?: unknown; error?: unknown }
    const candidate = parsed.message ?? parsed.errorMessage ?? parsed.error
    if (typeof candidate === 'string' && candidate.trim() !== '') {
      return `HTTP ${status}：${candidate.trim()}`
    }
  } catch {
    /* Non-JSON: use the text directly */
  }
  const compact = raw.replace(/\s+/g, ' ')
  return `HTTP ${status}：${compact.length > 200 ? `${compact.slice(0, 200)}…` : compact}`
}

/** `*Meta` normalization: `null` preserved (clear semantics), strings as-is, objects/arrays serialized */
export function asMetaString(meta: CastboardMetaInput | null | undefined): string | null {
  if (meta === null || meta === undefined) return null
  if (typeof meta === 'string') return meta
  try {
    return JSON.stringify(meta)
  } catch {
    return null
  }
}

/** `dependsOn` on the wire: empty list → `null` (either **omit the field** or explicitly clear, caller's choice) */
export function asDependsOnString(dependsOn: readonly string[] | null | undefined): string | null {
  if (dependsOn === null || dependsOn === undefined) return null
  const ids = dependsOn.map((id) => id.trim()).filter((id) => id !== '')
  if (ids.length === 0) return null
  return JSON.stringify(ids)
}

function cleanDependsOnIds(raw: readonly unknown[]): string[] {
  const ids = raw
    .map((value) => (typeof value === 'string' ? value.trim() : ''))
    .filter((id) => id !== '')
  if (ids.length !== raw.length) {
    warnDependsOn('depends_on 里有非字符串或空值，已丢弃')
  }
  return ids
}

let dependsOnWarned = false

function warnDependsOn(message: string): void {
  if (dependsOnWarned) return
  dependsOnWarned = true
  // The server should not produce dirty data; if it does, warn only once and do not spam logs
  castboardLog('warn', 'depends-on', `读回 depends_on 时做了归一：${message}`)
}

/** `dependsOn` read-back: invalid JSON / non-array top level / empty → `[]` (INV-12) */
export function parseDependsOn(raw: unknown): string[] {
  if (raw === null || raw === undefined) return []
  if (Array.isArray(raw)) return cleanDependsOnIds(raw)
  if (typeof raw !== 'string') return []
  const text = raw.trim()
  if (text === '') return []
  try {
    const parsed: unknown = JSON.parse(text)
    if (!Array.isArray(parsed)) {
      warnDependsOn('JSON 顶层不是数组')
      return []
    }
    return cleanDependsOnIds(parsed)
  } catch {
    warnDependsOn('不是合法 JSON')
    return []
  }
}

/** Read-back normalization: only touch `dependsOn`, other fields as-is */
export function normalizeIssue(issue: CastboardIssue): CastboardIssue {
  if (issue === null || typeof issue !== 'object') return issue
  return { ...issue, dependsOn: parseDependsOn(issue.dependsOn) }
}

/** `permission`: `''` → `null` (the DB CHECK accepts only 3 values or NULL; D10) */
export function normalizePermission(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null
  return typeof value === 'string' ? value : null
}

/** `issueId` validation: returns `null` when valid, otherwise `400 invalid_issue_id` (zero requests, INV-5) */
export function checkIssueId(issueId: unknown, where: string): CastboardFail | null {
  if (typeof issueId !== 'string') {
    return castboardFail({
      status: 400,
      code: 'invalid_issue_id',
      reason: `${where} 的 issueId 必须是字符串（收到 ${safeJson(issueId)}）；issueId 是幂等键（1..100，不含控制字符），形状不一致会让同一次诉求在库里变成多条。`,
      field: 'issueId',
      value: safeJson(issueId),
    })
  }
  const trimmed = issueId.trim()
  if (trimmed === '' || trimmed.length !== issueId.length || !CASTBOARD_ISSUE_ID_PATTERN.test(issueId)) {
    return castboardFail({
      status: 400,
      code: 'invalid_issue_id',
      reason: `${where} 的 issueId 是幂等键（1..100，不含控制字符，不能有首尾空白）；收到 ${safeJson(issueId)}。形状不一致会让同一次诉求在库里变成多条。`,
      field: 'issueId',
      value: safeJson(issueId),
    })
  }
  return null
}

/** Primary key normalization: positive integer (number or numeric string) */
export function toPositiveIntId(
  value: number | string,
  field: string,
  code: CastboardErrorCode,
  label: string,
  hint: string,
): { ok: true; value: number } | { ok: false; fail: CastboardFail } {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isInteger(n) || n <= 0) {
    return {
      ok: false,
      fail: castboardFail({
        status: 400,
        code,
        reason: `${label} 必须是正整数${hint === '' ? '' : `；${hint}`}。收到 ${safeJson(value)}`,
        field,
        value: safeJson(value),
      }),
    }
  }
  return { ok: true, value: n }
}

export function toProjectId(
  value: number | string,
): { ok: true; value: number } | { ok: false; fail: CastboardFail } {
  return toPositiveIntId(value, 'projectId', 'invalid_project_id', 'projectId', '若手上是项目名，请先 project.list() 换成 id 再查成员')
}

export function toDeviceId(
  value: number | string,
): { ok: true; value: number } | { ok: false; fail: CastboardFail } {
  return toPositiveIntId(value, 'id', 'invalid_device_id', '设备 id', '若手上是 host/port，请先 teamwork.device.mine() 查出设备 id')
}

/** Account normalization: non-empty string (≤64, aligned with the DB) */
export function toAccount(
  value: unknown,
  field: string,
  hint: string,
): { ok: true; value: string } | { ok: false; fail: CastboardFail } {
  if (typeof value !== 'string' || value.trim() === '') {
    return {
      ok: false,
      fail: castboardFail({
        status: 400,
        code: 'invalid_user_id',
        reason: `${field} 必须是非空字符串${hint === '' ? '' : `；${hint}`}。收到 ${safeJson(value)}`,
        field,
        value: safeJson(value),
      }),
    }
  }
  const trimmed = value.trim()
  if (trimmed.length > 64) {
    return {
      ok: false,
      fail: castboardFail({
        status: 400,
        code: 'invalid_user_id',
        reason: `${field} 最多 64 个字符（DB 约束）。收到 ${trimmed.length} 个`,
        field,
        value: safeJson(value),
      }),
    }
  }
  return { ok: true, value: trimmed }
}

/** Source code normalization: `^[a-z]+(-[a-z]+)*$`, 1..64 (DB `ck_tw_source_code`) */
export function toSourceCode(
  value: unknown,
): { ok: true; value: string } | { ok: false; fail: CastboardFail } {
  const pattern = /^[a-z]+(-[a-z]+)*$/
  if (typeof value !== 'string' || !pattern.test(value) || value.length > 64) {
    return {
      ok: false,
      fail: castboardFail({
        status: 400,
        code: 'invalid_source_code',
        reason: `来源 code 必须匹配 ^[a-z]+(-[a-z]+)*$ 且 1..64 个字符（小写字母 + 单中划线）。收到 ${safeJson(value)}`,
        field: 'code',
        value: safeJson(value),
      }),
    }
  }
  return { ok: true, value }
}

/**
 * ISO-8601 local time validation for `assignedAt` / `commentAt`.
 * Accepts `YYYY-MM-DDTHH:mm:ss[.fff]` with a `Z` or without a timezone.
 */
export function toIsoLocal(
  value: unknown,
  field: string,
): { ok: true; value: string } | { ok: false; fail: CastboardFail } {
  const pattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})?$/
  if (typeof value !== 'string' || !pattern.test(value)) {
    return {
      ok: false,
      fail: castboardFail({
        status: 400,
        code: 'invalid_datetime',
        reason: `${field} 必须是 ISO-8601 时间（如 2025-06-16T10:12:30）。收到 ${safeJson(value)}`,
        field,
        value: safeJson(value),
      }),
    }
  }
  return { ok: true, value }
}

/**
 * Request body whitelist projection: keep only keys the protocol allows; `undefined` is dropped
 * (the server uses a strict schema; one extra key means 400 `unknown_field`, D26).
 */
export function pick<T extends Record<string, unknown>>(
  source: T | Record<string, unknown>,
  allowed: readonly string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of allowed) {
    const value = (source as Record<string, unknown>)[key]
    if (value === undefined) continue
    out[key] = value
  }
  return out
}

/** Output filename sanitization: take only the basename, replace Windows-invalid chars with `_`, block `.` / `..` */
export function safeFileName(raw: string, fallback: string): string {
  const base = raw.split(/[\\/]/).pop() ?? ''
  let name = base.replace(/[<>:"|?*\u0000-\u001f]/g, '_').trim()
  if (name === '' || name === '.' || name === '..') name = fallback
  return name.slice(0, 180)
}

/** Pagination parameter normalization (consistent with `api-design` §0.5; invalid values fall back instead of erroring) */
export function pageParams(query: { pageNum?: number; pageSize?: number } = {}): {
  pageNum: number
  pageSize: number
} {
  const pageNum = typeof query.pageNum === 'number' && Number.isFinite(query.pageNum) && query.pageNum >= 1
    ? Math.floor(query.pageNum)
    : 1
  const rawSize = typeof query.pageSize === 'number' && Number.isFinite(query.pageSize) ? Math.floor(query.pageSize) : 20
  const pageSize = rawSize < 1 ? 20 : rawSize > 200 ? 200 : rawSize
  return { pageNum, pageSize }
}

export type { CastboardMetaInput }
