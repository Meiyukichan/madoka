/**
 * Composite layer: **24 semantic methods + 1 extension (E1)**. This is the layer the collaboration plugin actually calls.
 *
 * Three-layer discipline (boundary with the atomic layer):
 *  1. Each method only "assembles endpoints once in a fixed order"; **no internal sleep / no retry-until-success / no waiting for remote changes** (D20);
 *  2. Validation first: anything decidable locally returns an envelope with **zero requests**;
 *  3. Failure semantics must be judgeable: `status_conflict` (do not retry) / `update_rejected` (check failed[]) /
 *     `read_back_failed` (already written, carries `created`).
 *
 * One-to-one with raw's 24 methods; differences are recorded item by item in `docs/design/castboard-sdk-design.zh.md` §14.
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join, basename } from 'node:path'

import type { CastboardClient } from './client.js'
import { castboardFail, castboardOk, type CastboardErrorCode, type CastboardFail, type CastboardResult } from './result.js'
import {
  isCastboardAttachmentRole,
  isCastboardIssueStatus,
  isCastboardPermission,
  isCastboardUrgency,
  type CastboardAttachment,
  type CastboardAttachmentInput,
  type CastboardAttachmentRole,
  type CastboardComment,
  type CastboardCommentAuthorType,
  type CastboardCommentIncrement,
  type CastboardCommentIncrementQuery,
  type CastboardCommentRole,
  type CastboardDevice,
  type CastboardDeviceWorkspace,
  type CastboardIssue,
  type CastboardIssueInput,
  type CastboardIssueStatus,
  type CastboardOs,
  type CastboardPermission,
  type CastboardProject,
  type CastboardProjectMember,
  type CastboardSource,
  type CastboardSourceInput,
  type CastboardStatusFailure,
  type CastboardUrgency,
} from './types.js'
import { checkIssueId, toIsoLocal, toSourceCode } from './wire.js'
import { teamworkDefaultDevice, teamworkInstanceName, teamworkUserId } from './env.js'
import { mapLimit } from './net.js'

// ────────────────────────────────────────────────────────────────────────────
// Types (aligned with raw's composite-layer shapes; see design doc §10.2)
// ────────────────────────────────────────────────────────────────────────────

export interface CastboardProjectMemberQuery {
  /** `true` = keep only roles that can dispatch work (owner / manager) */
  manager?: boolean
}

export interface CastboardMyInstanceIssuesOptions {
  status?: CastboardIssueStatus
  pageSize?: number
  maxPages?: number
  os?: CastboardOs
  instance?: string
  userId?: string
}

export interface CastboardMyInstanceIssues {
  instance: string
  userId: string
  os: CastboardOs
  scanned: number
  pages: number
  truncated: boolean
  items: CastboardIssue[]
  unclaimed: CastboardIssue[]
  otherInstance: CastboardIssue[]
}

/** Attachment spec: a path string, or an object with role/description (default role `assigner` at creation) */
export type CastboardIssueAttachmentSpec = string | { path: string; role?: CastboardAttachmentRole; description?: string }

export interface CastboardIssueCreateInput {
  issueId?: string
  /** Top level takes precedence; falls back to `assignerMeta.title` (D9) */
  title?: string
  detail?: string
  /** Legacy API compatibility: **must equal the current logged-in account** (D18) */
  assigner?: string
  assignee: string
  /** Target instance `ip:port` (which machine to dispatch to; raw's create input includes it) */
  assigneeInstance?: string
  assignerTask?: string
  assignerMeta?: string | Record<string, unknown> | unknown[]
  cwd?: string
  urgency?: CastboardUrgency
  permission?: CastboardPermission | '' | null
  projectId?: number
  source?: string
  sourceInstance?: string
  dependsOn?: readonly string[] | null
  attachments?: readonly CastboardIssueAttachmentSpec[]
  /** When hitting an existing `issueId`: default `skip` (read once, skip if consistent, D13) */
  onExist?: 'skip' | 'overwrite'
}

export interface CastboardIssueCreateResult {
  issue: CastboardIssue
  attachments: CastboardAttachmentInput[]
  /** `true` = an existing record was hit and skipped (`onExist:'skip'`) */
  skipped: boolean
}

export interface CastboardIssueCreateManyResult {
  issues: CastboardIssue[]
  attachments: CastboardAttachmentInput[]
  skipped: string[]
}

export interface CastboardIssueUpdateStatusInput {
  issueId: string
  status: CastboardIssueStatus
  expectedStatus?: CastboardIssueStatus
  assigneeTask?: string
  assigneeInstance?: string
  assigneeMeta?: string | Record<string, unknown> | unknown[]
  assignedAt?: string
}

export interface CastboardIssueClaimResult {
  claimed: string[]
  failed: CastboardStatusFailure[]
  issues: CastboardIssue[]
}

export interface CastboardIssueAbandonResult {
  abandoned: string[]
  failed: CastboardStatusFailure[]
}

export interface CastboardIssueRoutingResult {
  routed: string[]
  failed: CastboardStatusFailure[]
}

export interface CastboardIssueFinalizeInput {
  status: 'success' | 'failed'
  assigneeMeta: string | Record<string, unknown> | unknown[]
  assigneeTask?: string
  attachments?: readonly CastboardIssueAttachmentSpec[]
}

export interface CastboardIssueFinalizeResult {
  issue: CastboardIssue
  attachments: CastboardAttachmentInput[]
}

export interface CastboardIssueRoutedInput {
  assigneeTask: string
  cwd: string
  assignerMeta: string | Record<string, unknown> | unknown[]
  urgency?: CastboardUrgency
  permission?: CastboardPermission
  assignedAt?: string
}

export interface CastboardIssueAttachmentDownloadItem {
  attachment: CastboardAttachment
  path: string
  size: number
}

export interface CastboardIssueAttachmentDownloadFailure {
  fileId: string
  fileName: string
  code: CastboardErrorCode
  reason: string
}

export interface CastboardIssueAttachmentDownloadResult {
  outputDir: string
  downloaded: CastboardIssueAttachmentDownloadItem[]
  failed: CastboardIssueAttachmentDownloadFailure[]
}

export interface CastboardIssueAttachmentDownloadOptions {
  role?: CastboardAttachmentRole
}

export interface CastboardIssueCommentInput {
  commentId: string
  content: string
  commentAt?: string
  commentRole?: CastboardCommentRole | (string & {})
  commentAuthorType?: CastboardCommentAuthorType | (string & {})
}

export interface CastboardIssueCommentFailure {
  index: number
  content: string
  code: CastboardErrorCode
  reason: string
}

export interface CastboardIssueAddCommentsResult {
  issueId: string
  written: number
  failed: CastboardIssueCommentFailure[]
}

export interface CastboardWorkspaceIndexInput {
  detail: string
  userId?: string
  instance?: string
}

export interface CastboardWorkspacePortalInput {
  workspaceId: string
  cwd: string
  detail: string
  userId?: string
  instance?: string
}

export interface CastboardWorkspacePortalQuery {
  workspaceId: string
  instance: string
  userId?: string
}

/** E1 (protocol extension): batch status query for dependency gating */
export interface CastboardIssueStatusesQuery {
  issueIds: readonly string[]
  /** Concurrency cap, default 4 (the base gate is also 4) */
  concurrency?: number
}

export type CastboardIssueStatuses = Record<string, CastboardIssueStatus | null>

/** ISO-8601 validation for dependency gating (the server only stores without validating format; block here first) */
const ISO_LOCAL_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})?$/

// ────────────────────────────────────────────────────────────────────────────
// Internal helpers
// ────────────────────────────────────────────────────────────────────────────

/** Unexpected exception fallback: fold into `status:0 / internal_error`; never let a reject escape */
export async function guard<T>(name: string, fn: () => Promise<CastboardResult<T>>): Promise<CastboardResult<T>> {
  try {
    return await fn()
  } catch (err) {
    return castboardFail({
      status: 0,
      code: 'internal_error',
      reason: `${name} 未预期异常：${(err as Error).message}`,
    })
  }
}

/** Validate title/detail inside `*Meta` (the fallback source for D9) */
function metaTitleDetail(meta: unknown): { title?: string; detail?: string } {
  if (meta === null || meta === undefined) return {}
  if (typeof meta === 'string') {
    try {
      return metaTitleDetail(JSON.parse(meta) as unknown)
    } catch {
      return {}
    }
  }
  if (typeof meta !== 'object' || Array.isArray(meta)) return {}
  const raw = meta as Record<string, unknown>
  return {
    ...(typeof raw['title'] === 'string' ? { title: raw['title'] } : {}),
    ...(typeof raw['detail'] === 'string' ? { detail: raw['detail'] } : {}),
  }
}

/** Read attachment from disk: reject 0-byte (the server returns 400); return uploadable bytes and filename */
async function readAttachmentFile(path: string): Promise<{ name: string; bytes: Uint8Array } | { fail: CastboardFail }> {
  try {
    const info = await stat(path)
    if (info.isDirectory()) {
      return {
        fail: castboardFail({ status: 400, code: 'invalid_attachment', reason: `附件是目录，不能上传：${path}`, field: 'attachments' }),
      }
    }
    if (info.size === 0) {
      return {
        fail: castboardFail({
          status: 400,
          code: 'invalid_attachment',
          reason: `附件是 0 字节，会被服务端拒收：${path}`,
          field: 'attachments',
        }),
      }
    }
    const bytes = new Uint8Array(await readFile(path))
    return { name: basename(path), bytes }
  } catch (err) {
    return {
      fail: castboardFail({
        status: 400,
        code: 'invalid_attachment',
        reason: `附件读盘失败：${path}（${(err as Error).message}）`,
        field: 'attachments',
      }),
    }
  }
}

/** Output filename sanitization: take only the basename, replace Windows-invalid chars with `_`, block `.` / `..` */
function toSafeFileName(raw: string, fallback: string): string {
  const base = String(raw).split(/[\\/]/).pop() ?? ''
  const cleaned = base.replace(/[<>:"|?*\u0000-\u001f]/g, '_').trim()
  if (cleaned === '' || cleaned === '.' || cleaned === '..') return fallback
  return cleaned.slice(0, 180)
}

/** Default local platform */
function defaultOs(): CastboardOs {
  return process.platform === 'win32' ? 'windows' : 'linux'
}

/** E1 concurrency clamp */
function clampConcurrency(value: number | undefined): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : 4
  return n < 1 ? 1 : n > 8 ? 8 : n
}

// ────────────────────────────────────────────────────────────────────────────
// 1–4: queries
// ────────────────────────────────────────────────────────────────────────────

export async function queryMyProjects(client: CastboardClient): Promise<CastboardResult<CastboardProject[]>> {
  return guard('castboardMyProjects', () => client.project.list())
}

export async function queryProjectMembers(
  client: CastboardClient,
  projectId: number | string,
  options: CastboardProjectMemberQuery = {},
): Promise<CastboardResult<CastboardProjectMember[]>> {
  return guard('castboardProjectMembers', async () => {
    const result = await client.project.members(projectId)
    if (!result.ok) return result
    if (options.manager !== true) return result
    return castboardOk(
      result.status,
      result.data.filter((member) => member.role === 'owner' || member.role === 'manager'),
    )
  })
}

export async function queryUserDevices(client: CastboardClient, userId: string): Promise<CastboardResult<CastboardDevice[]>> {
  return guard('castboardUserDevices', () => client.device.list(userId))
}

export async function queryMyInstanceIssues(
  client: CastboardClient,
  options: CastboardMyInstanceIssuesOptions = {},
): Promise<CastboardResult<CastboardMyInstanceIssues>> {
  return guard('castboardMyInstanceIssues', async () => {
    const userId = options.userId ?? client.userId ?? teamworkUserId()
    const instance = options.instance ?? client.instance ?? teamworkInstanceName()
    const os = options.os ?? client.os ?? defaultOs()
    if (userId === undefined || userId === '') {
      return castboardFail({
        status: 400,
        code: 'invalid_user_id',
        reason: 'castboardMyInstanceIssues 需要账号：client 没有登录，也没有显式传 userId',
      })
    }
    const pageSize = Math.min(200, Math.max(1, Math.floor(options.pageSize ?? 200)))
    const maxPages = Math.max(1, Math.floor(options.maxPages ?? 1000))

    const items: CastboardIssue[] = []
    const unclaimed: CastboardIssue[] = []
    const otherInstance: CastboardIssue[] = []
    let scanned = 0
    let pages = 0
    let truncated = false

    for (;;) {
      if (pages >= maxPages) {
        truncated = true
        break
      }
      const page = await client.issue.list({ status: options.status, pageNum: pages + 1, pageSize })
      if (!page.ok) return page
      pages += 1
      const batch = page.data.items
      scanned += batch.length
      for (const issue of batch) {
        if (issue.assignee !== userId) continue
        const sameInstance =
          os === 'windows'
            ? issue.assigneeInstance === instance || issue.assigneeInstance === null
            : issue.assigneeInstance === instance
        if (sameInstance) {
          items.push(issue)
          if (issue.status === 'pending' && issue.assigneeInstance === null) unclaimed.push(issue)
        } else {
          otherInstance.push(issue)
        }
      }
      if (batch.length === 0) break
      if (scanned >= page.data.total) break
      if (batch.length < pageSize) break
    }

    return castboardOk(200, {
      instance,
      userId,
      os,
      scanned,
      pages,
      truncated,
      items,
      unclaimed,
      otherInstance,
    })
  })
}

// ────────────────────────────────────────────────────────────────────────────
// 5: create (single / batch)
// ────────────────────────────────────────────────────────────────────────────

interface NormalizedCreate {
  issueId: string
  input: CastboardIssueInput
  attachments: readonly CastboardIssueAttachmentSpec[]
  onExist: 'skip' | 'overwrite'
  /** `true` = issueId was generated locally (cannot collide with an existing record; saves a GET) */
  generated: boolean
}

function validateCreateInput(
  raw: CastboardIssueCreateInput,
  index: number,
  currentAccountId: string | null,
): { ok: true; value: NormalizedCreate } | { ok: false; fail: CastboardFail } {
  const where = index < 0 ? 'issueCreate' : `issueCreateMany[${index}]`
  const meta = metaTitleDetail(raw.assignerMeta)
  const title = typeof raw.title === 'string' && raw.title.trim() !== '' ? raw.title : meta.title
  if (title === undefined || title.trim() === '') {
    return {
      ok: false,
      fail: castboardFail({
        status: 400,
        code: 'invalid_request',
        reason: `issueCreate 的 title 必填（可用顶层 title，或 assignerMeta.title）`,
        field: 'title',
      }),
    }
  }
  if (title.length > 200) {
    return { ok: false, fail: castboardFail({ status: 400, code: 'invalid_title', reason: 'title 最多 200 个字符', field: 'title' }) }
  }
  const assignee = typeof raw.assignee === 'string' ? raw.assignee.trim() : ''
  if (assignee === '') {
    return {
      ok: false,
      fail: castboardFail({
        status: 400,
        code: 'invalid_request',
        reason: 'issueCreate 的 assignee 必填（责任人账号）',
        field: 'assignee',
      }),
    }
  }
  if (raw.assigner !== undefined && currentAccountId !== null && raw.assigner !== currentAccountId) {
    return {
      ok: false,
      fail: castboardFail({
        status: 400,
        code: 'invalid_body',
        reason: `issueCreate 的 assigner 恒为当前登录账号（本协议身份只来自 token），收到 ${raw.assigner}`,
        field: 'assigner',
      }),
    }
  }
  if (raw.urgency !== undefined && !isCastboardUrgency(raw.urgency)) {
    return { ok: false, fail: castboardFail({ status: 400, code: 'invalid_urgency', reason: 'urgency 取值不合法', field: 'urgency' }) }
  }
  if (raw.permission !== undefined && raw.permission !== '' && raw.permission !== null && !isCastboardPermission(raw.permission)) {
    return { ok: false, fail: castboardFail({ status: 400, code: 'invalid_permission', reason: 'permission 取值不合法', field: 'permission' }) }
  }
  if (raw.cwd !== undefined && raw.cwd !== null && raw.cwd.length > 500) {
    return {
      ok: false,
      fail: castboardFail({ status: 400, code: 'invalid_request', reason: 'issueCreate 的 cwd 最多 500 个字符', field: 'cwd' }),
    }
  }
  if (raw.source !== undefined) {
    const code = toSourceCode(raw.source)
    if (!code.ok) return { ok: false, fail: code.fail }
  }
  const issueId = raw.issueId ?? randomUUID()
  const checked = checkIssueId(issueId, where)
  if (checked !== null) return { ok: false, fail: checked }

  const input: CastboardIssueInput = {
    issueId,
    title,
    ...(raw.detail === undefined ? (meta.detail === undefined ? {} : { detail: meta.detail }) : { detail: raw.detail }),
    assignee,
    ...(raw.projectId === undefined ? {} : { projectId: raw.projectId }),
    ...(raw.cwd === undefined ? {} : { cwd: raw.cwd }),
    ...(raw.urgency === undefined ? {} : { urgency: raw.urgency }),
    ...(raw.permission === undefined ? {} : { permission: raw.permission }),
    ...(raw.source === undefined ? {} : { source: raw.source }),
    ...(raw.sourceInstance === undefined ? {} : { sourceInstance: raw.sourceInstance }),
    ...(raw.assigneeInstance === undefined ? {} : { assigneeInstance: raw.assigneeInstance }),
    ...(raw.assignerTask === undefined ? {} : { assignerTask: raw.assignerTask }),
    ...(raw.assignerMeta === undefined ? {} : { assignerMeta: raw.assignerMeta }),
    ...(raw.dependsOn === undefined ? {} : { dependsOn: raw.dependsOn }),
    // Reject status / assignedAt / assigneeTask: the protocol does not let the caller set them at creation
  }
  return {
    ok: true,
    value: {
      issueId,
      input,
      attachments: raw.attachments ?? [],
      onExist: raw.onExist ?? 'skip',
      generated: raw.issueId === undefined,
    },
  }
}

/** Source dictionary self-heal: if the given code does not exist, register once and read back */
async function ensureSource(client: CastboardClient, code: string): Promise<CastboardResult<CastboardSource>> {
  const listed = await client.issue.source.list(code)
  if (!listed.ok) return listed
  const hit = listed.data.find((item) => item.code === code)
  if (hit !== undefined) return castboardOk(listed.status, hit)
  const registered = await client.issue.source.register([{ code }])
  if (!registered.ok) return registered
  const again = await client.issue.source.list(code)
  if (!again.ok) return again
  const created = again.data.find((item) => item.code === code)
  if (created === undefined) {
    return castboardFail({
      status: 200,
      code: 'read_back_failed',
      reason: `来源 ${code} 注册后仍读不到`,
    })
  }
  return castboardOk(200, created)
}

export async function issueCreateMany(
  client: CastboardClient,
  inputs: readonly CastboardIssueCreateInput[],
): Promise<CastboardResult<CastboardIssueCreateManyResult>> {
  return guard('issueCreateMany', async () => {
    if (inputs.length === 0) return castboardOk(200, { issues: [], attachments: [], skipped: [] })

    // ① Local validation: if any item is invalid → send nothing for the whole batch
    const normalized: NormalizedCreate[] = []
    for (const [index, raw] of inputs.entries()) {
      const checked = validateCreateInput(raw, index, client.accountId)
      if (!checked.ok) return checked.fail
      normalized.push(checked.value)
    }

    // ② Existing issueId collision: skip by default (D13: C1's upsert resets status to pending).
    //    A locally generated issueId cannot already exist, saving one GET.
    const skipped: string[] = []
    const toSubmit: NormalizedCreate[] = []
    for (const item of normalized) {
      if (item.generated || item.onExist === 'overwrite') {
        toSubmit.push(item)
        continue
      }
      const existing = await client.issue.get(item.issueId)
      if (existing.ok) {
        skipped.push(item.issueId)
        continue
      }
      toSubmit.push(item)
    }

    // ③ Source dictionary (deduplicate, then ensure each)
    const sources = [...new Set(normalized.map((item) => item.input.source).filter((code): code is string => typeof code === 'string'))]
    for (const code of sources) {
      const ensured = await ensureSource(client, code)
      if (!ensured.ok) return ensured
    }

    // ④ Upload attachments first (upload before create, avoiding "issue exists but references a nonexistent file")
    const uploaded: { issueId: string; attachment: CastboardAttachmentInput }[] = []
    for (const item of toSubmit) {
      for (const spec of item.attachments) {
        const path = typeof spec === 'string' ? spec : spec.path
        const role: CastboardAttachmentRole = typeof spec === 'string' ? 'assigner' : (spec.role ?? 'assigner')
        const description = typeof spec === 'string' ? undefined : spec.description
        const read = await readAttachmentFile(path)
        if ('fail' in read) return read.fail
        const up = await client.file.upload({ name: read.name, data: read.bytes })
        if (!up.ok) return up
        uploaded.push({
          issueId: item.issueId,
          attachment: {
            targetType: 'issue',
            targetId: item.issueId,
            fileId: up.data.fileId,
            fileName: up.data.fileName,
            role,
            ...(description === undefined ? {} : { description }),
          },
        })
      }
    }

    // ⑤ Submit (only the non-skipped ones)
    const submitted = toSubmit.length === 0 ? castboardOk(200, [] as string[]) : await client.issue.submit(toSubmit.map((item) => item.input))
    if (!submitted.ok) return submitted
    const createdIds = submitted.data

    // ⑥ Attach relations
    if (uploaded.length > 0) {
      const attached = await client.issue.attachment.add(uploaded.map((item) => item.attachment))
      if (!attached.ok) {
        return castboardFail({
          status: attached.status,
          code: 'read_back_failed',
          reason: `issue 已创建但附件关联失败：${attached.code}: ${attached.reason}`,
          body: attached.body,
          created: [...createdIds, ...skipped],
        })
      }
    }

    // ⑦ Read back full records
    const issues: CastboardIssue[] = []
    for (const issueId of createdIds) {
      const got = await client.issue.get(issueId)
      if (!got.ok) {
        return castboardFail({
          status: got.status,
          code: 'read_back_failed',
          reason: `issue 已创建但读回失败：${got.code}: ${got.reason}`,
          created: createdIds,
        })
      }
      issues.push(got.data)
    }

    // Also read back the skipped ones (the caller should receive complete records)
    for (const issueId of skipped) {
      const got = await client.issue.get(issueId)
      if (got.ok) issues.push(got.data)
    }
    if (issues.length === 0 && createdIds.length === 0 && skipped.length > 0) {
      return castboardFail({ status: 200, code: 'read_back_failed', reason: 'issueCreate 提交成功但没拿到创建后的记录（服务端返回空数组）' })
    }

    return castboardOk(200, { issues, attachments: uploaded.map((item) => item.attachment), skipped })
  })
}

export async function issueCreate(
  client: CastboardClient,
  input: CastboardIssueCreateInput,
): Promise<CastboardResult<CastboardIssueCreateResult>> {
  return guard('issueCreate', async () => {
    const result = await issueCreateMany(client, [input])
    if (!result.ok) return result
    const issue = result.data.issues[0]
    if (issue === undefined) {
      return castboardFail({
        status: 200,
        code: 'read_back_failed',
        reason: 'issueCreate 提交成功但没拿到创建后的记录（服务端返回空数组）',
      })
    }
    return castboardOk(200, {
      issue,
      attachments: result.data.attachments,
      skipped: result.data.skipped.includes(issue.issueId),
    })
  })
}

// ────────────────────────────────────────────────────────────────────────────
// 6–9: status transitions
// ────────────────────────────────────────────────────────────────────────────

export async function issueUpdateStatus(
  client: CastboardClient,
  input: CastboardIssueUpdateStatusInput,
): Promise<CastboardResult<CastboardIssue>> {
  return guard('issueUpdateStatus', async () => {
    const checked = checkIssueId(input.issueId, 'issueUpdateStatus')
    if (checked !== null) return checked
    if (!isCastboardIssueStatus(input.status)) {
      return castboardFail({
        status: 400,
        code: 'invalid_status',
        reason: 'status 必须是 pending / accepted / routing / running / success / failed / abandoned',
        field: 'status',
      })
    }
    if (input.expectedStatus !== undefined && !isCastboardIssueStatus(input.expectedStatus)) {
      return castboardFail({ status: 400, code: 'invalid_status', reason: 'expectedStatus 取值不合法', field: 'expectedStatus' })
    }
    if (input.assignedAt !== undefined && !ISO_LOCAL_DATETIME.test(input.assignedAt)) {
      return castboardFail({
        status: 400,
        code: 'invalid_datetime',
        reason: 'issueUpdateStatus 的 assignedAt 必须是 ISO-8601 时间（如 2025-06-16T10:12:30）',
        field: 'assignedAt',
      })
    }
    const updated = await client.issue.updateStatuses([
      {
        issueId: input.issueId,
        status: input.status,
        ...(input.expectedStatus === undefined ? {} : { expectedStatus: input.expectedStatus }),
        ...(input.assigneeTask === undefined ? {} : { assigneeTask: input.assigneeTask }),
        ...(input.assigneeInstance === undefined ? {} : { assigneeInstance: input.assigneeInstance }),
        ...(input.assigneeMeta === undefined ? {} : { assigneeMeta: input.assigneeMeta }),
        ...(input.assignedAt === undefined ? {} : { assignedAt: input.assignedAt }),
      },
    ])
    if (!updated.ok) return updated
    if (updated.data.failed.length > 0) {
      const failure = updated.data.failed[0]!
      return castboardFail({
        status: updated.status,
        code: 'update_rejected',
        reason: `issueUpdateStatus 被拒（${failure.reason}）`,
        field: 'issueId',
      })
    }
    return client.issue.get(input.issueId)
  })
}

export async function issueClaim(client: CastboardClient, issueIds: readonly string[]): Promise<CastboardResult<CastboardIssueClaimResult>> {
  return guard('issueClaim', async () => {
    if (issueIds.length === 0) return castboardOk(200, { claimed: [], failed: [], issues: [] })
    for (const [index, issueId] of issueIds.entries()) {
      const checked = checkIssueId(issueId, `issueClaim[${index}]`)
      if (checked !== null) return checked
    }
    const instance = client.instance ?? teamworkInstanceName()
    if (instance === '') {
      return castboardFail({
        status: 400,
        code: 'invalid_user_id',
        reason: '解析不到 instance（ip:port）：没传，也没解析到本机实例标识',
      })
    }
    const updated = await client.issue.updateStatuses(
      issueIds.map((issueId) => ({
        issueId,
        status: 'accepted' as const,
        expectedStatus: 'pending' as const,
        assigneeInstance: instance,
      })),
    )
    if (!updated.ok) return updated
    const failedIds = new Set(updated.data.failed.map((item) => item.issueId))
    const claimed = issueIds.filter((issueId) => !failedIds.has(issueId))
    const issues: CastboardIssue[] = []
    for (const issueId of claimed) {
      const got = await client.issue.get(issueId)
      if (got.ok) issues.push(got.data)
    }
    return castboardOk(200, { claimed, failed: updated.data.failed, issues })
  })
}

export async function issueAbandon(client: CastboardClient, issueIds: readonly string[]): Promise<CastboardResult<CastboardIssueAbandonResult>> {
  return guard('issueAbandon', async () => {
    if (issueIds.length === 0) return castboardOk(200, { abandoned: [], failed: [] })
    for (const [index, issueId] of issueIds.entries()) {
      const checked = checkIssueId(issueId, `issueAbandon[${index}]`)
      if (checked !== null) return checked
    }
    const updated = await client.issue.updateStatuses(issueIds.map((issueId) => ({ issueId, status: 'abandoned' as const })))
    if (!updated.ok) return updated
    const failedIds = new Set(updated.data.failed.map((item) => item.issueId))
    return castboardOk(200, { abandoned: issueIds.filter((issueId) => !failedIds.has(issueId)), failed: updated.data.failed })
  })
}

export async function issueRouting(client: CastboardClient, issueIds: readonly string[]): Promise<CastboardResult<CastboardIssueRoutingResult>> {
  return guard('issueRouting', async () => {
    if (issueIds.length === 0) return castboardOk(200, { routed: [], failed: [] })
    for (const [index, issueId] of issueIds.entries()) {
      const checked = checkIssueId(issueId, `issueRouting[${index}]`)
      if (checked !== null) return checked
    }
    const assignedAt = new Date().toISOString()
    const updated = await client.issue.updateStatuses(
      issueIds.map((issueId) => ({ issueId, status: 'routing' as const, assignedAt })),
    )
    if (!updated.ok) return updated
    const failedIds = new Set(updated.data.failed.map((item) => item.issueId))
    return castboardOk(200, { routed: issueIds.filter((issueId) => !failedIds.has(issueId)), failed: updated.data.failed })
  })
}

export async function issueRunning(client: CastboardClient, issueId: string): Promise<CastboardResult<CastboardIssue>> {
  return guard('issueRunning', () => issueUpdateStatus(client, { issueId, status: 'running' }))
}

export async function issueFinalize(
  client: CastboardClient,
  issueId: string,
  input: CastboardIssueFinalizeInput,
): Promise<CastboardResult<CastboardIssueFinalizeResult>> {
  return guard('issueFinalize', async () => {
    const checked = checkIssueId(issueId, 'issueFinalize')
    if (checked !== null) return checked
    if (input.status !== 'success' && input.status !== 'failed') {
      return castboardFail({ status: 400, code: 'invalid_status', reason: 'issueFinalize 的 status 只能是 success / failed', field: 'status' })
    }
    if (input.assigneeMeta === undefined || input.assigneeMeta === null) {
      return castboardFail({
        status: 400,
        code: 'invalid_meta',
        reason: 'issueFinalize 的 assigneeMeta 必填（执行结果 JSON）',
        field: 'assigneeMeta',
      })
    }

    // ① Upload artifacts first (upload before changing status: once status changes it may be displayed, so artifacts must not be missing)
    const attachments: CastboardAttachmentInput[] = []
    for (const spec of input.attachments ?? []) {
      const path = typeof spec === 'string' ? spec : spec.path
      const description = typeof spec === 'string' ? undefined : spec.description
      const role: CastboardAttachmentRole = typeof spec === 'string' ? 'assignee' : (spec.role ?? 'assignee')
      const read = await readAttachmentFile(path)
      if ('fail' in read) return read.fail
      const up = await client.file.upload({ name: read.name, data: read.bytes })
      if (!up.ok) return up
      attachments.push({
        targetType: 'issue',
        targetId: issueId,
        fileId: up.data.fileId,
        fileName: up.data.fileName,
        role,
        ...(description === undefined ? {} : { description }),
      })
    }

    // ② Change status (on failure the whole item fails, status unchanged)
    const statusInput: CastboardIssueUpdateStatusInput = {
      issueId,
      status: input.status,
      assigneeMeta: input.assigneeMeta,
      assignedAt: new Date().toISOString(),
      ...(input.assigneeTask === undefined ? {} : { assigneeTask: input.assigneeTask }),
    }
    const updated = await issueUpdateStatus(client, statusInput)
    if (!updated.ok) return updated

    // ③ Attach artifacts
    if (attachments.length > 0) {
      const attached = await client.issue.attachment.add(attachments)
      if (!attached.ok) {
        return castboardFail({
          status: attached.status,
          code: 'read_back_failed',
          reason: `issue 状态已改但产物挂载失败：${attached.code}: ${attached.reason}`,
          created: [issueId],
        })
      }
    }

    // ④ Read back
    const got = await client.issue.get(issueId)
    if (!got.ok) {
      return castboardFail({
        status: got.status,
        code: 'read_back_failed',
        reason: `issue 已收尾但读回失败：${got.code}: ${got.reason}`,
        created: [issueId],
      })
    }
    return castboardOk(200, { issue: got.data, attachments })
  })
}

export async function issueRouted(
  client: CastboardClient,
  issueId: string,
  input: CastboardIssueRoutedInput,
): Promise<CastboardResult<CastboardIssue>> {
  return guard('issueRouted', async () => {
    const checked = checkIssueId(issueId, 'issueRouted')
    if (checked !== null) return checked
    if (typeof input.assigneeTask !== 'string' || input.assigneeTask.trim() === '') {
      return castboardFail({
        status: 400,
        code: 'invalid_request',
        reason: 'issueRouted 的 assigneeTask 必填（这个 issue 最终转成了哪个 task）',
        field: 'assigneeTask',
      })
    }
    if (typeof input.cwd !== 'string' || input.cwd.trim() === '' || input.cwd.length > 500) {
      return castboardFail({ status: 400, code: 'invalid_request', reason: 'issueRouted 的 cwd 必填（≤500）', field: 'cwd' })
    }
    if (input.urgency !== undefined && !isCastboardUrgency(input.urgency)) {
      return castboardFail({ status: 400, code: 'invalid_urgency', reason: 'urgency 取值不合法', field: 'urgency' })
    }
    if (input.permission !== undefined && !isCastboardPermission(input.permission)) {
      return castboardFail({
        status: 400,
        code: 'invalid_permission',
        reason: 'permission 必须是 read-only / workspace-write / danger-full-access',
        field: 'permission',
      })
    }
    if (input.assignerMeta === undefined || input.assignerMeta === null) {
      return castboardFail({
        status: 400,
        code: 'invalid_meta',
        reason: 'issueRouted 的 assignerMeta 必填（诉求内容 JSON）',
        field: 'assignerMeta',
      })
    }
    if (input.assignedAt !== undefined && !ISO_LOCAL_DATETIME.test(input.assignedAt)) {
      return castboardFail({
        status: 400,
        code: 'invalid_datetime',
        reason: 'issueRouted 的 assignedAt 必须是 ISO-8601 时间（如 2025-06-16T10:12:30）',
        field: 'assignedAt',
      })
    }

    // ① Status gate: only accepted / routing
    const current = await client.issue.get(issueId)
    if (!current.ok) return current
    if (current.data.status !== 'accepted' && current.data.status !== 'routing') {
      return castboardFail({
        status: 400,
        code: 'invalid_request',
        reason: `issueRouted 只能在 accepted / routing 状态下调用，当前 ${current.data.status}`,
        field: 'status',
      })
    }

    // ② Send only changed fields (this protocol's PUT is undefined→keep; no need for the old implementation's "refill original values")
    const patch: CastboardIssueInput = {
      assigneeTask: input.assigneeTask,
      cwd: input.cwd,
      assignerMeta: input.assignerMeta,
      ...(input.urgency === undefined ? {} : { urgency: input.urgency }),
      ...(input.permission === undefined ? {} : { permission: input.permission }),
      ...(input.assignedAt === undefined ? {} : { assignedAt: input.assignedAt }),
    }
    const replaced = await client.issue.replace(issueId, patch)
    if (!replaced.ok) return replaced
    return replaced
  })
}

// ────────────────────────────────────────────────────────────────────────────
// 10: source dictionary
// ────────────────────────────────────────────────────────────────────────────

export async function castboardIssueSources(client: CastboardClient, code?: string): Promise<CastboardResult<CastboardSource[]>> {
  return guard('castboardIssueSources', () => client.issue.source.list(code))
}

export async function castboardAddIssueSource(client: CastboardClient, input: CastboardSourceInput): Promise<CastboardResult<CastboardSource>> {
  return guard('castboardAddIssueSource', () => ensureSource(client, input.code))
}

// ────────────────────────────────────────────────────────────────────────────
// 11: attachment download
// ────────────────────────────────────────────────────────────────────────────

export async function castboardDownloadIssueAttachments(
  client: CastboardClient,
  issueId: string,
  outputDir: string,
  options: CastboardIssueAttachmentDownloadOptions = {},
): Promise<CastboardResult<CastboardIssueAttachmentDownloadResult>> {
  return guard('castboardDownloadIssueAttachments', async () => {
    const checked = checkIssueId(issueId, 'castboardDownloadIssueAttachments')
    if (checked !== null) return checked
    if (options.role !== undefined && !isCastboardAttachmentRole(options.role)) {
      return castboardFail({
        status: 400,
        code: 'invalid_role',
        reason: 'castboardDownloadIssueAttachments 的 role 只能是 assigner / assignee',
        field: 'role',
      })
    }
    // No role = both roles; use returned rows as-is (no type translation)
    const listed = await client.issue.attachment.list({
      targetType: 'issue',
      targetId: issueId,
      ...(options.role === undefined ? {} : { role: options.role }),
    })
    if (!listed.ok) return listed
    try {
      await mkdir(outputDir, { recursive: true })
    } catch (err) {
      return castboardFail({ status: 400, code: 'invalid_path', reason: `输出目录不合法：${outputDir}`, field: 'outputDir' })
    }

    const downloaded: CastboardIssueAttachmentDownloadItem[] = []
    const failed: CastboardIssueAttachmentDownloadFailure[] = []
    const usedNames = new Set<string>()

    for (const attachment of listed.data) {
      const got = await client.file.download(attachment.fileId)
      if (!got.ok) {
        failed.push({ fileId: attachment.fileId, fileName: attachment.fileName ?? attachment.fileId, code: got.code, reason: got.reason })
        continue
      }
      const fallback = attachment.fileId
      let name = toSafeFileName(attachment.fileName ?? fallback, fallback)
      if (usedNames.has(name)) {
        const dot = name.lastIndexOf('.')
        const stem = dot > 0 ? name.slice(0, dot) : name
        const ext = dot > 0 ? name.slice(dot) : ''
        let suffix = 2
        while (usedNames.has(`${stem}-${suffix}${ext}`)) suffix += 1
        name = `${stem}-${suffix}${ext}`
      }
      usedNames.add(name)
      const path = join(outputDir, name)
      try {
        await writeFile(path, got.data)
      } catch (err) {
        failed.push({
          fileId: attachment.fileId,
          fileName: name,
          code: 'invalid_path',
          reason: `附件落盘失败：${path}（${(err as Error).message}）`,
        })
        continue
      }
      downloaded.push({ attachment, path, size: got.data.byteLength })
    }

    return castboardOk(200, { outputDir, downloaded, failed })
  })
}

// ────────────────────────────────────────────────────────────────────────────
// 12: comments
// ────────────────────────────────────────────────────────────────────────────

export async function castboardIssueComments(client: CastboardClient, issueId: string): Promise<CastboardResult<CastboardComment[]>> {
  return guard('castboardIssueComments', () => client.issue.comment.list(issueId))
}

export async function castboardAddIssueComments(
  client: CastboardClient,
  issueId: string,
  comments: readonly CastboardIssueCommentInput[],
): Promise<CastboardResult<CastboardIssueAddCommentsResult>> {
  return guard('castboardAddIssueComments', async () => {
    const checked = checkIssueId(issueId, 'castboardAddIssueComments')
    if (checked !== null) return checked
    if (comments.length === 0) return castboardOk(200, { issueId, written: 0, failed: [] })

    // Whole-batch validation: if any item is invalid → send none
    for (const [index, comment] of comments.entries()) {
      if (typeof comment.commentId !== 'string' || comment.commentId.trim() === '' || comment.commentId.length > 100) {
        return castboardFail({
          status: 400,
          code: 'invalid_request',
          reason: `评论 ${index} 的 commentId 必填（幂等键，重试必须复用）`,
          field: 'commentId',
        })
      }
      if (typeof comment.content !== 'string' || comment.content.length < 1 || comment.content.length > 10000) {
        return castboardFail({ status: 400, code: 'invalid_content', reason: '评论内容必须是 1..10000 个字符', field: 'content' })
      }
      if (comment.commentAt !== undefined && !ISO_LOCAL_DATETIME.test(comment.commentAt)) {
        return castboardFail({
          status: 400,
          code: 'invalid_datetime',
          reason: 'commentAt 必须是 ISO-8601 时间（如 2025-06-16T10:12:30）',
          field: 'commentAt',
        })
      }
    }

    // Send one by one: an individual failure only goes into failed[]
    let written = 0
    const failed: CastboardIssueCommentFailure[] = []
    for (const [index, comment] of comments.entries()) {
      const result = await client.issue.comment.add(issueId, {
        commentId: comment.commentId,
        content: comment.content,
        ...(comment.commentAt === undefined ? {} : { commentAt: comment.commentAt }),
        ...(comment.commentRole === undefined ? {} : { commentRole: comment.commentRole }),
        ...(comment.commentAuthorType === undefined ? {} : { commentAuthorType: comment.commentAuthorType }),
      })
      if (result.ok) {
        written += 1
        continue
      }
      failed.push({ index, content: comment.content, code: result.code, reason: result.reason })
    }
    return castboardOk(200, { issueId, written, failed })
  })
}

export async function castboardCommentsSince(
  client: CastboardClient,
  query: CastboardCommentIncrementQuery = {},
): Promise<CastboardResult<CastboardCommentIncrement>> {
  return guard('castboardCommentsSince', () => client.issue.comment.listSince(query))
}

export async function castboardCommentCursor(client: CastboardClient): Promise<CastboardResult<number>> {
  return guard('castboardCommentCursor', () => client.issue.comment.cursor())
}

// ────────────────────────────────────────────────────────────────────────────
// 13: workspace portrait
// ────────────────────────────────────────────────────────────────────────────

function resolveWorkspaceUser(client: CastboardClient, userId?: string): string | null {
  const resolved = userId ?? client.userId ?? teamworkUserId()
  return resolved === undefined || resolved === '' ? null : resolved
}

function resolveWorkspaceInstance(client: CastboardClient, instance?: string): string | null {
  const resolved = instance ?? client.instance ?? teamworkInstanceName()
  return resolved === '' ? null : resolved
}

/** Read back the record after reporting (locate `index` by `workspaceId === null`) */
async function readBackWorkspace(
  client: CastboardClient,
  query: { accountId: string; instance: string; workspaceId?: string; type: 'index' | 'portal' },
): Promise<CastboardResult<CastboardDeviceWorkspace>> {
  const listed = await client.issue.workspace.list({
    accountId: query.accountId,
    instance: query.instance,
    type: query.type,
    ...(query.workspaceId === undefined ? {} : { workspaceId: query.workspaceId }),
  })
  if (!listed.ok) return listed
  const hit = listed.data.find(
    (row) =>
      row.instance === query.instance &&
      (query.workspaceId === undefined ? row.workspaceId === null : row.workspaceId === query.workspaceId),
  )
  if (hit === undefined) {
    return castboardFail({ status: 200, code: 'read_back_failed', reason: '工作区上报后读不到那一条记录' })
  }
  return castboardOk(200, hit)
}

export async function castboardWorkspaceIndexes(
  client: CastboardClient,
  userId?: string,
): Promise<CastboardResult<CastboardDeviceWorkspace[]>> {
  return guard('castboardWorkspaceIndexes', async () => {
    const user = resolveWorkspaceUser(client, userId)
    if (user === null) {
      return castboardFail({
        status: 400,
        code: 'invalid_user_id',
        reason: 'castboardWorkspaceIndexes 解析不到 userId：没传，也没从登录会话/环境解析到账号',
      })
    }
    return client.issue.workspace.list({ accountId: user, type: 'index' })
  })
}

export async function castboardWorkspacePortal(
  client: CastboardClient,
  query: CastboardWorkspacePortalQuery,
): Promise<CastboardResult<CastboardDeviceWorkspace | null>> {
  return guard('castboardWorkspacePortal', async () => {
    if (typeof query.instance !== 'string' || query.instance.trim() === '') {
      return castboardFail({
        status: 400,
        code: 'invalid_body',
        reason: 'castboardWorkspacePortal 的 instance 必填（ip:port）—— 要查的是哪台机器上的工作区',
        field: 'instance',
      })
    }
    if (typeof query.workspaceId !== 'string' || query.workspaceId.trim() === '') {
      return castboardFail({
        status: 400,
        code: 'invalid_body',
        reason: 'castboardWorkspacePortal 的 workspaceId 必填',
        field: 'workspaceId',
      })
    }
    const user = resolveWorkspaceUser(client, query.userId)
    if (user === null) {
      return castboardFail({
        status: 400,
        code: 'invalid_user_id',
        reason: 'castboardWorkspacePortal 解析不到 userId：没传，也没从登录会话/环境解析到账号',
      })
    }
    const listed = await client.issue.workspace.list({
      accountId: user,
      instance: query.instance,
      workspaceId: query.workspaceId,
      type: 'portal',
    })
    if (!listed.ok) return listed
    const hit = listed.data.find((row) => row.workspaceId === query.workspaceId)
    return castboardOk(200, hit ?? null)
  })
}

export async function castboardUpsertWorkspaceIndex(
  client: CastboardClient,
  input: CastboardWorkspaceIndexInput,
): Promise<CastboardResult<CastboardDeviceWorkspace>> {
  return guard('castboardUpsertWorkspaceIndex', async () => {
    const user = resolveWorkspaceUser(client, input.userId)
    if (user === null) {
      return castboardFail({
        status: 400,
        code: 'invalid_user_id',
        reason: '解析不到 userId：没传，也没从登录会话/环境解析到账号',
      })
    }
    const instance = resolveWorkspaceInstance(client, input.instance)
    if (instance === null) {
      return castboardFail({
        status: 400,
        code: 'invalid_body',
        reason: '解析不到 instance（ip:port）：没传，也没解析到本机实例标识',
      })
    }
    const upserted = await client.issue.workspace.upsert({ instance, type: 'index', detail: input.detail })
    if (!upserted.ok) return upserted
    return readBackWorkspace(client, { accountId: user, instance, type: 'index' })
  })
}

export async function castboardUpsertWorkspacePortal(
  client: CastboardClient,
  input: CastboardWorkspacePortalInput,
): Promise<CastboardResult<CastboardDeviceWorkspace>> {
  return guard('castboardUpsertWorkspacePortal', async () => {
    if (typeof input.workspaceId !== 'string' || input.workspaceId.trim() === '') {
      return castboardFail({
        status: 400,
        code: 'invalid_workspace_shape',
        reason: 'castboardUpsertWorkspacePortal 需要 workspaceId 与 cwd（portal 形状）',
        field: 'workspaceId',
      })
    }
    const user = resolveWorkspaceUser(client, input.userId)
    if (user === null) {
      return castboardFail({
        status: 400,
        code: 'invalid_user_id',
        reason: '解析不到 userId：没传，也没从登录会话/环境解析到账号',
      })
    }
    const instance = resolveWorkspaceInstance(client, input.instance)
    if (instance === null) {
      return castboardFail({
        status: 400,
        code: 'invalid_body',
        reason: '解析不到 instance（ip:port）：没传，也没解析到本机实例标识',
      })
    }
    const upserted = await client.issue.workspace.upsert({
      instance,
      workspaceId: input.workspaceId,
      cwd: input.cwd,
      type: 'portal',
      detail: input.detail,
    })
    if (!upserted.ok) return upserted
    return readBackWorkspace(client, { accountId: user, instance, type: 'portal', workspaceId: input.workspaceId })
  })
}

// ────────────────────────────────────────────────────────────────────────────
// E1 (extension): dependency gating
// ────────────────────────────────────────────────────────────────────────────

export async function castboardIssueStatuses(
  client: CastboardClient,
  query: CastboardIssueStatusesQuery,
): Promise<CastboardResult<CastboardIssueStatuses>> {
  return guard('castboardIssueStatuses', async () => {
    const unique = [...new Set(query.issueIds)]
    if (unique.length === 0) return castboardOk(200, {})
    for (const [index, issueId] of unique.entries()) {
      const checked = checkIssueId(issueId, `castboardIssueStatuses[${index}]`)
      if (checked !== null) return checked
    }
    const concurrency = clampConcurrency(query.concurrency)
    const results = await mapLimit(unique, concurrency, async (issueId) => ({ issueId, result: await client.issue.get(issueId) }))
    const map: CastboardIssueStatuses = {}
    for (const { issueId, result } of results) {
      if (result.ok) {
        map[issueId] = result.data.status
        continue
      }
      if (result.status === 404 || result.code === 'issue_not_found') {
        map[issueId] = null
        continue
      }
      // Other failures: fail the whole call (pass through code), avoiding "treating a network error as unmet"
      return castboardFail({
        status: result.status,
        code: result.code,
        reason: `castboardIssueStatuses 查询 ${issueId} 失败：${result.reason}`,
      })
    }
    return castboardOk(200, map)
  })
}

/** List of composite method names (for test reconciliation; E1 is listed separately with the `E:` prefix) */
export const CASTBOARD_COMPOSITES = [
  'castboardMyProjects',
  'castboardProjectMembers',
  'castboardUserDevices',
  'castboardMyInstanceIssues',
  'issueCreate',
  'issueCreateMany',
  'issueUpdateStatus',
  'issueClaim',
  'issueAbandon',
  'issueRouting',
  'issueRunning',
  'issueFinalize',
  'issueRouted',
  'castboardIssueSources',
  'castboardAddIssueSource',
  'castboardDownloadIssueAttachments',
  'castboardIssueComments',
  'castboardAddIssueComments',
  'castboardCommentsSince',
  'castboardCommentCursor',
  'castboardWorkspaceIndexes',
  'castboardWorkspacePortal',
  'castboardUpsertWorkspaceIndex',
  'castboardUpsertWorkspacePortal',
] as const

/** Extension composite methods (not counted in raw's 24) */
export const CASTBOARD_EXTENSION_COMPOSITES = ['castboardIssueStatuses'] as const

/** Default device info for diagnostics/logging */
export function defaultDeviceInfo(): { host: string; os: string; port?: number } {
  return teamworkDefaultDevice()
}

/** One-off utility: saves a UUID generation when building an external `CastboardIssueCommentInput` */
export function newCommentId(): string {
  return randomUUID()
}
