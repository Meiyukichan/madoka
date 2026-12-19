/** M1–M6 ops and admin routes */
import type { FastifyInstance } from 'fastify'
import type { AppContext } from '../context.js'
import { authHook, isLoopback, ipOf, userOf } from '../http/auth-hook.js'
import { assertNoUnknownFields } from '../http/strict.js'
import { normalizePage, normalizePageSize } from '../modules/account/service.js'
import { ENDPOINTS, PROTOCOL, SERVICE_VERSION } from '../context.js'
import { errors } from '../errors.js'

export function registerAdminRoutes(app: FastifyInstance, ctx: AppContext): void {
  const v1 = '/dsh-teamwork/v1'

  /** M1 health check (public; 503 while stopping) */
  app.get(`${v1}/health`, async (_req, reply) => {
    const journal = ctx.db.prepare('PRAGMA journal_mode').get() as { journal_mode?: string } | undefined
    const body = {
      ok: !ctx.stopping,
      version: SERVICE_VERSION,
      pid: process.pid,
      uptimeMs: Date.now() - ctx.startedAt,
      startedAt: new Date(ctx.startedAt).toISOString(),
      serverTime: new Date().toISOString(),
      db: {
        path: ctx.config.dbPath,
        userVersion: (ctx.db.prepare('PRAGMA user_version').get() as { user_version?: number })?.user_version ?? 0,
        journalMode: journal?.journal_mode ?? 'unknown',
      },
      authCache: ctx.authCache.stats(),
    }
    return reply.code(ctx.stopping ? 503 : 200).send(body)
  })

  /** M2 version and capability probe (public) */
  app.get(`${v1}/version`, async () => ({
    protocol: PROTOCOL,
    name: 'dsh-teamwork',
    version: SERVICE_VERSION,
    node: process.version,
    endpoints: ENDPOINTS,
  }))

  /** Ops writes runtime files on demand: the SDK calls this when already-running, without polling. */
  app.post(`${v1}/admin/runtime-files`, async (req, reply) => {
    if (!isLoopback(ipOf(req))) throw errors.forbidden('只接受回环来源')
    ctx.ensureRuntimeFiles?.()
    return reply.code(200).send({ ok: true })
  })

  /** M3 shutdown: lock-file token + loopback, or administrator JWT */  app.post(`${v1}/admin/shutdown`, async (req, reply) => {
    const ip = ipOf(req)
    if (!isLoopback(ip)) throw errors.forbidden('只接受回环来源')

    const tokenHeader = req.headers['x-shutdown-token']
    const token = Array.isArray(tokenHeader) ? String(tokenHeader[0]) : tokenHeader === undefined ? '' : String(tokenHeader)
    const tokenOk = Boolean(ctx.shutdownToken) && token === ctx.shutdownToken

    if (!tokenOk) {
      // Fall back to the current AuthProvider's auth headers
      const { requireAdministrator } = await import('../auth/guard.js')
      const user = await ctx.auth.authenticate({
        headers: req.headers as Record<string, string | string[] | undefined>,
      })
      requireAdministrator(user)
    }

    if (!ctx.stopping) {
      ctx.stopping = true
      // Async shutdown; reply 202 first
      setImmediate(() => ctx.shutdown('api'))
    }
    return reply.code(202).send({ ok: true, stopping: true })
  })

  /** M4 change global role (administrator) */
  app.put<{ Params: { accountId: string } }>(`${v1}/admin/accounts/:accountId/role`, {
    preHandler: authHook(ctx, 'administrator'),
  }, async (req) => {
    const body = (req.body ?? {}) as Record<string, unknown>
    assertNoUnknownFields(body, ['role'])
    // Demotion strips public-project owner eligibility → check first
    const nextRole = body.role
    if (nextRole === 'user') {
      const projects = ctx.projects.publicProjectsOwnedBy(req.params.accountId)
      if (projects.length > 0) throw errors.ownerOfPublicProjects(projects)
    }
    return ctx.accounts.setRole(req.params.accountId, nextRole)
  })

  /** M5 admin password reset (administrator) */
  app.post<{ Params: { accountId: string } }>(`${v1}/admin/accounts/:accountId/password`, {
    preHandler: authHook(ctx, 'administrator'),
  }, async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, unknown>
    assertNoUnknownFields(body, ['newPassword'])
    ctx.accounts.adminResetPassword(req.params.accountId, body.newPassword)
    return reply.code(204).send()
  })

  /** M6 account list (administrator) */
  app.get(`${v1}/admin/accounts`, { preHandler: authHook(ctx, 'administrator') }, async (req) => {
    const q = (req.query ?? {}) as Record<string, unknown>
    return ctx.accounts.list(q.q, q.pageNum ?? normalizePage(undefined), q.pageSize ?? normalizePageSize(undefined))
  })

  void userOf
}
