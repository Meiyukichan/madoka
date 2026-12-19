/**
 * Probe: given a Feishu open_id / chat_id, try each "can we get the username" endpoint and print the **full response body**.
 *
 * Usage: node --experimental-strip-types tools/probe-names.mjs
 */
import { join } from 'node:path'
import { homedir } from 'node:os'

const root = join(homedir(), '.dsh', 'storages', 'lark')
const { LarkAppsStore } = await import('../src/store/apps.ts')
const { LarkClient } = await import('../src/lark/client.ts')

const appId = process.env['LARK_APP_ID'] ?? 'cli_example'
const openId = process.env['LARK_OPEN_ID'] ?? 'ou_example'
const dmChat = process.env['LARK_CHAT_ID'] ?? 'oc_example'
const otherChat = process.env['LARK_OTHER_CHAT_ID'] ?? 'oc_example_other'

const secret = new LarkAppsStore(root).secretOf(appId)
const client = new LarkClient({ baseUrl: 'https://open.feishu.cn', appId, appSecret: secret })

const probes = [
  ['① 单聊成员列表（机器人自己在的会话）', 'GET', `/open-apis/im/v1/chats/${dmChat}/members?member_id_type=open_id&page_size=20`],
  ['② 另一个会话的成员列表', 'GET', `/open-apis/im/v1/chats/${otherChat}/members?member_id_type=open_id&page_size=20`],
  ['③ 通讯录：单个用户', 'GET', `/open-apis/contact/v3/users/${openId}?user_id_type=open_id`],
  ['④ 通讯录：批量用户', 'GET', `/open-apis/contact/v3/users/batch?user_ids=${openId}&user_ids_type=open_id`],
  ['⑤ 机器人所在的会话列表', 'GET', '/open-apis/im/v1/chats?page_size=10'],
]

for (const [label, method, path] of probes) {
  console.log(`\n===== ${label} =====`)
  console.log(`${method} ${path}`)
  try {
    const body = await client.request(method, path)
    console.log(JSON.stringify(body, null, 2))
  } catch (error) {
    console.log('threw:', String(error))
  }
}
