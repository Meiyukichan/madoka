/**
 * Create an app via QR scan: the official Feishu OAuth Device Authorization Grant.
 *
 * Flow: registerApp({ addons, appPreset, onQRCodeReady, onStatusChange })
 *   → returns a QR code URL (rendered by the frontend) → user scans and confirms → client_id / client_secret.
 *
 * This is lark's own "create IM assistant" capability and does not go through imp.
 *
 * @module dsh-magica-imp-lark/lark/register-app
 */
import { randomUUID } from 'node:crypto'

import QRCode from 'qrcode'

export interface CreateAssistantInput {
  readonly name?: string
  readonly persona?: string
  /** Name and description travel together: `skills.json` needs `{ name, description }`, so the description cannot wait until distillation. */
  readonly skills?: readonly { readonly name: string; readonly description: string }[]
  /**
   * The user picked "open to everyone" in the creation wizard: an empty allowlist is allowed immediately, equivalent to acknowledging the open behavior on the spot.
   * For "allowlist only" this is false/absent, an empty allowlist is not allowed, and the user fills in the list.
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
    /** "Open to everyone" was selected at creation: the caller uses this to mark an empty allowlist as acknowledged. */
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
      // `group_at_msg.include_bot` only pushes when we are @ mentioned; `group_msg.include_bot` is needed to get
      // messages from **other bots** in the group that do not @ us — two assistants in one group rely on this to see each other.
      // Feishu docs: https://open.feishu.cn/document/server-docs/im-v1/message/events/receive
      // "Receive messages from all users and other bots in a group chat", excluding those sent by this bot itself.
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

  /** Start one QR-scan app creation; return a snapshot once the QR code is ready. */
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
