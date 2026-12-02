/**
 * 会话台账：`$DSH_HOME/storages/spellbook/sessions/<sessionId>.json`。
 *
 * 这是 AgentExecutor 的持久化原语，不依赖 DSH session 实现：
 * - agent-dsh 用它保存 DSH session id；
 * - Claude / Codex 可以用同一套记录保存各自的 ACP session id。
 *
 * 两条铁律：
 * - `put`：先写盘（tmp + rename）成功，再更新内存缓存；
 * - `remove`：先删盘、成功后再删缓存（反过来会留下「内存没了、磁盘还在」→ 续跑变新建、丢上下文）。
 *
 * @module dsh-magica-spellbook/agent/store
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

type DshHomePath = (...segments: string[]) => string

function serviceOf<T>(ctx: unknown, name: string): T | undefined {
  const scope = ctx as { get?: (key: string) => unknown; [key: string]: unknown }
  if (typeof scope.get === 'function') {
    try {
      const value = scope.get(name)
      if (value !== undefined && value !== null) return value as T
    } catch {
      // fall through to property access
    }
  }
  try {
    const value = scope[name]
    return value === undefined || value === null ? undefined : value as T
  } catch {
    return undefined
  }
}

/**
 * 台账版本（只拒 `>`）。
 *
 * - v1：没有 agent 字段（历史会话，按 dsh 解释）；
 * - v2：记录创建它的 agent（规范 id），以及发生回退时的原始别名。
 */
export const STORE_VERSION = 2

/** 台账子目录名。 */
export const STORE_SUBDIR = 'sessions'

/** 文件名允许的字符集（读 / 写 / 删都过它）。 */
export const SAFE_ID = /^[A-Za-z0-9._-]{1,200}$/

/** 会话种类（跨门面误用的判定依据）。 */
export type SessionKind = 'ephemeral' | 'workspace'

/** 台账里的模型路由。 */
export interface SessionRecordModel {
  provider: string
  model: string
  /** 只有临时会话会写。 */
  reasoningEffort?: string
}

/** 一条台账记录。 */
export interface SessionRecord {
  version: number
  sessionId: string
  kind: SessionKind
  createdAt: number
  updatedAt: number
  model?: SessionRecordModel
  /** 预设名 / 沙箱模式名（两者取值相同）。 */
  permission?: string
  /** 仅 ephemeral。 */
  cwd?: string
  /** 仅 workspace。 */
  workspaceId?: string
  /** 仅 workspace。 */
  workspacePath?: string
  agentPresetId?: string
  /** 仅 workspace。 */
  title?: string
  /** 创建时用过自定义 `setup`（续跑必须重传）。 */
  customSetup?: boolean
  /** 创建该会话的 agent（规范 id）。v1 记录没有这个字段，按 dsh 解释。 */
  agent?: string
  /** 调用方原始指定的别名（发生 agent 回退时才有）。 */
  requestedAgent?: string
  /** `requestedAgent` 没装、实际回退到了 `agent`。 */
  agentFallback?: boolean
}

/** 单文件损坏记录（诊断用）。 */
export interface SessionRecordLoadError {
  path: string
  message: string
}

const OPTIONAL_STRING_FIELDS = [
  'permission',
  'cwd',
  'workspaceId',
  'workspacePath',
  'agentPresetId',
  'title',
  'agent',
  'requestedAgent',
] as const

type OptionalStringField = (typeof OPTIONAL_STRING_FIELDS)[number]

function asModel(value: unknown): SessionRecordModel | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const candidate = value as { provider?: unknown; model?: unknown; reasoningEffort?: unknown }
  if (typeof candidate.provider !== 'string' || typeof candidate.model !== 'string') return undefined
  const model: SessionRecordModel = { provider: candidate.provider, model: candidate.model }
  if (typeof candidate.reasoningEffort === 'string' && candidate.reasoningEffort !== '') {
    model.reasoningEffort = candidate.reasoningEffort
  }
  return model
}

function asRecord(value: unknown): SessionRecord | null {
  if (typeof value !== 'object' || value === null) return null
  const raw = value as Record<string, unknown>
  const sessionId = raw['sessionId']
  const kind = raw['kind']
  if (typeof sessionId !== 'string' || sessionId === '') return null
  if (kind !== 'ephemeral' && kind !== 'workspace') return null
  const versionRaw = raw['version']
  const record: SessionRecord = {
    version: typeof versionRaw === 'number' ? versionRaw : STORE_VERSION,
    sessionId,
    kind,
    createdAt: typeof raw['createdAt'] === 'number' && Number.isFinite(raw['createdAt']) ? raw['createdAt'] : 0,
    updatedAt: 0,
  }
  const updatedAt = raw['updatedAt']
  record.updatedAt = typeof updatedAt === 'number' && Number.isFinite(updatedAt) ? updatedAt : record.createdAt
  const model = asModel(raw['model'])
  if (model !== undefined) record.model = model
  for (const field of OPTIONAL_STRING_FIELDS) {
    const candidate = raw[field]
    if (typeof candidate === 'string' && candidate !== '') record[field] = candidate
  }
  if (raw['customSetup'] === true) record.customSetup = true
  if (raw['agentFallback'] === true) record.agentFallback = true
  return record
}

/** 解析 `$DSH_HOME`（缺省 `~/.dsh`）—— 只认 dsh 提供的函数，不自己实现那套优先级。 */
export function resolveStoreDir(ctx: unknown, override?: string): string {
  if (override !== undefined && override !== '') return override
  const home = serviceOf<DshHomePath>(ctx, 'dshHomePath')
  if (typeof home === 'function') return join(home('storages', 'spellbook'), STORE_SUBDIR)
  throw new Error(
    'session store needs ctx.dshHomePath (provided by dsh-app-boot); '
      + 'pass `storeDir` explicitly when running outside a full dsh composition',
  )
}

/** Old location, read once for resumable sessions created before the rename. */
export function resolveLegacyStoreDir(ctx: unknown): string | null {
  const home = serviceOf<DshHomePath>(ctx, 'dshHomePath')
  if (typeof home !== 'function') return null
  return join(home('storages', 'magica'), STORE_SUBDIR)
}

/** 会话 id → 文件名（字符集不合规直接抛）。 */
export function recordFileName(sessionId: string): string {
  if (!SAFE_ID.test(sessionId)) {
    throw new Error(
      `session id "${sessionId}" is not usable as a store file name `
        + '(allowed: A-Z a-z 0-9 . _ -, length 1-200)',
    )
  }
  return `${sessionId}.json`
}

/** 一个目录下的台账（进程内按目录单例）。 */
export class SessionRecordStore {
  readonly sessionsDir: string
  private readonly legacyDirs: readonly string[]
  private readonly records = new Map<string, SessionRecord>()
  private readonly errors: SessionRecordLoadError[] = []
  private readonly errorPaths = new Set<string>()
  private loaded = false
  private dirReady = false

  constructor(dir: string, legacyDirs: readonly string[] = []) {
    this.sessionsDir = dir
    this.legacyDirs = legacyDirs.filter(candidate => candidate !== dir)
  }

  /** 载入过程中遇到的损坏记录（诊断入口；会触发一次全量扫描）。 */
  get loadErrors(): readonly SessionRecordLoadError[] {
    this.ensureLoaded()
    return this.errors
  }

  private recordError(path: string, message: string): void {
    if (this.errorPaths.has(path)) return
    this.errorPaths.add(path)
    this.errors.push({ path, message })
  }

  private ensureDir(): void {
    if (this.dirReady) return
    mkdirSync(this.sessionsDir, { recursive: true })
    this.dirReady = true
  }

  private parseOne(path: string, text: string): SessionRecord | null {
    let parsed: unknown
    try {
      parsed = JSON.parse(text) as unknown
    } catch (error) {
      this.recordError(path, error instanceof Error ? error.message : String(error))
      return null
    }
    const record = asRecord(parsed)
    if (record === null) {
      this.recordError(path, 'not a session record (missing sessionId / kind)')
      return null
    }
    if (record.version > STORE_VERSION) {
      this.recordError(
        path,
        `record version ${record.version} is newer than this build supports (${STORE_VERSION})`,
      )
      return null
    }
    return record
  }

  private ensureLoaded(): void {
    if (this.loaded) return
    this.loaded = true
    let names: string[]
    try {
      names = readdirSync(this.sessionsDir)
    } catch {
      return
    }
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const path = join(this.sessionsDir, name)
      try {
        const record = this.parseOne(path, readFileSync(path, 'utf8'))
        if (record !== null) this.records.set(record.sessionId, record)
      } catch {
        // 目录扫描期间文件可能被删：跳过
      }
    }
    // Copy old `storages/magica` records forward on first use. The old directory
    // stays untouched; the canonical copy is `storages/spellbook`.
    for (const legacyDir of this.legacyDirs) {
      let legacyNames: string[]
      try {
        legacyNames = readdirSync(legacyDir)
      } catch {
        continue
      }
      for (const name of legacyNames) {
        if (!name.endsWith('.json')) continue
        const path = join(legacyDir, name)
        try {
          const record = this.parseOne(path, readFileSync(path, 'utf8'))
          if (record === null || this.records.has(record.sessionId)) continue
          this.records.set(record.sessionId, record)
          this.put(record)
        } catch {
          // A concurrently removed legacy file is harmless.
        }
      }
    }
  }

  /** 单文件直读（不扫目录：这是续跑热路径）。 */
  get(sessionId: string): SessionRecord | null {
    const cached = this.records.get(sessionId)
    if (cached !== undefined) return cached
    let name: string
    try {
      name = recordFileName(sessionId)
    } catch {
      return null
    }
    const path = join(this.sessionsDir, name)
    let text: string
    try {
      text = readFileSync(path, 'utf8')
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') {
        for (const legacyDir of this.legacyDirs) {
          const legacyPath = join(legacyDir, name)
          try {
            const legacyText = readFileSync(legacyPath, 'utf8')
            const legacyRecord = this.parseOne(legacyPath, legacyText)
            if (legacyRecord === null) return null
            this.records.set(legacyRecord.sessionId, legacyRecord)
            // Best-effort canonical copy; a read-only home must not break resume.
            try { this.put(legacyRecord) } catch { /* keep the legacy read */ }
            return legacyRecord
          } catch {
            // Try the next legacy dir.
          }
        }
        return null
      }
      // 只有 ENOENT 等价于「台账里没有」
      this.recordError(path, `read failed (${code ?? 'unknown'}): ${String(error)}`)
      return null
    }
    const record = this.parseOne(path, text)
    if (record !== null) this.records.set(record.sessionId, record)
    return record
  }

  /** 全部记录（按 `createdAt` 降序）。 */
  list(): SessionRecord[] {
    this.ensureLoaded()
    return [...this.records.values()].sort((a, b) => b.createdAt - a.createdAt)
  }

  /** 原子写：先写 tmp、rename，再更新缓存。 */
  put(input: Omit<SessionRecord, 'version' | 'updatedAt'> & { updatedAt?: number }): SessionRecord {
    this.ensureDir()
    const stored: SessionRecord = {
      // 白名单投影：台账是**契约文件**，不能让调用方顺手塞进来的字段落盘
      // （历史 bug：`as never` 塞进来的未知字段会原样写进 JSON）
      sessionId: input.sessionId,
      kind: input.kind,
      createdAt: input.createdAt,
      updatedAt: input.updatedAt ?? Date.now(),
      version: STORE_VERSION,
      ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.permission !== undefined ? { permission: input.permission } : {}),
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
      ...(input.workspacePath !== undefined ? { workspacePath: input.workspacePath } : {}),
      ...(input.agentPresetId !== undefined ? { agentPresetId: input.agentPresetId } : {}),
      ...(input.customSetup !== undefined ? { customSetup: input.customSetup } : {}),
      ...(input.agent !== undefined ? { agent: input.agent } : {}),
      ...(input.requestedAgent !== undefined ? { requestedAgent: input.requestedAgent } : {}),
      ...(input.agentFallback !== undefined ? { agentFallback: input.agentFallback } : {}),
    }
    const target = join(this.sessionsDir, recordFileName(stored.sessionId))
    const tmp = `${target}.tmp-${process.pid.toString(36)}-${Date.now().toString(36)}`
    writeFileSync(tmp, `${JSON.stringify(stored, null, 2)}\n`, 'utf8')
    renameSync(tmp, target)
    this.records.set(stored.sessionId, stored)
    return stored
  }

  /** 删除：先删盘、成功后再删缓存。 */
  remove(sessionId: string): boolean {
    let name: string
    try {
      name = recordFileName(sessionId)
    } catch {
      return false
    }
    const path = join(this.sessionsDir, name)
    if (!existsSync(path)) {
      this.records.delete(sessionId)
      return false
    }
    try {
      rmSync(path, { force: true })
    } catch {
      return false
    }
    this.records.delete(sessionId)
    return true
  }
}

const stores = new Map<string, SessionRecordStore>()

/** 取目录对应的台账单例；目录解析不出来时返回 `null`（降级，不抛）。 */
export function getSessionStore(ctx: unknown, override?: string): SessionRecordStore | null {
  let dir: string
  try {
    dir = resolveStoreDir(ctx, override)
  } catch {
    return null
  }
  let store = stores.get(dir)
  if (store === undefined) {
    const legacy = override === undefined ? resolveLegacyStoreDir(ctx) : null
    store = new SessionRecordStore(dir, legacy === null ? [] : [legacy])
    stores.set(dir, store)
  }
  return store
}

/** 读一条台账记录（台账不可用时返回 `null`）。 */
export function getSessionRecord(
  ctx: unknown,
  sessionId: string,
  override?: string,
): SessionRecord | null {
  return getSessionStore(ctx, override)?.get(sessionId) ?? null
}

/** 读全部台账记录（台账不可用时返回空数组）。 */
export function listSessionRecords(ctx: unknown, override?: string): SessionRecord[] {
  return getSessionStore(ctx, override)?.list() ?? []
}

/** 删除一条台账记录（台账不可用时返回 `false`）。 */
export function deleteSessionRecord(
  ctx: unknown,
  sessionId: string,
  override?: string,
): boolean {
  return getSessionStore(ctx, override)?.remove(sessionId) ?? false
}

/** 丢掉进程内单例（测试 / 外部改了文件时用）。 */
export function resetSessionStores(): void {
  stores.clear()
}
