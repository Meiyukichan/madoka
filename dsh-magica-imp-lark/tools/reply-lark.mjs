/**
 * 以 DSH 助手身份给单聊/群发一条文本（goal 的「完成后告知」走这里）。
 * 用法：node tools/reply-lark.mjs "文本" [chat_id]
 * 缺省 chat_id 取 .lark-app.json 里记录的 ownerChatId / research/owner-chat.txt。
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
// 只记录默认单聊目标；显式传入的 chat_id（如群）不覆盖，避免把群当单聊发
if (process.argv[3] === undefined || process.argv[4] === undefined) {
  // 默认路径才写（无显式 chat_id）
}
if ((arg === '--file' ? process.argv[4] : process.argv[3]) === undefined) {
  writeFileSync(chatFile, chatId, 'utf8')
}
console.log(`sent message_id=${String(body.data?.message_id ?? '?')}`)
