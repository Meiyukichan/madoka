/**
 * Session ledger: `$DSH_HOME/storages/spellbook/sessions/<sessionId>.json`.
 *
 * This is the AgentExecutor persistence primitive and does not depend on a DSH session implementation:
 * - agent-dsh uses it to store the DSH session id;
 * - Claude / Codex can use the same record type to store their own ACP session ids.
 *
 * Two hard rules:
 * - `put`: write to disk (tmp + rename) successfully, then update the in-memory cache;
 * - `remove`: delete from disk first, then the cache (the reverse leaves "gone from memory but still on disk" → resume creates a new session and loses context).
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
 * Ledger version (only rejects `>`).
 *
 * - v1: no agent field (legacy sessions, interpreted as dsh);
 * - v2: records the agent that created it (canonical id) and the original alias when a fallback occurred.
 */
export const STORE_VERSION = 2

/** Ledger subdirectory name. */
export const STORE_SUBDIR = 'sessions'

/** Allowed file-name charset (used for read / write / delete). */
export const SAFE_ID = /^[A-Za-z0-9._-]{1,200}$/

/** Session kind (basis for detecting cross-facade misuse). */
export type SessionKind = 'ephemeral' | 'workspace'

/** Model route in the ledger. */
export interface SessionRecordModel {
  provider: string
  model: string
  /** Only ephemeral sessions write this. */
  reasoningEffort?: string
}

/** One ledger record. */
export interface SessionRecord {
  version: number
  sessionId: string
  kind: SessionKind
  createdAt: number
  updatedAt: number
  model?: SessionRecordModel
  /** Preset name / sandbox mode name (both use the same value). */
  permission?: string
  /** Ephemeral only. */
  cwd?: string
  /** Workspace only. */
  workspaceId?: string
  /** Workspace only. */
  workspacePath?: string
  agentPresetId?: string
  /** Workspace only. */
  title?: string
  /** A custom `setup` was used at creation (resume must pass it again). */
  customSetup?: boolean
  /** Agent that created the session (canonical id). v1 records lack this field and are interpreted as dsh. */
  agent?: string
  /** Original alias specified by the caller (present only when an agent fallback happened). */
  requestedAgent?: string
  /** `requestedAgent` was not installed and it actually fell back to `agent`. */
  agentFallback?: boolean
}

/** Corrupt single-file record (for diagnostics). */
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

/** Resolve `$DSH_HOME` (defaults to `~/.dsh`) — only uses the function dsh provides, never reimplements its precedence. */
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

/** Session id → file name (throws when the charset is invalid). */
export function recordFileName(sessionId: string): string {
  if (!SAFE_ID.test(sessionId)) {
    throw new Error(
      `session id "${sessionId}" is not usable as a store file name `
        + '(allowed: A-Z a-z 0-9 . _ -, length 1-200)',
    )
  }
  return `${sessionId}.json`
}

/** The ledger for one directory (one singleton per directory per process). */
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

  /** Corrupt records encountered during loading (diagnostic entry point; triggers a full scan). */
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
        // A file may be deleted during the directory scan: skip it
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

  /** Direct single-file read (no directory scan: this is the resume hot path). */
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
      // Only ENOENT means "not in the ledger"
      this.recordError(path, `read failed (${code ?? 'unknown'}): ${String(error)}`)
      return null
    }
    const record = this.parseOne(path, text)
    if (record !== null) this.records.set(record.sessionId, record)
    return record
  }

  /** All records (descending by `createdAt`). */
  list(): SessionRecord[] {
    this.ensureLoaded()
    return [...this.records.values()].sort((a, b) => b.createdAt - a.createdAt)
  }

  /** Atomic write: write tmp, rename, then update the cache. */
  put(input: Omit<SessionRecord, 'version' | 'updatedAt'> & { updatedAt?: number }): SessionRecord {
    this.ensureDir()
    const stored: SessionRecord = {
      // Allowlist projection: the ledger is a **contract file**, so arbitrary fields the caller happens to pass
      // must not hit disk (historical bug: unknown fields sneaked in via `as never` were written to JSON as-is)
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

  /** Delete: remove from disk first, then the cache. */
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

/** Get the ledger singleton for a directory; returns `null` when the directory cannot be resolved (degrades, never throws). */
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

/** Read one ledger record (returns `null` when the ledger is unavailable). */
export function getSessionRecord(
  ctx: unknown,
  sessionId: string,
  override?: string,
): SessionRecord | null {
  return getSessionStore(ctx, override)?.get(sessionId) ?? null
}

/** Read all ledger records (returns an empty array when the ledger is unavailable). */
export function listSessionRecords(ctx: unknown, override?: string): SessionRecord[] {
  return getSessionStore(ctx, override)?.list() ?? []
}

/** Delete one ledger record (returns `false` when the ledger is unavailable). */
export function deleteSessionRecord(
  ctx: unknown,
  sessionId: string,
  override?: string,
): boolean {
  return getSessionStore(ctx, override)?.remove(sessionId) ?? false
}

/** Drop the in-process singletons (for tests / when files were changed externally). */
export function resetSessionStores(): void {
  stores.clear()
}
