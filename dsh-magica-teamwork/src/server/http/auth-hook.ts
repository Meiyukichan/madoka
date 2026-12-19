import type { FastifyReply, FastifyRequest } from 'fastify'
import type { CurrentUser } from '../auth/guard.js'
import { requireAdministrator } from '../auth/guard.js'
import type { AppContext } from '../context.js'

declare module 'fastify' {
  interface FastifyRequest {
    user?: CurrentUser
    /** F1 raw byte stream (application/octet-stream) */
    rawBody?: NodeJS.ReadableStream
  }
}

export type AuthLevel = 'public' | 'signed' | 'administrator'

/** Build a preHandler: `signed` only requires login; `administrator` also checks the global role */
export function authHook(ctx: AppContext, level: AuthLevel) {
  if (level === 'public') return undefined
  return async function preHandler(req: FastifyRequest, _reply: FastifyReply): Promise<void> {
    const headers = req.headers as Record<string, string | string[] | undefined>
    const user = await ctx.auth.authenticate({ headers })
    if (level === 'administrator') requireAdministrator(user)
    req.user = user
  }
}

/** Get the current user in a route (guaranteed present by preHandler) */
export function userOf(req: FastifyRequest): CurrentUser {
  if (!req.user) throw new Error('路由缺少鉴权 preHandler（这是代码 bug）')
  return req.user
}

/** Client IP (only trust the direct address; this service binds loopback by default) */
export function ipOf(req: FastifyRequest): string {
  return req.ip ?? req.socket.remoteAddress ?? 'unknown'
}

export { isLoopbackAddress as isLoopback } from '../net.js'
