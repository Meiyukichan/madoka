/**
 * Send a single-select card with visible options + custom input (buttons visible directly, no dropdown to open).
 * Usage: node tools/send-card-buttons.mjs [chat_id]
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

const card = {
  schema: '2.0',
  // Shared card: allow the app to PATCH it later (officially required to be declared explicitly)
  config: { update_multi: true, wide_screen_mode: true },
  header: { title: { tag: 'plain_text', content: '问题选择（单选·按钮版）' }, template: 'turquoise' },
  body: {
    elements: [
      { tag: 'div', text: { tag: 'lark_md', content: '**选项直接可见，点一下即选中；也可以自定义输入。**' } },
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
      { tag: 'hr' },
      {
        tag: 'form',
        name: 'custom_form',
        elements: [
          {
            tag: 'input',
            name: 'custom',
            placeholder: { tag: 'plain_text', content: '自定义输入（不想选 A/B 就填这里）' },
          },
          {
            tag: 'button',
            name: 'submit',
            text: { tag: 'plain_text', content: '提交自定义' },
            type: 'default',
            form_action_type: 'submit',
            behaviors: [{ type: 'callback', value: { action: 'probe_pick', source: 'custom' } }],
          },
        ],
      },
    ],
  },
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
  headers: {
    'content-type': 'application/json; charset=utf-8',
    authorization: `Bearer ${token.tenant_access_token}`,
  },
  body: JSON.stringify({ receive_id: chatId, msg_type: 'interactive', content: JSON.stringify(card) }),
  signal: AbortSignal.timeout(20_000),
})).json()
if (send.code !== 0) {
  console.error(`send card failed: ${JSON.stringify(send).slice(0, 400)}`)
  process.exit(1)
}
console.log(`sent card message_id=${String(send.data?.message_id ?? '?')}`)
