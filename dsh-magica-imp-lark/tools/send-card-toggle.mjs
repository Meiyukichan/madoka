/**
 * Send a multi-select card with visible options that toggle on click (no dropdown).
 * Usage: node tools/send-card-toggle.mjs [chat_id]
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const here = import.meta.dirname
const cred = JSON.parse(readFileSync(join(here, '..', '.lark-app.json'), 'utf8'))
const chatFile = join(here, '..', 'research', 'owner-chat.txt')
const chatId = process.argv[2] ?? process.env['LARK_CHAT_ID'] ?? (existsSync(chatFile) ? readFileSync(chatFile, 'utf8').trim() : undefined)
if (chatId === undefined || chatId === '') {
  console.error('缺少 chat_id')
  process.exit(2)
}

export function toggleCard(selected = []) {
  const options = [
    ['A', 'A 环境'],
    ['B', 'B 环境'],
    ['C', 'C 环境'],
  ]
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

const send = await (await fetch(`${domain}/open-apis/im/v1/messages?receive_id_type=chat_id`, {
  method: 'POST',
  headers: { 'content-type': 'application/json; charset=utf-8', authorization: `Bearer ${token.tenant_access_token}` },
  body: JSON.stringify({ receive_id: chatId, msg_type: 'interactive', content: JSON.stringify(toggleCard([])) }),
  signal: AbortSignal.timeout(20_000),
})).json()
if (send.code !== 0) {
  console.error(`send card failed: ${JSON.stringify(send).slice(0, 400)}`)
  process.exit(1)
}
console.log(`sent toggle card message_id=${String(send.data?.message_id ?? '?')}`)
