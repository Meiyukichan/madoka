/**
 * History fallback: use im/v1/messages to pull recent direct-chat messages and backfill new owner messages after the cursor into the inbox.
 *
 * Purpose: messages are not re-pushed while the long connection is down, so this catches up by create_time; it shares
 * inbox.jsonl with listen-lark and dedupes by message_id.
 *
 * Usage: node tools/poll-messages.mjs
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const here = import.meta.dirname
const research = join(here, '..', 'research')
const inboxPath = join(research, 'inbox.jsonl')
const cursorPath = join(research, 'history.cursor.json')
const chatFile = join(research, 'owner-chat.txt')
const cred = JSON.parse(readFileSync(join(here, '..', '.lark-app.json'), 'utf8'))

const chatId = process.env['LARK_CHAT_ID'] ?? (existsSync(chatFile) ? readFileSync(chatFile, 'utf8').trim() : undefined)
if (chatId === undefined || chatId === '') {
  console.error('缺少 chat_id：先设置 LARK_CHAT_ID 或写 research/owner-chat.txt')
  process.exit(2)
}

const tokenResponse = await fetch('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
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

const cursor = (() => {
  try {
    return JSON.parse(readFileSync(cursorPath, 'utf8'))
  } catch {
    return { lastCreateTime: '0' }
  }
})()

const url = new URL('https://open.feishu.cn/open-apis/im/v1/messages')
url.searchParams.set('container_id_type', 'chat')
url.searchParams.set('container_id', chatId)
url.searchParams.set('page_size', '20')
url.searchParams.set('sort_type', 'ByCreateTimeDesc')

const response = await fetch(url, {
  headers: { authorization: `Bearer ${tokenBody.tenant_access_token}` },
  signal: AbortSignal.timeout(15_000),
})
const body = await response.json()
if (body.code !== 0) {
  console.error(`history failed: ${JSON.stringify(body).slice(0, 300)}`)
  process.exit(1)
}

const items = Array.isArray(body.data?.items) ? body.data.items : []
const seen = new Set()
if (existsSync(inboxPath)) {
  for (const line of readFileSync(inboxPath, 'utf8').split('\n')) {
    if (line.trim() === '') continue
    try {
      const item = JSON.parse(line)
      if (item.messageId) seen.add(item.messageId)
    } catch {
      // ignore
    }
  }
}

const fresh = items
  .filter(item => item.sender?.sender_type === 'user')
  .filter(item => item.message_id && !seen.has(item.message_id))
  .filter(item => Number(item.create_time ?? 0) > Number(cursor.lastCreateTime ?? 0))
  .sort((a, b) => Number(a.create_time) - Number(b.create_time))
  // Fallback cap: at most N messages per run (default 50), keeping only the last 7 days, to avoid flooding in lots of history
  .slice(-Math.max(1, Number(process.env['LARK_MAX_APPEND'] ?? 50)))
  .filter(item => Date.now() - Number(item.create_time ?? 0) <= 7 * 24 * 3600_000)

let attachmentToken
async function tenantToken() {
  if (attachmentToken !== undefined) return attachmentToken
  const response = await fetch('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ app_id: cred.appId, app_secret: cred.appSecret }),
    signal: AbortSignal.timeout(10_000),
  })
  const body = await response.json()
  if (body.code !== 0) throw new Error(`tenant token failed: ${JSON.stringify(body).slice(0, 200)}`)
  attachmentToken = body.tenant_access_token
  return attachmentToken
}

function attachmentsOf(messageType, content) {
  const result = []
  try {
    const parsed = JSON.parse(content)
    if (messageType === 'image' && parsed.image_key) result.push({ kind: 'image', imageKey: parsed.image_key })
    if (messageType === 'file' && parsed.file_key) result.push({ kind: 'file', fileKey: parsed.file_key, name: parsed.file_name })
    if (messageType === 'post' && Array.isArray(parsed.content)) {
      for (const line of parsed.content) {
        for (const item of line) {
          if (item?.tag === 'img' && item.image_key) result.push({ kind: 'image', imageKey: item.image_key })
        }
      }
    }
  } catch {
    // ignore
  }
  return result
}

function textOf(messageType, content) {
  try {
    const parsed = JSON.parse(content)
    if (typeof parsed.text === 'string') return parsed.text
    if (messageType === 'post') {
      const lines = []
      if (typeof parsed.title === 'string' && parsed.title !== '') lines.push(parsed.title)
      for (const line of parsed.content ?? []) {
        const parts = []
        for (const item of line ?? []) {
          if (item?.tag === 'text' && item.text) parts.push(item.text)
          if (item?.tag === 'a' && item.text) parts.push(`${item.text}(${item.href ?? ''})`)
        }
        if (parts.length > 0) lines.push(parts.join(''))
      }
      return lines.join('\n')
    }
  } catch {
    // ignore
  }
  return ''
}

async function downloadAttachment(messageId, attachment) {
  const key = attachment.imageKey ?? attachment.fileKey
  if (key === undefined) return undefined
  const type = attachment.kind === 'image' ? 'image' : 'file'
  const dir = join(research, 'downloads', messageId)
  mkdirSync(dir, { recursive: true })
  const response = await fetch(
    `https://open.feishu.cn/open-apis/im/v1/messages/${messageId}/resources/${key}?type=${type}`,
    { headers: { authorization: `Bearer ${await tenantToken()}` }, signal: AbortSignal.timeout(30_000) },
  )
  if (!response.ok) return undefined
  const bytes = Buffer.from(await response.arrayBuffer())
  const name = attachment.name ?? `${key}.${type === 'image' ? 'jpg' : 'bin'}`
  const path = join(dir, String(name).replace(/[\\/:*?"<>|]/g, '_').slice(0, 120))
  writeFileSync(path, bytes)
  return path
}

let appended = 0
for (const item of fresh) {
  let parsed = {}
  try {
    parsed = JSON.parse(item.body?.content ?? '{}')
  } catch {
    parsed = {}
  }
  const attachments = attachmentsOf(item.msg_type ?? 'text', item.body?.content ?? '{}')
  for (const attachment of attachments) {
    try {
      const local = await downloadAttachment(item.message_id, attachment)
      if (local !== undefined) attachment.localPath = local
    } catch {
      // A failed download does not block storing the entry
    }
  }
  const entry = {
    kind: 'message',
    ts: new Date(Number(item.create_time)).toISOString(),
    messageId: item.message_id,
    chatId,
    chatType: 'p2p',
    messageType: item.msg_type ?? 'text',
    text: textOf(item.msg_type ?? 'text', item.body?.content ?? '{}'),
    sender: item.sender?.id ?? null,
    attachments,
    source: 'history-poll',
  }
  appendFileSync(inboxPath, `${JSON.stringify(entry)}\n`, 'utf8')
  appended += 1
  console.log(`[poll] + ${entry.text}`)
}

const newest = items.reduce((max, item) => Math.max(max, Number(item.create_time ?? 0)), Number(cursor.lastCreateTime ?? 0))
writeFileSync(cursorPath, JSON.stringify({ lastCreateTime: String(newest), updatedAt: new Date().toISOString() }, null, 2), 'utf8')
console.log(`[poll] items=${String(items.length)} appended=${String(appended)} cursor=${String(newest)}`)
