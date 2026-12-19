/**
 * Replies an assistant proactively keeps with `imp_response({ remember: true })`.
 *
 * Location: `remember/<trackId>/` under the assistant library root (a sibling of `persona/`,
 * `memory/`, `queue/`). `issueId` changes while `trackId` does not, so the directory is keyed
 * by `trackId` only; the library root already includes `appId`. Layout:
 *
 * ```
 * remember/<trackId>/
 * ├── now.json                 # last compaction → now (unconsumed)
 * └── archive/YYYY-MM/DD.json  # archived by local date of compaction; batches[] keeps history
 * ```
 *
 * Compaction consumes `now.json`, appends the batch to that day's archive, then clears
 * `now.json`; the next compaction only handles the new interval. Each interval caps both the
 * number of entries and total characters, so abuse of remember cannot blow up the context.
 *
 * @module dsh-magica-castboard/host/imp/context/assistant-memory
 */
import { unlinkSync } from 'node:fs'

import { readJson, writeJsonAtomic } from '../storage/atomic.ts'
import { rememberArchiveFile, rememberNowFile } from '../storage/paths.ts'
import { rememberedSectionOf } from './sections.ts'
import { escapeXml, escapeXmlAttr } from './xml.ts'

/** Maximum remembered replies kept per compaction interval (newest first). */
export const MAX_REMEMBERED_REPLIES = 12

/** Total character cap for replies kept per compaction interval (overflow drops the oldest; a single over-limit reply is truncated). */
export const MAX_REMEMBERED_CHARS = 6000

const REMEMBERED_VERSION = 1

export interface RememberedMessage {
  /** Send time (millisecond timestamp). */
  readonly at: number
  readonly text: string
}

/** Shape of `now.json`. */
interface RememberedNow {
  readonly version: number
  readonly trackId: string
  readonly updatedAt: number
  readonly messages: readonly RememberedMessage[]
}

/** The batch consumed by one compaction. */
export interface RememberedBatch {
  readonly compactedAt: number
  readonly messages: readonly RememberedMessage[]
}

/** Shape of a day's archive file. */
interface RememberedArchive {
  readonly version: number
  readonly trackId: string
  /** Local date YYYY-MM-DD (matches the filename). */
  readonly date: string
  readonly batches: readonly RememberedBatch[]
}

export interface RememberedStoreOptions {
  readonly log?: (level: 'info' | 'warn', event: string, detail: string) => void
}

/**
 * Current-interval + date-archive storage inside the assistant library.
 *
 * Disk writes happen only after a successful `remember:true` send and when compaction
 * consumes a batch (synchronous atomic tmp write + fsync + rename); failures only log, so an
 * already-sent message never turns into an error.
 */
export class RememberedStore {
  private readonly log?: RememberedStoreOptions['log']

  constructor(options: RememberedStoreOptions = {}) {
    this.log = options.log
  }

  /** Append a successfully sent assistant reply to the current interval; blank text or empty paths are ignored. */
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
   * Consume the current compaction interval: archive it into today's file, then clear
   * `now.json` on success. With no records it returns an empty array and touches no files.
   * If archiving fails, `now.json` is kept (retried next compaction) but the messages are
   * still returned for injection this time.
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

  /** Read the current compaction interval (for tests and diagnostics). */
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

  /** Read a day's history archive (missing/broken files return an empty array; for tests and diagnostics). */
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
 * Render as a named data context in the same style as `castboard_task_context`:
 * root tag `<imp_<label>_context_remembered count="N">`, each entry shaped like
 * `<message bot="<assistant bot>" index="1" at="ISO">body</message>`.
 */
export interface RememberedContextEntry {
  readonly name: string
  readonly text: string
  readonly form: 'instructions'
}

export function rememberedContextEntry(input: {
  readonly label: string
  /** The persona's `<assistant bot="...">` (imp_response is always sent by the bot itself). */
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

/** Insert the remember context after protocol and before the other after-context entries. */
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

/** The range `Date` can represent; a bad timestamp makes `toISOString()` throw, so it must be filtered before rendering. */
function isValidTimestamp(at: number): boolean {
  return Number.isFinite(at) && Math.abs(at) <= 8_640_000_000_000_000
}

function isEnoent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT'
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
