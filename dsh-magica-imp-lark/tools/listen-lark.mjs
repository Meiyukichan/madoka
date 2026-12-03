/**
 * 常驻监听：把主人发到 DSH 助手单聊的消息追加到 research/inbox.jsonl。
 *
 * ⚠️ 这是临时联调桥：正式插件走 Webhook（见 docs/plan.md）；这里用长连接只是为了让
 * 「在飞书里给助手发需求」这条链路先跑通。等插件 P1 完成后由插件替代本脚本。
 *
 * 环境变量：
 *   OWNER_OPEN_ID   只接受该 open_id 的消息（必填）
 * 输出：research/inbox.jsonl，每行一个 {ts, messageId, chatId, chatType, text, sender, attachments}
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import * as Lark from '@larksuiteoapi/node-sdk'

const here = import.meta.dirname
const cred = JSON.parse(readFileSync(join(here, '..', '.lark-app.json'), 'utf8'))
const outDir = join(here, '..', 'research')
mkdirSync(outDir, { recursive: true })
const inbox = join(outDir, 'inbox.jsonl')
const downloads = join(outDir, 'downloads')

const ownerOpenId = process.env['OWNER_OPEN_ID'] ?? 'ou_f4ebd19e794a137246c15625b69d453d'
// 只监听主人的单聊 chat（插件会抢群/其它会话的事件）
const ownerChatFile = join(outDir, 'owner-chat.txt')
const ownerChatId = process.env['OWNER_CHAT_ID']
  ?? (existsSync(ownerChatFile) ? readFileSync(ownerChatFile, 'utf8').trim() : '')

let tokenCache = { token: null, expiresAt: 0 }
async function tenantToken() {
  if (tokenCache.token !== null && Date.now() < tokenCache.expiresAt) return tokenCache.token
  const response = await fetch('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ app_id: cred.appId, app_secret: cred.appSecret }),
    signal: AbortSignal.timeout(10_000),
  })
  const body = await response.json()
  if (body.code !== 0) throw new Error(`tenant token failed: ${JSON.stringify(body).slice(0, 200)}`)
  tokenCache = { token: body.tenant_access_token, expiresAt: Date.now() + (Number(body.expire ?? 3600) - 120) * 1000 }
  return tokenCache.token
}

function safeName(name) {
  const cleaned = String(name ?? '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/^\.+/, '').trim()
  return cleaned === '' ? `attachment-${String(Date.now())}` : cleaned.slice(0, 120)
}

/** 下载消息里的图片/文件到 research/downloads/<messageId>/，返回本地路径。 */
async function downloadAttachment(messageId, attachment) {
  const key = attachment.imageKey ?? attachment.fileKey
  if (key === undefined || key === null) return undefined
  const type = attachment.kind === 'image' ? 'image' : 'file'
  const dir = join(downloads, messageId)
  mkdirSync(dir, { recursive: true })
  const token = await tenantToken()
  const response = await fetch(
    `https://open.feishu.cn/open-apis/im/v1/messages/${messageId}/resources/${key}?type=${type}`,
    { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) },
  )
  if (!response.ok) throw new Error(`download HTTP ${String(response.status)}`)
  const bytes = Buffer.from(await response.arrayBuffer())
  const contentType = response.headers.get('content-type') ?? ''
  const guessed = attachment.name ?? (type === 'image' ? `${key}.${contentType.includes('png') ? 'png' : contentType.includes('gif') ? 'gif' : 'jpg'}` : key)
  const path = join(dir, safeName(guessed))
  writeFileSync(path, bytes)
  return { path, bytes: bytes.length, contentType }
}

/** 回调后原地更新卡片（飞书 PATCH /im/v1/messages/:message_id）。 */
async function updateCard(messageId, card) {
  const token = await tenantToken()
  const response = await fetch(`https://open.feishu.cn/open-apis/im/v1/messages/${messageId}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json; charset=utf-8', authorization: `Bearer ${token}` },
    body: JSON.stringify({ content: JSON.stringify(card) }),
    signal: AbortSignal.timeout(15_000),
  })
  const body = await response.json()
  if (body.code !== 0) throw new Error(`card update failed: ${JSON.stringify(body).slice(0, 200)}`)
  return body
}

/** 提交后展示的「已选择」卡片：去掉交互元素，避免重复提交。 */
function answeredCard({ choice, custom, choices }) {
  const selected = []
  if (Array.isArray(choices)) selected.push(...choices.map(String))
  else if (typeof choices === 'string' && choices.trim() !== '') selected.push(...choices.split(',').map(item => item.trim()).filter(Boolean))
  if (choice !== undefined && choice !== null && choice !== '') selected.push(String(choice))
  if (custom !== undefined && custom !== null && String(custom).trim() !== '') selected.push(String(custom).trim())
  const unique = [...new Set(selected)]
  const lines = []
  if (unique.length > 0) lines.push(`选择：**${unique.join('、')}**`)
  if (lines.length === 0) lines.push('已收到提交。')
  return {
    schema: '2.0',
    config: { update_multi: true, wide_screen_mode: true },
    header: { title: { tag: 'plain_text', content: '✅ 已收到' }, template: 'green' },
    body: { elements: [{ tag: 'div', text: { tag: 'lark_md', content: lines.join('\n') } }] },
  }
}

/** 提交后补发一条结果消息（不改原卡，避免 2.0 卡片 PATCH 兼容问题）。 */
async function sendAnswer(chatId, { choice, custom }) {
  const parts = []
  if (choice !== undefined && choice !== null && choice !== '') parts.push(`选择：${String(choice)}`)
  if (custom !== undefined && custom !== null && String(custom).trim() !== '') parts.push(`自定义：${String(custom)}`)
  const text = parts.length === 0 ? '已收到提交（未填写内容）。' : `已收到提交 —— ${parts.join('；')}`
  const token = await tenantToken()
  const response = await fetch('https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id', {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8', authorization: `Bearer ${token}` },
    body: JSON.stringify({ receive_id: chatId, msg_type: 'text', content: JSON.stringify({ text }) }),
    signal: AbortSignal.timeout(15_000),
  })
  const body = await response.json()
  if (body.code !== 0) throw new Error(`answer send failed: ${JSON.stringify(body).slice(0, 200)}`)
  return body
}

const recentActions = new Map()
function isDuplicate(key) {
  const now = Date.now()
  const seen = recentActions.get(key)
  recentActions.set(key, now)
  for (const [itemKey, at] of recentActions) {
    if (now - at > 10 * 60_000) recentActions.delete(itemKey)
  }
  return seen !== undefined && now - seen < 10 * 60_000
}

/** 可见勾选版多选卡（与 send-card-toggle.mjs 保持一致）。 */
function toggleCard(selected = []) {
  const options = [['A', 'A 环境'], ['B', 'B 环境'], ['C', 'C 环境']]
  const elements = [
    { tag: 'div', text: { tag: 'lark_md', content: '**点击选项选择或取消（提示条显示当前选择），可多选；最下方可自定义输入。**' } },
  ]
  for (const [value, label] of options) {
    const checked = selected.includes(value)
    elements.push({
      tag: 'button',
      text: { tag: 'plain_text', content: label },
      type: checked ? 'primary' : 'default',
      width: 'fill',
      behaviors: [{ type: 'callback', value: { action: 'probe_toggle', key: value } }],
    })
  }
  elements.push({ tag: 'hr' })
  elements.push({
    tag: 'form',
    name: 'toggle_form',
    elements: [
      { tag: 'input', name: 'custom', placeholder: { tag: 'plain_text', content: '自定义输入（会并入所选）' } },
      {
        tag: 'button',
        name: 'submit',
        text: { tag: 'plain_text', content: '提交已勾选' },
        type: 'default',
        form_action_type: 'submit',
        behaviors: [{ type: 'callback', value: { action: 'probe_toggle_submit' } }],
      },
    ],
  })
  return {
    schema: '2.0',
    config: { update_multi: true, wide_screen_mode: true },
    header: { title: { tag: 'plain_text', content: '问题选择（多选·可见勾选）' }, template: 'purple' },
    body: { elements },
  }
}

/** 每张卡片的勾选状态：messageId → Set */
const toggleState = new Map()

/** 已处理过的回调事件 id（防飞书重推导致同一次点击切换两次） */
const seenEventIds = new Map()
function isReplayedEvent(eventId) {
  if (typeof eventId !== 'string' || eventId === '') return false
  const now = Date.now()
  const seen = seenEventIds.get(eventId)
  seenEventIds.set(eventId, now)
  for (const [key, at] of seenEventIds) {
    if (now - at > 10 * 60_000) seenEventIds.delete(key)
  }
  return seen !== undefined
}

function append(entry) {
  appendFileSync(inbox, `${JSON.stringify(entry)}\n`, 'utf8')
  console.log(`[inbox] ${entry.kind} from=${String(entry.sender ?? '?')} chat=${String(entry.chatId ?? '?')} type=${String(entry.messageType ?? '')} text=${String(entry.text ?? '').slice(0, 60)} files=${String(entry.attachments?.length ?? 0)}`)
}

function extractAttachments(content, messageType) {
  const result = []
  try {
    const parsed = JSON.parse(content)
    if (messageType === 'image' && parsed.image_key) result.push({ kind: 'image', imageKey: parsed.image_key })
    if (messageType === 'file' && parsed.file_key) result.push({ kind: 'file', fileKey: parsed.file_key, name: parsed.file_name })
    if (messageType === 'media' && parsed.file_key) result.push({ kind: 'file', fileKey: parsed.file_key, name: parsed.file_name })
    if (messageType === 'post') {
      for (const line of parsed.content ?? []) {
        for (const item of line ?? []) {
          if (item?.tag === 'img' && item.image_key) result.push({ kind: 'image', imageKey: item.image_key })
          if (item?.tag === 'a' && item.href) result.push({ kind: 'link', href: item.href })
        }
      }
      for (const file of parsed.files ?? []) {
        if (file?.file_key) result.push({ kind: 'file', fileKey: file.file_key, name: file.file_name })
      }
    }
  } catch {
    // 非 JSON content 忽略
  }
  return result
}

/** 富文本/文本消息的可读文本：标题 + 段落里的 text 标签；@ 用 mentions 映射回名字。 */
function extractText(content, messageType, mentions = []) {
  const nameOf = (key) => {
    const hit = (mentions ?? []).find(item => item?.key === key)
    return hit?.name ?? key
  }
  try {
    const parsed = JSON.parse(content)
    if (typeof parsed.text === 'string') {
      return parsed.text
        .replace(/<at\s+user_id="[^"]*"\s*>(.*?)<\/at>/g, (_, name) => (name === '' ? '@' : `@${name}`))
        .replace(/@_user_\d+/g, key => `@${nameOf(key)}`)
    }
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
    if (typeof parsed.title === 'string') return parsed.title
  } catch {
    // ignore
  }
  return ''
}

const wsClient = new Lark.WSClient({
  appId: cred.appId,
  appSecret: cred.appSecret,
  loggerLevel: Lark.LoggerLevel.info,
})

const dispatcher = new Lark.EventDispatcher({}).register({
  'im.message.receive_v1': async (data) => {
    const sender = data?.sender?.sender_id?.open_id ?? data?.sender?.sender_id?.user_id ?? null
    // 只处理主人；其余记录为 ignored，方便排查
    const entry = {
      kind: sender === ownerOpenId && (ownerChatId === '' || data?.message?.chat_id === ownerChatId) ? 'message' : 'ignored',
      ts: new Date().toISOString(),
      messageId: data?.message?.message_id ?? null,
      chatId: data?.message?.chat_id ?? null,
      chatType: data?.message?.chat_type ?? null,
      messageType: data?.message?.message_type ?? 'text',
      text: extractText(data?.message?.content ?? '{}', data?.message?.message_type ?? 'text', data?.message?.mentions ?? []),
      sender,
      attachments: extractAttachments(data?.message?.content ?? '{}', data?.message?.message_type ?? 'text'),
    }
    append(entry)
    // 附件下载放后台：绝不能阻塞事件回调（飞书要求 3 秒内响应，否则报「回调函数未响应」）
    if (entry.attachments.length > 0) {
      void (async () => {
        for (const attachment of entry.attachments) {
          try {
            const local = await downloadAttachment(entry.messageId, attachment)
            if (local !== undefined) {
              attachment.localPath = local.path
              attachment.bytes = local.bytes
              append({ kind: 'attachment', ts: new Date().toISOString(), messageId: entry.messageId, chatId: entry.chatId, text: local.path, sender, attachments: [attachment] })
            }
          } catch (error) {
            console.log(`[download-failed] ${String(error instanceof Error ? error.message : error)}`)
          }
        }
      })()
    }
  },
  'im.chat.member.bot.added_v1': async (data) => {
    append({
      kind: 'bot-added',
      ts: new Date().toISOString(),
      messageId: null,
      chatId: data?.chat_id ?? data?.event?.chat_id ?? null,
      chatType: 'group',
      messageType: 'event',
      text: `bot added to group name=${String(data?.name ?? data?.event?.name ?? '?')} operator=${String(data?.operator_id?.open_id ?? '?')}`,
      sender: data?.operator_id?.open_id ?? null,
      attachments: [],
    })
  },
  'im.chat.member.bot.deleted_v1': async (data) => {
    const chatId = data?.chat_id ?? data?.event?.chat_id ?? null
    append({
      kind: 'bot-deleted',
      ts: new Date().toISOString(),
      messageId: null,
      chatId,
      chatType: 'group',
      messageType: 'event',
      text: 'bot removed from group',
      sender: data?.operator_id?.open_id ?? null,
      attachments: [],
    })
    // 被移出群：清掉本地记录的群 chat_id，不再向该群发送
    try {
      const groupFile = join(outDir, 'group-chat.txt')
      if (existsSync(groupFile) && readFileSync(groupFile, 'utf8').trim() === chatId) {
        rmSync(groupFile, { force: true })
        append({ kind: 'group-cleared', ts: new Date().toISOString(), messageId: null, chatId, chatType: 'group', messageType: 'event', text: '已删除群 chat_id 记录', sender: null, attachments: [] })
      }
    } catch (error) {
      console.log(`[group-clear-failed] ${String(error instanceof Error ? error.message : error)}`)
    }
  },
  'card.action.trigger': async (data) => {
    const operator = data?.operator?.open_id ?? data?.operator?.operator_id?.open_id ?? null
    const action = data?.action ?? {}
    const messageId = data?.context?.open_message_id ?? data?.open_message_id ?? null
    append({
      kind: operator === ownerOpenId ? 'card' : 'ignored-card',
      ts: new Date().toISOString(),
      messageId,
      chatId: data?.context?.open_chat_id ?? data?.open_chat_id ?? null,
      text: JSON.stringify({
        name: action.name ?? null,
        value: action.value ?? null,
        formValue: action.form_value ?? null,
        option: action.option ?? null,
        options: action.options ?? null,
        action: action.action ?? null,
      }),
      sender: operator,
      attachments: [],
      rawAction: action,
      callbackToken: data?.token ?? null,
      dataKeys: Object.keys(data ?? {}),
    })
    if (operator === ownerOpenId && messageId !== null) {
      try {
        const actionName = action.value?.action ?? null
        const form = action.form_value ?? {}

        // 可见勾选版多选：点击只回 toast，不刷新整卡（多选反馈统一在提交时给一次）
        if (actionName === 'probe_toggle') {
          const key = String(action.value?.key ?? '')
          const set = toggleState.get(messageId) ?? new Set()
          if (!isReplayedEvent(data?.event_id)) {
            if (set.has(key)) set.delete(key)
            else set.add(key)
          }
          toggleState.set(messageId, set)
          append({ kind: 'card-toggle', ts: new Date().toISOString(), messageId, chatId: null, text: `selected=${[...set].join(',')}`, sender: operator, attachments: [] })
          return { toast: { type: 'info', content: `已选择：${[...set].join('、') || '无'}` } }
        }

        // 可见勾选版多选：提交时合并勾选 + 自定义
        if (actionName === 'probe_toggle_submit') {
          const set = toggleState.get(messageId) ?? new Set()
          const custom = form['custom']
          const selected = [...set]
          if (custom !== undefined && String(custom).trim() !== '') selected.push(String(custom).trim())
          append({ kind: 'card-answered', ts: new Date().toISOString(), messageId, chatId: null, text: `selected=${selected.join(',')}`, sender: operator, attachments: [] })
          return { toast: { type: 'success', content: '已收到' }, card: { type: 'raw', data: answeredCard({ choices: selected }) } }
        }

        // 勾选框版多选：提交时统一读取 chk_a/chk_b/chk_c + custom
        if (actionName === 'probe_checks') {
          const selected = []
          if (form['chk_a'] === true || form['chk_a'] === 'true') selected.push('A')
          if (form['chk_b'] === true || form['chk_b'] === 'true') selected.push('B')
          if (form['chk_c'] === true || form['chk_c'] === 'true') selected.push('C')
          const custom = form['custom']
          if (custom !== undefined && String(custom).trim() !== '') selected.push(String(custom).trim())
          append({ kind: 'card-answered', ts: new Date().toISOString(), messageId, chatId: null, text: `selected=${selected.join(',')} raw=${JSON.stringify(form)}`, sender: operator, attachments: [] })
          return { toast: { type: 'success', content: '已收到' }, card: { type: 'raw', data: answeredCard({ choices: selected }) } }
        }

        // 普通单选/表单卡
        const choice = action.value?.choice ?? form['choice'] ?? form['session_pick'] ?? undefined
        const custom = form['custom'] ?? form['steer_text'] ?? undefined
        const choices = form['choices'] ?? null
        const chatId = data?.context?.open_chat_id ?? data?.open_chat_id ?? null
        const key = `${String(messageId)}|${String(choice ?? '')}|${String(choices ?? '')}|${String(custom ?? '')}`
        if (!isDuplicate(key)) {
          append({ kind: 'card-answered', ts: new Date().toISOString(), messageId, chatId, text: '已返回更新卡片', sender: operator, attachments: [] })
          return {
            toast: { type: 'success', content: '已收到' },
            card: { type: 'raw', data: answeredCard({ choice, custom, choices }) },
          }
        }
      } catch (error) {
        console.log(`[card-answer-failed] ${String(error instanceof Error ? error.message : error)}`)
      }
    }
  },
})

console.log(`[listen] 开始监听（owner=${ownerOpenId}）…`)
wsClient.start({ eventDispatcher: dispatcher })

setInterval(() => undefined, 60_000)
