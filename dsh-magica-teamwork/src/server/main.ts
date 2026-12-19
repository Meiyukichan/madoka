/**
 * bin entry: resolve config → open/migrate DB → acquire the single-instance lock → listen → graceful shutdown.
 *
 * Zero manual steps for users: directories, database, and schema are all set up automatically here.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { openDatabase, type DatabaseHandle } from './db/database.js'
import { resolveConfig, HELP } from './config.js'
import { createContext, PROTOCOL, SERVICE_VERSION, type AppContext } from './context.js'
import type { AuthProvider } from './auth/provider.js'
import { buildApp } from './app.js'
import { pathToFileURL } from 'node:url'
import { isLoopback } from './http/auth-hook.js'
import { formatDomain } from '../shared/domain.js'

interface LockFile {
  pid: number
  host: string
  port: number
  startedAt: string
  version: string
  protocol: string
  shutdownToken: string
}

export interface StartServerOptions {
  argv?: string[]
  /** For tests: pass an in-memory DB or temporary directory directly */
  dataDir?: string
  port?: number
  log?: (msg: string) => void
  /** For tests: disable rate limiting (do not pass false in production) */
  rateLimit?: boolean
  /** Override sample auth; organizations may deploy their own full service. */
  auth?: AuthProvider
}

export interface RunningServer {
  ctx: AppContext
  app: Awaited<ReturnType<typeof buildApp>['listen']> extends never ? never : ReturnType<typeof buildApp>
  port: number
  host: string
  lockPath: string | null
  close: () => Promise<void>
}

/** Reusable by tests and external integrations: start a full service */
export async function startServer(options: StartServerOptions = {}): Promise<{
  app: ReturnType<typeof buildApp>
  ctx: AppContext
  db: DatabaseHandle
  port: number
  host: string
  close: () => Promise<void>
}> {
  const log = options.log ?? ((m: string) => process.stdout.write(`${m}\n`))
  const argv = [...(options.argv ?? [])]
  if (options.dataDir !== undefined && !argv.includes('--data-dir')) argv.push('--data-dir', options.dataDir)
  if (options.port !== undefined && !argv.includes('--port')) argv.push('--port', String(options.port))
  const { config, action } = resolveConfig({ argv })
  if (action === 'help') {
    process.stdout.write(HELP)
    throw new Error('help')
  }
  if (action === 'version') {
    process.stdout.write(`${SERVICE_VERSION} (${PROTOCOL})\n`)
    throw new Error('version')
  }
  const finalConfig = {
    ...config,
    ...(options.dataDir ? { dataDir: options.dataDir, dbPath: join(options.dataDir, 'teamwork.db') } : {}),
    ...(options.port !== undefined ? { port: options.port } : {}),
  }

  // The single-instance lock must come **before** opening the DB: even if a second instance exits right after, it must not migrate a database that is in service.
  const runDir = join(finalConfig.dataDir, 'run')
  mkdirSync(runDir, { recursive: true })
  const lockPath = join(runDir, 'server.json')
  const shutdownToken = randomUUID()
  if (existsSync(lockPath)) {
    const existing = safeReadLock(lockPath)
    if (existing && existing.pid !== process.pid) {
      // A live process does not mean a live service: pids get reused. Go by whether the service responds.
      const alive = pidAlive(existing.pid)
      if (alive && await instanceServing(existing)) {
        throw new Error(
          `已有实例在运行（pid=${existing.pid}, ${existing.host}:${existing.port}, startedAt=${existing.startedAt}）。` +
            `要重启请先调 POST /dsh-teamwork/v1/admin/shutdown。`,
        )
      }
      // The lock points at a dead instance: delete it. Leaving it would make every later startup
      // fall back to "the lock's service is unreachable", breaking single-instance protection;
      // and close() only removes the file when pid equals our own, so it would never be cleaned up.
      try {
        unlinkSync(lockPath)
      } catch {
        /* already taken by someone else */
      }
      log(`[server] 接管陈旧锁：pid=${existing.pid} ${alive ? '存在但服务不可达（pid 复用或已僵死）' : '已不存在'}`)
    }
  }

  const db = openDatabase({ path: finalConfig.dbPath, log })
  const lock: LockFile = {
    pid: process.pid,
    host: finalConfig.host,
    port: finalConfig.port,
    startedAt: new Date().toISOString(),
    version: SERVICE_VERSION,
    protocol: PROTOCOL,
    shutdownToken,
  }

  let closing = false
  const ctx = createContext({
    config: finalConfig,
    db: db.db,
    rateLimit: options.rateLimit,
    ...(options.auth === undefined ? {} : { auth: options.auth }),
    shutdown: () => {
      void close()
    },
  })
  ctx.shutdownToken = shutdownToken

  const app = buildApp({ ctx, logger: false })

  const close = async (): Promise<void> => {
    if (closing) return
    closing = true
    ctx.stopping = true
    try {
      const grace = setTimeout(() => {
        // In-flight requests may block close() indefinitely; force-disconnect at the deadline
        app.server.closeAllConnections?.()
      }, finalConfig.shutdownGraceMs)
      await app.close()
      clearTimeout(grace)
    } catch (err) {
      log(`[server] 关闭时出错：${(err as Error).message}`)
    } finally {
      try {
        db.close()
      } catch {
        /* ignore */
      }
      if (existsSync(lockPath)) {
        try {
          const current = safeReadLock(lockPath)
          if (current?.shutdownToken === shutdownToken || current?.pid === process.pid) unlinkSync(lockPath)
        } catch {
          /* ignore */
        }
      }
    }
  }

  try {
    await app.listen({ host: finalConfig.host, port: finalConfig.port })
  } catch (err) {
    await close()
    throw err
  }
  const address = app.server.address()
  const actualPort = typeof address === 'object' && address !== null ? address.port : finalConfig.port
  const configPath = join(finalConfig.dataDir, 'config.json')
  const template = {
    domain: finalConfig.port === 0 ? formatDomain(finalConfig.host, actualPort) : finalConfig.domain,
    tokenTtlDays: Math.round(finalConfig.tokenTtlSeconds / 86_400),
    maxUploadMb: Math.round(finalConfig.maxUploadBytes / (1024 * 1024)),
    shutdownGraceMs: finalConfig.shutdownGraceMs,
    startTimeoutMs: finalConfig.startTimeoutMs,
    registration: finalConfig.registration,
    privateMemberLimit: finalConfig.privateMemberLimit,
    authCacheTtlMs: finalConfig.authCacheTtlMs,
    rateLimit: finalConfig.rateLimit,
    localServiceRestart: false,
    logLevel: finalConfig.logLevel,
    logFile: finalConfig.logFile,
  }
  const lockBody = (port: number): string => JSON.stringify({ ...lock, pid: process.pid, port }, null, 2)

  /**
   * Write our own lock atomically.
   *
   * The lock describes **the running instance**, not user configuration: unlike `config.json`
   * it must always be rewritten, otherwise a stale lock taken over at startup would keep
   * describing the dead instance forever (and `close()` only removes a lock whose pid is ours).
   */
  const writeLock = (): void => {
    try {
      const tmp = `${lockPath}.tmp`
      writeFileSync(tmp, lockBody(actualPort), { mode: 0o600 })
      renameSync(tmp, lockPath)
    } catch {
      /* best-effort */
    }
  }

  // A fresh install should leave a visible, editable file with every effective setting.
  // Never overwrite a user file. Re-check periodically so a deleted file self-heals while
  // the service is already running (dsh dev then sees the same state on every restart).
  const ensureRuntimeFiles = (): void => {
    if (closing) return
    writeLock()
    if (!existsSync(configPath)) {
      try {
        writeFileSync(configPath, `${JSON.stringify(template, null, 2)}\n`, {
          encoding: 'utf8',
          flag: 'wx',
        })
      } catch {
        /* another process may have won the race; its file is equally valid */
      }
    }
  }
  ctx.ensureRuntimeFiles = ensureRuntimeFiles
  ensureRuntimeFiles()
  log(`[server] listening on http://${finalConfig.host}:${actualPort}${''}`)
  log(`[server] data: ${finalConfig.dataDir}`)

  return { app, ctx, db, port: actualPort, host: finalConfig.host, close }
}

function safeReadLock(path: string): LockFile | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as LockFile
  } catch {
    return null
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * Whether the instance in the lock is actually still serving.
 *
 * `pidAlive` only says "this pid is occupied" — the OS reuses pids (in practice we have seen a
 * lock's pid taken over by a browser), so every startup concludes "an instance is already running"
 * and exits, and the data plane never starts. So liveness is judged by **whether the service
 * responds**, and the pid in the response must match the lock (to avoid treating someone else
 * that took the port as ourselves).
 *
 * @param lock - lock file contents.
 * @returns true if that instance is still serving normally.
 */
async function instanceServing(lock: LockFile): Promise<boolean> {
  try {
    const response = await fetch(`http://${lock.host}:${String(lock.port)}/dsh-teamwork/v1/health`, {
      signal: AbortSignal.timeout(1_500),
    })
    if (!response.ok) return false
    const body = (await response.json()) as { pid?: unknown }
    return body.pid === lock.pid
  } catch {
    return false
  }
}

/** CLI entry */
export async function main(argv = process.argv.slice(2)): Promise<void> {
  if (argv[0] === 'serve') argv = argv.slice(1)
  const { action } = resolveConfig({ argv })
  if (action === 'help') {
    process.stdout.write(HELP)
    return
  }
  if (action === 'version') {
    process.stdout.write(`${SERVICE_VERSION} (${PROTOCOL})\n`)
    return
  }

  const running = await startServer({ argv })
  const shutdown = (reason: string): void => {
    process.stdout.write(`[server] shutting down (${reason})\n`)
    void running.close().then(() => process.exit(0))
  }
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
  process.on('uncaughtException', (err) => {
    process.stderr.write(`[server] uncaught exception: ${err.stack ?? err.message}\n`)
    shutdown('uncaughtException')
  })
  process.on('unhandledRejection', (reason) => {
    process.stderr.write(`[server] unhandled rejection: ${String(reason)}\n`)
    shutdown('unhandledRejection')
  })
}


/** Auto-start when executed directly as a bin; when imported, only export startServer / main */
const invokedDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href
if (invokedDirectly) {
  void main().catch((err: unknown) => {
    process.stderr.write('[server] 启动失败：' + String((err as Error).message) + '\n')
    process.exit(1)
  })
}