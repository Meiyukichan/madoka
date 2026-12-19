/**
 * Local service lifecycle: when the domain resolves to local, ensure that local service is alive.
 *
 * Why it lives in the SDK: the local service (`dsh-teamwork` reference implementation) is part of
 * the local data plane; whoever uses the SDK may need it alive. The caller (castboard plugin host
 * side) calls it once during assembly.
 *
 * Semantics (not "blindly restart", but "ensure availability"):
 * 1. If local does not apply → `skipped` (remote services are not ours; never ssh/pkill someone else's machine);
 * 2. `GET {baseUrl}/health` passes → `already-running`;
 * 3. A recorded pid (`<dataDir>/.teamwork-service.pid`) exists and the process is dead / probe fails → clear it and start;
 * 4. After starting, probe with **exponential backoff**; on timeout return `failed` (with the last error, never throw).
 *
 * All side effects (fetch / spawn / pid / clock) are injectable for unit tests.
 *
 * @module dsh-teamwork/sdk/local-service
 */
import { closeSync, existsSync, openSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { teamworkBaseUrl, readServerConfig } from './env.js'
import { parseDomain } from '../shared/domain.js'
import { castboardFail, castboardOk, type CastboardResult } from './result.js'

/** Only loopback addresses are accepted; `0.0.0.0` is not "local" and never allowed for local startup. */
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const FORBIDDEN_HOSTS = new Set(['0.0.0.0', '::', '[::]'])

/** An unspecified address (which would expose the service on all interfaces) must be rejected. */
function isForbiddenHost(host: string): boolean {
  return FORBIDDEN_HOSTS.has(host.toLowerCase())
}

/** Whether the URL points at this machine. */
export function isLocalDomain(baseUrl: string): boolean {
  try {
    const url = new URL(baseUrl)
    return LOCAL_HOSTS.has(url.hostname)
  } catch {
    return false
  }
}

/** Get the port from a baseUrl (path prefixes like `/dsh-teamwork/v1` are ignored). */
export function portOf(baseUrl: string, fallback = 3939): number {
  try {
    const url = new URL(baseUrl)
    if (url.port !== '') return Number(url.port)
    return url.protocol === 'https:' ? 443 : 80
  } catch {
    return fallback
  }
}

/** Result of one health probe. */
export interface LocalServiceProbe {
  healthy: boolean
  status?: number
  error?: string
}

/** Launch command. */
export interface LocalServiceCommand {
  /** Executable (defaults to `dsh-teamwork`, the bin of the teamwork package). */
  bin: string
  /** Extra arguments (`--port` and the data dir are appended automatically). */
  args?: readonly string[]
  /** Data directory (the pid file also goes here). */
  dataDir: string
}

/**
 * Resolve this package's own CLI entry. The publish layout is owned by this package,
 * so callers must not guess `lib/index.js`.
 */
export function localServiceCommand(dataDir: string): LocalServiceCommand {
  let current = dirname(fileURLToPath(import.meta.url))
  for (let depth = 0; depth < 6; depth += 1) {
    const file = join(current, 'package.json')
    if (existsSync(file)) {
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
          name?: string
          bin?: string | Record<string, string>
        }
        if (parsed.name === '@meiyukichan/dsh-magica-teamwork') {
          const bin = typeof parsed.bin === 'string' ? parsed.bin : parsed.bin?.['dsh-teamwork']
          if (typeof bin !== 'string' || bin === '') throw new Error('teamwork package has no dsh-teamwork bin')
          return { bin: process.execPath, args: [join(current, bin)], dataDir }
        }
      } catch (error) {
        if (error instanceof Error && error.message.includes('no dsh-teamwork bin')) throw error
      }
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  throw new Error('cannot locate the teamwork package root')
}

/** Options. */
export interface EnsureLocalServiceOptions {
  /** Service base URL; omit to use this package's normal environment resolution. */
  baseUrl?: string
  /** Launch command; when omitted and `autostart` is off, only probe without starting. */
  command?: LocalServiceCommand
  /** Auto-start with this package's own bin when local and not running. */
  autostart?: boolean
  /** Data directory for `autostart` (default `~/.dsh/storages/teamwork`). */
  dataDir?: string
  /** Single probe timeout (default 1500ms). */
  probeTimeoutMs?: number
  /** Total time to wait for readiness after starting (default 15000ms). */
  startTimeoutMs?: number
  /** Initial backoff (default 200ms, ×1.6 each time, capped at 1500ms). */
  backoffMs?: number
  /** Injected fetch (defaults to global). */
  fetchImpl?: typeof fetch
  /** Injected spawn (defaults to `node:child_process` detached spawn). */
  spawnImpl?: (bin: string, args: readonly string[]) => number | undefined
  /** Injected clock. */
  now?: () => number
  /** Injected sleep. */
  sleep?: (ms: number) => Promise<void>
  /** Logger. */
  log?: (level: 'info' | 'warn', event: string, detail?: unknown) => void
}

/** Result data. */
export interface LocalServiceState {
  baseUrl: string
  action: 'already-running' | 'started' | 'restarted' | 'skipped'
  port: number
  pid?: number
  waitedMs: number
}

/** Health endpoint (keeps the base URL path prefix; the server only mounts `/dsh-teamwork/v1/health`). */
export function healthUrlOf(baseUrl: string): string {
  const url = new URL(baseUrl)
  const prefix = url.pathname.replace(/\/+$/, '')
  return `${url.origin}${prefix}/health`
}

/** Pid file path. */
export function pidFileOf(dataDir: string): string {
  return join(dataDir, '.teamwork-service.pid')
}


/**
 * Startup/restart lock file.
 *
 * Multiple dsh web processes call `ensureLocalService()` concurrently. The pid file is written only
 * after spawn, which does not stop the "two processes both fail the probe and spawn at once" race;
 * here the atomic creation of `open(..., 'wx')` acts as a **cross-process startup lease**: the winner
 * spawns/restarts, the others just wait for health.
 */
export function lockFileOf(dataDir: string): string {
  return join(dataDir, '.teamwork-service.lock')
}

export interface ServiceLock {
  /** Pid of the lock holder (**the plugin process**, not the launched service). */
  pid: number
  port: number
  at: number
}

/** Read the lock file (a bad file is treated as absent). */
export function readServiceLock(file: string): ServiceLock | undefined {
  if (!existsSync(file)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<ServiceLock>
    if (!Number.isInteger(parsed.pid) || (parsed.pid ?? 0) <= 0) return undefined
    return {
      pid: parsed.pid!,
      port: Number.isInteger(parsed.port) ? parsed.port! : 0,
      at: Number.isFinite(parsed.at) ? parsed.at! : 0,
    }
  } catch {
    return undefined
  }
}

/** Whether a local process is still alive (EPERM still counts as alive). */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as { code?: string }).code === 'EPERM'
  }
}

/**
 * Try to acquire the startup lock. Returns true = this process is responsible for starting;
 * false = another live process is starting/restarting. When the holder is dead (or the lock file is
 * corrupt), remove the old lock and try once more.
 */
export function acquireServiceLock(file: string, port: number, now: () => number = Date.now): boolean {
  mkdirSync(dirname(file), { recursive: true })
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(file, 'wx')
      try {
        const lock: ServiceLock = { pid: process.pid, port, at: now() }
        writeFileSync(fd, `${JSON.stringify(lock)}\n`, 'utf8')
      } finally {
        closeSync(fd)
      }
      return true
    } catch (error) {
      if ((error as { code?: string }).code !== 'EEXIST') return false
      const holder = readServiceLock(file)
      // Same process already owns it (or another live process does): wait, never steal.
      if (holder !== undefined && (holder.pid === process.pid || isProcessAlive(holder.pid))) return false
      // Dead holder or unreadable lock: remove and retry once.
      rmSync(file, { force: true })
    }
  }
  return false
}

/** Release the startup lock (delete only our own lock). */
export function releaseServiceLock(file: string): void {
  const holder = readServiceLock(file)
  if (holder !== undefined && holder.pid !== process.pid) return
  rmSync(file, { force: true })
}

/** Probe health (never throws). */
export async function probeLocalService(
  baseUrl: string,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<LocalServiceProbe> {
  const fetchImpl = options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? 1500
  try {
    const response = await fetchImpl(healthUrlOf(baseUrl), {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { accept: 'application/json' },
    })
    return { healthy: response.ok, status: response.status }
  } catch (error) {
    return { healthy: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/** When the service is already running, ask it to rewrite deleted runtime files; ignore a 404 from an old service. */
async function requestRuntimeFiles(baseUrl: string, fetchImpl: typeof fetch): Promise<void> {
  try {
    await fetchImpl(`${baseUrl.replace(/\/+$/, '')}/admin/runtime-files`, {
      method: 'POST',
      signal: AbortSignal.timeout(1_000),
      headers: { accept: 'application/json' },
    })
  } catch {
    /* best-effort: old service, network hiccup, or shutdown race */
  }
}

/** Whether the TCP port is still listening (more reliable than health: a crashing service may also refuse health). */
async function isPortOpen(host: string, port: number, timeoutMs = 400): Promise<boolean> {
  return new Promise(resolve => {
    const socket = createConnection({ host: host.replace(/^\[|\]$/g, ''), port })
    const done = (value: boolean): void => {
      socket.destroy()
      resolve(value)
    }
    socket.once('connect', () => { done(true) })
    socket.once('error', () => { done(false) })
    socket.setTimeout(timeoutMs, () => { done(false) })
  })
}

async function waitPortFree(host: string, port: number, sleep: (ms: number) => Promise<void>, timeoutMs = 3000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!(await isPortOpen(host, port))) return true
    await sleep(250)
  }
  return !(await isPortOpen(host, port))
}

/** Request `/admin/shutdown` first, fall back to SIGTERM; follows the graceful-shutdown pattern. */
async function stopLocalService(
  baseUrl: string,
  pid: number | undefined,
  fetchImpl: typeof fetch,
  sleep: (ms: number) => Promise<void>,
  log: (level: 'info' | 'warn', event: string, detail?: unknown) => void,
): Promise<boolean> {
  const url = new URL(baseUrl)
  const host = url.hostname
  const port = portOf(baseUrl)
  const shutdownUrl = new URL('/dsh-teamwork/v1/admin/shutdown', url)

  try {
    const response = await fetchImpl(shutdownUrl, {
      method: 'POST',
      signal: AbortSignal.timeout(2000),
    })
    if (response.ok && await waitPortFree(host, port, sleep)) {
      log('info', 'local-service.shutdown', { port })
      return true
    }
  } catch (error) {
    log('warn', 'local-service.shutdown-failed', error instanceof Error ? error.message : String(error))
  }

  if (pid !== undefined) {
    try {
      process.kill(pid, 'SIGTERM')
      log('warn', 'local-service.sigterm', { pid, port })
      if (await waitPortFree(host, port, sleep)) return true
    } catch (error) {
      log('warn', 'local-service.sigterm-failed', error instanceof Error ? error.message : String(error))
    }
  }

  return !(await isPortOpen(host, port))
}

/** Read the recorded pid (a bad file is treated as absent). */
export function readPid(file: string): number | undefined {
  if (!existsSync(file)) return undefined
  try {
    const value = Number(readFileSync(file, 'utf8').trim())
    return Number.isInteger(value) && value > 0 ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * Default spawn: detached + stdio ignore; never take over the child's output pipes.
 *
 * The `error` event must be handled: spawn failures (EACCES, ENOMEM) are reported
 * asynchronously, and an unhandled one would surface as an uncaught exception inside the
 * dsh web process. It is only logged — the health probe already reports a service that
 * never came up.
 */
function defaultSpawn(bin: string, args: readonly string[]): number | undefined {
  // Lazy require: the browser bundle must not resolve node:child_process
  const { spawn } = process.getBuiltinModule('node:child_process') as typeof import('node:child_process')
  const child = spawn(bin, [...args], { detached: true, stdio: 'ignore', windowsHide: true })
  child.on('error', () => { /* reported by the health probe as a fallback */ })
  child.unref()
  return child.pid
}

/**
 * Ensure the local service is available.
 *
 * Returns `CastboardResult<LocalServiceState>`; **never throws**, failures are also envelopes
 * (consistent with other SDK methods).
 */
export async function ensureLocalService(options: EnsureLocalServiceOptions): Promise<CastboardResult<LocalServiceState>> {
  const baseUrl = options.baseUrl ?? teamworkBaseUrl().value
  if (baseUrl === '') {
    return castboardFail({ code: 'invalid_host', status: 0, reason: 'cannot resolve the teamwork base URL' })
  }
  const command = options.command ?? (options.autostart === true
    ? localServiceCommand(options.dataDir ?? join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'storages', 'teamwork'))
    : undefined)
  const log = options.log ?? ((): void => {})
  const now = options.now ?? (() => Date.now())
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms) }))
  const started = now()

  // Startup policy follows config.json:
  // - absent / local domain (localhost, 127.x, ::1) -> manage the local service;
  // - remote domain -> leave it alone (use the remote service);
  // - 0.0.0.0 / :: -> refuse (would expose the service on every interface).
  const config = readServerConfig()
  const configuredDomain = config.domain === null ? null : parseDomain(config.domain)
  const configuredHost = configuredDomain?.host ?? config.host
  if (configuredHost !== null && isForbiddenHost(configuredHost)) {
    return castboardFail({
      code: 'invalid_host',
      status: 0,
      reason: `config.json 的 domain 不能是 ${configuredHost}：请写 127.0.0.1:端口，或线上域名（不带端口）`,
    })
  }
  if (configuredHost !== null && !LOCAL_HOSTS.has(configuredHost.toLowerCase())) {
    return castboardOk(0, { baseUrl, action: 'skipped', port: portOf(baseUrl), waitedMs: 0 })
  }

  if (!isLocalDomain(baseUrl)) {
    return castboardOk(0, { baseUrl, action: 'skipped', port: portOf(baseUrl), waitedMs: 0 })
  }

  const port = portOf(baseUrl)
  const probeOnce = (): Promise<LocalServiceProbe> =>
    probeLocalService(baseUrl, { fetchImpl: options.fetchImpl, timeoutMs: options.probeTimeoutMs })

  const first = await probeOnce()
  if (first.healthy) {
    if (config.localServiceRestart !== true || command === undefined) {
      await requestRuntimeFiles(baseUrl, options.fetchImpl ?? fetch)
      return castboardOk(0, { baseUrl, action: 'already-running', port, waitedMs: now() - started })
    }
    const runningPid = readPid(pidFileOf(command.dataDir))
    log('info', 'local-service.restart-requested', { port, pid: runningPid })
    const stopped = await stopLocalService(
      baseUrl,
      runningPid,
      options.fetchImpl ?? fetch,
      sleep,
      log,
    )
    if (!stopped) {
      return castboardFail({
        code: 'network_error',
        status: 0,
        reason: `localServiceRestart=true，但无法停止现有的本地服务（${healthUrlOf(baseUrl)}）`,
      })
    }
  }

  if (command === undefined) {
    return castboardFail({
      code: 'unsupported',
      status: 0,
      reason: `本地服务未运行且没有给启动命令（${healthUrlOf(baseUrl)}）`,
    })
  }

  const lockFile = lockFileOf(command.dataDir)
  const deadline = now() + (options.startTimeoutMs ?? 15_000)

  if (!acquireServiceLock(lockFile, port, now)) {
    // Another live process owns startup/restart: never spawn here, only wait for health.
    log('info', 'local-service.waiting', { port, owner: readServiceLock(lockFile)?.pid })
    let last: LocalServiceProbe = first
    let wait = options.backoffMs ?? 200
    while (now() < deadline) {
      await sleep(wait)
      wait = Math.min(Math.round(wait * 1.6), 1500)
      last = await probeOnce()
      if (last.healthy) {
        await requestRuntimeFiles(baseUrl, options.fetchImpl ?? fetch)
        const servicePid = readPid(pidFileOf(command.dataDir))
        return castboardOk(0, {
          baseUrl,
          action: 'already-running',
          port,
          ...(servicePid === undefined ? {} : { pid: servicePid }),
          waitedMs: now() - started,
        })
      }
    }
    return castboardFail({
      code: 'network_error',
      status: 0,
      reason: `另一个进程正在启动本地服务，等待超时（${healthUrlOf(baseUrl)}）：${last.error ?? `status ${String(last.status ?? 0)}`}`,
    })
  }

  try {
    // Another process may have finished between our first probe and the lock acquisition.
    const second = await probeOnce()
    if (second.healthy) {
      await requestRuntimeFiles(baseUrl, options.fetchImpl ?? fetch)
      return castboardOk(0, { baseUrl, action: 'already-running', port, waitedMs: now() - started })
    }

    const pidFile = pidFileOf(command.dataDir)
    const stalePid = readPid(pidFile)
    const url = new URL(baseUrl)
    const occupied = await isPortOpen(url.hostname, port)
    const restarting = occupied || stalePid !== undefined

    // Probe failed but the port is still open: gracefully stop it first; never start another process racing for the same port.
    if (occupied) {
      log('warn', 'local-service.restarting', { port, pid: stalePid })
      const stopped = await stopLocalService(
        baseUrl,
        stalePid,
        options.fetchImpl ?? fetch,
        sleep,
        log,
      )
      if (!stopped) {
        return castboardFail({
          code: 'network_error',
          status: 0,
          reason: `端口 ${String(port)} 仍被占用，旧的 teamwork 服务未能优雅退出`,
        })
      }
    }
    if (stalePid !== undefined) {
      log('warn', 'local-service.stale-pid', { pid: stalePid })
      rmSync(pidFile, { force: true })
    }

    const args = [...(command.args ?? []), '--port', String(port), '--data-dir', command.dataDir]
    let pid: number | undefined
    try {
      mkdirSync(dirname(pidFile), { recursive: true })
      pid = (options.spawnImpl ?? defaultSpawn)(command.bin, args)
      if (pid !== undefined) writeFileSync(pidFile, String(pid), 'utf8')
      log('info', 'local-service.spawned', { pid, port })
    } catch (error) {
      return castboardFail({
        code: 'network_error',
        status: 0,
        reason: `拉起本地服务失败：${error instanceof Error ? error.message : String(error)}`,
      })
    }

    let wait = options.backoffMs ?? 200
    let last: LocalServiceProbe = second
    while (now() < deadline) {
      await sleep(wait)
      wait = Math.min(Math.round(wait * 1.6), 1500)
      last = await probeOnce()
      if (last.healthy) {
        return castboardOk(0, {
          baseUrl,
          action: restarting ? 'restarted' : 'started',
          port,
          pid,
          waitedMs: now() - started,
        })
      }
    }

    return castboardFail({
      code: 'network_error',
      status: 0,
      reason: `本地服务在 ${String(options.startTimeoutMs ?? 15_000)}ms 内未就绪（${healthUrlOf(baseUrl)}）：${last.error ?? `status ${String(last.status ?? 0)}`}`,
    })
  } finally {
    releaseServiceLock(lockFile)
  }
}
