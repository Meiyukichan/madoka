/** Fastify app assembly: content types, error handling, routes */
import Fastify, { type FastifyInstance } from 'fastify'
import type { AppContext } from './context.js'
import { installErrorHandler } from './http/error-handler.js'
import { registerAuthRoutes } from './routes/auth.js'
import { registerProjectRoutes } from './routes/projects.js'
import { registerDeviceRoutes } from './routes/devices.js'
import { registerIssueRoutes } from './routes/issues.js'
import { registerFileRoutes } from './routes/files.js'
import { registerAdminRoutes } from './routes/admin.js'

export interface BuildAppOptions {
  ctx: AppContext
  /** Set to false in tests to silence logs */
  logger?: boolean
}

export function buildApp(options: BuildAppOptions): FastifyInstance {
  const { ctx } = options
  const app = Fastify({
    logger: options.logger ?? false,
    bodyLimit: 1024 * 1024, // JSON body limit: 1 MB (files arrive as raw streams)
    genReqId: () => cryptoRandomId(),
  })

  // F1 uses a raw byte stream; do not buffer it in memory
  app.addContentTypeParser('application/octet-stream', (_req, _payload, done) => {
    done(null, undefined)
  })

  // Empty body + application/json should not be a 400 (many clients send DELETE this way)
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    const text = String(body ?? '')
    if (text.trim() === '') return done(null, undefined)
    try {
      done(null, JSON.parse(text))
    } catch (err) {
      done(err as Error, undefined)
    }
  })
  // Form content type: body-less POSTs often carry it (PowerShell / curl -d with an empty string); should not be a 415
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'buffer' }, (_req, body, done) => {
    done(null, body.length === 0 ? undefined : body)
  })

  // Fallback: accept any other unknown Content-Type as raw bytes
  app.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => {
    done(null, body.length === 0 ? undefined : body)
  })
  installErrorHandler(app)

  registerAuthRoutes(app, ctx)
  registerProjectRoutes(app, ctx)
  registerDeviceRoutes(app, ctx)
  registerIssueRoutes(app, ctx)
  registerFileRoutes(app, ctx)
  registerAdminRoutes(app, ctx)

  return app
}

function cryptoRandomId(): string {
  return globalThis.crypto.randomUUID()
}
