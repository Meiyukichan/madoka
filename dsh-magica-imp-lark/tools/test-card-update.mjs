/**
 * Verify whether a card with config.update_multi can be updated via PATCH.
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
const auth = { 'content-type': 'application/json; charset=utf-8', authorization: `Bearer ${token.tenant_access_token}` }

const card = {
  schema: '2.0',
  config: { update_multi: true, wide_screen_mode: true },
  header: { title: { tag: 'plain_text', content: 'PATCH 验证卡' }, template: 'blue' },
  body: { elements: [{ tag: 'div', text: { tag: 'lark_md', content: '点下面的按钮' } }, { tag: 'button', text: { tag: 'plain_text', content: '选项 A' }, type: 'primary', behaviors: [{ type: 'callback', value: { action: 'probe_pick', choice: 'A' } }] }] },
}

const sent = await (await fetch(`${domain}/open-apis/im/v1/messages?receive_id_type=chat_id`, {
  method: 'POST',
  headers: auth,
  body: JSON.stringify({ receive_id: chatId, msg_type: 'interactive', content: JSON.stringify(card) }),
})).json()
if (sent.code !== 0) throw new Error(JSON.stringify(sent))
const messageId = sent.data.message_id
console.log('sent', messageId)

const answered = {
  schema: '2.0',
  config: { update_multi: true, wide_screen_mode: true },
  header: { title: { tag: 'plain_text', content: '✅ 已收到' }, template: 'green' },
  body: { elements: [{ tag: 'div', text: { tag: 'lark_md', content: '选择：**A**' } }] },
}

const patched = await (await fetch(`${domain}/open-apis/im/v1/messages/${messageId}`, {
  method: 'PATCH',
  headers: auth,
  body: JSON.stringify({ content: JSON.stringify(answered) }),
})).json()
console.log('patch code', patched.code, patched.msg)

await new Promise(resolve => setTimeout(resolve, 1500))
const fetched = await (await fetch(`${domain}/open-apis/im/v1/messages/${messageId}`, { headers: auth })).json()
const content = String(fetched.data?.items?.[0]?.body?.content ?? '')
console.log('stored updated=', fetched.data?.items?.[0]?.updated, 'len=', content.length)
console.log(content.slice(0, 240))
