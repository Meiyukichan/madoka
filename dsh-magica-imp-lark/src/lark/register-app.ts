/**
 * 扫码建应用：飞书官方 OAuth Device Authorization Grant。
 *
 * 流程：registerApp({ addons, appPreset, onQRCodeReady, onStatusChange })
 *   → 返回二维码 URL（前端渲染）→ 用户扫码确认 → client_id / client_secret。
 *
 * 这是 lark 自己的「创建 IM 助手」能力，不走 imp。
 *
 * @module dsh-magica-imp-lark/lark/register-app
 */
import { randomUUID } from 'node:crypto'

import QRCode from 'qrcode'

export interface CreateAssistantInput {
  readonly name?: string
  readonly persona?: string
  /** 名字与描述一起带：`skills.json` 需要 `{ name, description }`，描述不能等到蒸馏才补。 */
  readonly skills?: readonly { readonly name: string; readonly description: string }[]
  /**
   * 用户在创建向导里选了「所有人可用」：空白名单即放行，等于当场确认过开放行为。
   * 选「仅白名单」时为 false/缺省，空白名单不放行，等用户填名单。
   */
  readonly openToEveryone?: boolean
}

export type RegistrationState = 'pending' | 'success' | 'failed' | 'expired'

export interface RegistrationSnapshot {
  readonly id: string
  readonly state: RegistrationState
  readonly qrUrl?: string
  readonly qrDataUrl?: string
  readonly expireIn?: number
  readonly appId?: string
  readonly error?: string
}

interface Session {
  readonly id: string
  readonly input: CreateAssistantInput
  state: RegistrationState
  qrUrl?: string
  qrDataUrl?: string
  expireIn?: number
  appId?: string
  secret?: string
  error?: string
}

type RegisterAppFn = (options: Record<string, unknown>) => Promise<{
  client_id: string
  client_secret: string
}>

export interface AppRegistrarOptions {
  readonly sdk?: { registerApp?: RegisterAppFn }
  readonly onCreated: (input: {
    appId: string
    secret: string
    name?: string
    persona?: string
    skills?: readonly { name: string; description: string }[]
    /** 创建时选定了「所有人可用」：调用方据此把空白名单记为已确认。 */
    openToEveryone?: boolean
  }) => Promise<void> | void
  readonly log?: (level: 'info' | 'warn', event: string, detail: string) => void
}

const ADDONS = {
  preset: false,
  scopes: {
    tenant: [
      'im:message.p2p_msg:readonly',
      'im:message.group_at_msg:readonly',
      // `group_at_msg.include_bot` 只在被 @ 时推送；`group_msg.include_bot` 才能拿到
      // 群里**其他机器人**没 @ 自己的消息——同一个群里两个助手要靠它互相看见。
      // 飞书文档：https://open.feishu.cn/document/server-docs/im-v1/message/events/receive
      // 「接收群聊中所有用户和其他机器人发送的消息」，不含当前机器人自己发的。
      'im:message.group_at_msg.include_bot:readonly',
      'im:message.group_msg.include_bot:read',
      'im:message.group_msg',
      'im:message:readonly',
      'im:message:send_as_bot',
      'im:resource',
      'im:chat:readonly',
      'cardkit:card:write',
    ],
  },
  events: {
    items: {
      tenant: ['im.message.receive_v1', 'im.chat.member.bot.added_v1', 'im.chat.member.bot.deleted_v1'],
    },
  },
  callbacks: { items: ['card.action.trigger'] },
} as const

export class AppRegistrar {
  private readonly options: AppRegistrarOptions
  private readonly sessions = new Map<string, Session>()

  constructor(options: AppRegistrarOptions) {
    this.options = options
  }

  /** 开始一次扫码建应用；二维码就绪后返回快照。 */
  async start(input: CreateAssistantInput): Promise<RegistrationSnapshot> {
    const registerApp = this.options.sdk?.registerApp ?? await this.loadRegisterApp()
    const session: Session = { id: randomUUID(), state: 'pending', input }
    this.sessions.set(session.id, session)
    const qrReady = new Promise<void>(resolve => {
      const timer = setTimeout(resolve, 8_000)
      void registerApp({
        addons: ADDONS,
        appPreset: {
          name: input.name ?? 'DSH 助手',
          desc: 'DSH 的飞书助手',
        },
        onQRCodeReady: (info: { url: string; expireIn?: number }) => {
          session.qrUrl = info.url
          session.expireIn = info.expireIn
          void QRCode.toDataURL(info.url, { width: 420, margin: 1 })
            .then((dataUrl: string) => { session.qrDataUrl = dataUrl })
            .finally(() => { clearTimeout(timer); resolve() })
        },
        onStatusChange: (info: { status?: string }) => {
          if (info.status === 'fail' || info.status === 'expired') {
            session.state = info.status === 'expired' ? 'expired' : 'failed'
          }
        },
      }).then(async result => {
        session.state = 'success'
        session.appId = result.client_id
        session.secret = result.client_secret
        await this.options.onCreated({
          appId: result.client_id,
          secret: result.client_secret,
          ...(input.name === undefined ? {} : { name: input.name }),
          ...(input.persona === undefined ? {} : { persona: input.persona }),
          ...(input.skills === undefined ? {} : { skills: input.skills }),
          openToEveryone: input.openToEveryone === true,
        })
        this.options.log?.('info', 'lark-app-created', result.client_id)
      }).catch((error: unknown) => {
        session.state = 'failed'
        session.error = error instanceof Error ? error.message : String(error)
        this.options.log?.('warn', 'lark-app-create-failed', session.error)
      })
    })
    await qrReady
    return snapshot(session)
  }

  status(id: string): RegistrationSnapshot | undefined {
    const session = this.sessions.get(id)
    return session === undefined ? undefined : snapshot(session)
  }

  private async loadRegisterApp(): Promise<RegisterAppFn> {
    const sdk = await import('@larksuiteoapi/node-sdk') as unknown as { registerApp: RegisterAppFn }
    return sdk.registerApp
  }
}

function snapshot(session: Session): RegistrationSnapshot {
  return {
    id: session.id,
    state: session.state,
    ...(session.qrUrl === undefined ? {} : { qrUrl: session.qrUrl }),
    ...(session.qrDataUrl === undefined ? {} : { qrDataUrl: session.qrDataUrl }),
    ...(session.expireIn === undefined ? {} : { expireIn: session.expireIn }),
    ...(session.appId === undefined ? {} : { appId: session.appId }),
    ...(session.error === undefined ? {} : { error: session.error }),
  }
}
