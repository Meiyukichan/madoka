/**
 * Create a bot app using the official Feishu SDK's QR-scan app creation flow (OAuth 2.0 Device Authorization Grant).
 *
 * Flow (same as dsh-im's RegistrationManager):
 *   registerApp({ addons, appPreset, onQRCodeReady, onStatusChange })
 *   → print QR code/link → user scans and confirms in Feishu → returns client_id / client_secret
 *
 * Output:
 *   docs/research/qr.png        QR code (scannable directly)
 *   .lark-app.json              credentials (git-ignored; contains only appId/appSecret)
 *
 * Usage: node tools/create-lark-app.mjs
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import * as Lark from '@larksuiteoapi/node-sdk'
import QRCode from 'qrcode'

const here = import.meta.dirname
const pngPath = join(here, '..', 'docs', 'research', 'qr.png')
const credPath = join(here, '..', '.lark-app.json')

let existing
try {
  existing = JSON.parse(readFileSync(credPath, 'utf8'))
} catch {
  existing = undefined
}

// dsh-im's REQUIRED_TENANT_SCOPES (required for receiving messages):
// without p2p_msg / group_at_msg, the platform does not push direct or group @ messages.
const addons = {
  // Build only the minimal base (bot capability), then add permissions/events/callbacks incrementally
  preset: false,
  scopes: {
    tenant: [
      // Direct messages
      'im:message.p2p_msg:readonly',
      // @ mentions of the bot in groups
      'im:message.group_at_msg:readonly',
      // Other bots @ mentioning the current bot
      'im:message.group_at_msg.include_bot:readonly',
      // All group messages (sensitive permission; needs admin approval)
      'im:message.group_msg',
      // Read images/files in user messages
      'im:message:readonly',
      // Send as the bot
      'im:message:send_as_bot',
      // Upload/download resources
      'im:resource',
      // Read group info
      'im:chat:readonly',
      // Card entities (optional: card id, streaming/partial update, cardkit)
      'cardkit:card:write',
    ],
  },
  events: {
    items: {
      tenant: ['im.message.receive_v1', 'im.chat.member.bot.added_v1', 'im.chat.member.bot.deleted_v1'],
    },
  },
  callbacks: {
    items: ['card.action.trigger'],
  },
}

console.log(`[create-lark-app] ${existing === undefined ? '创建新应用' : `更新已有应用 ${existing.appId}`}，请求二维码 …`)

const result = await Lark.registerApp({
  ...(existing === undefined ? {} : { appId: existing.appId }),
  addons,
  appPreset: {
    name: 'DSH 助手',
    desc: 'DSH 的飞书助手，用于把消息接入 dsh-magica-imp。',
  },
  onQRCodeReady: (info) => {
    console.log(`[qr_ready] url=${info.url}`)
    console.log(`[qr_ready] expireIn=${String(info.expireIn)}s`)
    // Terminal QR code (easy to read directly from logs)
    void QRCode.toString(info.url, { type: 'terminal', small: true })
      .then((ascii) => { console.log(ascii) })
      .catch(() => undefined)
    // PNG QR code (for the user to scan)
    void QRCode.toFile(pngPath, info.url, { width: 420, margin: 1 })
      .then(() => { console.log(`[qr_ready] png=${pngPath}`) })
      .catch((error) => { console.log(`[qr_ready] png failed: ${String(error)}`) })
  },
  onStatusChange: (info) => {
    console.log(`[status] ${String(info.status)}`)
  },
})

console.log(`[succeeded] app_id=${result.client_id}`)
writeFileSync(credPath, JSON.stringify({
  appId: result.client_id,
  appSecret: result.client_secret,
  createdAt: new Date().toISOString(),
}, null, 2), 'utf8')
console.log(`[succeeded] credentials saved to ${credPath}`)
