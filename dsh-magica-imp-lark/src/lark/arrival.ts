/**
 * Arrival order: Feishu long connections are "best effort" and guarantee neither timeliness nor order.
 *
 * Observed: messages with attachments can arrive minutes late, and **out of order** (later messages first). This module does three things:
 *
 * 1. **Detect**: compare the Feishu `create_time` (when the user sent it) with the arrival time to compute how late the message is;
 * 2. **Mark**: prepend a Chinese/English note to late messages so both the assistant and the user know the message is old;
 * 3. **Backfill**: on every received message, fetch the chat's recent history and pull in messages that "were sent earlier but have not arrived yet"
 *    in chronological order, instead of waiting for Feishu to push them.
 *
 * Design constraints:
 * - Deduplication is handled downstream (imp dedupes by `msgId`), so overlapping fetches are safe;
 * - Backfill only pulls **user** messages, and only those "sent before the current message", so later messages are not pulled in early and
 *   out of order;
 * - Every network failure is only logged and never affects processing of the current message.
 *
 * @module dsh-magica-imp-lark/lark/arrival
 */
import type { LarkClient } from './client.ts'
import { listChatHistory } from './history.ts'
import type { LarkInboundMessage } from './normalize.ts'

/** Messages later than this threshold count as "delayed". */
export const DELAY_THRESHOLD_MS = 10_000

/** Backfill window: only look at messages from this long before the current one. */
export const BACKFILL_WINDOW_MS = 10 * 60_000

export interface ArrivalOptions {
  readonly now?: () => number
  readonly log?: (level: 'info' | 'warn', event: string, detail: string) => void
}

/** Arrival analysis result for one message. */
export interface Arrival {
  /** How late it arrived (ms); 0 when on time. */
  readonly delayMs: number
  /** Whether it counts as a delayed message. */
  readonly delayed: boolean
}

/**
 * Determine whether a message arrived late.
 *
 * @param message - Inbound message (`at` is the send time recorded by Feishu).
 * @param options - Clock and logger.
 * @returns Arrival analysis.
 */
export function analyzeArrival(message: LarkInboundMessage, options: ArrivalOptions = {}): Arrival {
  const now = (options.now ?? Date.now)()
  // Without a send time we cannot tell, so treat it as on time (never invent a "delayed" mark).
  if (message.at === undefined || !Number.isFinite(message.at) || message.at <= 0) {
    return { delayMs: 0, delayed: false }
  }
  const delayMs = Math.max(0, now - message.at)
  return { delayMs, delayed: delayMs > DELAY_THRESHOLD_MS }
}

const pad = (value: number): string => String(value).padStart(2, '0')

/** `HH:mm:ss` (local time zone). */
export function clockOf(ms: number): string {
  const date = new Date(ms)
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/**
 * Prepend a note to a late message (Chinese/English, at the very start of the body).
 *
 * @param message - Inbound message.
 * @param arrival - Arrival analysis.
 * @param receivedAt - Arrival time (ms).
 * @returns A new message with the note; messages on time are returned unchanged.
 */
export function markDelayed(
  message: LarkInboundMessage,
  arrival: Arrival,
  receivedAt: number,
): LarkInboundMessage {
  if (!arrival.delayed || message.at === undefined) return message
  const minutes = Math.floor(arrival.delayMs / 60_000)
  const seconds = Math.round((arrival.delayMs % 60_000) / 1000)
  const late = minutes > 0 ? `${String(minutes)}m${pad(seconds)}` : `${String(seconds)}s`
  const note =
    `[延迟消息 · 发出于 ${clockOf(message.at)}，于 ${clockOf(receivedAt)} 送达（晚到 ${late}）]\n` +
    `[Delayed · sent ${clockOf(message.at)}, received ${clockOf(receivedAt)} (${late} late)]\n\n`
  return { ...message, text: `${note}${message.text}` }
}

export interface BackfillResult {
  /** Number of messages recovered. */
  readonly recovered: number
}

/**
 * Backfill: fetch the chat's recent history and hand messages "sent before `before` and not yet seen"
 * to `ingest` in chronological order.
 *
 * @param client - Feishu client.
 * @param chatId - Chat id.
 * @param before - The current message (only backfill messages before it).
 * @param seen - Predicate for already-known message ids (held by the caller).
 * @param ingest - Backfilled messages go here (same path as normal messages).
 * @param options - Clock and logger.
 * @returns How many messages were recovered.
 */
export async function backfillArrival(
  client: LarkClient,
  chatId: string,
  before: LarkInboundMessage,
  seen: (messageId: string) => boolean,
  ingest: (message: LarkInboundMessage) => Promise<unknown>,
  options: ArrivalOptions = {},
): Promise<BackfillResult> {
  const log = options.log ?? (() => undefined)
  const since = before.at === undefined ? undefined : before.at - BACKFILL_WINDOW_MS
  let history: readonly LarkInboundMessage[]
  try {
    history = await listChatHistory(client, chatId, since)
  } catch (error) {
    log('warn', 'lark-arrival-backfill-failed', `${chatId}: ${error instanceof Error ? error.message : String(error)}`)
    return { recovered: 0 }
  }
  let recovered = 0
  for (const item of history) {
    // Only backfill messages sent earlier: let Feishu push later ones in order; do not pull them in early here.
    if (item.at === undefined || before.at === undefined || item.at >= before.at) continue
    if (seen(item.messageId)) continue
    await ingest(item)
    recovered += 1
  }
  if (recovered > 0) log('info', 'lark-arrival-recovered', `${chatId}: ${String(recovered)}`)
  return { recovered }
}
