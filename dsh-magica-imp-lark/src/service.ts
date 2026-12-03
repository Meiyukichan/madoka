/**
 * Lark 服务：把飞书事件接到 imp 抽象上。
 *
 * 一个飞书 bot = 一个 imp app；一个 chat_id = 一个 imp track。
 * imp 的出向按 label 投递，所以 track label 用 `lark-<chatId>`，保证每个对话可路由。
 *
 * @module dsh-magica-imp-lark/service
 */
import type { LarkInboundMessage } from './lark/normalize.ts'
import type { LarkOutbound } from './lark/outbound.ts'
import { answeredCard } from './lark/cards.ts'
import { parseCardAction } from './imp/interactions.ts'
import { SessionStore } from './store/sessions.ts'

export interface ImpFace {
  readonly apps: {
    create(input: { name: string; templateId: string; persona?: string }):
      Promise<{ ok: true; app: { appId: string } } | { ok: false; error: string }>
  }
  readonly tracks: {
    createTrack(appId: string, input: { label: string }): { trackId: string }
  }
  readonly messages: {
    send(input: {
      appId: string
      trackId: string
      author: { account: string; displayName?: string }
      text?: string
      attachments?: readonly { path: string; name?: string }[]
      msgId?: string
    }): Promise<{ ok: boolean; duplicate?: boolean }>
    onResponse(
      label: string,
      deliver: (
        message: { text: string; attachments?: readonly string[] },
        route?: { label: string; appId: string; trackId: string },
      ) => Promise<void> | void,
    ): () => void
  }
}

export interface LarkServiceOptions {
  readonly appId: string
  readonly botName: string
  readonly templateId: string
  /** imp 的模板 label（出向按它投递）；缺省 lark。 */
  readonly label: string
  readonly imp: ImpFace
  readonly sessions: SessionStore
  readonly outbound: LarkOutbound
  readonly attachments: (input: {
    chatId: string
    messageId: string
    key: string
    kind: 'image' | 'file'
    name?: string
  }) => Promise<{ path: string }>
  readonly log?: (level: 'info' | 'warn', event: string, detail: string) => void
  /** 白名单（空数组=不限制）；命中后只处理这些 open_id。 */
  readonly allowlist?: () => readonly string[]
  /** 当前应用的助手档案（名称 / 人格 / 技能），用于首次建 imp 助手应用。 */
  readonly profileOf?: (appId: string) => { name?: string; persona?: string; skills?: readonly string[] } | undefined
}

export interface IngestResult {
  readonly ok: boolean
  readonly appId?: string
  readonly trackId?: string
  readonly duplicate?: boolean
  readonly error?: string
}

/** imp 的 track label：一个对话一个，保证出向可路由。 */
export function trackLabelOf(chatId: string): string {
  return `lark-${chatId}`
}

export class LarkService {
  private readonly options: LarkServiceOptions
  private readonly sessions: SessionStore
  private readonly deliverers = new Map<string, () => void>()

  constructor(options: LarkServiceOptions) {
    this.options = options
    this.sessions = options.sessions
  }

  async ingest(message: LarkInboundMessage): Promise<IngestResult> {
    try {
      await this.sessions.ready()
      const allowlist = this.options.allowlist?.() ?? []
      if (allowlist.length > 0 && !allowlist.includes(message.senderId)) {
        this.log('info', 'message-blocked', `${message.chatId} sender=${message.senderId}`)
        return { ok: false, error: 'not-allowed' }
      }
      const binding = await this.ensureBinding(message)

      const attachments: { path: string; name?: string }[] = []
      for (const attachment of message.attachments) {
        try {
          const saved = await this.options.attachments({
            chatId: message.chatId,
            messageId: message.messageId,
            key: attachment.key,
            kind: attachment.kind,
            ...(attachment.name === undefined ? {} : { name: attachment.name }),
          })
          attachments.push({ path: saved.path, ...(attachment.name === undefined ? {} : { name: attachment.name }) })
        } catch (error) {
          this.log('warn', 'attachment-failed', error instanceof Error ? error.message : String(error))
        }
      }

      const result = await this.options.imp.messages.send({
        appId: binding.appId,
        trackId: binding.trackId,
        author: {
          account: message.senderId,
          ...(message.senderName === undefined ? {} : { displayName: message.senderName }),
        },
        ...(message.text === '' ? {} : { text: message.text }),
        ...(attachments.length === 0 ? {} : { attachments }),
        msgId: message.messageId,
      })
      return { ok: result.ok, appId: binding.appId, trackId: binding.trackId, ...(result.duplicate === true ? { duplicate: true } : {}) }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  /** 找到或创建 chat 的绑定（imp app + track），并注册出向投递。 */
  async ensureBinding(message: LarkInboundMessage): Promise<{ appId: string; trackId: string }> {
    const existing = this.sessions.get({ appId: this.options.appId, chatId: message.chatId })
    if (existing !== undefined && !existing.retired) {
      this.registerDeliverer(message.chatId, existing.impTrackId)
      return { appId: existing.impAppId, trackId: existing.impTrackId }
    }

    const profile = this.options.profileOf?.(this.options.appId)
    const personaParts: string[] = []
    if (profile?.persona !== undefined && profile.persona.trim() !== '') personaParts.push(profile.persona.trim())
    const skills = profile?.skills ?? []
    if (skills.length > 0) personaParts.push(`技能库：\n${skills.map(name => `- ${name}`).join('\n')}`)
    const personaText = personaParts.join('\n\n')
    const created = await this.options.imp.apps.create({
      name: profile?.name ?? this.options.botName,
      templateId: this.options.templateId,
      ...(personaText === '' ? {} : { persona: personaText }),
    })
    if (!created.ok) throw new Error(`imp app create failed: ${created.error}`)
    const label = this.options.label
    const track = this.options.imp.tracks.createTrack(created.app.appId, { label })
    this.sessions.upsert({
      appId: this.options.appId,
      chatId: message.chatId,
      chatType: message.chatType,
      label,
      impAppId: created.app.appId,
      impTrackId: track.trackId,
      ...(message.chatType === 'p2p' ? { userId: message.senderId } : {}),
      ...(message.senderName === undefined ? {} : { userName: message.senderName }),
    })
    this.registerDeliverer(message.chatId, track.trackId)
    return { appId: created.app.appId, trackId: track.trackId }
  }

  /** imp 出向：label 固定 lark，用 deliver 的 route.trackId 找回 chatId。 */
  private registerDeliverer(_chatId: string, _trackId: string): void {
    const label = this.options.label
    if (this.deliverers.has(label)) return
    const off = this.options.imp.messages.onResponse(label, async (message, route) => {
      const session = route === undefined ? undefined : this.sessions.byTrack(route.trackId, this.options.appId)
      const chatId = session?.chatId ?? this.sessions.list(this.options.appId)[0]?.chatId
      if (chatId === undefined) return
      const target = { chatId }
      const attachments = message.attachments ?? []
      if (message.text !== '') await this.options.outbound.sendText(target, message.text)
      for (const path of attachments) {
        if (/\.(png|jpe?g|gif|webp)$/i.test(path)) await this.options.outbound.sendImage(target, path)
        else await this.options.outbound.sendFile(target, path)
      }
    })
    this.deliverers.set(label, off)
  }

  dispose(): void {
    for (const off of this.deliverers.values()) off()
    this.deliverers.clear()
  }

  /**
   * 卡片回调：解析后返回一张结果卡（交给 WS 回调返回值原地更新）。
   * 问题/审批的结果同时记录下来，供上层接 imp 交互桥。
   */
  handleCardAction(raw: unknown): Record<string, unknown> | undefined {
    const parsed = parseCardAction(raw)
    if (parsed.kind === 'unknown') return undefined
    const lines: string[] = []
    if (parsed.kind === 'approve') lines.push(`决定：${parsed.decision ?? 'reject'}`)
    if (parsed.kind === 'pick') {
      if (parsed.choice !== undefined) lines.push(`选择：${parsed.choice}`)
      if (parsed.custom !== undefined) lines.push(`自定义：${parsed.custom}`)
      if (parsed.choices.length > 0) lines.push(`选择：${parsed.choices.join('、')}`)
    }
    if (lines.length === 0) lines.push('已收到。')
    this.log('info', 'card-answered', `${parsed.kind} ${parsed.messageId ?? ''} ${lines.join(';')}`)
    return answeredCard({ title: '✅ 已收到', lines })
  }

  private log(level: 'info' | 'warn', event: string, detail: string): void {
    this.options.log?.(level, event, detail)
  }
}
