/**
 * Probe: send several "single-select button card" structures to a direct chat, then read back the card JSON saved by the server
 * to see which structure Feishu accepts as-is (without degrading to "please upgrade your client" or flattening to plain text).
 *
 * Usage: node --experimental-strip-types tools/probe-card-variants.mjs [--chat oc_xxx] [--only a|b|c|d]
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

const appId = argOf('app') ?? process.env['LARK_APP_ID'] ?? 'cli_example'
const chatId = argOf('chat') ?? process.env['LARK_CHAT_ID'] ?? 'oc_example'
const only = argOf('only')

const store = new LarkAppsStore(root)
const client = new LarkClient({ baseUrl: 'https://open.feishu.cn', appId, appSecret: store.secretOf(appId) })

const value = { action: 'imp_pick', interaction_id: 'probe-int', choice: 'A' }
const options = ['咖啡', '茶', '白开水', '奶茶/饮料']

/** A: 1.0 + button inside action.actions (the shape we currently implement). */
const variantA = {
  config: { wide_screen_mode: true, update_multi: true },
  header: { title: { tag: 'plain_text', content: 'A · 1.0 action.actions' }, template: 'blue' },
  elements: [
    { tag: 'div', text: { tag: 'lark_md', content: '**现在最想喝的一杯是什么？**' } },
    { tag: 'action', actions: options.map(option => ({ tag: 'button', text: { tag: 'plain_text', content: option }, type: 'default', value: { ...value, choice: option } })) },
  ],
}

/** B: 1.0 + top-level button elements (without an action wrapper). */
const variantB = {
  config: { wide_screen_mode: true, update_multi: true },
  header: { title: { tag: 'plain_text', content: 'B · 1.0 顶层 button' }, template: 'blue' },
  elements: [
    { tag: 'div', text: { tag: 'lark_md', content: '**现在最想喝的一杯是什么？**' } },
    ...options.map(option => ({ tag: 'button', text: { tag: 'plain_text', content: option }, type: 'default', value: { ...value, choice: option } })),
  ],
}

/** C: 2.0 + body.elements (control group, expected to be degraded). */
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

/** D: 1.0 + select_static dropdown (another viable path from the docs). */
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
