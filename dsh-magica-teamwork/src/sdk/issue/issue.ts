/**
 * issue core (C1–C6): submit / query / overwrite / abandon / batch status / list.
 *
 * This layer is **1:1 with the protocol** and only does three things:
 *  1. input validation (`issueId` shape, enums); invalid input → **zero requests**;
 *  2. wire translation (`*Meta` → JSON text, `dependsOn` → JSON text, `permission: ''` → `null`);
 *  3. read normalization (`dependsOn` is always `string[]`).
 *
 * Does not do: write-then-read-back (D12), cross-endpoint composition (that is the composite layer `sdk.ts`).
 */

import type { CastboardTransport } from '../transport.js'
import { castboardOk, type CastboardResult } from '../result.js'
import {
  isCastboardIssueStatus,
  isCastboardUrgency,
  isCastboardPermission,
  type CastboardIssue,
  type CastboardIssueInput,
  type CastboardIssuePage,
  type CastboardIssueQuery,
  type CastboardIssueStatus,
  type CastboardStatusBatchResult,
  type CastboardStatusUpdate,
} from '../types.js'
import {
  asDependsOnString,
  asMetaString,
  checkIssueId,
  normalizeIssue,
  normalizePermission,
  pick,
} from '../wire.js'
import { CastboardAttachmentApi } from './attachment.js'
import { CastboardCommentApi } from './comment.js'
import { CastboardSourceApi } from './source.js'
import { CastboardWorkspaceApi } from './workspaces.js'

/** Keys allowed for C1 (**no `assigner`**: identity comes from the token) */
const SUBMIT_KEYS = [
  'issueId',
  'title',
  'detail',
  'assignee',
  'projectId',
  'cwd',
  'urgency',
  'permission',
  'source',
  'sourceInstance',
  'assignerTask',
  'assignerMeta',
  'assigneeTask',
  'assigneeInstance',
  'assigneeMeta',
  'dependsOn',
  'assignedAt',
  'status',
] as const

/** Keys allowed for C4 = C1 minus `issueId` (`issueId` is in the path) */
const REPLACE_KEYS = SUBMIT_KEYS.filter((key) => key !== 'issueId')

/** Keys allowed for C6 */
const STATUS_KEYS = ['issueId', 'status', 'expectedStatus', 'assigneeTask', 'assigneeInstance', 'assigneeMeta', 'assignedAt'] as const

/** Translate facade input into the wire request body (`*Meta` serialization, `dependsOn` serialization, `permission` normalization) */
function issueWireBody(
  input: CastboardIssueInput,
  allowed: readonly string[],
): { body: Record<string, unknown> } | { error: string; field: string } {
  const translated: Record<string, unknown> = { ...input }
  if ('assignerMeta' in input) translated['assignerMeta'] = asMetaString(input.assignerMeta)
  if ('assigneeMeta' in input) translated['assigneeMeta'] = asMetaString(input.assigneeMeta)
  if ('dependsOn' in input) translated['dependsOn'] = asDependsOnString(input.dependsOn)
  if ('permission' in input) translated['permission'] = normalizePermission(input.permission)
  return { body: pick(translated, allowed) }
}

export class CastboardIssueApi {
  readonly attachment: CastboardAttachmentApi
  readonly comment: CastboardCommentApi
  readonly source: CastboardSourceApi
  readonly workspace: CastboardWorkspaceApi

  constructor(private readonly transport: CastboardTransport) {
    this.attachment = new CastboardAttachmentApi(transport)
    this.comment = new CastboardCommentApi(transport)
    this.source = new CastboardSourceApi(transport)
    this.workspace = new CastboardWorkspaceApi(transport)
  }

  /**
   * C1 `POST /issues/batch`: batch submit (**atomic per batch**, returns `issueId[]`, in the same order as input).
   *
   * An empty `dependsOn` list drops the whole field (never writes `"[]"`).
   */
  async submit(issues: readonly CastboardIssueInput[]): Promise<CastboardResult<string[]>> {
    if (issues.length === 0) return castboardOk(200, [])
    const body: Record<string, unknown>[] = []
    for (const [index, item] of issues.entries()) {
      if (item.issueId !== undefined) {
        const checked = checkIssueId(item.issueId, `issue.submit[${index}]`)
        if (checked !== null) return checked
      }
      if (item.urgency !== undefined && !isCastboardUrgency(item.urgency)) {
        return {
          ok: false,
          status: 400,
          code: 'invalid_urgency',
          reason: `urgency 必须是 runtime / direct / urgent / normal / relaxed（第 ${index} 条）`,
          field: 'urgency',
        }
      }
      if (item.permission !== undefined && item.permission !== '' && item.permission !== null && !isCastboardPermission(item.permission)) {
        return {
          ok: false,
          status: 400,
          code: 'invalid_permission',
          reason: `permission 必须是 read-only / workspace-write / danger-full-access（第 ${index} 条）`,
          field: 'permission',
        }
      }
      if (item.status !== undefined && !isCastboardIssueStatus(item.status)) {
        return {
          ok: false,
          status: 400,
          code: 'invalid_status',
          reason: `status 必须是 pending / accepted / routing / running / success / failed / abandoned（第 ${index} 条）`,
          field: 'status',
        }
      }
      const wire = issueWireBody(item, SUBMIT_KEYS)
      if ('error' in wire) return { ok: false, status: 400, code: 'invalid_body', reason: wire.error, field: wire.field }
      body.push(wire.body)
    }
    const result = await this.transport.call<string[]>('issueSubmit', {}, { body })
    if (!result.ok) return result
    return castboardOk(result.status, Array.isArray(result.data) ? result.data : [])
  }

  /** C3 `GET /issues/{issueId}`: single (normalizes `dependsOn` back to `string[]`) */
  async get(issueId: string): Promise<CastboardResult<CastboardIssue>> {
    const checked = checkIssueId(issueId, 'issue.get')
    if (checked !== null) return checked
    const result = await this.transport.call<CastboardIssue>('issueGet', { issueId })
    if (!result.ok) return result
    return castboardOk(result.status, normalizeIssue(result.data))
  }

  /** C4 `PUT /issues/{issueId}`: full-field overwrite (**omitted fields keep their old value**; only an explicit `null` clears them) */
  async replace(issueId: string, patch: CastboardIssueInput): Promise<CastboardResult<CastboardIssue>> {
    const checked = checkIssueId(issueId, 'issue.replace')
    if (checked !== null) return checked
    if (patch.urgency !== undefined && !isCastboardUrgency(patch.urgency)) {
      return { ok: false, status: 400, code: 'invalid_urgency', reason: 'urgency 取值不合法', field: 'urgency' }
    }
    if (patch.status !== undefined && !isCastboardIssueStatus(patch.status)) {
      return { ok: false, status: 400, code: 'invalid_status', reason: 'status 取值不合法', field: 'status' }
    }
    const wire = issueWireBody(patch, REPLACE_KEYS)
    if ('error' in wire) return { ok: false, status: 400, code: 'invalid_body', reason: wire.error, field: wire.field }
    const result = await this.transport.call<CastboardIssue>('issueReplace', { issueId }, { body: wire.body })
    if (!result.ok) return result
    return castboardOk(result.status, normalizeIssue(result.data))
  }

  /** C5 `DELETE /issues/{issueId}`: abandon (soft delete, sets `abandoned`) */
  async abandon(issueId: string): Promise<CastboardResult<void>> {
    const checked = checkIssueId(issueId, 'issue.abandon')
    if (checked !== null) return checked
    return this.transport.call<void>('issueAbandon', { issueId })
  }

  /**
   * C6 `POST /issues/status/batch`: batch status update (**partial success**, HTTP always 200).
   *
   * Per-item failures go into `failed[]`; `status_conflict` means a concurrent race was lost, **do not retry**.
   */
  async updateStatuses(updates: readonly CastboardStatusUpdate[]): Promise<CastboardResult<CastboardStatusBatchResult>> {
    if (updates.length === 0) return castboardOk(200, { success: 0, failed: [] })
    const body: Record<string, unknown>[] = []
    for (const [index, item] of updates.entries()) {
      const checked = checkIssueId(item.issueId, `issue.updateStatuses[${index}]`)
      if (checked !== null) return checked
      if (!isCastboardIssueStatus(item.status)) {
        return {
          ok: false,
          status: 400,
          code: 'invalid_status',
          reason: `status 必须是 pending / accepted / routing / running / success / failed / abandoned（第 ${index} 条）`,
          field: 'status',
        }
      }
      if (item.expectedStatus !== undefined && !isCastboardIssueStatus(item.expectedStatus)) {
        return {
          ok: false,
          status: 400,
          code: 'invalid_status',
          reason: `expectedStatus 取值不合法（第 ${index} 条）`,
          field: 'expectedStatus',
        }
      }
      body.push(
        pick(
          {
            ...item,
            assigneeMeta: item.assigneeMeta === undefined ? undefined : asMetaString(item.assigneeMeta),
          },
          STATUS_KEYS,
        ),
      )
    }
    const result = await this.transport.call<CastboardStatusBatchResult>('issueUpdateStatuses', {}, { body })
    if (!result.ok) return result
    const data = result.data
    return castboardOk(result.status, {
      success: typeof data?.success === 'number' ? data.success : 0,
      failed: Array.isArray(data?.failed) ? data.failed : [],
    })
  }

  /**
   * C2 `GET /issues`: paginated query.
   *
   * Input accepts both `page` (raw style) and `pageNum`; output **returns both** and they are always equal (D11).
   */
  async list(query: CastboardIssueQuery = {}): Promise<CastboardResult<CastboardIssuePage>> {
    const rawPage = query.pageNum ?? query.page
    const pageNum = typeof rawPage === 'number' && Number.isFinite(rawPage) && rawPage >= 1 ? Math.floor(rawPage) : 1
    const rawSize = typeof query.pageSize === 'number' && Number.isFinite(query.pageSize) ? Math.floor(query.pageSize) : 20
    const pageSize = rawSize < 1 ? 20 : rawSize > 200 ? 200 : rawSize
    if (query.status !== undefined && !isCastboardIssueStatus(query.status)) {
      return {
        ok: false,
        status: 400,
        code: 'invalid_status',
        reason: 'status 必须是 pending / accepted / routing / running / success / failed / abandoned',
        field: 'status',
      }
    }
    const result = await this.transport.call<{
      total?: number
      pageNum?: number
      pageSize?: number
      items?: CastboardIssue[]
    }>('issueList', {}, {
      query: {
        pageNum,
        pageSize,
        status: query.status,
        source: query.source,
        projectId: query.projectId,
        keyword: query.keyword,
      },
    })
    if (!result.ok) return result
    const data = result.data
    const items = Array.isArray(data?.items) ? data.items.map(normalizeIssue) : []
    const effectivePageNum = typeof data?.pageNum === 'number' && data.pageNum >= 1 ? data.pageNum : pageNum
    return castboardOk(result.status, {
      total: typeof data?.total === 'number' ? data.total : items.length,
      page: effectivePageNum,
      pageNum: effectivePageNum,
      pageSize: typeof data?.pageSize === 'number' ? data.pageSize : pageSize,
      items,
    })
  }

  /** For the composite layer's status check: guard for `CastboardIssueStatus` (avoids importing types again in the composite layer) */
  static isStatus(value: unknown): value is CastboardIssueStatus {
    return isCastboardIssueStatus(value)
  }
}
