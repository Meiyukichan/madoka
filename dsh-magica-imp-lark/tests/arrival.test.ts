/**
 * Arrival order: Feishu long connections guarantee neither timeliness nor order; this handles "detect it, explain it, recover it".
 *
 * Observed scenario: a message with a PDF arrived 5 minutes after the "got it?" sent after it,
 * and castboard did not have it in the meantime, so that turn had no comment to inject.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import {
  DELAY_THRESHOLD_MS,
  analyzeArrival,
  backfillArrival,
  clockOf,
  markDelayed,
} from '../src/lark/arrival.ts'
import type { LarkClient } from '../src/lark/client.ts'
import { listChatHistory } from '../src/lark/history.ts'
import type { LarkInboundMessage } from '../src/lark/normalize.ts'

const T0 = new Date(2026, 11, 5, 12, 56, 34).getTime()

function message(overrides: Partial<LarkInboundMessage> = {}): LarkInboundMessage {
  return {
    kind: 'message',
    chatId: 'oc_1',
    chatType: 'group',
    messageId: 'om_1',
    messageType: 'text',
    senderId: 'on_user',
    text: '这是啥',
    attachments: [],
    mentions: [],
    at: T0,
    ...overrides,
  }
}

/** A client whose history page is fixed; `listChatHistory` reads `request`. */
function historyClient(items: readonly Record<string, unknown>[]): LarkClient {
  return {
    appId: 'cli_self',
    request: async () => ({
      code: 0,
      data: {
        // `chat_id` is required: without it normalizeMessage returns undefined directly.
        items: items.map(item => ({ chat_id: 'oc_1', chat_type: 'group', msg_type: 'text', ...item })),
        has_more: false,
      },
    }),
  } as unknown as LarkClient
}

describe('analyzeArrival', () => {
  it('marks a message that arrived later than the threshold', () => {
    const arrival = analyzeArrival(message(), { now: () => T0 + 5 * 60_000 })
    assert.equal(arrival.delayed, true)
    assert.equal(arrival.delayMs, 5 * 60_000)
  })

  it('treats a prompt message as on time', () => {
    const arrival = analyzeArrival(message(), { now: () => T0 + 1_000 })
    assert.equal(arrival.delayed, false)
    assert.equal(arrival.delayMs, 1_000)
  })

  it('treats exactly the threshold as on time (boundary is exclusive)', () => {
    assert.equal(analyzeArrival(message(), { now: () => T0 + DELAY_THRESHOLD_MS }).delayed, false)
  })

  it('never invents a delay when the message carries no send time', () => {
    const arrival = analyzeArrival(message({ at: undefined }), { now: () => T0 + 60_000 })
    assert.deepEqual(arrival, { delayMs: 0, delayed: false })
  })
})

describe('markDelayed', () => {
  it('prefixes the body with a bilingual line naming both times', () => {
    const arrival = analyzeArrival(message(), { now: () => T0 + 5 * 60_000 })
    const marked = markDelayed(message(), arrival, T0 + 5 * 60_000)
    assert.match(marked.text, /^\[延迟消息 · 发出于 12:56:34，于 13:01:34 送达（晚到 5m00）\]\n/)
    assert.match(marked.text, /\[Delayed · sent 12:56:34, received 13:01:34 \(5m00 late\)\]\n\n这是啥$/)
  })

  it('uses seconds when the delay is under a minute', () => {
    const arrival = analyzeArrival(message(), { now: () => T0 + 16_000 })
    assert.match(markDelayed(message(), arrival, T0 + 16_000).text, /晚到 16s/)
  })

  it('leaves an on-time message untouched', () => {
    const arrival = analyzeArrival(message(), { now: () => T0 + 1_000 })
    assert.equal(markDelayed(message(), arrival, T0 + 1_000).text, '这是啥')
  })
})

describe('clockOf', () => {
  it('formats as HH:mm:ss', () => {
    assert.equal(clockOf(new Date(2026, 11, 5, 7, 3, 9).getTime()), '07:03:09')
  })
})

describe('backfillArrival', () => {
  it('recovers only messages sent before the current one', async () => {
    const older = { message_id: 'om_old', chat_id: 'oc_1', body: { content: JSON.stringify({ text: '旧的' }) }, create_time: String(T0 - 60_000) }
    const current = { message_id: 'om_1', chat_id: 'oc_1', body: { content: JSON.stringify({ text: '这是啥' }) }, create_time: String(T0) }
    const later = { message_id: 'om_new', chat_id: 'oc_1', body: { content: JSON.stringify({ text: '之后' }) }, create_time: String(T0 + 60_000) }
    const ingested: string[] = []
    const result = await backfillArrival(
      historyClient([older, current, later]),
      'oc_1',
      message(),
      () => false,
      async item => { ingested.push(item.messageId) },
    )
    // The current message and anything after it are left to the live push.
    assert.deepEqual(ingested, ['om_old'])
    assert.equal(result.recovered, 1)
  })

  it('skips messages already known', async () => {
    const older = { message_id: 'om_old', chat_id: 'oc_1', body: { content: JSON.stringify({ text: '旧的' }) }, create_time: String(T0 - 60_000) }
    const ingested: string[] = []
    const result = await backfillArrival(
      historyClient([older]),
      'oc_1',
      message(),
      id => id === 'om_old',
      async item => { ingested.push(item.messageId) },
    )
    assert.deepEqual(ingested, [])
    assert.equal(result.recovered, 0)
  })

  it('does not throw when the history read fails', async () => {
    const failing = { request: async () => { throw new Error('network down') } } as unknown as LarkClient
    const logs: string[] = []
    const result = await backfillArrival(failing, 'oc_1', message(), () => false, async () => undefined, {
      log: (level, event) => { logs.push(`${level}:${event}`) },
    })
    assert.equal(result.recovered, 0)
    assert.deepEqual(logs, ['warn:lark-arrival-backfill-failed'])
  })
})

describe('listChatHistory newest-first limit', () => {
  it('asks for descending order and returns only the latest N messages in ascending order', async () => {
    const requests: string[] = []
    const items = Array.from({ length: 25 }, (_, index) => ({
      message_id: `om_${String(index)}`,
      create_time: String(1_000 + index),
      body: { content: JSON.stringify({ text: `msg${String(index)}` }) },
      sender: { id: 'on_user', sender_type: 'user' },
    }))
    const client = {
      appId: 'cli_self',
      request: async (_method: string, url: string) => {
        requests.push(url)
        // Emulate Feishu newest-first pagination for the descending query.
        const ordered = url.includes('sort_type=ByCreateTimeDesc') ? [...items].reverse() : items
        return {
          code: 0,
          data: {
            items: ordered.slice(0, 20).map(item => ({ chat_id: 'oc_1', chat_type: 'group', msg_type: 'text', ...item })),
            has_more: false,
          },
        }
      },
    } as unknown as LarkClient
    const list = await listChatHistory(client, 'oc_1', undefined, { descending: true, limit: 20 })
    assert.ok(requests[0]?.includes('sort_type=ByCreateTimeDesc'))
    assert.ok(requests[0]?.includes('page_size=20'))
    assert.deepEqual(list.map(item => item.messageId), items.slice(-20).map(item => item.message_id))
  })
})

describe('listChatHistory sender filter', () => {
  it('drops only its own bot messages, keeping other bots and users', async () => {
    // This used to "skip every sender_type === 'app'", swallowing the other assistant's messages in the same group too
    // (the two assistants could not see each other). Now it filters only by our own app id.
    const client = historyClient([
      { message_id: 'om_self', sender: { id: 'cli_self', sender_type: 'app' }, create_time: '1000', body: { content: '{"text":"我的回复"}' } },
      { message_id: 'om_other_bot', sender: { id: 'cli_other', sender_type: 'app' }, create_time: '2000', body: { content: '{"text":"另一个助手"}' } },
      { message_id: 'om_user', sender: { id: 'on_user', sender_type: 'user' }, create_time: '3000', body: { content: '{"text":"用户"}' } },
    ])
    const list = await listChatHistory(client, 'oc_1')
    assert.deepEqual(list.map(item => item.messageId), ['om_other_bot', 'om_user'])
    assert.equal(list[0]?.senderType, 'bot', '历史接口的 app 归一成 bot')
    assert.equal(list[1]?.senderType, 'user')
  })
})
