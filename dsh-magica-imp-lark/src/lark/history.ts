/**
 * Fetch chat history: recover user messages sent while the WebSocket was disconnected.
 *
 * Feishu push is "lost if not connected", so the bridge must catch up on its own: use the time cursor
 * (`lastMsgAt`) in `imp-tracks.json` and replay later messages through ingest in send order (`messageId` dedupes).
 *
 * @module dsh-magica-imp-lark/lark/history
 */
import type { LarkClient } from './client.ts'
import { normalizeMessage, type LarkInboundMessage } from './normalize.ts'

export interface HistoryPage {
  readonly items?: readonly HistoryItem[]
  readonly has_more?: boolean
  readonly page_token?: string
}

export interface HistoryItem {
  readonly message_id?: string
  readonly chat_id?: string
  readonly chat_type?: string
  readonly msg_type?: string
  readonly body?: { readonly content?: string }
  readonly create_time?: string
  readonly mentions?: readonly { key?: string; id?: { open_id?: string }; name?: string }[]
  readonly sender?: { readonly id?: string; readonly sender_type?: string }
}

const PAGE_SIZE = 50
const MAX_PAGES = 4

/** Number of messages fetched when the bot is first added to a group. */
export const GROUP_JOIN_HISTORY_LIMIT = 20

export interface ListChatHistoryOptions {
  /** Read newest-first (used to get the latest N messages without walking the whole chat). */
  readonly descending?: boolean
  /** Return at most this many normalized messages. */
  readonly limit?: number
}

/**
 * Fetch one or more pages of history (ascending by time) and return normalized inbound messages.
 *
 * @param client - Feishu client.
 * @param chatId - Chat id (`oc_…`).
 * @param sinceMs - Keep only messages after this time; undefined = no limit.
 * @param options - Optional newest-first read and result limit.
 */
export async function listChatHistory(
  client: LarkClient,
  chatId: string,
  sinceMs?: number,
  options: ListChatHistoryOptions = {},
): Promise<LarkInboundMessage[]> {
  const out: LarkInboundMessage[] = []
  let pageToken: string | undefined
  const descending = options.descending === true
  const limit = options.limit !== undefined && Number.isFinite(options.limit) && options.limit > 0
    ? Math.floor(options.limit)
    : undefined
  const pageSize = limit === undefined ? PAGE_SIZE : Math.min(PAGE_SIZE, limit)
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const query = new URLSearchParams({
      container_id_type: 'chat',
      container_id: chatId,
      sort_type: descending ? 'ByCreateTimeDesc' : 'ByCreateTimeAsc',
      page_size: String(pageSize),
      // Sender ids come back as union_id so a backfilled message gets the same
      // identity key as the same message delivered live.
      member_id_type: 'union_id',
    })
    if (sinceMs !== undefined && sinceMs > 0) query.set('start_time', String(Math.floor(sinceMs / 1000)))
    if (pageToken !== undefined) query.set('page_token', pageToken)

    const response = await client.request<HistoryPage>('GET', `/open-apis/im/v1/messages?${query.toString()}`)
    if (response.code !== 0) throw new Error(`lark history failed: ${String(response.code)} ${response.msg}`)
    const items = response.data?.items ?? []
    for (const item of items) {
      // Skip only messages **we** sent: our replies already exist as comments, so backfilling them would duplicate.
      // Keep messages from other bots in the group — the two assistants rely on this to see each other.
      // A bot message's `sender.id` is the app id (`cli_…`), not an open_id.
      if (item.sender?.sender_type === 'app' && item.sender.id === client.appId) continue
      const normalized = normalizeMessage({
        message: {
          ...(item.message_id === undefined ? {} : { message_id: item.message_id }),
          ...(item.chat_id === undefined ? {} : { chat_id: item.chat_id }),
          ...(item.chat_type === undefined ? {} : { chat_type: item.chat_type }),
          ...(item.msg_type === undefined ? {} : { message_type: item.msg_type }),
          ...(item.body?.content === undefined ? {} : { content: item.body.content }),
          ...(item.mentions === undefined ? {} : { mentions: item.mentions }),
          ...(item.create_time === undefined ? {} : { create_time: item.create_time }),
        },
        ...(item.sender === undefined ? {} : {
          sender: {
            ...(item.sender.id === undefined ? {} : { sender_id: { union_id: item.sender.id } }),
            ...(item.sender.sender_type === undefined ? {} : { sender_type: item.sender.sender_type }),
          },
        }),
      })
      if (normalized === undefined) continue
      if (sinceMs !== undefined && sinceMs > 0 && normalized.at !== undefined && normalized.at < sinceMs) continue
      out.push(normalized)
    }
    if (limit !== undefined && out.length >= limit) break
    if (response.data?.has_more !== true || response.data.page_token === undefined || items.length === 0) break
    pageToken = response.data.page_token
  }
  // Ascending by time; messages without a time keep the API order.
  out.sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
  return limit === undefined ? out : out.slice(-limit)
}
