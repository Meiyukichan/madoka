/**
 * Send a text with an @ mention to a group/direct chat.
 * Usage: node tools/send-at.mjs <chat_id> <mentioned open_id or "all"> <text>
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const here = import.meta.dirname
const cred = JSON.parse(readFileSync(join(here, '..', '.lark-app.json'), 'utf8'))
const [chatId, target, ...rest] = process.argv.slice(2)
const text = rest.join(' ')

if (!chatId || !target || text === '') {
  console.error('用法：node tools/send-at.mjs <chat_id> <open_id|all> <文本>')
  process.exit(2)
}

const at = target === 'all' ? '<at user_id="all"></at>' : `<at user_id="${target}"></at>`
const content = JSON.stringify({ text: `${at} ${text}` })

const token = await (await fetch('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
  method: 'POST',
  headers: { 'content-type': 'application/json; charset=utf-8' },
  body: JSON.stringify({ app_id: cred.appId, app_secret: cred.appSecret }),
})).json()
if (token.code !== 0) {
  console.error(`token failed: ${JSON.stringify(token).slice(0, 200)}`)
  process.exit(1)
}

const send = await (await fetch('https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id', {
  method: 'POST',
  headers: { 'content-type': 'application/json; charset=utf-8', authorization: `Bearer ${token.tenant_access_token}` },
  body: JSON.stringify({ receive_id: chatId, msg_type: 'text', content }),
})).json()
if (send.code !== 0) {
  console.error(`send failed: ${JSON.stringify(send).slice(0, 300)}`)
  process.exit(1)
}
console.log(`sent at message_id=${String(send.data?.message_id ?? '?')}`)
