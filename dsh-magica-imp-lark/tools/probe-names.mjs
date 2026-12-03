/**
 * 探针：给定飞书 open_id / chat_id，挨个试「能不能拿到用户名」，把**完整返回体**打出来。
 *
 * 用法：node --experimental-strip-types tools/probe-names.mjs
 */
import { join } from 'node:path'
import { homedir } from 'node:os'

const root = join(homedir(), '.dsh', 'storages', 'lark')
const { LarkAppsStore } = await import('../src/store/apps.ts')
const { LarkClient } = await import('../src/lark/client.ts')

const appId = 'cli_ab9ba6dc223a1bf4'
const openId = 'ou_6986872c5cd75fc5378254ce89c1dfdc'
const dmChat = 'oc_1fef22db5c0023df6a512af3c436ae5b'
const otherChat = 'oc_65a05319d963b2544f16361568463cba'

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
