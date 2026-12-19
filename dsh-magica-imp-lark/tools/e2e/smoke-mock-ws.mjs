/**
 * Smoke test for tools/e2e/mock-lark-ws.mjs using the real Lark SDK WSClient.
 *
 * Usage: node tools/e2e/smoke-mock-ws.mjs [--port 3999]
 */
import * as Lark from '@larksuiteoapi/node-sdk'

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`)
  return i === -1 ? fallback : process.argv[i + 1]
}
const port = Number(arg('port', '3999'))
const base = `http://127.0.0.1:${port}`
const appId = arg('app', 'cli_0000000000000001')

let client
const last = await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('timed out waiting for event')), 15_000)
  const dispatcher = new Lark.EventDispatcher({}).register({
    'im.message.receive_v1': async data => {
      clearTimeout(timer)
      resolve({ type: 'im.message.receive_v1', data })
    },
    'card.action.trigger': async data => {
      clearTimeout(timer)
      resolve({ type: 'card.action.trigger', data })
    },
  })
  client = new Lark.WSClient({
    appId,
    appSecret: 'mock-secret',
    domain: base,
    loggerLevel: Lark.LoggerLevel.error,
  })
  client.start({ eventDispatcher: dispatcher })
  const inject = async () => {
    for (let attempt = 0; attempt < 50; attempt++) {
      const state = await fetch(`${base}/state`).then(r => r.json()).catch(() => undefined)
      if (state?.clients?.some(c => c.appId === appId)) {
        const response = await fetch(`${base}/inject`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            appId,
            eventType: 'im.message.receive_v1',
            event: {
              message: {
                message_id: `smoke-${Date.now()}`,
                chat_id: 'oc_smoke',
                chat_type: 'p2p',
                message_type: 'text',
                content: JSON.stringify({ text: 'hello over mock ws' }),
                create_time: String(Date.now()),
              },
              sender: { sender_id: { union_id: 'on_smoke', open_id: 'ou_smoke' }, sender_type: 'user' },
            },
          }),
        })
        if (!response.ok) console.error('inject failed', response.status, await response.text())
        return
      }
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    throw new Error('mock-ws never saw the SDK client')
  }
  void inject().catch(error => { clearTimeout(timer); reject(error) })
  setTimeout(() => { try { client.close() } catch {} }, 12_000)
})

console.log(JSON.stringify({ ok: true, received: last }, null, 2))
await new Promise(resolve => setTimeout(resolve, 800))
const state = await fetch(`${base}/state`).then(r => r.json()).catch(() => undefined)
console.log('mock state:', JSON.stringify({ clients: state?.clients?.length, acks: state?.acks?.slice(-2) }, null, 2))
try { client.close() } catch {}
process.exit(0)
