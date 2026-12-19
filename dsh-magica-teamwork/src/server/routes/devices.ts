/** B11–B16 device and workspace routes */
import type { FastifyInstance } from 'fastify'
import type { AppContext } from '../context.js'
import { authHook, userOf } from '../http/auth-hook.js'
import { assertNoUnknownFields, int } from '../http/strict.js'
import { normalizePage, normalizePageSize } from '../modules/account/service.js'
import { errors } from '../errors.js'

export function registerDeviceRoutes(app: FastifyInstance, ctx: AppContext): void {
  const v1 = '/dsh-teamwork/v1'
  const signed = { preHandler: authHook(ctx, 'signed') }

  /** B11 full sync */
  app.post(`${v1}/devices/batch`, signed, async (req) => {
    const body = (req.body ?? {}) as Record<string, unknown>
    assertNoUnknownFields(body, ['devices'])
    return ctx.devices.sync(userOf(req), body.devices)
  })

  /** B12 online devices (returns active only) */
  app.get(`${v1}/devices`, signed, async (req) => {
    const q = (req.query ?? {}) as Record<string, unknown>
    return ctx.devices.listActive(userOf(req), q.accountId)
  })

  /** B13 my devices (paginated, includes inactive) */
  app.get(`${v1}/devices/mine`, signed, async (req) => {
    const q = (req.query ?? {}) as Record<string, unknown>
    return ctx.devices.mine(userOf(req), normalizePage(q.pageNum), normalizePageSize(q.pageSize))
  })

  /** B14 delete device */
  app.delete<{ Params: { id: string } }>(`${v1}/devices/:id`, signed, async (req, reply) => {
    const id = int(req.params.id, 'id', { required: true, min: 1 })
    if (id === undefined) throw errors.invalidRequest('id 必须是正整数')
    ctx.devices.remove(userOf(req), id)
    return reply.code(204).send()
  })

  /** B15 workspace upsert */
  app.post(`${v1}/device-workspaces`, signed, async (req) => {
    const body = (req.body ?? {}) as Record<string, unknown>
    assertNoUnknownFields(body, ['instance', 'workspaceId', 'cwd', 'type', 'detail'])
    return ctx.devices.upsertWorkspace(userOf(req), body)
  })

  /** B16 conditional query */
  app.get(`${v1}/device-workspaces`, signed, async (req) => {
    const q = (req.query ?? {}) as Record<string, unknown>
    return ctx.devices.listWorkspaces(userOf(req), q)
  })
}
