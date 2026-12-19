/**
 * Send a local image to a direct chat/group as the assistant.
 * Usage: node tools/send-image.mjs <absolute image path> [chat_id]
 */
import { readFileSync, existsSync } from 'node:fs'
import { basename, join } from 'node:path'

const here = import.meta.dirname
const cred = JSON.parse(readFileSync(join(here, '..', '.lark-app.json'), 'utf8'))
const chatFile = join(here, '..', 'research', 'owner-chat.txt')

const file = process.argv[2]
const chatId = process.argv[3] ?? process.env['LARK_CHAT_ID'] ?? (existsSync(chatFile) ? readFileSync(chatFile, 'utf8').trim() : undefined)

if (file === undefined || !existsSync(file)) {
  console.error('用法：node tools/send-image.mjs <图片绝对路径> [chat_id]')
  process.exit(2)
}
if (chatId === undefined || chatId === '') {
  console.error('缺少 chat_id')
  process.exit(2)
}

const domain = 'https://open.feishu.cn'
const token = await (await fetch(`${domain}/open-apis/auth/v3/tenant_access_token/internal`, {
  method: 'POST',
  headers: { 'content-type': 'application/json; charset=utf-8' },
  body: JSON.stringify({ app_id: cred.appId, app_secret: cred.appSecret }),
  signal: AbortSignal.timeout(15_000),
})).json()
if (token.code !== 0) {
  console.error(`token failed: ${JSON.stringify(token).slice(0, 200)}`)
  process.exit(1)
}

const bytes = readFileSync(file)
const type = /\.png$/i.test(file) ? 'image/png' : /\.gif$/i.test(file) ? 'image/gif' : /\.webp$/i.test(file) ? 'image/webp' : 'image/jpeg'
const form = new FormData()
form.append('image_type', 'message')
form.append('image', new Blob([bytes], { type }), basename(file))

const upload = await (await fetch(`${domain}/open-apis/im/v1/images`, {
  method: 'POST',
  headers: { authorization: `Bearer ${token.tenant_access_token}` },
  body: form,
  signal: AbortSignal.timeout(60_000),
})).json()
if (upload.code !== 0) {
  console.error(`upload failed: ${JSON.stringify(upload).slice(0, 300)}`)
  process.exit(1)
}

const send = await (await fetch(`${domain}/open-apis/im/v1/messages?receive_id_type=chat_id`, {
  method: 'POST',
  headers: {
    'content-type': 'application/json; charset=utf-8',
    authorization: `Bearer ${token.tenant_access_token}`,
  },
  body: JSON.stringify({ receive_id: chatId, msg_type: 'image', content: JSON.stringify({ image_key: upload.data.image_key }) }),
  signal: AbortSignal.timeout(20_000),
})).json()
if (send.code !== 0) {
  console.error(`send failed: ${JSON.stringify(send).slice(0, 300)}`)
  process.exit(1)
}
console.log(`sent image message_id=${String(send.data?.message_id ?? '?')} image_key=${String(upload.data.image_key)} bytes=${String(bytes.length)}`)
