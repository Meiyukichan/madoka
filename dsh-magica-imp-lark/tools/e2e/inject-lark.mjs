/**
 * Inject one event into the local mock Lark WS gateway (UTF-8 safe).
 *
 * Usage:
 *   node tools/e2e/inject-lark.mjs --app <appId> --chat <chatId> --text "..."
 *   node tools/e2e/inject-lark.mjs --app <appId> --event-file <path.json> [--event-type <type>]
 *   node tools/e2e/inject-lark.mjs --app <appId> --event-type card.action.trigger --event-file <path.json>
 *
 * For text messages the v2 envelope is built automatically. For other event types,
 * `--event-file` must contain the `event` object (not the outer envelope).
 */
import { readFileSync } from 'node:fs'

const arg = name => {
  const i = process.argv.indexOf(`--${name}`)
  return i === -1 ? undefined : process.argv[i + 1]
}
const port = arg('port') ?? '3999'
const appId = arg('app')
if (appId === undefined) {
  console.error('missing --app <appId>')
  process.exit(2)
}
const eventType = arg('event-type') ?? 'im.message.receive_v1'
const eventFile = arg('event-file')
let event
let chatId = arg('chat')
let messageId = arg('message-id')
const text = arg('text')
if (eventFile !== undefined) {
  event = JSON.parse(readFileSync(eventFile, 'utf8'))
} else if (eventType === 'im.message.receive_v1') {
  if (chatId === undefined || text === undefined) {
    console.error('text message needs --chat and --text')
    process.exit(2)
  }
  messageId = messageId ?? `e2e-${Date.now()}`
  event = {
    message: {
      message_id: messageId,
      chat_id: chatId,
      chat_type: process.argv.includes('--group') ? 'group' : 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text }),
      create_time: String(Date.now()),
    },
    sender: {
      sender_id: {
        union_id: arg('sender') ?? 'ou_6986872c5cd75fc5378254ce89c1dfdc',
        open_id: arg('sender') ?? 'ou_6986872c5cd75fc5378254ce89c1dfdc',
      },
      sender_type: 'user',
    },
  }
} else {
  console.error('non-message events need --event-file')
  process.exit(2)
}

const body = { appId, eventType, event }
const response = await fetch(`http://127.0.0.1:${port}/inject`, {
  method: 'POST',
  headers: { 'content-type': 'application/json; charset=utf-8' },
  body: JSON.stringify(body),
})
const result = await response.json().catch(async () => ({ raw: await response.text() }))
console.log(JSON.stringify({ status: response.status, messageId, ...result }, null, 2))
if (!response.ok) process.exit(1)
