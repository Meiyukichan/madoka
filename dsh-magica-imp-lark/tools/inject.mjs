/**
 * Dev driver: feed one inbound message into **lark** (same ingest path as a real Feishu push).
 *
 * Only available with `DSH_LARK_DEV_INJECT=1` (or config.devInject); it lets scripts run the whole chain
 * "message → imp → castboard → session → imp_response → Feishu" without faking a Feishu user identity:
 * replies are really sent to the chat given by `--chat`.
 *
 * Usage:
 *   node tools/inject.mjs --chat oc_xxx --text "hello" [--app cli_xxx] [--group] [--port 3085]
 */
function argOf(name) {
  const index = process.argv.indexOf(`--${name}`)
  return index === -1 ? undefined : process.argv[index + 1]
}

const port = argOf('port') ?? '3085'
const chatId = argOf('chat')
const text = argOf('text') ?? '你好'
if (chatId === undefined) {
  console.error('missing --chat <chatId>')
  process.exit(2)
}

const payload = {
  ...(argOf('app') === undefined ? {} : { appId: argOf('app') }),
  chatId,
  chatType: process.argv.includes('--group') ? 'group' : 'p2p',
  text,
  ...(process.argv.includes('--no-name') ? {} : { senderName: argOf('sender') ?? '主人' }),
  messageId: argOf('msg') ?? `dev-${Date.now()}`,
  ...(argOf('sender-id') === undefined ? {} : { senderId: argOf('sender-id') }),
  ...(argOf('file') === undefined ? {} : { attachments: [argOf('file')].map(path => ({ kind: /\.(png|jpe?g|gif|webp)$/i.test(path) ? 'image' : 'file', path })) }),
}

const response = await fetch(`http://127.0.0.1:${port}/lark-api/dev/inject`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(payload),
})
console.log(response.status, await response.text())
