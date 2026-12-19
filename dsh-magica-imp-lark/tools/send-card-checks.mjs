/**
 * Send a multi-select card with visible checkboxes + custom input (checker component, feedback once on submit).
 * Usage: node tools/send-card-checks.mjs [chat_id]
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

export function checksCard() {
  return {
    schema: '2.0',
    config: { update_multi: true, wide_screen_mode: true },
    header: { title: { tag: 'plain_text', content: '问题选择（多选·勾选框）' }, template: 'indigo' },
    body: {
      elements: [
        { tag: 'div', text: { tag: 'lark_md', content: '**勾选需要的选项，可多选；最下方可自定义输入。提交后统一反馈一次。**' } },
        {
          tag: 'form',
          name: 'checks_form',
          elements: [
            { tag: 'checker', name: 'chk_a', text: { tag: 'plain_text', content: 'A 环境' } },
            { tag: 'checker', name: 'chk_b', text: { tag: 'plain_text', content: 'B 环境' } },
            { tag: 'checker', name: 'chk_c', text: { tag: 'plain_text', content: 'C 环境' } },
            { tag: 'input', name: 'custom', placeholder: { tag: 'plain_text', content: '自定义输入（会并入所选）' } },
            {
              tag: 'button',
              name: 'submit',
              text: { tag: 'plain_text', content: '提交' },
              type: 'primary',
              form_action_type: 'submit',
              behaviors: [{ type: 'callback', value: { action: 'probe_checks' } }],
            },
          ],
        },
      ],
    },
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
  body: JSON.stringify({ receive_id: chatId, msg_type: 'interactive', content: JSON.stringify(checksCard()) }),
  signal: AbortSignal.timeout(20_000),
})).json()
if (send.code !== 0) {
  console.error(`send card failed: ${JSON.stringify(send).slice(0, 400)}`)
  process.exit(1)
}
console.log(`sent checks card message_id=${String(send.data?.message_id ?? '?')}`)
