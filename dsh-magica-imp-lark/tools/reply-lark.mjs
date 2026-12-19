/**
 * Send a text to a direct chat/group as the DSH assistant (the goal's "notify on completion" goes through here).
 * Usage: node tools/reply-lark.mjs "text" [chat_id]
 * Default chat_id comes from ownerChatId in .lark-app.json / research/owner-chat.txt.
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'

const here = import.meta.dirname
const cred = JSON.parse(readFileSync(join(here, '..', '.lark-app.json'), 'utf8'))
const chatFile = join(here, '..', 'research', 'owner-chat.txt')

const arg = process.argv[2]
const text = arg === '--file' && process.argv[3] !== undefined
  ? readFileSync(process.argv[3], 'utf8')
  : arg
const chatId = (arg === '--file' ? process.argv[4] : process.argv[3]) ?? process.env['LARK_CHAT_ID'] ?? (existsSync(chatFile) ? readFileSync(chatFile, 'utf8').trim() : undefined)

if (text === undefined || text === '') {
  console.error('用法：node tools/reply-lark.mjs "文本" [chat_id]  或  node tools/reply-lark.mjs --file <文本文件> [chat_id]')
  process.exit(2)
}
if (chatId === undefined || chatId === '') {
  console.error('缺少 chat_id：先跑一次 tools/inbox.mjs 拿到 chatId，或传第二个参数')
  process.exit(2)
}

const domain = 'https://open.feishu.cn'
const tokenResponse = await fetch(`${domain}/open-apis/auth/v3/tenant_access_token/internal`, {
  method: 'POST',
  headers: { 'content-type': 'application/json; charset=utf-8' },
  body: JSON.stringify({ app_id: cred.appId, app_secret: cred.appSecret }),
  signal: AbortSignal.timeout(15_000),
})
const tokenBody = await tokenResponse.json()
if (tokenBody.code !== 0) {
  console.error(`token failed: ${JSON.stringify(tokenBody).slice(0, 200)}`)
  process.exit(1)
}

const response = await fetch(`${domain}/open-apis/im/v1/messages?receive_id_type=chat_id`, {
  method: 'POST',
  headers: {
    'content-type': 'application/json; charset=utf-8',
    authorization: `Bearer ${tokenBody.tenant_access_token}`,
  },
  body: JSON.stringify({ receive_id: chatId, msg_type: 'text', content: JSON.stringify({ text }) }),
  signal: AbortSignal.timeout(15_000),
})
const body = await response.json()
if (body.code !== 0) {
  console.error(`send failed: ${JSON.stringify(body).slice(0, 300)}`)
  process.exit(1)
}
// Record only the default direct-chat target; an explicitly passed chat_id (e.g. a group) is not overwritten, avoiding treating a group as the direct chat
if (process.argv[3] === undefined || process.argv[4] === undefined) {
  // Only write on the default path (no explicit chat_id)
}
if ((arg === '--file' ? process.argv[4] : process.argv[3]) === undefined) {
  writeFileSync(chatFile, chatId, 'utf8')
}
console.log(`sent message_id=${String(body.data?.message_id ?? '?')}`)
