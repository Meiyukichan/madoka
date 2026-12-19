/**
 * Wire types: **aligned character-for-character with the DB columns and response projections in `src/server`** (camelCase).
 *
 * Three conventions (consistent with `docs/design/castboard-sdk-design.zh.md` §8):
 *  1. Every enum is the trio "union type + constant array + `is*()` guard"; values = the DB's CHECK constraints.
 *  2. Fields not in the DB are **not defined** here (`dshPatcherVersion` / member `dept` / member role `creator` are all excluded).
 *  3. Only two places differ between facade and DB: `dependsOn: string[]`↔`TEXT`, `permission: ''`↔`NULL`
 *     — all translated by `wire.ts`. Attachment identity (`targetType + targetId + role`) has the same name online/offline, no translation.
 */

// ────────────────────────────────────────────────────────────────────────────
// Enum families
// ────────────────────────────────────────────────────────────────────────────

/** Issue seven-value status (DB `ck_tw_issue_*`; the server **does not validate** transitions; the consumer decides) */
export type CastboardIssueStatus =
  | 'pending'
  | 'accepted'
  | 'routing'
  | 'running'
  | 'success'
  | 'failed'
  | 'abandoned'

export const CASTBOARD_ISSUE_STATUSES: readonly CastboardIssueStatus[] = [
  'pending',
  'accepted',
  'routing',
  'running',
  'success',
  'failed',
  'abandoned',
]

/** Terminal set (`abandoned` is also terminal) */
export const CASTBOARD_TERMINAL_ISSUE_STATUSES: readonly CastboardIssueStatus[] = [
  'success',
  'failed',
  'abandoned',
]

export function isCastboardIssueStatus(value: unknown): value is CastboardIssueStatus {
  return typeof value === 'string' && (CASTBOARD_ISSUE_STATUSES as readonly string[]).includes(value)
}

export function isCastboardTerminalStatus(status: string | null | undefined): boolean {
  return typeof status === 'string' && (CASTBOARD_TERMINAL_ISSUE_STATUSES as readonly string[]).includes(status)
}

/** Urgency (DB `ck_tw_issue_urgency`) */
export type CastboardUrgency = 'runtime' | 'direct' | 'urgent' | 'normal' | 'relaxed'

export const CASTBOARD_URGENCIES: readonly CastboardUrgency[] = ['runtime', 'direct', 'urgent', 'normal', 'relaxed']

export const CASTBOARD_DEFAULT_URGENCY: CastboardUrgency = 'normal'

export function isCastboardUrgency(value: unknown): value is CastboardUrgency {
  return typeof value === 'string' && (CASTBOARD_URGENCIES as readonly string[]).includes(value)
}

/** Execution permission (DB `ck_tw_issue_permission`; `null` = follow the local default) */
export type CastboardPermission = 'read-only' | 'workspace-write' | 'danger-full-access'

export const CASTBOARD_PERMISSIONS: readonly CastboardPermission[] = [
  'read-only',
  'workspace-write',
  'danger-full-access',
]

export function isCastboardPermission(value: unknown): value is CastboardPermission {
  return typeof value === 'string' && (CASTBOARD_PERMISSIONS as readonly string[]).includes(value)
}

/** Attachment target type (DB `ck_tw_attachment_target`): hangs on an issue or on a comment */
export type CastboardAttachmentTargetType = 'issue' | 'comment'

export const CASTBOARD_ATTACHMENT_TARGET_TYPES: readonly CastboardAttachmentTargetType[] = ['issue', 'comment']

export function isCastboardAttachmentTargetType(value: unknown): value is CastboardAttachmentTargetType {
  return value === 'issue' || value === 'comment'
}

/** Attachment role (DB `ck_tw_attachment_role`): provided by the assigner / delivered by the assignee */
export type CastboardAttachmentRole = 'assigner' | 'assignee'

export const CASTBOARD_ATTACHMENT_ROLES: readonly CastboardAttachmentRole[] = ['assigner', 'assignee']

export function isCastboardAttachmentRole(value: unknown): value is CastboardAttachmentRole {
  return value === 'assigner' || value === 'assignee'
}

/** Project lifecycle (DB `ck_tw_project_status`) */
export type CastboardProjectStatus = 'active' | 'archived'

export const CASTBOARD_PROJECT_STATUSES: readonly CastboardProjectStatus[] = ['active', 'archived']

export function isCastboardProjectStatus(value: unknown): value is CastboardProjectStatus {
  return value === 'active' || value === 'archived'
}

/** Project visibility (label only + private member limit) */
export type CastboardProjectVisibility = 'public' | 'private'

export const CASTBOARD_PROJECT_VISIBILITIES: readonly CastboardProjectVisibility[] = ['public', 'private']

export function isCastboardProjectVisibility(value: unknown): value is CastboardProjectVisibility {
  return value === 'public' || value === 'private'
}

/** Role within a project (DB `ck_tw_member_role`; `owner` is unique per project) */
export type CastboardMemberRole = 'owner' | 'manager' | 'member'

export const CASTBOARD_MEMBER_ROLES: readonly CastboardMemberRole[] = ['owner', 'manager', 'member']

export function isCastboardMemberRole(value: unknown): value is CastboardMemberRole {
  return typeof value === 'string' && (CASTBOARD_MEMBER_ROLES as readonly string[]).includes(value)
}

/** Grantable member roles (`owner` only via transfer) */
export type CastboardAssignableRole = 'manager' | 'member'

/** Device status (DB `ck_tw_device_status`) */
export type CastboardDeviceStatus = 'active' | 'inactive'

export function isCastboardDeviceStatus(value: unknown): value is CastboardDeviceStatus {
  return value === 'active' || value === 'inactive'
}

/** Global role (DB `ck_tw_account_role`) */
export type CastboardGlobalRole = 'administrator' | 'leader' | 'user'

export const CASTBOARD_GLOBAL_ROLES: readonly CastboardGlobalRole[] = ['administrator', 'leader', 'user']

export function isCastboardGlobalRole(value: unknown): value is CastboardGlobalRole {
  return typeof value === 'string' && (CASTBOARD_GLOBAL_ROLES as readonly string[]).includes(value)
}

/** Account status (DB `ck_tw_account_status`) */
export type CastboardAccountStatus = 'active' | 'disabled'

export function isCastboardAccountStatus(value: unknown): value is CastboardAccountStatus {
  return value === 'active' || value === 'disabled'
}

/** Workspace portrait granularity (DB `ck_tw_ws_type`) */
export type CastboardWorkspaceType = 'index' | 'portal'

export function isCastboardWorkspaceType(value: unknown): value is CastboardWorkspaceType {
  return value === 'index' || value === 'portal'
}

/** Comment side (no DB CHECK, free values; these two are the most common) */
export type CastboardCommentRole = 'assigner' | 'assignee'

export const CASTBOARD_COMMENT_ROLES: readonly CastboardCommentRole[] = ['assigner', 'assignee']

export function isCastboardCommentRole(value: unknown): value is CastboardCommentRole {
  return value === 'assigner' || value === 'assignee'
}

/** Comment author type (no DB CHECK) */
export type CastboardCommentAuthorType = 'user' | 'agent' | 'system'

export const CASTBOARD_COMMENT_AUTHOR_TYPES: readonly CastboardCommentAuthorType[] = ['user', 'agent', 'system']

export function isCastboardCommentAuthorType(value: unknown): value is CastboardCommentAuthorType {
  return value === 'user' || value === 'agent' || value === 'system'
}

/** Per-item failure reason for batch status updates (identical to the server's `reason`) */
export type CastboardStatusFailureReason =
  | 'issue_id_required'
  | 'invalid_status'
  | 'invalid_expected_status'
  | 'not_found'
  | 'status_conflict'
  | 'update_conflict'

export const CASTBOARD_STATUS_FAILURE_REASONS: readonly CastboardStatusFailureReason[] = [
  'issue_id_required',
  'invalid_status',
  'invalid_expected_status',
  'not_found',
  'status_conflict',
  'update_conflict',
]

/** Local platform (used by the composite layer's local checks) */
export type CastboardOs = 'windows' | 'linux'

// ────────────────────────────────────────────────────────────────────────────
// Constants
// ────────────────────────────────────────────────────────────────────────────

/**
 * `issueId` shape: **1..100, no control characters** (DB `ck_tw_issue_id_len`).
 * No UUID hard constraint — semantic keys like `dsh:<host>:<uuid5>` are valid business keys (D7).
 */
export const CASTBOARD_ISSUE_ID_PATTERN = /^(?=[\s\S]{1,100}$)[^\u0000-\u001f\u007f]+$/

/** `issueId` guard (does not trim; callers trim themselves; empty / whitespace-only is invalid) */
export function isCastboardIssueId(value: unknown): value is string {
  return typeof value === 'string' && value.trim() === value && CASTBOARD_ISSUE_ID_PATTERN.test(value)
}

/** Preset source channels (`source` is an open value; `self` only for legacy data compatibility) */
export const CASTBOARD_PRESET_SOURCES: readonly string[] = ['dsh', 'im']

export const CASTBOARD_DEFAULT_SOURCE = 'dsh'

/** Pagination defaults (`api-design` §0.5) */
export const CASTBOARD_TEAMWORK_DEFAULT_PAGE_NUM = 1
export const CASTBOARD_TEAMWORK_DEFAULT_PAGE_SIZE = 20
export const CASTBOARD_MAX_PAGE_SIZE = 200

// ────────────────────────────────────────────────────────────────────────────
// Entities (camelCase projections of DB columns)
// ────────────────────────────────────────────────────────────────────────────

/** `*Meta` input: if it is already JSON text, pass it through; objects/arrays are serialized */
export type CastboardMetaInput = string | Record<string, unknown> | unknown[]

/** Issue (22 fields); `dependsOn` is already normalized to `string[]` on read-back */
export interface CastboardIssue {
  id: number
  issueId: string
  projectId: number | null
  title: string
  detail: string | null
  assigner: string
  assignerTask: string | null
  assignerMeta: string | null
  cwd: string | null
  urgency: CastboardUrgency | (string & {})
  permission: CastboardPermission | '' | null
  assignee: string
  assigneeTask: string | null
  assigneeInstance: string | null
  assigneeMeta: string | null
  status: CastboardIssueStatus
  source: string
  sourceInstance: string | null
  dependsOn: string[]
  createdAt: string
  assignedAt: string | null
  updatedAt: string
}

/** Writable fields (`assigner`/`id`/`createdAt`/`updatedAt` excluded: identity comes from the token) */
export interface CastboardIssueInput {
  issueId?: string
  projectId?: number | null
  title?: string
  detail?: string | null
  assignerTask?: string | null
  assignerMeta?: CastboardMetaInput | null
  cwd?: string | null
  urgency?: CastboardUrgency
  permission?: CastboardPermission | '' | null
  assignee?: string
  assigneeTask?: string | null
  assigneeInstance?: string | null
  assigneeMeta?: CastboardMetaInput | null
  status?: CastboardIssueStatus
  source?: string
  sourceInstance?: string | null
  dependsOn?: readonly string[] | null
  assignedAt?: string | null
}

export interface CastboardIssueQuery {
  status?: CastboardIssueStatus
  source?: string
  projectId?: number
  keyword?: string
  /** raw's name (equivalent to `pageNum`) */
  page?: number
  pageNum?: number
  pageSize?: number
}

/** Issue pagination envelope; `page` and `pageNum` are always equal (D11) */
export interface CastboardIssuePage {
  total: number
  page: number
  pageNum: number
  pageSize: number
  items: CastboardIssue[]
}

export interface CastboardStatusUpdate {
  issueId: string
  status: CastboardIssueStatus
  expectedStatus?: CastboardIssueStatus
  assigneeTask?: string
  assigneeInstance?: string
  assigneeMeta?: CastboardMetaInput
  assignedAt?: string
}

export interface CastboardStatusFailure {
  issueId: string
  reason: CastboardStatusFailureReason | (string & {})
}

export interface CastboardStatusBatchResult {
  success: number
  failed: CastboardStatusFailure[]
}

export interface CastboardAttachment {
  id: number
  targetType: CastboardAttachmentTargetType
  targetId: string
  fileId: string
  fileName: string | null
  role: CastboardAttachmentRole
  description: string | null
  createdAt: string
  updatedAt: string
}

export interface CastboardAttachmentInput {
  targetType: CastboardAttachmentTargetType
  targetId: string
  fileId: string
  role: CastboardAttachmentRole
  fileName?: string
  description?: string
}

export interface CastboardComment {
  id: number
  commentId: string
  issueId: string
  author: string | null
  content: string
  commentRole: CastboardCommentRole | (string & {}) | null
  commentAuthorType: CastboardCommentAuthorType | (string & {}) | null
  commentAt: string
  createdAt: string
  updatedAt: string
}

export interface CastboardCommentInput {
  content: string
  commentId?: string
  commentAt?: string
  commentRole?: CastboardCommentRole | (string & {})
  commentAuthorType?: CastboardCommentAuthorType | (string & {})
}

export interface CastboardCommentIncrementQuery {
  sinceId?: number
  limit?: number
}

export interface CastboardCommentIncrement {
  items: CastboardComment[]
  nextSinceId: number
  hasMore: boolean
}

export interface CastboardSource {
  id: number
  code: string
  description: string | null
  pluginName: string | null
  createdAt: string
  updatedAt: string
}

export interface CastboardSourceInput {
  code: string
  description?: string
  pluginName?: string
}

export interface CastboardDeviceWorkspace {
  id: number
  accountId: string
  instance: string
  workspaceId: string | null
  cwd: string | null
  type: CastboardWorkspaceType
  detail: string
  createdAt: string
  updatedAt: string
}

export interface CastboardDeviceWorkspaceInput {
  instance: string
  type: CastboardWorkspaceType
  detail: string
  workspaceId?: string | null
  cwd?: string | null
}

export interface CastboardDeviceWorkspaceQuery {
  accountId?: string
  instance?: string
  workspaceId?: string
  cwd?: string
  cwdPrefix?: string
  type?: CastboardWorkspaceType
}

export interface CastboardDevice {
  id: number
  accountId: string
  host: string
  port: number
  os: string | null
  status: CastboardDeviceStatus | (string & {})
  lastActiveAt: string | null
  createdAt: string
  updatedAt: string
}

export interface CastboardDeviceInput {
  host: string
  port?: number
  os?: string
}

export interface CastboardProject {
  id: number
  name: string
  owner: string | null
  createdBy: string | null
  status: CastboardProjectStatus | (string & {})
  visibility: CastboardProjectVisibility | (string & {})
  description: string | null
  memberCount: number
  createdAt: string
  updatedAt: string
}

export interface CastboardProjectMember {
  id: number
  projectId: number
  accountId: string
  displayName: string | null
  role: CastboardMemberRole | (string & {})
  joinedAt: string
  updatedAt: string
}

export interface CastboardProjectDetail extends CastboardProject {
  members: CastboardProjectMember[]
}

/** Account summary used by the member selector. */
export interface CastboardAccountOption {
  accountId: string
  displayName: string | null
  globalRole: string
}

/** teamwork pagination envelope (`pageNum` naming; all paginated endpoints in this protocol use it) */
export interface CastboardTeamworkPage<T> {
  total: number
  pageNum: number
  pageSize: number
  items: T[]
}

/** teamwork project item = project (the two project endpoints in this protocol share a shape, no two sets) */
export type CastboardTeamworkProject = CastboardProject

export interface CastboardProjectPageQuery {
  pageNum?: number
  pageSize?: number
  keyword?: string
  includeArchived?: boolean
}

export interface CastboardDevicePageQuery {
  pageNum?: number
  pageSize?: number
}

export interface CastboardProjectCreateInput {
  name: string
  visibility?: CastboardProjectVisibility
  description?: string
}

export interface CastboardProjectUpdateInput {
  name?: string
  description?: string | null
  visibility?: CastboardProjectVisibility
  status?: CastboardProjectStatus
}

export interface CastboardProjectMemberInput {
  accountId: string
  role?: CastboardAssignableRole
}

/** F1 upload result (the server stores no metadata table; returned only in the response) */
export interface CastboardFileInfo {
  fileId: string
  fileName: string
  size: number
  sha256: string
  createdAt: string
}

export interface CastboardAccount {
  accountId: string
  displayName: string | null
  globalRole: CastboardGlobalRole
  status: CastboardAccountStatus
  lastLoginAt: string | null
  createdAt: string
  updatedAt: string
}

export interface CastboardAuthSession {
  account: CastboardAccount
  accountToken: string
  ttlSeconds: number
}

export interface CastboardHealth {
  ok: boolean
  version: string
  pid: number
  uptimeMs: number
  startedAt: string
  serverTime: string
  db: { path: string; userVersion: number; journalMode: string }
  authCache: { size: number; hits: number; misses: number; ttlMs: number }
}

export interface CastboardVersion {
  protocol: string
  name: string
  version: string
  dshEngine?: string
  node?: string
  endpoints: string[]
}
