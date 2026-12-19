/**
 * Probe the correct multi-select checker/checkbox syntax in card 2.0.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const here = import.meta.dirname
const cred = JSON.parse(readFileSync(join(here, '..', '.lark-app.json'), 'utf8'))
const chatId = readFileSync(join(here, '..', 'research', 'owner-chat.txt'), 'utf8').trim()
const domain = 'https://open.feishu.cn'

const token = await (await fetch(`${domain}/open-apis/auth/v3/tenant_access_token/internal`, {
  method: 'POST',
  headers: { 'content-type': 'application/json; charset=utf-8' },
  body: JSON.stringify({ app_id: cred.appId, app_secret: cred.appSecret }),
})).json()

const option = { text: { tag: 'plain_text', content: 'A 环境' }, value: 'A' }

const variants = [
  ['checker+option', { tag: 'checker', name: 'choices', option: [option] }],
  ['checkbox+options', { tag: 'checkbox', name: 'choices', options: [option] }],
  ['checker+text', { tag: 'checker', name: 'choices', text: { tag: 'plain_text', content: 'A' } }],
  ['checker+checked', { tag: 'checker', name: 'choices', options: [option], checked: false }],
  ['multi_select_static', { tag: 'multi_select_static', name: 'choices', options: [option] }],
]

for (const [label, element] of variants) {
  const card = {
    schema: '2.0',
    config: { update_multi: true },
    header: { title: { tag: 'plain_text', content: `probe ${label}` }, template: 'grey' },
    body: { elements: [{ tag: 'form', name: 'f', elements: [element, { tag: 'button', name: 's', text: { tag: 'plain_text', content: '提交' }, type: 'primary', form_action_type: 'submit', behaviors: [{ type: 'callback', value: { action: 'probe_check' } }] }] }] },
  }
  const send = await (await fetch(`${domain}/open-apis/im/v1/messages?receive_id_type=chat_id`, {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8', authorization: `Bearer ${token.tenant_access_token}` },
    body: JSON.stringify({ receive_id: chatId, msg_type: 'interactive', content: JSON.stringify(card) }),
  })).json()
  console.log(label, '=>', send.code, String(send.msg).slice(0, 160))
  if (send.code === 0) console.log('  message_id', send.data?.message_id)
}
