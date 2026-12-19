/**
 * Feishu / Lark API probe.
 *
 * Without credentials it only verifies "connectivity and error shape" (hits the token endpoint with a fake app_id and asserts JSON rather than a network error).
 * With credentials it verifies in order: token → bot info → chat info → send text → reply → upload image → download resource.
 *
 * Environment variables:
 *   LARK_APP_ID / LARK_APP_SECRET   app credentials (skip real calls if absent)
 *   LARK_CHAT_ID                    target chat_id (skip sending if absent)
 *   LARK_DOMAIN                     lark (default, open.larksuite.com) | feishu (open.feishu.cn)
 */
const DOMAIN = (process.env['LARK_DOMAIN'] ?? 'lark') === 'feishu'
  ? 'https://open.feishu.cn'
  : 'https://open.larksuite.com'

const appId = process.env['LARK_APP_ID']
const appSecret = process.env['LARK_APP_SECRET']
const chatId = process.env['LARK_CHAT_ID']

const results = []
function record(name, status, detail) {
  results.push({ name, status, detail })
  console.log(`[${status}] ${name}${detail === undefined ? '' : ` — ${detail}`}`)
}

async function jsonCall(method, path, { token, body } = {}) {
  const response = await fetch(`${DOMAIN}${path}`, {
    method,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(15_000),
  })
  const text = await response.text()
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = { raw: text.slice(0, 200) }
  }
  return { status: response.status, body: parsed }
}

async function connectivity() {
  const fake = await jsonCall('POST', '/open-apis/auth/v3/tenant_access_token/internal', {
    body: { app_id: 'cli_probe_invalid', app_secret: 'probe_invalid' },
  })
  const isJson = typeof fake.body === 'object' && fake.body !== null && 'code' in fake.body
  record(
    'reachability',
    isJson ? 'PASS' : 'FAIL',
    `HTTP ${String(fake.status)} code=${String(fake.body?.code)} msg=${String(fake.body?.msg ?? '').slice(0, 60)}`,
  )
  return isJson
}

async function tenantToken() {
  const response = await jsonCall('POST', '/open-apis/auth/v3/tenant_access_token/internal', {
    body: { app_id: appId, app_secret: appSecret },
  })
  if (response.body.code !== 0) throw new Error(`token failed: ${JSON.stringify(response.body).slice(0, 200)}`)
  record('tenant_access_token', 'PASS', `expire=${String(response.body.expire)}s`)
  return response.body.tenant_access_token
}

async function botInfo(token) {
  const response = await jsonCall('GET', '/open-apis/bot/v3/info', { token })
  if (response.body.code !== 0) throw new Error(`bot info failed: ${JSON.stringify(response.body).slice(0, 200)}`)
  const bot = response.body.bot ?? {}
  record('bot_info', 'PASS', `name=${String(bot.app_name ?? '?')} open_id=${String(bot.open_id ?? '?').slice(0, 12)}…`)
}

async function listChats(token) {
  const response = await jsonCall('GET', '/open-apis/im/v1/chats?page_size=20', { token })
  if (response.body.code !== 0) throw new Error(`chat list failed: ${JSON.stringify(response.body).slice(0, 200)}`)
  const items = Array.isArray(response.body.data?.items) ? response.body.data.items : []
  record('chat_list', items.length > 0 ? 'PASS' : 'SKIP', items.length === 0
    ? '机器人还没被拉进任何群'
    : items.map(item => `${String(item.name ?? '?')}=${String(item.chat_id ?? '?')}`).join(', '))
  return items
}

async function sendText(token, receiveId, receiveIdType = 'chat_id') {
  const response = await jsonCall('POST', `/open-apis/im/v1/messages?receive_id_type=${receiveIdType}`, {
    token,
    body: { receive_id: receiveId, msg_type: 'text', content: JSON.stringify({ text: `imp-lark probe ${new Date().toISOString()}` }) },
  })
  if (response.body.code !== 0) throw new Error(`send failed: ${JSON.stringify(response.body).slice(0, 200)}`)
  record('message_create', 'PASS', `message_id=${String(response.body.data?.message_id ?? '?')}`)
  return response.body.data?.message_id
}

async function replyText(token, messageId, text) {
  const response = await jsonCall('POST', `/open-apis/im/v1/messages/${messageId}/reply`, {
    token,
    body: { msg_type: 'text', content: JSON.stringify({ text }) },
  })
  if (response.body.code !== 0) throw new Error(`reply failed: ${JSON.stringify(response.body).slice(0, 200)}`)
  record('message_reply', 'PASS', `message_id=${String(response.body.data?.message_id ?? '?')}`)
}

async function uploadImage(token) {
  // 1x1 PNG
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
    'base64',
  )
  const form = new FormData()
  form.append('image_type', 'message')
  form.append('image', new Blob([png], { type: 'image/png' }), 'probe.png')
  const response = await fetch(`${DOMAIN}/open-apis/im/v1/images`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    body: form,
    signal: AbortSignal.timeout(20_000),
  })
  const body = await response.json()
  if (body.code !== 0) throw new Error(`image upload failed: ${JSON.stringify(body).slice(0, 200)}`)
  record('image_upload', 'PASS', `image_key=${String(body.data?.image_key ?? '?').slice(0, 16)}…`)
  return body.data?.image_key
}

async function sendImage(token, receiveId, imageKey, receiveIdType = 'chat_id') {
  const response = await jsonCall('POST', `/open-apis/im/v1/messages?receive_id_type=${receiveIdType}`, {
    token,
    body: { receive_id: receiveId, msg_type: 'image', content: JSON.stringify({ image_key: imageKey }) },
  })
  if (response.body.code !== 0) throw new Error(`send image failed: ${JSON.stringify(response.body).slice(0, 200)}`)
  record('message_image', 'PASS', `message_id=${String(response.body.data?.message_id ?? '?')}`)
  return response.body.data?.message_id
}

function questionCard() {
  return {
    schema: '2.0',
    header: { title: { tag: 'plain_text', content: '请选择部署环境' }, template: 'blue' },
    body: {
      elements: [
        { tag: 'div', text: { tag: 'lark_md', content: '**部署到哪个环境？**' } },
        {
          tag: 'button',
          text: { tag: 'plain_text', content: 'A 环境' },
          type: 'primary',
          width: 'fill',
          behaviors: [{ type: 'callback', value: { action: 'probe_pick', choice: 'A' } }],
        },
        {
          tag: 'button',
          text: { tag: 'plain_text', content: 'B 环境' },
          type: 'default',
          width: 'fill',
          behaviors: [{ type: 'callback', value: { action: 'probe_pick', choice: 'B' } }],
        },
      ],
    },
  }
}

async function sendCard(token, receiveId, receiveIdType = 'chat_id') {
  const response = await jsonCall('POST', `/open-apis/im/v1/messages?receive_id_type=${receiveIdType}`, {
    token,
    body: { receive_id: receiveId, msg_type: 'interactive', content: JSON.stringify(questionCard()) },
  })
  if (response.body.code !== 0) throw new Error(`send card failed: ${JSON.stringify(response.body).slice(0, 300)}`)
  record('card_send', 'PASS', `message_id=${String(response.body.data?.message_id ?? '?')}`)
  return response.body.data?.message_id
}

async function downloadResource(token, messageId, fileKey, type) {
  const response = await fetch(
    `${DOMAIN}/open-apis/im/v1/messages/${messageId}/resources/${fileKey}?type=${type}`,
    { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000) },
  )
  const bytes = (await response.arrayBuffer()).byteLength
  record('resource_download', response.ok ? 'PASS' : 'FAIL', `HTTP ${String(response.status)} bytes=${String(bytes)}`)
}

async function main() {
  console.log(`domain: ${DOMAIN}`)
  const reachable = await connectivity()
  if (!reachable) {
    console.log('\n无法访问开放平台，后续接口测试跳过。')
  }

  if (appId === undefined || appSecret === undefined) {
    record('authenticated_flow', 'SKIP', '未设置 LARK_APP_ID / LARK_APP_SECRET')
    return report()
  }

  try {
    const token = await tenantToken()
    await botInfo(token)

    let target = chatId
    if (target === undefined) {
      const chats = await listChats(token)
      target = chats[0]?.chat_id
    }
    const openId = process.env['LARK_OPEN_ID']
    const openIdTarget = target === undefined && openId !== undefined

    if (target === undefined && !openIdTarget) {
      record('message_flow', 'SKIP', '机器人不在任何群；可设置 LARK_CHAT_ID 或先把它拉进群/发起单聊')
    } else {
      const sent = openIdTarget
        ? await sendText(token, openId, 'open_id')
        : await sendText(token, target, 'chat_id')
      if (sent !== undefined) await replyText(token, sent, 'probe reply')
      const imageKey = await uploadImage(token)
      if (imageKey !== undefined && !openIdTarget) {
        const imageMessage = await sendImage(token, target, imageKey, 'chat_id')
        if (imageMessage !== undefined) await downloadResource(token, imageMessage, imageKey, 'image')
      }
      if (!openIdTarget) await sendCard(token, target, 'chat_id')
    }
  } catch (error) {
    record('authenticated_flow', 'FAIL', error instanceof Error ? error.message : String(error))
  }
  return report()
}

function report() {
  const count = status => results.filter(item => item.status === status).length
  console.log(`\nsummary: PASS=${String(count('PASS'))} SKIP=${String(count('SKIP'))} FAIL=${String(count('FAIL'))}`)
  if (count('FAIL') > 0) process.exitCode = 1
}

await main()
