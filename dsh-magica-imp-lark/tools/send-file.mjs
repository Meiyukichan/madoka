/**
 * Send a local file to a direct chat/group as the assistant.
 * Usage: node tools/send-file.mjs <absolute file path> [chat_id]
 */
import { readFileSync, existsSync } from 'node:fs'
import { basename, join } from 'node:path'

const here = import.meta.dirname
const cred = JSON.parse(readFileSync(join(here, '..', '.lark-app.json'), 'utf8'))
const chatFile = join(here, '..', 'research', 'owner-chat.txt')

const file = process.argv[2]
const chatId = process.argv[3] ?? process.env['LARK_CHAT_ID'] ?? (existsSync(chatFile) ? readFileSync(chatFile, 'utf8').trim() : undefined)

if (file === undefined || !existsSync(file)) {
  console.error('用法：node tools/send-file.mjs <文件绝对路径> [chat_id]')
  process.exit(2)
}
if (chatId === undefined || chatId === '') {
  console.error('缺少 chat_id')
  process.exit(2)
}

const ext = basename(file).split('.').pop()?.toLowerCase() ?? ''
const fileType = ext === 'pdf' ? 'pdf'
  : ext === 'doc' || ext === 'docx' ? 'doc'
    : ext === 'xls' || ext === 'xlsx' ? 'xls'
      : ext === 'ppt' || ext === 'pptx' ? 'ppt'
        : ext === 'mp4' ? 'mp4'
          : ext === 'opus' || ext === 'ogg' ? 'opus'
            : 'stream'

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
const form = new FormData()
form.append('file_type', fileType)
form.append('file_name', basename(file))
form.append('file', new Blob([bytes], { type: 'application/octet-stream' }), basename(file))

const upload = await (await fetch(`${domain}/open-apis/im/v1/files`, {
  method: 'POST',
  headers: { authorization: `Bearer ${token.tenant_access_token}` },
  body: form,
  signal: AbortSignal.timeout(120_000),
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
  body: JSON.stringify({ receive_id: chatId, msg_type: 'file', content: JSON.stringify({ file_key: upload.data.file_key }) }),
  signal: AbortSignal.timeout(20_000),
})).json()
if (send.code !== 0) {
  console.error(`send failed: ${JSON.stringify(send).slice(0, 300)}`)
  process.exit(1)
}
console.log(`sent file message_id=${String(send.data?.message_id ?? '?')} file_key=${String(upload.data.file_key)} bytes=${String(bytes.length)} type=${fileType}`)
