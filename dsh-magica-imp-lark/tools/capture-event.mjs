/**
 * One-shot event capture: receive the next message event over a long connection, write it to disk, and exit immediately.
 *
 * ⚠️ This is a research tool, not how the plugin runs: the plugin always uses Webhooks (AGENTS forbids plugins from opening their own long connections).
 * Its only purpose is to obtain the full structure of a real event (especially chat_id) for normalize and tests.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import * as Lark from '@larksuiteoapi/node-sdk'

const here = import.meta.dirname
const cred = JSON.parse(readFileSync(join(here, '..', '.lark-app.json'), 'utf8'))
const outDir = join(here, '..', 'research', 'capture')
mkdirSync(outDir, { recursive: true })

const startedAt = Date.now()
const wsClient = new Lark.WSClient({
  appId: cred.appId,
  appSecret: cred.appSecret,
  loggerLevel: Lark.LoggerLevel.info,
})

const dispatcher = new Lark.EventDispatcher({}).register({
  'im.message.receive_v1': async (data) => {
    const path = join(outDir, `${String(data?.message?.message_id ?? Date.now())}.json`)
    writeFileSync(path, JSON.stringify(data, null, 2), 'utf8')
    console.log(`[captured] ${path}`)
    console.log(`[captured] chat_id=${String(data?.message?.chat_id ?? '?')}`)
    console.log(`[captured] chat_type=${String(data?.message?.chat_type ?? '?')}`)
    console.log(`[captured] message_type=${String(data?.message?.message_type ?? '?')}`)
    console.log(`[captured] content=${String(data?.message?.content ?? '')}`)
    console.log(`[captured] sender=${JSON.stringify(data?.sender?.sender_id ?? {})}`)
    process.exit(0)
  },
  'card.action.trigger': async (data) => {
    const path = join(outDir, `card-${String(Date.now())}.json`)
    writeFileSync(path, JSON.stringify(data, null, 2), 'utf8')
    console.log(`[captured-card] ${path}`)
    console.log(`[captured-card] operator=${JSON.stringify(data?.operator ?? {})}`)
    console.log(`[captured-card] action=${JSON.stringify(data?.action ?? {})}`)
    process.exit(0)
  },
})

console.log('[capture] 连接长连接，等待下一条消息事件（最多 5 分钟）…')
wsClient.start({ eventDispatcher: dispatcher })

setTimeout(() => {
  console.log(`[capture] 超时，未收到事件（${String(Math.round((Date.now() - startedAt) / 1000))}s）`)
  process.exit(0)
}, 300_000)
