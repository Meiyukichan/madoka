/**
 * 到达秩序：飞书长连接是「尽力送达」，不保证时效也不保证顺序。
 *
 * 实测：带附件的消息会晚到几分钟，而且**乱序**（后发的先到）。这个模块负责三件事——
 *
 * 1. **检测**：用飞书的 `create_time`（用户发出时间）对比到达时间，算出这条晚了多久；
 * 2. **标记**：晚到的消息在正文前加一行中英对照的说明，让助手与用户都知道它是旧的；
 * 3. **补漏**：每收到一条消息就回头拉该会话最近几分钟的历史，把「发出更早、却还没到」的
 *    消息按时间顺序补进来，而不是干等飞书把它推过来。
 *
 * 设计约束：
 * - 去重交给下游（imp 按 `msgId` 去重），所以重叠拉取是安全的；
 * - 补漏只补**用户**发的消息，且只补「发出时间早于当前这条」的，避免把之后的消息提前拉进来
 *   打乱顺序；
 * - 所有网络调用失败都只记日志，绝不影响当前这条消息的处理。
 *
 * @module dsh-magica-imp-lark/lark/arrival
 */
import type { LarkClient } from './client.ts'
import { listChatHistory } from './history.ts'
import type { LarkInboundMessage } from './normalize.ts'

/** 晚到超过这个时长就算「延迟消息」。 */
export const DELAY_THRESHOLD_MS = 10_000

/** 回头补漏的时间窗口：只看当前这条之前这么久以内的消息。 */
export const BACKFILL_WINDOW_MS = 10 * 60_000

export interface ArrivalOptions {
  readonly now?: () => number
  readonly log?: (level: 'info' | 'warn', event: string, detail: string) => void
}

/** 一条消息的到达分析结果。 */
export interface Arrival {
  /** 晚到了多久（毫秒）；准时为 0。 */
  readonly delayMs: number
  /** 是否算延迟消息。 */
  readonly delayed: boolean
}

/**
 * 判断一条消息是不是晚到的。
 *
 * @param message - 入向消息（`at` 是飞书记的发出时间）。
 * @param options - 时钟与日志。
 * @returns 到达分析。
 */
export function analyzeArrival(message: LarkInboundMessage, options: ArrivalOptions = {}): Arrival {
  const now = (options.now ?? Date.now)()
  // 没有发出时间就无法判断，按准时处理（不要凭空标一条「延迟」）。
  if (message.at === undefined || !Number.isFinite(message.at) || message.at <= 0) {
    return { delayMs: 0, delayed: false }
  }
  const delayMs = Math.max(0, now - message.at)
  return { delayMs, delayed: delayMs > DELAY_THRESHOLD_MS }
}

const pad = (value: number): string => String(value).padStart(2, '0')

/** `HH:mm:ss`（本地时区）。 */
export function clockOf(ms: number): string {
  const date = new Date(ms)
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/**
 * 给晚到的消息加一行说明（中英对照，放在正文最前面）。
 *
 * @param message - 入向消息。
 * @param arrival - 到达分析。
 * @param receivedAt - 到达时间（毫秒）。
 * @returns 加了说明的新消息；准时到达的原样返回。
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
  /** 补进来的消息数。 */
  readonly recovered: number
}

/**
 * 回头补漏：拉该会话最近一段历史，把「发出时间早于 `before`、且还没进过系统」的消息
 * 按时间顺序交给 `ingest`。
 *
 * @param client - 飞书客户端。
 * @param chatId - 会话 id。
 * @param before - 当前这条消息（只补它之前的）。
 * @param seen - 已知消息 id 的判断（由调用方持有）。
 * @param ingest - 补进来的消息走这里（与正常消息同一条路）。
 * @param options - 时钟与日志。
 * @returns 补了多少条。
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
    // 只补「发出更早」的：之后的消息让飞书自己按顺序推，不要在这里提前拉进来。
    if (item.at === undefined || before.at === undefined || item.at >= before.at) continue
    if (seen(item.messageId)) continue
    await ingest(item)
    recovered += 1
  }
  if (recovered > 0) log('info', 'lark-arrival-recovered', `${chatId}: ${String(recovered)}`)
  return { recovered }
}
