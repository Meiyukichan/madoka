/**
 * Send a real image/file as the target Lark app, then optionally inject the same
 * message as an inbound user message into the local mock WS (for attachment tests).
 *
 * Usage:
 *   node tools/e2e/send-as-target.mjs image <file> [--inject]
 *   node tools/e2e/send-as-target.mjs file <file> [--inject]
 *
 * Credentials are read from ~/.dsh/storages/lark/lark-apps.json and the secret is
 * decrypted with lark.key. Never prints the secret or tenant token.
 */
import { createDecipheriv } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'

const mode = process.argv[2]
const file = process.argv[3]
const inject = process.argv.includes('--inject')
if (!['image', 'file', 'audio', 'media', 'post'].includes(mode ?? '') || file === undefined) {
  console.error('usage: image|file|audio|media|post <file> [--thumb <image>] [--inject]')
  process.exit(2)
}
const appId = 'cli_ab9ba6dc223a1bf4'
const chatId = 'oc_1fef22db5c0023df6a512af3c436ae5b'
const root = join(homedir(), '.dsh', 'storages', 'lark')
const store = JSON.parse(readFileSync(join(root, 'lark-apps.json'), 'utf8'))
const app = store.apps?.[appId]
if (app === undefined) throw new Error(`app ${appId} not found`)
const key = Buffer.from(readFileSync(join(root, 'lark.key'), 'utf8').trim(), 'base64')
const secret = (() => {
  const v = app.secret
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(v.iv, 'base64'))
  decipher.setAuthTag(Buffer.from(v.tag, 'base64'))
  return Buffer.concat([decipher.update(Buffer.from(v.data, 'base64')), decipher.final()]).toString('utf8')
})()
const base = app.domain === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn'
const token = await (await fetch(`${base}/open-apis/auth/v3/tenant_access_token/internal`, {
  method: 'POST',
  headers: { 'content-type': 'application/json; charset=utf-8' },
  body: JSON.stringify({ app_id: appId, app_secret: secret }),
  signal: AbortSignal.timeout(15000),
})).json()
if (token.code !== 0) throw new Error(`token failed: ${token.code}`)
const auth = { authorization: `Bearer ${token.tenant_access_token}` }
const bytes = readFileSync(file)
let keyValue
let messageType
if (mode === 'image' || mode === 'post') {
  const form = new FormData()
  form.append('image_type', 'message')
  form.append('image', new Blob([bytes], { type: 'image/png' }), basename(file))
  const uploaded = await (await fetch(`${base}/open-apis/im/v1/images`, {
    method: 'POST', headers: auth, body: form, signal: AbortSignal.timeout(60000),
  })).json()
  if (uploaded.code !== 0) throw new Error(`image upload failed: ${uploaded.code}`)
  keyValue = uploaded.data.image_key
  messageType = mode === 'post' ? 'post' : 'image'
} else {
  const fileType = mode === 'audio' ? 'opus' : mode === 'media' ? 'mp4' : 'stream'
  const form = new FormData()
  form.append('file_type', fileType)
  form.append('file_name', basename(file))
  form.append('file', new Blob([bytes]), basename(file))
  const uploaded = await (await fetch(`${base}/open-apis/im/v1/files`, {
    method: 'POST', headers: auth, body: form, signal: AbortSignal.timeout(60000),
  })).json()
  if (uploaded.code !== 0) throw new Error(`file upload failed: ${uploaded.code}`)
  keyValue = uploaded.data.file_key
  messageType = mode
}
let content
if (messageType === 'image') content = { image_key: keyValue }
else if (messageType === 'post') content = {
  zh_cn: {
    title: 'E2E-M3P 带图 post',
    content: [
      [{ tag: 'text', text: '第一行 带图富文本' }],
      [{ tag: 'img', image_key: keyValue }],
      [{ tag: 'text', text: '第二行' }],
    ],
  },
}
else if (messageType === 'audio') content = { file_key: keyValue, duration: 1000 }
else if (messageType === 'media') {
  const thumbArg = process.argv.indexOf('--thumb')
  const thumb = thumbArg === -1 ? 'D:\\project-code\\llm\\madoka\\research\\e2e\\ui-home.png' : process.argv[thumbArg + 1]
  const form = new FormData()
  form.append('image_type', 'message')
  form.append('image', new Blob([readFileSync(thumb)], { type: 'image/png' }), basename(thumb))
  const uploaded = await (await fetch(`${base}/open-apis/im/v1/images`, { method: 'POST', headers: auth, body: form, signal: AbortSignal.timeout(60000) })).json()
  if (uploaded.code !== 0) throw new Error(`thumb upload failed: ${uploaded.code}`)
  content = { file_key: keyValue, image_key: uploaded.data.image_key, duration: 1000, file_name: basename(file) }
} else content = { file_key: keyValue, file_name: basename(file) }
const sent = await (await fetch(`${base}/open-apis/im/v1/messages?receive_id_type=chat_id`, {
  method: 'POST',
  headers: { 'content-type': 'application/json; charset=utf-8', ...auth },
  body: JSON.stringify({ receive_id: chatId, msg_type: messageType, content: JSON.stringify(content) }),
  signal: AbortSignal.timeout(20000),
})).json()
if (sent.code !== 0) throw new Error(`send failed: ${sent.code}`)
const messageId = sent.data.message_id
// Lark may materialize a different resource key in the sent message than the upload key;
// read the message content back so the injected fixture carries the key the message actually has.
const fetched = await (await fetch(`${base}/open-apis/im/v1/messages/${messageId}`, {
  headers: auth, signal: AbortSignal.timeout(15000),
})).json().catch(() => undefined)
const actualBody = fetched?.data?.items?.[0]?.body?.content
let injectContent = content
if (typeof actualBody === 'string') {
  try {
    const parsed = JSON.parse(actualBody)
    if (messageType === 'post') {
      const localized = parsed.zh_cn ?? parsed
      injectContent = { title: localized.title, content: localized.content }
      const img = (localized.content ?? []).flat().find(item => item.tag === 'img')
      keyValue = img?.image_key ?? keyValue
    } else {
      content = parsed
      injectContent = content
    }
  } catch {}
}
if (messageType === 'image') keyValue = content.image_key ?? keyValue
else keyValue = content.file_key ?? keyValue
const result = { mode, messageId, key: keyValue, bytes: bytes.length, name: basename(file), injected: false }
if (inject) {
  const event = {
    message: {
      message_id: messageId,
      chat_id: chatId,
      chat_type: 'p2p',
      message_type: messageType,
      content: JSON.stringify(injectContent),
      create_time: String(Date.now()),
    },
    sender: {
      sender_id: {
        union_id: 'ou_6986872c5cd75fc5378254ce89c1dfdc',
        open_id: 'ou_6986872c5cd75fc5378254ce89c1dfdc',
      },
      sender_type: 'user',
    },
  }
  const injected = await (await fetch('http://127.0.0.1:3999/inject', {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ appId, eventType: 'im.message.receive_v1', event }),
  })).json()
  result.injected = injected.ok === true
  result.inject = injected
}
console.log(JSON.stringify(result, null, 2))
