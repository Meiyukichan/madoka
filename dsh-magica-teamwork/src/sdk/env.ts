/**
 * Environment and instance discovery: **the lookup chain is uniformly "explicit argument > environment variable > config.json > default"**.
 *
 * Two file contracts (neither is written by this package; this package "reads someone else's"):
 *  - `$DSH_TEAMWORK_DATA ?? ($DSH_TEAMWORK_HOME ?? ~/.dsh/storages/teamwork)/server/config.json`
 *    — same source as `src/server/config.ts`; after the server changes ports, the local SDK follows automatically.
 *  - `~/.dsh/storages/webide/.local.device.json` + `{ host, port }`
 *    — written by dsh-webide; **uses only `os.homedir()`** (it does not read `DSH_HOME`; honoring it here would actually fail to find the file).
 *
 * Cache strategy: identity files use `path + mtimeMs` two-key invalidation; a bad file is parsed only once
 * (this is the 🟡 hot-path case; the right treatment is caching, not mechanically going async).
 *
 * Docs: `docs/design/castboard-sdk-design.zh.md` §4 / §12
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir, networkInterfaces, type NetworkInterfaceInfo } from 'node:os'
import { join, resolve } from 'node:path'
import { parseDomain } from '../shared/domain.js'

/** Protocol prefix (hardcoded on the server; overridable via constructor argument) */
export const DEFAULT_PREFIX = '/dsh-teamwork/v1'
/** Server default port (`src/server/config.ts` DEFAULTS.port) */
export const DEFAULT_SERVER_PORT = 3939
/** Server default host */
export const DEFAULT_SERVER_HOST = '127.0.0.1'

export interface CastboardDeviceIdentity {
  ip: string
  port?: number
  source: 'identity-file' | 'local-ip'
}

interface DeviceIdentityFile {
  host?: string
  port?: number
  ip?: string
}

// ────────────────────────────────────────────────────────────────────────────
// Directory and config
// ────────────────────────────────────────────────────────────────────────────

/** `$DSH_TEAMWORK_HOME` (credential directory; default `~/.dsh/storages/teamwork`) */
export function teamworkHome(): string {
  return process.env['DSH_TEAMWORK_HOME'] ?? join(homedir(), '.dsh', 'storages', 'teamwork')
}

/** Server data directory (`DSH_TEAMWORK_DATA` takes precedence; consistent with `src/server/config.ts`) */
export function teamworkDataDir(): string {
  return process.env['DSH_TEAMWORK_DATA'] ?? teamworkHome()
}

/** Strip `//` and `/* *\/` comments before JSON.parse (config files allow comments; same algorithm as the server) */
function parseJsonc(text: string): unknown {
  const noBlock = text.replace(/\/\*[\s\S]*?\*\//g, '')
  const noLine = noBlock
    .split(/\r?\n/)
    .map((line) => {
      let inStr = false
      for (let i = 0; i < line.length; i++) {
        const c = line[i]
        if (c === '"' && line[i - 1] !== '\\') inStr = !inStr
        if (!inStr && c === '/' && line[i + 1] === '/') return line.slice(0, i)
      }
      return line
    })
    .join('\n')
  return JSON.parse(noLine)
}

interface ConfigCacheEntry {
  path: string
  mtimeMs: number
  value: {
    domain: string | null
    host: string | null
    port: number | null
    localServiceRestart: boolean
  }
}

let configCache: ConfigCacheEntry | null = null

/** Read `domain` from `<dataDir>/config.json` (compatible with legacy `host`/`port`; any failure is treated as "absent", never throws) */
export function readServerConfig(): { domain: string | null; host: string | null; port: number | null; localServiceRestart: boolean } {
  const path = resolve(join(teamworkDataDir(), 'config.json'))
  let mtimeMs: number
  try {
    mtimeMs = statSync(path).mtimeMs
  } catch {
    configCache = null
    return { domain: null, host: null, port: null, localServiceRestart: false }
  }
  if (configCache !== null && configCache.path === path && configCache.mtimeMs === mtimeMs) {
    return configCache.value
  }
  let value: { domain: string | null; host: string | null; port: number | null; localServiceRestart: boolean } = {
    domain: null,
    host: null,
    port: null,
    localServiceRestart: false,
  }
  try {
    const parsed = parseJsonc(readFileSync(path, 'utf8'))
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const raw = parsed as Record<string, unknown>
      const domainText = typeof raw['domain'] === 'string' && raw['domain'].trim() !== '' ? raw['domain'].trim() : null
      const domainParts = domainText === null ? null : parseDomain(domainText)
      const host = typeof raw['host'] === 'string' && raw['host'].trim() !== '' ? raw['host'].trim() : null
      const portNumber = typeof raw['port'] === 'number' ? raw['port'] : Number(raw['port'])
      const port = Number.isInteger(portNumber) && portNumber >= 0 && portNumber <= 65535 ? portNumber : null
      value = {
        domain: domainParts === null ? null : domainText,
        host: domainParts?.host ?? host,
        port: domainParts?.port ?? port,
        localServiceRestart: raw['localServiceRestart'] === true,
      }
    }
  } catch {
    /* Bad file treated as "absent"; the same bad file is covered by the mtime cache, so it is not parsed repeatedly */
  }
  configCache = { path, mtimeMs, value }
  return value
}

/** Whether config explicitly set host / port (determines whether to keep the default port) */
function portFromConfig(): number | null {
  return readServerConfig().port
}

function hostFromConfig(): string | null {
  return readServerConfig().host
}

// ────────────────────────────────────────────────────────────────────────────
// baseUrl
// ────────────────────────────────────────────────────────────────────────────

export interface BaseUrlOptions {
  baseUrl?: string
  host?: string
  port?: number
  prefix?: string
}

export type BaseUrlResolution =
  | { ok: true; value: string }
  | { ok: false; reason: string; value: string }

function envFirst(keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = process.env[key]
    if (value !== undefined && value.trim() !== '') return value.trim()
  }
  return null
}

function withProtocol(raw: string): string {
  return /^https?:\/\//i.test(raw) ? raw : `http://${raw}`
}

/** When `domain` has no scheme: http locally, https in production (production does not include a port). */
function withDomainProtocol(raw: string): string {
  if (/^https?:\/\//i.test(raw)) return raw
  const parts = parseDomain(raw)
  return parts === null ? raw : `${parts.scheme}://${raw}`
}

/** Fill in the prefix and default port, and validate the prefix (the prefix is part of the contract; do not guess) */
export function normalizeBaseUrl(raw: string, prefix: string = DEFAULT_PREFIX): BaseUrlResolution {
  const trimmed = raw.trim().replace(/\/+$/, '')
  let url: URL
  try {
    url = new URL(withProtocol(trimmed))
  } catch {
    return { ok: false, reason: `baseUrl 不是合法 URL：${raw}`, value: raw }
  }
  const normalizedPrefix = `/${prefix.replace(/^\/+/, '').replace(/\/+$/, '')}`
  const forbidden = new Set(['0.0.0.0', '::', '[::]'])
  if (forbidden.has(url.hostname.toLowerCase())) {
    return { ok: false, reason: `domain 不能是 ${url.hostname}：请写 127.0.0.1:端口，或线上域名`, value: raw }
  }
  const path = url.pathname.replace(/\/+$/, '')
  if (path === '' || path === '/') {
    url.pathname = normalizedPrefix
  } else if (path === normalizedPrefix) {
    url.pathname = normalizedPrefix
  } else {
    return {
      ok: false,
      reason: `baseUrl 不能带业务路径（前缀只认 ${normalizedPrefix}）：${raw}。需要换前缀请用 options.prefix`,
      value: raw,
    }
  }
  if (url.port === '' && url.protocol === 'http:') url.port = String(DEFAULT_SERVER_PORT)
  return { ok: true, value: `${url.origin}${url.pathname}` }
}

/**
 * Resolve baseUrl (including the `/dsh-teamwork/v1` prefix).
 *
 * Priority: `baseUrl` > `host`+`port` > `DSH_TEAMWORK_URL` > `DSH_TEAMWORK_HOST`/`_PORT` >
 *         `<dataDir>/config.json` > `127.0.0.1:3939`
 */
export function teamworkBaseUrl(options: BaseUrlOptions = {}): BaseUrlResolution {
  const prefix = options.prefix ?? DEFAULT_PREFIX
  if (options.baseUrl !== undefined && options.baseUrl.trim() !== '') {
    return normalizeBaseUrl(options.baseUrl, prefix)
  }
  if (options.host !== undefined && options.host.trim() !== '') {
    const port = options.port ?? portFromConfig() ?? DEFAULT_SERVER_PORT
    return normalizeBaseUrl(`${options.host.trim()}:${port}`, prefix)
  }
  const envUrl = envFirst(['DSH_TEAMWORK_URL'])
  if (envUrl !== null) return normalizeBaseUrl(envUrl, prefix)

  const envHost = envFirst(['DSH_TEAMWORK_HOST'])
  const envPort = envFirst(['DSH_TEAMWORK_PORT'])
  if (envHost !== null || envPort !== null) {
    const host = envHost ?? hostFromConfig() ?? DEFAULT_SERVER_HOST
    const parsedPort = envPort === null ? Number.NaN : Number(envPort)
    const port = Number.isInteger(parsedPort) ? parsedPort : portFromConfig() ?? DEFAULT_SERVER_PORT
    return normalizeBaseUrl(`${host}:${port}`, prefix)
  }

  const config = readServerConfig()
  if (config.domain !== null) {
    return normalizeBaseUrl(withDomainProtocol(config.domain), prefix)
  }
  if (config.host !== null || config.port !== null) {
    return normalizeBaseUrl(`${config.host ?? DEFAULT_SERVER_HOST}:${config.port ?? DEFAULT_SERVER_PORT}`, prefix)
  }
  return normalizeBaseUrl(`${DEFAULT_SERVER_HOST}:${DEFAULT_SERVER_PORT}`, prefix)
}

// ────────────────────────────────────────────────────────────────────────────
// Local identity / instance
// ────────────────────────────────────────────────────────────────────────────

/** Identity file path (`DSH_TEAMWORK_DEVICE_FILE` > `~/.dsh/storages/webide/.local.device.json`) */
export function teamworkDeviceFile(): string {
  const override = process.env['DSH_TEAMWORK_DEVICE_FILE']
  if (override !== undefined && override.trim() !== '') return resolve(override.trim())
  return join(homedir(), '.dsh', 'storages', 'webide', '.local.device.json')
}

const HOST_PATTERN = /^[A-Za-z0-9._:-]{1,200}$/
const PORT_PATTERN = /^\d{1,5}$/

interface IdentityCacheEntry {
  path: string
  mtimeMs: number
  value: CastboardDeviceIdentity | null
}

let identityCache: IdentityCacheEntry | null = null

function readDeviceIdentityFile(): DeviceIdentityFile | null {
  const path = teamworkDeviceFile()
  let mtimeMs: number
  try {
    mtimeMs = statSync(path).mtimeMs
  } catch {
    identityCache = null
    return null
  }
  if (identityCache !== null && identityCache.path === path && identityCache.mtimeMs === mtimeMs) {
    const cached = identityCache.value
    if (cached === null) return null
    return { host: cached.ip, ...(cached.port === undefined ? {} : { port: cached.port }) }
  }

  let identity: CastboardDeviceIdentity | null = null
  try {
    const text = readFileSync(path, 'utf8').replace(/^\uFEFF/, '')
    const parsed = JSON.parse(text) as Record<string, unknown>
    const hostRaw = typeof parsed['host'] === 'string' ? parsed['host'].trim() : ''
    const ipRaw = typeof parsed['ip'] === 'string' ? parsed['ip'].trim() : ''
    const host = HOST_PATTERN.test(hostRaw) ? hostRaw : HOST_PATTERN.test(ipRaw) ? ipRaw : ''
    if (host !== '') {
      const portRaw = parsed['port']
      const portText = typeof portRaw === 'number' ? String(portRaw) : typeof portRaw === 'string' ? portRaw.trim() : ''
      const port = PORT_PATTERN.test(portText) ? Number(portText) : undefined
      identity = { ip: host, source: 'identity-file', ...(port === undefined ? {} : { port }) }
    }
  } catch {
    /* Bad JSON / non-conforming shape → remember null; the same bad file is not parsed again */
    identity = null
  }
  identityCache = { path, mtimeMs, value: identity }
  if (identity === null) return null
  return { host: identity.ip, ...(identity.port === undefined ? {} : { port: identity.port }) }
}

let localIpCache: string | null = null

/**
 * Proxy TUN adapter "fake IP" range: `198.18.0.0/15`.
 *
 * Clash / Surge / sing-box and the like resolve domains into this range in TUN mode (the RFC 2544
 * benchmark range), so a `198.18.0.1` adapter appears locally. It is not a local address reachable
 * by other machines; using it as the device identity makes other instances unable to find us and
 * makes local issues permanently unclaimable.
 */
function isProxyFakeRange(address: string): boolean {
  const [a, b] = splitIpv4(address)
  return a === 198 && (b === 18 || b === 19)
}

/** CGNAT range `100.64.0.0/10`: some TUN / container gateways also use it; it is likewise not a LAN address. */
function isCarrierGradeNat(address: string): boolean {
  const [a, b] = splitIpv4(address)
  return a === 100 && b >= 64 && b <= 127
}

/** Private ranges (RFC 1918): these are the local addresses other machines can reach. */
function privateLanRank(address: string): number {
  const [a, b] = splitIpv4(address)
  if (a === 192 && b === 168) return 3
  if (a === 10) return 2
  if (a === 172 && b >= 16 && b <= 31) return 1
  return 0
}

/**
 * Virtual adapter name patterns; must cover Windows / Linux / macOS. IP ranges filter out most
 * cases first; names only break ties within the same range (proxy TUN adapter names are wildly
 * varied; do not rely on the name alone).
 *
 * - Windows: `CordC` (proxy TUN, identified by IP range), `vEthernet (WSL)`, `VMware Network Adapter`
 * - Linux: `tun0` / `tap0` / `wg0` / `docker0` / `br-xxxx` / `vethxxx` / `virbr0` / `tailscale0` / `ztxxxx`
 * - macOS: `utunN`
 */
const VIRTUAL_NAME = /(^|[\s(])(tun|tap|wg|utun|docker|br-|veth|virbr|zt|tailscale|clash|surge|singbox|sing-box|wintun|vpn|proxy|zerotier|vmnet|vethernet|hyper-v)/i

function splitIpv4(address: string): [number, number] {
  const [a = 0, b = 0] = address.split('.').map(part => Number.parseInt(part, 10))
  return [Number.isFinite(a) ? a : 0, Number.isFinite(b) ? b : 0]
}

/** Whether this IPv4 can be the local external identity (excludes internal, link-local, proxy fake IP, CGNAT). */
function usableLocalIpv4(address: string): boolean {
  if (address === '' || address === '0.0.0.0' || address === '255.255.255.255') return false
  if (address.startsWith('169.254.')) return false
  if (address.startsWith('127.')) return false
  if (isProxyFakeRange(address)) return false
  if (isCarrierGradeNat(address)) return false
  return true
}

/** IPv4 check: before Node 18.4 `family` is the number `4`, after it is `'IPv4'`; accept both. */
function isIpv4(addr: NetworkInterfaceInfo): boolean {
  const family = addr.family as unknown
  return family === 'IPv4' || family === 4
}

/**
 * Pick the one that looks most like the "local LAN address" from an interface table.
 *
 * Kept as a pure function so it can be tested: when a proxy is on, an extra `198.18.0.1` appears
 * in the table, and `os.networkInterfaces()` enumeration order is not guaranteed, so the previous
 * "take the first" implementation ended up writing the proxy's fake IP as the device identity.
 *
 * Ranking: private ranges first (192.168 > 10 > 172.16/12); within the same range, physical
 * adapters outrank virtual ones.
 *
 * @param interfaces - `os.networkInterfaces()` return value (injectable for testing).
 * @returns the chosen IPv4; falls back to `127.0.0.1` when none is usable.
 */
export function pickLocalIp(interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>): string {
  let best: { address: string; score: number } | undefined
  for (const [name, addrs] of Object.entries(interfaces)) {
    if (name === 'lo') continue
    const virtual = VIRTUAL_NAME.test(name)
    for (const addr of addrs ?? []) {
      if (!isIpv4(addr) || addr.internal) continue
      if (!usableLocalIpv4(addr.address)) continue
      const score = privateLanRank(addr.address) * 10 + (virtual ? 0 : 1)
      if (best === undefined || score > best.score) best = { address: addr.address, score }
    }
  }
  return best?.address ?? DEFAULT_SERVER_HOST
}

/**
 * Local external IPv4: private LAN addresses first; proxy fake IP ranges excluded; falls back to `127.0.0.1` if none.
 *
 * In-process cache: adapter changes (joining Wi-Fi, toggling proxy) require a process restart to be reflected, consistent with the previous behavior.
 */
export function getLocalIp(): string {
  if (localIpCache !== null) return localIpCache
  localIpCache = pickLocalIp(networkInterfaces())
  return localIpCache
}

/** Clear the cache (for tests; not called on production paths). */
export function resetLocalIpCache(): void {
  localIpCache = null
}

/** Port fallback chain: `DSH_TEAMWORK_PORT` > `DSH_PORT` > `PORT` > identity file */
export function teamworkPort(): number | undefined {
  for (const key of ['DSH_TEAMWORK_PORT', 'DSH_PORT', 'PORT']) {
    const value = process.env[key]
    if (value === undefined || value.trim() === '') continue
    const n = Number(value.trim())
    if (Number.isInteger(n) && n >= 0 && n <= 65535) return n
  }
  return readDeviceIdentityFile()?.port
}

/** Local external identity: `CASTBOARD_*`-style environment variables > identity file > local adapters */
export function teamworkDeviceIdentity(): CastboardDeviceIdentity {
  const overrides = (): CastboardDeviceIdentity | null => {
    const ip = envFirst(['DSH_TEAMWORK_IP', 'CASTBOARD_IP'])
    const portText = envFirst(['DSH_TEAMWORK_PORT', 'CASTBOARD_PORT'])
    const port = portText === null ? undefined : Number(portText)
    if (ip === null && port === undefined) return null
    return {
      ip: ip ?? getLocalIp(),
      source: 'local-ip',
      ...(port === undefined || !Number.isInteger(port) ? {} : { port }),
    }
  }
  const override = overrides()
  if (override !== null) return override

  const fromFile = readDeviceIdentityFile()
  if (fromFile !== null && typeof fromFile.host === 'string') {
    const port = teamworkPort()
    return { ip: fromFile.host, source: 'identity-file', ...(port === undefined ? {} : { port }) }
  }
  const port = teamworkPort()
  return { ip: getLocalIp(), source: 'local-ip', ...(port === undefined ? {} : { port }) }
}

export function teamworkIp(): string {
  return teamworkDeviceIdentity().ip
}

/** Current device instance: `getLocalIp():3080` (local IPv4 + fixed port). */
export function mineInstance(): string {
  return `${getLocalIp()}:3080`
}

/** Instance identifier: `DSH_TEAMWORK_INSTANCE` > `ip:port` > `ip` */
export function teamworkInstanceName(): string {
  const explicit = envFirst(['DSH_TEAMWORK_INSTANCE', 'CASTBOARD_INSTANCE'])
  if (explicit !== null) return explicit
  const { ip, port } = teamworkDeviceIdentity()
  return port === undefined ? ip : `${ip}:${port}`
}

/** Default reported value for `device.sync()` */
export function teamworkDefaultDevice(): { host: string; os: string; port?: number } {
  const { ip, port } = teamworkDeviceIdentity()
  return { host: ip, os: process.platform, ...(port === undefined ? {} : { port }) }
}

/** Local account fallback (normally identity comes from the session; this is only for the composite layer) */
export function teamworkUserId(): string | undefined {
  const explicit = envFirst(['DSH_TEAMWORK_USER_ID'])
  return explicit ?? undefined
}

/** Reset in-process caches (for tests) */
export function resetEnvCache(): void {
  configCache = null
  identityCache = null
  localIpCache = null
}

// ────────────────────────────────────────────────────────────────────────────
// Aliases of legacy castboard names (so calls in the raw docs still compile; new code uses teamwork*)
// ────────────────────────────────────────────────────────────────────────────

/** @deprecated use `teamworkBaseUrl()` */
export function castboardBaseUrl(): string {
  const resolved = teamworkBaseUrl()
  return resolved.ok ? resolved.value : ''
}

/** @deprecated use `teamworkDeviceFile()` */
export const castboardDeviceFile = teamworkDeviceFile
/** @deprecated use `teamworkDeviceIdentity()` */
export const castboardDeviceIdentity = teamworkDeviceIdentity
/** @deprecated use `teamworkIp()` */
export const castboardIp = teamworkIp
/** @deprecated use `teamworkInstanceName()` */
export const castboardInstanceName = teamworkInstanceName
/** @deprecated use `teamworkUserId()` */
export const castboardUserId = teamworkUserId
/** @deprecated use `teamworkDefaultDevice()` */
export const castboardDefaultDevice = teamworkDefaultDevice

/** Check whether a path exists (an absolute path after `resolve`; for tests and diagnostics) */
export function existsResolved(path: string): boolean {
  return existsSync(resolve(path))
}
