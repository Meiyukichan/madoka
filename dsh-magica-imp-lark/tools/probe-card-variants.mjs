/**
 * 探针：把几种「单选按钮卡」结构发到测1 单聊，再读回服务端保存的卡片 JSON，
 * 看哪种结构被飞书原样接受（不被降级成「请升级客户端」或被拍平成纯文本）。
 *
 * 用法：node --experimental-strip-types tools/probe-card-variants.mjs [--chat oc_xxx] [--only a|b|c|d]
 */
import { join } from 'node:path'
import { homedir } from 'node:os'

const root = join(homedir(), '.dsh', 'storages', 'lark')
const { LarkAppsStore } = await import('../src/store/apps.ts')
const { LarkClient } = await import('../src/lark/client.ts')

const argOf = name => {
  const index = process.argv.indexOf(`--${name}`)
  return index === -1 ? undefined : process.argv[index + 1]
}

const appId = argOf('app') ?? 'cli_ab9ba6dc223a1bf4'
const chatId = argOf('chat') ?? 'oc_1fef22db5c0023df6a512af3c436ae5b'
const only = argOf('only')

const store = new LarkAppsStore(root)
const client = new LarkClient({ baseUrl: 'https://open.feishu.cn', appId, appSecret: store.secretOf(appId) })

const value = { action: 'imp_pick', interaction_id: 'probe-int', choice: 'A' }
const options = ['咖啡', '茶', '白开水', '奶茶/饮料']

/** A：1.0 + action.actions 里的 button（我们目前实现的形态）。 */
const variantA = {
  config: { wide_screen_mode: true, update_multi: true },
  header: { title: { tag: 'plain_text', content: 'A · 1.0 action.actions' }, template: 'blue' },
  elements: [
    { tag: 'div', text: { tag: 'lark_md', content: '**现在最想喝的一杯是什么？**' } },
    { tag: 'action', actions: options.map(option => ({ tag: 'button', text: { tag: 'plain_text', content: option }, type: 'default', value: { ...value, choice: option } })) },
  ],
}

/** B：1.0 + 顶层 button 元素（不带 action 包裹）。 */
const variantB = {
  config: { wide_screen_mode: true, update_multi: true },
  header: { title: { tag: 'plain_text', content: 'B · 1.0 顶层 button' }, template: 'blue' },
  elements: [
    { tag: 'div', text: { tag: 'lark_md', content: '**现在最想喝的一杯是什么？**' } },
    ...options.map(option => ({ tag: 'button', text: { tag: 'plain_text', content: option }, type: 'default', value: { ...value, choice: option } })),
  ],
}

/** C：2.0 + body.elements（对照组，预期被降级）。 */
const variantC = {
  schema: '2.0',
  config: { update_multi: true, wide_screen_mode: true },
  header: { title: { tag: 'plain_text', content: 'C · 2.0 body.elements' }, template: 'blue' },
  body: {
    elements: [
      { tag: 'div', text: { tag: 'lark_md', content: '**现在最想喝的一杯是什么？**' } },
      ...options.map(option => ({ tag: 'button', text: { tag: 'plain_text', content: option }, type: 'default', width: 'fill', behaviors: [{ type: 'callback', value: { ...value, choice: option } }] })),
    ],
  },
}

/** D：1.0 + select_static 下拉（文档里另一条可行路子）。 */
const variantD = {
  config: { wide_screen_mode: true, update_multi: true },
  header: { title: { tag: 'plain_text', content: 'D · 1.0 select_static' }, template: 'blue' },
  elements: [
    { tag: 'div', text: { tag: 'lark_md', content: '**现在最想喝的一杯是什么？**' } },
    {
      tag: 'action',
      actions: [{
        tag: 'select_static',
        placeholder: { tag: 'plain_text', content: '选一个' },
        options: options.map(option => ({ text: { tag: 'plain_text', content: option }, value: option })),
        value: { ...value },
      }],
    },
  ],
}

const variants = [
  ['A', variantA],
  ['B', variantB],
  ['C', variantC],
  ['D', variantD],
].filter(([label]) => only === undefined || label === only)

for (const [label, card] of variants) {
  const sent = await client.request('POST', '/open-apis/im/v1/messages?receive_id_type=chat_id', {
    receive_id: chatId,
    msg_type: 'interactive',
    content: JSON.stringify(card),
  })
  const messageId = sent.data?.message_id
  console.log(`[${label}] send code=${String(sent.code)} id=${String(messageId)} msg=${String(sent.msg).slice(0, 60)}`)
  if (messageId === undefined) continue
  await new Promise(resolve => setTimeout(resolve, 400))
  const back = await client.request('GET', `/open-apis/im/v1/messages/${messageId}`)
  const content = String(back.data?.items?.[0]?.body?.content ?? '')
  console.log(`[${label}] stored: ${content.slice(0, 400)}`)
  console.log('')
}
