/**
 * bin 入口：解析配置 → 打开/迁移数据库 → 抢单实例锁 → 监听 → 优雅停机。
 *
 * 用户侧零手工步骤：目录、数据库、表结构都在这里自动就绪。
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
  /** 测试用：直接给定内存库或临时目录 */
  dataDir?: string
  port?: number
  log?: (msg: string) => void
  /** 测试用：关闭限流（生产不要传 false） */
  rateLimit?: boolean
  /** 覆盖样例鉴权；企业也可部署自己的完整服务。 */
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

/** 供测试与外部集成复用：启动一个完整服务 */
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

  // 单实例锁必须**先于**开库：第二个实例即便随后退出，也不该对正在服务的数据库跑迁移。
  const runDir = join(finalConfig.dataDir, 'run')
  mkdirSync(runDir, { recursive: true })
  const lockPath = join(runDir, 'server.json')
  const shutdownToken = randomUUID()
  if (existsSync(lockPath)) {
    const existing = safeReadLock(lockPath)
    if (existing && existing.pid !== process.pid) {
      // 进程还在不代表服务还在：pid 会被复用。以「服务是否应答」为准。
      const alive = pidAlive(existing.pid)
      if (alive && await instanceServing(existing)) {
        throw new Error(
          `已有实例在运行（pid=${existing.pid}, ${existing.host}:${existing.port}, startedAt=${existing.startedAt}）。` +
            `要重启请先调 POST /dsh-teamwork/v1/admin/shutdown。`,
        )
      }
      // 锁里是死实例：删掉它。留着会让之后每次启动都退化成「锁里的服务不可达」，
      // 单实例保护失效，而 close() 只在 pid 等于自己时才删，这个文件再也没人清理。
      try {
        unlinkSync(lockPath)
      } catch {
        /* 已被别人收走 */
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
        // 在飞请求可能无限阻塞 close()，到点强制断开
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
 * 锁里那个实例是否真的还在服务。
 *
 * `pidAlive` 只说明「这个 pid 被占着」——操作系统会复用 pid（实测见过锁里的 pid 已经被
 * 浏览器占用），于是服务每次启动都判定「已有实例在运行」然后退出，数据面永远起不来。
 * 所以存活与否以**服务是否应答**为准，并且应答里的 pid 必须与锁一致（防止端口被别人占了
 * 却把对方当成自己）。
 *
 * @param lock - 锁文件内容。
 * @returns true 表示那个实例仍在正常服务。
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

/** CLI 入口 */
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


/** 作为 bin 直接执行时自动启动；被 import 时只导出 startServer / main */
const invokedDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href
if (invokedDirectly) {
  void main().catch((err: unknown) => {
    process.stderr.write('[server] 启动失败：' + String((err as Error).message) + '\n')
    process.exit(1)
  })
}