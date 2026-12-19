/**
 * Result envelope: the carrier of the whole SDK's "never throw" contract.
 *
 * Three fields with distinct jobs (do not mix):
 *   status  = what happened at the HTTP layer (0 = local or network layer)
 *   code    = how I should handle it (machine-readable)
 *   reason  = a short human-readable phrase for direct display
 *
 * Docs: `docs/design/castboard-sdk-design.zh.md` §6
 */

/** Known reason codes (server `code` is passed through as-is; unknown codes are covered by `(string & {})`) */
export type KnownCastboardErrorCode =
  // ── Wire format / local validation ──────────────────────
  | 'invalid_issue_id'
  | 'invalid_project_id'
  | 'invalid_device_id'
  | 'invalid_user_id'
  | 'invalid_body'
  | 'invalid_role'
  | 'invalid_meta'
  | 'invalid_datetime'
  | 'invalid_attachment'
  | 'invalid_path'
  | 'invalid_host'
  // ── Transport ───────────────────────────────────────────
  | 'http_error'
  | 'network_error'
  | 'timeout'
  | 'internal_error'
  // ── Session ─────────────────────────────────────────────
  | 'login_required'
  | 'auth_refresh_failed'
  | 'auth_exchange_missing'
  | 'token_unavailable'
  | 'credential_missing'
  | 'credential_corrupt'
  | 'credential_busy'
  | 'credential_key_invalid'
  // ── Capability ──────────────────────────────────────────
  | 'incompatible_server'
  | 'unsupported'
  // ── Composite-layer semantics ───────────────────────────
  | 'read_back_failed'
  | 'update_rejected'
  // ── Protocol error codes (`src/server/errors.ts`) ───────
  | 'invalid_request'
  | 'unknown_field'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'not_supported'
  | 'rate_limited'
  | 'status_conflict'
  | 'invalid_title'
  | 'invalid_description'
  | 'invalid_content'
  | 'invalid_status'
  | 'invalid_urgency'
  | 'invalid_permission'
  | 'invalid_visibility'
  | 'invalid_project_name'
  | 'invalid_source_code'
  | 'invalid_file_id'
  | 'invalid_file_name'
  | 'sha256_mismatch'
  | 'payload_too_large'
  | 'unsupported_media_type'
  | 'project_not_found'
  | 'issue_not_found'
  | 'account_not_found'
  | 'member_not_found'
  | 'device_not_found'
  | 'source_not_found'
  | 'file_not_found'
  | 'project_archived'
  | 'project_name_exists'
  | 'project_has_issues'
  | 'project_member_limit'
  | 'cannot_shrink_to_private'
  | 'cannot_publish'
  | 'owner_role_not_assignable'
  | 'owner_role_immutable'
  | 'owner_cannot_be_removed'
  | 'owner_must_be_leader'
  | 'owner_transfer_forbidden'
  | 'not_project_member'
  | 'public_project_requires_leader'
  | 'account_exists'
  | 'registration_closed'
  | 'invalid_credentials'
  | 'same_password'
  | 'weak_password'
  | 'invalid_password'
  | 'invalid_password_encoding'
  | 'invalid_account_id'
  | 'last_administrator'
  | 'owner_of_public_projects'
  | 'invalid_workspace_shape'
  | 'invalid_type'
  | 'token_expired'
  | 'token_exp_too_long'
  | 'token_account_mismatch'
  | 'account_disabled'

/** Failure reason code: known codes + any new server code (does not block forward compatibility) */
export type CastboardErrorCode = KnownCastboardErrorCode | (string & {})

/** Full set of known codes (for tests and doc reconciliation) */
export const CASTBOARD_ERROR_CODES: readonly KnownCastboardErrorCode[] = [
  'invalid_issue_id', 'invalid_project_id', 'invalid_device_id', 'invalid_user_id', 'invalid_body',
  'invalid_role', 'invalid_meta', 'invalid_datetime', 'invalid_attachment', 'invalid_path', 'invalid_host',
  'http_error', 'network_error', 'timeout', 'internal_error',
  'login_required', 'token_unavailable', 'credential_missing', 'credential_corrupt', 'credential_busy',
  'credential_key_invalid', 'incompatible_server', 'unsupported', 'read_back_failed', 'update_rejected',
  'invalid_request', 'unknown_field', 'forbidden', 'not_found', 'conflict', 'not_supported', 'rate_limited',
  'status_conflict', 'invalid_title', 'invalid_description', 'invalid_content', 'invalid_status',
  'invalid_urgency', 'invalid_permission', 'invalid_visibility', 'invalid_project_name', 'invalid_source_code',
  'invalid_file_id', 'invalid_file_name', 'sha256_mismatch', 'payload_too_large', 'unsupported_media_type',
  'project_not_found', 'issue_not_found', 'account_not_found', 'member_not_found', 'device_not_found',
  'source_not_found', 'file_not_found', 'project_archived', 'project_name_exists', 'project_has_issues',
  'project_member_limit', 'cannot_shrink_to_private', 'cannot_publish', 'owner_role_not_assignable',
  'owner_role_immutable', 'owner_cannot_be_removed', 'owner_must_be_leader', 'owner_transfer_forbidden',
  'not_project_member', 'public_project_requires_leader', 'account_exists', 'registration_closed',
  'invalid_credentials', 'same_password', 'weak_password', 'invalid_password',
  'invalid_password_encoding', 'invalid_account_id', 'last_administrator', 'owner_of_public_projects',
  'invalid_workspace_shape', 'invalid_type', 'token_expired', 'token_exp_too_long', 'token_account_mismatch',
  'account_disabled',
]

/** Success envelope */
export interface CastboardOk<T> {
  ok: true
  status: number
  data: T
}

/** Failure envelope */
export interface CastboardFail {
  ok: false
  /** HTTP status code; local validation failure uses 400, network-layer failure uses 0 */
  status: number
  code: CastboardErrorCode
  /** Human-readable text; may include the server message */
  reason: string
  /** Field name when input validation fails */
  field?: string
  /** The offending value (`safeJson` rendering; avoids throwing on BigInt / circular structures) */
  value?: string
  method?: string
  path?: string
  /** Raw server response, truncated to 2KB */
  body?: string
  /** Created issueId returned when "written but a later step failed" */
  created?: string[]
}

/** Discriminated union for the result envelope */
export type CastboardResult<T> = CastboardOk<T> | CastboardFail

export function castboardOk<T>(status: number, data: T): CastboardOk<T> {
  return { ok: true, status, data }
}

export function castboardFail(init: Omit<CastboardFail, 'ok'>): CastboardFail {
  return { ok: false, ...init }
}

export function isCastboardOk<T>(result: CastboardResult<T>): result is CastboardOk<T> {
  return result.ok
}

export function isCastboardFail<T>(result: CastboardResult<T>): result is CastboardFail {
  return !result.ok
}

/** Log string for a failure envelope (`code: reason`); logs and tool error text use it consistently */
export function describeCastboardFail(fail: CastboardFail): string {
  return `${fail.code}: ${fail.reason}`
}
