/**
 * issue.attachment (C11 / C12): attachment relations and queries.
 *
 * Identity = `targetType(issue|comment) + targetId + role(assigner|assignee)`;
 * **no facade value translation** (online values are the external values); semantics like input/output are up to the caller.
 */

import type { CastboardTransport } from '../transport.js'
import { castboardFail, castboardOk, type CastboardFail, type CastboardResult } from '../result.js'
import {
  isCastboardAttachmentRole,
  isCastboardAttachmentTargetType,
  type CastboardAttachment,
  type CastboardAttachmentInput,
  type CastboardAttachmentRole,
  type CastboardAttachmentTargetType,
} from '../types.js'
import { checkIssueId, pick } from '../wire.js'

const ATTACHMENT_KEYS = ['targetType', 'targetId', 'fileId', 'role', 'fileName', 'description'] as const

/** Attachment query input: `role` omitted = both roles */
export interface CastboardAttachmentListInput {
  targetType: CastboardAttachmentTargetType
  targetId: string
  role?: CastboardAttachmentRole
}

/**
 * `targetId` validation:
 *  - `issue` reuses the issueId rule (1..100, no control characters, no leading/trailing whitespace);
 *  - `comment` is the comment idempotency key, only required non-empty and ≤100 (aligned with the DB having no length constraint).
 */
function checkTargetId(
  targetType: CastboardAttachmentTargetType,
  targetId: unknown,
  where: string,
): CastboardFail | null {
  if (targetType === 'issue') return checkIssueId(targetId, where)
  if (typeof targetId !== 'string' || targetId.trim() === '' || targetId.length > 100) {
    return castboardFail({
      status: 400,
      code: 'invalid_request',
      reason: `${where} 的 targetId 必须是 1..100 个字符的评论 id`,
      field: 'targetId',
      value: typeof targetId === 'string' ? targetId : String(targetId),
    })
  }
  return null
}

export class CastboardAttachmentApi {
  constructor(private readonly transport: CastboardTransport) {}

  /** C11 `POST /issues/attachments/batch`: batch attach files (atomic per batch, upsert by `(targetType,targetId,fileId)`) */
  async add(batch: readonly CastboardAttachmentInput[]): Promise<CastboardResult<{ count: number }>> {
    if (batch.length === 0) return castboardOk(200, { count: 0 })
    const body: Record<string, unknown>[] = []
    for (const [index, item] of batch.entries()) {
      const where = `issue.attachment.add[${index}]`
      if (!isCastboardAttachmentTargetType(item.targetType)) {
        return castboardFail({
          status: 400,
          code: 'invalid_request',
          reason: `${where} 的 targetType 只能是 issue / comment`,
          field: 'targetType',
          value: String(item.targetType),
        })
      }
      if (!isCastboardAttachmentRole(item.role)) {
        return castboardFail({
          status: 400,
          code: 'invalid_role',
          reason: `${where} 的 role 只能是 assigner / assignee`,
          field: 'role',
          value: String(item.role),
        })
      }
      const checked = checkTargetId(item.targetType, item.targetId, where)
      if (checked !== null) return checked
      if (typeof item.fileId !== 'string' || item.fileId.trim() === '') {
        return {
          ok: false,
          status: 400,
          code: 'invalid_file_id',
          reason: `fileId 必须是非空字符串（第 ${index} 条）`,
          field: 'fileId',
        }
      }
      body.push(pick({ ...item }, ATTACHMENT_KEYS))
    }
    const result = await this.transport.call<{ count?: number }>('issueAttachmentAdd', {}, { body })
    if (!result.ok) return result
    return castboardOk(result.status, { count: typeof result.data?.count === 'number' ? result.data.count : 0 })
  }

  /** C12b `GET /attachments?targetType=&targetId=&role=`: query attachments by target (rows returned as-is) */
  async list(input: CastboardAttachmentListInput): Promise<CastboardResult<CastboardAttachment[]>> {
    if (!isCastboardAttachmentTargetType(input.targetType)) {
      return castboardFail({
        status: 400,
        code: 'invalid_request',
        reason: 'issue.attachment.list 的 targetType 只能是 issue / comment',
        field: 'targetType',
        value: String(input.targetType),
      })
    }
    const checked = checkTargetId(input.targetType, input.targetId, 'issue.attachment.list')
    if (checked !== null) return checked
    if (input.role !== undefined && !isCastboardAttachmentRole(input.role)) {
      return castboardFail({
        status: 400,
        code: 'invalid_role',
        reason: 'issue.attachment.list 的 role 只能是 assigner / assignee',
        field: 'role',
        value: String(input.role),
      })
    }
    const result = await this.transport.call<CastboardAttachment[] | null>('issueAttachmentListByTarget', {}, {
      query: {
        targetType: input.targetType,
        targetId: input.targetId,
        ...(input.role === undefined ? {} : { role: input.role }),
      },
    })
    if (!result.ok) return result
    const items = Array.isArray(result.data) ? result.data : []
    return castboardOk(result.status, items)
  }
}
