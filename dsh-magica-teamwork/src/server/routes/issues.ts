/** C1–C16 issue / comment / attachment / source routes */
import type { FastifyInstance } from 'fastify'
import type { AppContext } from '../context.js'
import { authHook, userOf } from '../http/auth-hook.js'
import { assertArrayBody, assertNoUnknownFields, int } from '../http/strict.js'
import { errors } from '../errors.js'

export function registerIssueRoutes(app: FastifyInstance, ctx: AppContext): void {
  const v1 = '/dsh-teamwork/v1'
  const signed = { preHandler: authHook(ctx, 'signed') }

  /** C1 batch submit (atomic per batch) */
  app.post(`${v1}/issues/batch`, signed, async (req) => {
    const items = assertArrayBody(req.body, 100, 'issues')
    return ctx.issues.batchCreate(userOf(req), items)
  })

  /** C2 list */
  app.get(`${v1}/issues`, signed, async (req) => ctx.issues.list((req.query ?? {}) as Record<string, unknown>))

  /** C8 comment cursor (before C3 so `:issueId` does not match first) */
  app.get(`${v1}/issues/comments/cursor`, signed, async () => ctx.issues.commentsCursor())

  /** C7 incremental comments */
  app.get(`${v1}/issues/comments`, signed, async (req) => {
    const q = (req.query ?? {}) as Record<string, unknown>
    return ctx.issues.commentsDelta(q.sinceId, q.limit)
  })

  /** C3 single */
  app.get<{ Params: { issueId: string } }>(`${v1}/issues/:issueId`, signed, async (req) => ctx.issues.get(req.params.issueId))

  /** C4 full-field overwrite */
  app.put<{ Params: { issueId: string } }>(`${v1}/issues/:issueId`, signed, async (req) =>
    ctx.issues.overwrite(userOf(req), req.params.issueId, req.body ?? {}),
  )

  /** C5 abandon */
  app.delete<{ Params: { issueId: string } }>(`${v1}/issues/:issueId`, signed, async (req, reply) => {
    ctx.issues.abandon(req.params.issueId)
    return reply.code(204).send()
  })

  /** C6 batch status (partial success, HTTP always 200) */
  app.post(`${v1}/issues/status/batch`, signed, async (req) => {
    const items = assertArrayBody(req.body, 200, 'items')
    return ctx.issues.statusBatch(items)
  })

  /** C9 append comment (idempotent) */
  app.post<{ Params: { issueId: string } }>(`${v1}/issues/:issueId/comments`, signed, async (req, reply) => {
    const result = ctx.issues.addComment(userOf(req), req.params.issueId, req.body ?? {})
    return reply.code(result.created ? 201 : 200).send(result.comment)
  })

  /** C10 list comments */
  app.get<{ Params: { issueId: string } }>(`${v1}/issues/:issueId/comments`, signed, async (req) =>
    ctx.issues.listComments(req.params.issueId),
  )

  /** C11 batch attach files (target = issue / comment, role = assigner / assignee) */
  app.post(`${v1}/issues/attachments/batch`, signed, async (req) => {
    const items = assertArrayBody(req.body, 50, 'attachments')
    return ctx.issues.addAttachments(items)
  })

  /** C12 list attachments of one issue (targetType fixed to issue; `role` optional) */
  app.get<{ Params: { issueId: string } }>(`${v1}/issues/:issueId/attachments`, signed, async (req) => {
    const q = (req.query ?? {}) as Record<string, unknown>
    return ctx.issues.listAttachments('issue', req.params.issueId, q.role)
  })

  /** C12b generic attachment query (targetType=issue|comment + targetId; `role` optional) */
  app.get(`${v1}/attachments`, signed, async (req) => {
    const q = (req.query ?? {}) as Record<string, unknown>
    return ctx.issues.listAttachments(q.targetType, q.targetId, q.role)
  })

  /** C13 source list */
  app.get(`${v1}/issue-sources`, signed, async (req) => {
    const q = (req.query ?? {}) as Record<string, unknown>
    return ctx.issues.listSources(q.q)
  })

  /** C14 batch register sources */
  app.post(`${v1}/issue-sources/batch`, signed, async (req) => {
    const items = assertArrayBody(req.body, 100, 'sources')
    return ctx.issues.registerSources(items)
  })

  /** C15 update source (administrator) */
  app.put<{ Params: { id: string } }>(`${v1}/issue-sources/:id`, { preHandler: authHook(ctx, 'administrator') }, async (req) => {
    const id = int(req.params.id, 'id', { required: true, min: 1 })
    if (id === undefined) throw errors.invalidRequest('id 必须是正整数')
    return ctx.issues.updateSource(id, req.body ?? {})
  })

  /** C16 delete source (administrator) */
  app.delete<{ Params: { id: string } }>(`${v1}/issue-sources/:id`, { preHandler: authHook(ctx, 'administrator') }, async (req, reply) => {
    const id = int(req.params.id, 'id', { required: true, min: 1 })
    if (id === undefined) throw errors.invalidRequest('id 必须是正整数')
    ctx.issues.deleteSource(id)
    return reply.code(204).send()
  })
}
