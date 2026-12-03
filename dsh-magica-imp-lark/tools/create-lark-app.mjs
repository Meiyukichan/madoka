/**
 * 用飞书官方 SDK 的扫码建应用流程（OAuth 2.0 Device Authorization Grant）创建一个机器人应用。
 *
 * 流程（与 dsh-im 的 RegistrationManager 相同）：
 *   registerApp({ addons, appPreset, onQRCodeReady, onStatusChange })
 *   → 打印二维码/链接 → 用户用飞书扫码并确认 → 返回 client_id / client_secret
 *
 * 输出：
 *   docs/research/qr.png        二维码（可直接扫码）
 *   .lark-app.json              凭据（git 忽略；只含 appId/appSecret）
 *
 * 用法：node tools/create-lark-app.mjs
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

// dsh-im 的 REQUIRED_TENANT_SCOPES（收消息必需项）：
// 没有 p2p_msg / group_at_msg，平台不会推送单聊与群 @ 消息。
const addons = {
  // 只建最小底座（机器人能力），再增量加权限/事件/回调
  preset: false,
  scopes: {
    tenant: [
      // 单聊
      'im:message.p2p_msg:readonly',
      // 群里 @ 机器人
      'im:message.group_at_msg:readonly',
      // 其他机器人 @ 当前机器人
      'im:message.group_at_msg.include_bot:readonly',
      // 群里所有消息（敏感权限，需管理员审批）
      'im:message.group_msg',
      // 读取用户消息里的图片/文件
      'im:message:readonly',
      // 以机器人身份发送
      'im:message:send_as_bot',
      // 上传/下载资源
      'im:resource',
      // 读群信息
      'im:chat:readonly',
      // 卡片实体（可选：卡片 id、流式/局部更新、cardkit）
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
    // 终端二维码（方便直接看日志）
    void QRCode.toString(info.url, { type: 'terminal', small: true })
      .then((ascii) => { console.log(ascii) })
      .catch(() => undefined)
    // PNG 二维码（给用户扫码）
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
