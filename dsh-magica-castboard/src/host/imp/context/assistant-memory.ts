/**
 * 助手用 `imp_response({ remember: true })` 主动留下的回复。
 *
 * 位置：助手库根下的 `remember/<trackId>/`（与 `persona/`、`memory/`、`queue/`
 * 同级）。`issueId` 会换、`trackId` 不变，所以目录只用 `trackId`；助手库根已带
 * `appId`。布局：
 *
 * ```
 * remember/<trackId>/
 * ├── now.json                 # 上一次压缩 → 现在（未消费）
 * └── archive/YYYY-MM/DD.json  # 按压缩当天本地日期归档，batches[] 保留历史
 * ```
 *
 * 压缩时消费 `now.json`、把这一批追加进当天归档，再清掉 `now.json`；下一次压缩
 * 只处理新的区间。每个区间限制条数与总字数，避免 remember 被滥用后把上下文撑爆。
 *
 * @module dsh-magica-castboard/host/imp/context/assistant-memory
 */
import { unlinkSync } from 'node:fs'

import { readJson, writeJsonAtomic } from '../storage/atomic.ts'
import { rememberArchiveFile, rememberNowFile } from '../storage/paths.ts'
import { rememberedSectionOf } from './sections.ts'
import { escapeXml, escapeXmlAttr } from './xml.ts'

/** 每个压缩区间最多保留多少条 remember 回复（新的优先）。 */
export const MAX_REMEMBERED_REPLIES = 12

/** 每个压缩区间保留回复的总字符上限（超出时丢最旧的；单条超限时截断）。 */
export const MAX_REMEMBERED_CHARS = 6000

const REMEMBERED_VERSION = 1

export interface RememberedMessage {
  /** 发送时间（毫秒时间戳）。 */
  readonly at: number
  readonly text: string
}

/** `now.json` 的形状。 */
interface RememberedNow {
  readonly version: number
  readonly trackId: string
  readonly updatedAt: number
  readonly messages: readonly RememberedMessage[]
}

/** 一次压缩消费掉的批次。 */
export interface RememberedBatch {
  readonly compactedAt: number
  readonly messages: readonly RememberedMessage[]
}

/** 某天归档文件的形状。 */
interface RememberedArchive {
  readonly version: number
  readonly trackId: string
  /** 本地日期 YYYY-MM-DD（与文件名一致）。 */
  readonly date: string
  readonly batches: readonly RememberedBatch[]
}

export interface RememberedStoreOptions {
  readonly log?: (level: 'info' | 'warn', event: string, detail: string) => void
}

/**
 * 助手库内的当前区间 + 日期归档存储。
 *
 * 写盘只发生在 `remember:true` 成功发送后、压缩消费时（同步原子写 tmp + fsync +
 * rename）；失败只记日志，不让已经发出去的消息变成报错。
 */
export class RememberedStore {
  private readonly log?: RememberedStoreOptions['log']

  constructor(options: RememberedStoreOptions = {}) {
    this.log = options.log
  }

  /** 追加一条已成功发送的助手回复到当前区间；空白、空路径忽略。 */
  remember(libraryDir: string, trackId: string, text: string, at: number = Date.now()): void {
    const trimmed = text.trim()
    if (libraryDir === '' || trackId === '' || trimmed === '') return
    const messages = capMessages([...this.read(libraryDir, trackId), { at, text: trimmed }])
    try {
      writeJsonAtomic(rememberNowFile(libraryDir, trackId), {
        version: REMEMBERED_VERSION,
        trackId,
        updatedAt: Date.now(),
        messages,
      } satisfies RememberedNow)
    } catch (error) {
      this.log?.('warn', 'remembered-write-failed', `${trackId}: ${errorText(error)}`)
    }
  }

  /**
   * 消费当前压缩区间：归档到当天文件，成功后清掉 `now.json`。
   * 没有记录时返回空数组，不改动任何文件。归档失败时保留 `now.json`（下次压缩重试），
   * 但本次仍返回消息用于注入。
   */
  consume(libraryDir: string, trackId: string, compactedAt: number = Date.now()): readonly RememberedMessage[] {
    const messages = this.read(libraryDir, trackId)
    if (messages.length === 0) return []

    const archiveFile = rememberArchiveFile(libraryDir, trackId, compactedAt)
    const previous = this.readArchive(archiveFile)
    const batch: RememberedBatch = { compactedAt, messages }
    try {
      writeJsonAtomic(archiveFile, {
        version: REMEMBERED_VERSION,
        trackId,
        date: localDateKey(compactedAt),
        batches: [...previous, batch],
      } satisfies RememberedArchive)
    } catch (error) {
      this.log?.('warn', 'remembered-archive-failed', `${trackId}: ${errorText(error)}`)
      return messages
    }
    try {
      unlinkSync(rememberNowFile(libraryDir, trackId))
    } catch (error) {
      if (!isEnoent(error)) {
        this.log?.('warn', 'remembered-clear-failed', `${trackId}: ${errorText(error)}`)
      }
    }
    return messages
  }

  /** 只读当前压缩区间（测试与排查用）。 */
  read(libraryDir: string, trackId: string): readonly RememberedMessage[] {
    if (libraryDir === '' || trackId === '') return []
    const result = readJson<unknown>(rememberNowFile(libraryDir, trackId))
    if (!result.ok) {
      if (result.reason === 'invalid') {
        this.log?.('warn', 'remembered-invalid', `${trackId}: ${result.error}`)
      }
      return []
    }
    return normalizeMessages(result.value)
  }

  /** 读某天的历史归档（缺文件/坏文件返回空数组，测试与排查用）。 */
  history(libraryDir: string, trackId: string, at: number): readonly RememberedBatch[] {
    return this.readArchive(rememberArchiveFile(libraryDir, trackId, at))
  }

  private readArchive(file: string): readonly RememberedBatch[] {
    const result = readJson<unknown>(file)
    if (!result.ok) {
      if (result.reason === 'invalid') this.log?.('warn', 'remembered-archive-invalid', result.error)
      return []
    }
    if (typeof result.value !== 'object' || result.value === null) return []
    const batches = (result.value as { batches?: unknown }).batches
    if (!Array.isArray(batches)) return []
    const out: RememberedBatch[] = []
    for (const batch of batches) {
      if (typeof batch !== 'object' || batch === null) continue
      const compactedAt = (batch as { compactedAt?: unknown }).compactedAt
      if (typeof compactedAt !== 'number' || !isValidTimestamp(compactedAt)) continue
      const messages = normalizeMessages(batch)
      if (messages.length === 0) continue
      out.push({ compactedAt, messages })
    }
    return out
  }
}

/**
 * 渲染成一条与 `castboard_task_context` 同风格的具名数据上下文：
 * 根标签 `<imp_<label>_context_remembered count="N">`，每条形如
 * `<message bot="<assistant bot>" index="1" at="ISO">正文</message>`。
 */
export interface RememberedContextEntry {
  readonly name: string
  readonly text: string
  readonly form: 'instructions'
}

export function rememberedContextEntry(input: {
  readonly label: string
  /** persona 的 `<assistant bot="...">`（`imp_response` 只会是 bot 自己发的）。 */
  readonly bot: string
  readonly messages: readonly RememberedMessage[]
}): RememberedContextEntry | undefined {
  if (input.messages.length === 0) return undefined
  const tag = `imp_${input.label}_context_remembered`
  const lines = [
    `<${tag} count="${input.messages.length}" hint="Your own earlier replies kept with imp_response remember:true; re-injected after context compaction, not new user input.">`,
    ...input.messages.map((message, index) =>
      `  <message bot="${escapeXmlAttr(input.bot)}" index="${index + 1}" at="${new Date(message.at).toISOString()}">${escapeXml(message.text)}</message>`),
    `</${tag}>`,
  ]
  return {
    name: rememberedSectionOf(input.label),
    text: lines.join('\n'),
    form: 'instructions',
  }
}

/** 把 remember 上下文插到 protocol 之后、其余 after 上下文之前。 */
export function insertAfterProtocol<T extends { readonly name: string }>(
  entries: readonly T[],
  protocolName: string,
  extra: T,
): T[] {
  const index = entries.findIndex(entry => entry.name === protocolName)
  if (index === -1) return [...entries, extra]
  return [...entries.slice(0, index + 1), extra, ...entries.slice(index + 1)]
}

function normalizeMessages(value: unknown): RememberedMessage[] {
  if (typeof value !== 'object' || value === null) return []
  const messages = (value as { messages?: unknown }).messages
  if (!Array.isArray(messages)) return []
  const out: RememberedMessage[] = []
  for (const item of messages) {
    if (typeof item !== 'object' || item === null) continue
    const at = (item as { at?: unknown }).at
    const text = (item as { text?: unknown }).text
    if (typeof at !== 'number' || !isValidTimestamp(at)) continue
    if (typeof text !== 'string' || text.trim() === '') continue
    out.push({ at, text: text.trim() })
  }
  return capMessages(out)
}

function capMessages(input: readonly RememberedMessage[]): RememberedMessage[] {
  const messages = [...input]
  let total = messages.reduce((sum, message) => sum + charCount(message.text), 0)
  while (messages.length > MAX_REMEMBERED_REPLIES || (total > MAX_REMEMBERED_CHARS && messages.length > 1)) {
    const dropped = messages.shift()
    if (dropped === undefined) break
    total -= charCount(dropped.text)
  }
  const only = messages[0]
  if (only !== undefined && total > MAX_REMEMBERED_CHARS) {
    const chars = Array.from(only.text)
    messages[0] = {
      ...only,
      text: `${chars.slice(0, MAX_REMEMBERED_CHARS - 1).join('')}…`,
    }
  }
  return messages
}

function localDateKey(at: number): string {
  const date = new Date(at)
  return `${String(date.getFullYear())}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

function charCount(text: string): number {
  return Array.from(text).length
}

/** `Date` 能表示的范围；坏时间戳会让 `toISOString()` 抛错，渲染前必须先挡住。 */
function isValidTimestamp(at: number): boolean {
  return Number.isFinite(at) && Math.abs(at) <= 8_640_000_000_000_000
}

function isEnoent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT'
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
