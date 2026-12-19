/**
 * Probe: whether group info / group members / group history are accessible.
 * Usage: node tools/probe-group.mjs [chat_id]
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const here = import.meta.dirname
const cred = JSON.parse(readFileSync(join(here, '..', '.lark-app.json'), 'utf8'))
const chatId = process.argv[2] ?? readFileSync(join(here, '..', 'research', 'group-chat.txt'), 'utf8').trim()
const domain = 'https://open.feishu.cn'

const token = await (await fetch(`${domain}/open-apis/auth/v3/tenant_access_token/internal`, {
  method: 'POST',
  headers: { 'content-type': 'application/json; charset=utf-8' },
  body: JSON.stringify({ app_id: cred.appId, app_secret: cred.appSecret }),
})).json()
const auth = { authorization: `Bearer ${token.tenant_access_token}` }

const chat = await (await fetch(`${domain}/open-apis/im/v1/chats/${chatId}`, { headers: auth })).json()
console.log('chat info code=', chat.code, JSON.stringify(chat.data ?? chat.msg).slice(0, 600))

const members = await (await fetch(`${domain}/open-apis/im/v1/chats/${chatId}/members?member_id_type=open_id&page_size=20`, { headers: auth })).json()
console.log('members code=', members.code, 'count=', members.data?.items?.length, JSON.stringify(members.data?.items?.slice(0, 5) ?? members.msg).slice(0, 500))

const history = await (await fetch(`${domain}/open-apis/im/v1/messages?container_id_type=chat&container_id=${chatId}&page_size=5&sort_type=ByCreateTimeDesc`, { headers: auth })).json()
console.log('history code=', history.code, 'count=', history.data?.items?.length)
for (const item of history.data?.items ?? []) {
  console.log(' -', item.msg_type, item.sender?.sender_type, String(item.body?.content ?? '').slice(0, 80))
}
