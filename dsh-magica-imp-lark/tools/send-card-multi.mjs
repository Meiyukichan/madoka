/**
 * Send a "multi-select + custom input" card (custom content also counts as selected).
 * Usage: node tools/send-card-multi.mjs [chat_id]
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
  config: { update_multi: true, wide_screen_mode: true },
  header: { title: { tag: 'plain_text', content: '问题选择（多选 + 自定义）' }, template: 'purple' },
  body: {
    elements: [
      { tag: 'div', text: { tag: 'lark_md', content: '**可多选；自定义输入也会计入所选。**' } },
      {
        tag: 'form',
        name: 'multi_form',
        elements: [
          {
            tag: 'multi_select_static',
            name: 'choices',
            placeholder: { tag: 'plain_text', content: '选择一个或多个选项' },
            options: [
              { text: { tag: 'plain_text', content: 'A 环境' }, value: 'A' },
              { text: { tag: 'plain_text', content: 'B 环境' }, value: 'B' },
              { text: { tag: 'plain_text', content: 'C 环境' }, value: 'C' },
            ],
          },
          {
            tag: 'input',
            name: 'custom',
            placeholder: { tag: 'plain_text', content: '自定义输入（会作为额外一项计入）' },
          },
          {
            tag: 'button',
            name: 'submit',
            text: { tag: 'plain_text', content: '提交' },
            type: 'primary',
            form_action_type: 'submit',
            behaviors: [{ type: 'callback', value: { action: 'probe_multi' } }],
          },
        ],
      },
      { tag: 'div', text: { tag: 'plain_text', content: '示例：选 A 并填「D 环境」→ 结果应包含 A 和 D 环境。' } },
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
console.log(`sent multi card message_id=${String(send.data?.message_id ?? '?')}`)
