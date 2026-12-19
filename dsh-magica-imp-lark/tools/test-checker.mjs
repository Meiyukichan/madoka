/**
 * Probe whether the checkbox/checker component is usable (returns an error code if not).
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const here = import.meta.dirname
const cred = JSON.parse(readFileSync(join(here, '..', '.lark-app.json'), 'utf8'))
const chatId = readFileSync(join(here, '..', 'research', 'owner-chat.txt'), 'utf8').trim()

const card = {
  schema: '2.0',
  config: { update_multi: true, wide_screen_mode: true },
  header: { title: { tag: 'plain_text', content: '勾选框测试' }, template: 'grey' },
  body: {
    elements: [{
      tag: 'form',
      name: 'check_form',
      elements: [
        {
          tag: 'checker',
          name: 'choices',
          options: [
            { text: { tag: 'plain_text', content: 'A 环境' }, value: 'A' },
            { text: { tag: 'plain_text', content: 'B 环境' }, value: 'B' },
          ],
        },
        { tag: 'button', name: 'submit', text: { tag: 'plain_text', content: '提交' }, type: 'primary', form_action_type: 'submit', behaviors: [{ type: 'callback', value: { action: 'probe_check' } }] },
      ],
    }],
  },
}

const domain = 'https://open.feishu.cn'
const token = await (await fetch(`${domain}/open-apis/auth/v3/tenant_access_token/internal`, {
  method: 'POST',
  headers: { 'content-type': 'application/json; charset=utf-8' },
  body: JSON.stringify({ app_id: cred.appId, app_secret: cred.appSecret }),
})).json()
const send = await (await fetch(`${domain}/open-apis/im/v1/messages?receive_id_type=chat_id`, {
  method: 'POST',
  headers: { 'content-type': 'application/json; charset=utf-8', authorization: `Bearer ${token.tenant_access_token}` },
  body: JSON.stringify({ receive_id: chatId, msg_type: 'interactive', content: JSON.stringify(card) }),
})).json()
console.log('code=', send.code, 'msg=', send.msg)
if (send.code === 0) console.log('message_id=', send.data?.message_id)
