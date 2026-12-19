/** Application context: everything shared by modules within one startup */
import type { DatabaseSync } from 'node:sqlite'
import type { Config } from './config.js'
import { AuthCache } from './auth/cache.js'
import { LocalJwtAuthProvider } from './auth/local-jwt.js'
import type { AuthProvider } from './auth/provider.js'
import { RateLimiter } from './security/rate-limit.js'
import { AccountService } from './modules/account/service.js'
import { ProjectService } from './modules/project/service.js'
import { DeviceService } from './modules/device/service.js'
import { IssueService } from './modules/issue/service.js'
import { FileService } from './modules/file/service.js'

export const PROTOCOL = 'dsh-teamwork/1' as const
export const SERVICE_VERSION = '0.2.0-alpha.8' as const

/** List of implemented endpoints (used by `/version` capability probing and as a self-check that all 50 are present) */
export const ENDPOINTS: readonly string[] = [
  'POST /auth/token', 'POST /auth/register', 'POST /auth/login', 'GET /auth/me', 'POST /auth/logout',
  'PUT /auth/password', 'GET /auth/accounts',
  'GET /projects', 'GET /projects/mine', 'GET /projects/:id', 'GET /projects/:id/accounts', 'POST /projects',
  'PUT /projects/:id', 'DELETE /projects/:id', 'GET /projects/:id/members',
  'POST /projects/:id/members', 'DELETE /projects/:id/members/:accountId',
  'PUT /projects/:id/owner',
  'POST /devices/batch', 'GET /devices', 'GET /devices/mine', 'DELETE /devices/:id',
  'POST /device-workspaces', 'GET /device-workspaces',
  'POST /issues/batch', 'GET /issues', 'GET /issues/:issueId', 'PUT /issues/:issueId',
  'DELETE /issues/:issueId', 'POST /issues/status/batch', 'GET /issues/comments',
  'GET /issues/comments/cursor', 'POST /issues/:issueId/comments', 'GET /issues/:issueId/comments',
  'POST /issues/attachments/batch', 'GET /issues/:issueId/attachments', 'GET /attachments',
  'GET /issue-sources', 'POST /issue-sources/batch', 'PUT /issue-sources/:id', 'DELETE /issue-sources/:id',
  'POST /files', 'GET /files/:fileId', 'DELETE /files/:fileId',
  'GET /health', 'GET /version', 'POST /admin/shutdown',
  'PUT /admin/accounts/:accountId/role', 'POST /admin/accounts/:accountId/password',
  'GET /admin/accounts',
]

export interface AppContext {
  config: Config
  db: DatabaseSync
  authCache: AuthCache
  /** Sample auth extension point; an organization service only needs to implement the same HTTP protocol. */
  auth: AuthProvider
  rateLimiter: RateLimiter
  accounts: AccountService
  projects: ProjectService
  devices: DeviceService
  issues: IssueService
  files: FileService
  /** Shutdown hook: injected by main.ts */
  shutdown: (reason: string) => void
  startedAt: number
  shutdownToken: string | null
  /** Whether shutdown is in progress (M1 returns 503) */
  stopping: boolean
  /** Ops entry point: write config.json / run/server.json on demand (not polled). */
  ensureRuntimeFiles?: () => void
}

export interface CreateContextArgs {
  config: Config
  db: DatabaseSync
  shutdown?: (reason: string) => void
  failureDelayMs?: number
  /** false = disable rate limiting (tests only) */
  rateLimit?: boolean
  /** Override sample auth; organizations can inject their own provider or implement the HTTP protocol directly. */
  auth?: AuthProvider
}

export function createContext(args: CreateContextArgs): AppContext {
  const { config, db } = args
  const authCache = new AuthCache(config.authCacheTtlMs)
  const rateLimiter =
    args.rateLimit === false || config.rateLimit === false
      ? new RateLimiter({})
      : new RateLimiter({
          ip: [{ limit: 10, windowMs: 60_000 }],
          account: [
            { limit: 5, windowMs: 60_000 },
            { limit: 30, windowMs: 3_600_000 },
          ],
        })
  const accounts = new AccountService({
    db,
    ttlSeconds: config.tokenTtlSeconds,
    registration: config.registration,
    authCache,
    failureDelayMs: args.failureDelayMs ?? 300,
  })
  const auth = args.auth ?? new LocalJwtAuthProvider({
    db,
    ttlSeconds: config.tokenTtlSeconds,
    authCache,
  })
  const projects = new ProjectService({ db, privateMemberLimit: config.privateMemberLimit, accounts })
  const devices = new DeviceService({ db })
  const issues = new IssueService({ db, privateMemberLimit: config.privateMemberLimit })
  const files = new FileService({ db, dataDir: config.dataDir, maxUploadBytes: config.maxUploadBytes })

  return {
    config,
    db,
    authCache,
    auth,
    rateLimiter,
    accounts,
    projects,
    devices,
    issues,
    files,
    shutdown: args.shutdown ?? (() => {}),
    startedAt: Date.now(),
    shutdownToken: null,
    stopping: false,
  }
}
