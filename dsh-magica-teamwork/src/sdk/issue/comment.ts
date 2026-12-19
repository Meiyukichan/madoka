/**
 * issue.comment (C7–C10): append / list / global increment / cursor.
 *
 * Two things this layer must do:
 *  - `cursor()` folds the protocol shape `{ maxId }` into a `number` (both the composite layer and callers treat it as a number);
 *  - `listSince()` clamps `limit` to `[1, 2000]`, default 500 (consistent with the server).
 */

import type { CastboardTransport } from '../transport.js'
import { castboardOk, type CastboardResult } from '../result.js'
import type { CastboardComment, CastboardCommentIncrement, CastboardCommentIncrementQuery, CastboardCommentInput } from '../types.js'
import { checkIssueId, pick } from '../wire.js'

/** Default increment size for incremental comments (consistent with server `api-design` §5.7) */
export const CASTBOARD_COMMENT_INCREMENT_DEFAULT_LIMIT = 500
/** Maximum increment size for incremental comments */
export const CASTBOARD_COMMENT_INCREMENT_MAX_LIMIT = 2000

/** Keys allowed for C9 (**no `author`**: it is determined by the token) */
const COMMENT_KEYS = ['content', 'commentId', 'commentAt', 'commentRole', 'commentAuthorType'] as const

export class CastboardCommentApi {
  constructor(private readonly transport: CastboardTransport) {}

  /**
   * C9 `POST /issues/{issueId}/comments`: append a comment.
   *
   * **Idempotent per `commentId`** (the server returns the existing one, HTTP 200 rather than 201).
   * Retries must reuse the same `commentId`.
   */
  async add(issueId: string, comment: CastboardCommentInput): Promise<CastboardResult<CastboardComment>> {
    const checked = checkIssueId(issueId, 'issue.comment.add')
    if (checked !== null) return checked
    const content = typeof comment.content === 'string' ? comment.content : ''
    if (content.length < 1 || content.length > 10000) {
      return {
        ok: false,
        status: 400,
        code: 'invalid_content',
        reason: '评论内容必须是 1..10000 个字符',
        field: 'content',
      }
    }
    const body = pick(comment as unknown as Record<string, unknown>, COMMENT_KEYS)
    return this.transport.call<CastboardComment>('issueCommentAdd', { issueId }, { body })
  }

  /** C10 `GET /issues/{issueId}/comments`: all comments of one issue (not paginated, `created_at ASC`) */
  async list(issueId: string): Promise<CastboardResult<CastboardComment[]>> {
    const checked = checkIssueId(issueId, 'issue.comment.list')
    if (checked !== null) return checked
    const result = await this.transport.call<CastboardComment[] | null>('issueCommentList', { issueId })
    if (!result.ok) return result
    return castboardOk(result.status, Array.isArray(result.data) ? result.data : [])
  }

  /** C7 `GET /issues/comments`: global increment (auto-increment id cursor; `limit` default 500, max 2000) */
  async listSince(query: CastboardCommentIncrementQuery = {}): Promise<CastboardResult<CastboardCommentIncrement>> {
    const rawLimit = typeof query.limit === 'number' && Number.isFinite(query.limit) ? Math.floor(query.limit) : CASTBOARD_COMMENT_INCREMENT_DEFAULT_LIMIT
    const limit = rawLimit < 1 ? CASTBOARD_COMMENT_INCREMENT_DEFAULT_LIMIT : rawLimit > CASTBOARD_COMMENT_INCREMENT_MAX_LIMIT ? CASTBOARD_COMMENT_INCREMENT_MAX_LIMIT : rawLimit
    const sinceId = typeof query.sinceId === 'number' && Number.isFinite(query.sinceId) && query.sinceId > 0 ? Math.floor(query.sinceId) : 0
    const result = await this.transport.call<CastboardCommentIncrement | CastboardComment[] | null>('issueCommentListSince', {}, {
      query: { sinceId, limit },
    })
    if (!result.ok) return result
    // Supports both `{items,nextSinceId,hasMore}` and a bare array (lesson from the old implementation)
    if (Array.isArray(result.data)) {
      const items = result.data
      const nextSinceId = items.length === 0 ? sinceId : items[items.length - 1]!.id
      return castboardOk(result.status, { items, nextSinceId, hasMore: items.length >= limit })
    }
    const data = result.data
    const items = Array.isArray(data?.items) ? data.items : []
    return castboardOk(result.status, {
      items,
      nextSinceId: typeof data?.nextSinceId === 'number' ? data.nextSinceId : sinceId,
      hasMore: data?.hasMore === true,
    })
  }

  /**
   * C8 `GET /issues/comments/cursor`: current maximum comment id.
   *
   * **The protocol returns `{ maxId }`; fold it into a `number`** (use it as the starting point on
   * first run / when the local cursor is lost, avoiding a full-table scan with `sinceId=0`).
   */
  async cursor(): Promise<CastboardResult<number>> {
    const result = await this.transport.call<{ maxId?: number } | number>('issueCommentCursor')
    if (!result.ok) return result
    const raw = typeof result.data === 'number' ? result.data : result.data?.maxId
    const value = typeof raw === 'number' && Number.isFinite(raw) ? Math.max(0, Math.floor(raw)) : 0
    return castboardOk(result.status, value)
  }
}
