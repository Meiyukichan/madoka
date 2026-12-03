/**
 * 入向 `send()` 与出向 `onResponse()`。
 *
 * 入向只做四件事：去重 → 保证主 issue → 写一条 `role:'assigner'` 的评论 → 记 `lastTurnAt`。
 * **绝不实现投递**：castboard 的 inbox 会轮询到这条评论并送进会话；自己调 followup 反而会被驱动丢弃。
 *
 * @module dsh-magica-imp/host/messages/router
 */
import type { AppRegistry } from '../apps/registry.ts'
import type { TrackRegistry } from '../tracks/registry.ts'
import type {
  ImpDeliveryResult,
  ImpInboundMessage,
  ImpOutboundMessage,
  MessageGateway,
  SendResult,
} from './types.ts'

export interface MessageRouterOptions {
  readonly apps: Pick<AppRegistry, 'get'>
  readonly tracks: TrackRegistry
  readonly maxAttachments: number
  readonly now?: () => number
  readonly log?: (level: 'info' | 'warn', event: string, detail: string) => void
}

export type ImpDeliver = (message: ImpOutboundMessage, route?: ImpRoute) => Promise<ImpDeliveryResult> | ImpDeliveryResult

export interface ImpRoute {
  readonly label: string
  readonly appId: string
  readonly trackId: string
}

export class MessageRouter {
  private readonly apps: Pick<AppRegistry, 'get'>
  private readonly tracks: TrackRegistry
  private readonly maxAttachments: number
  private readonly now: () => number
  private readonly log: (level: 'info' | 'warn', event: string, detail: string) => void
  private readonly deliverers = new Map<string, ImpDeliver>()
  private gateway: MessageGateway | undefined

  constructor(options: MessageRouterOptions) {
    this.apps = options.apps
    this.tracks = options.tracks
    this.maxAttachments = options.maxAttachments
    this.now = options.now ?? (() => Date.now())
    this.log = options.log ?? (() => undefined)
  }

  setGateway(gateway: MessageGateway): void {
    this.gateway = gateway
  }

  /** 出向投递器：一个 label 一个；重复注册报错。 */
  onResponse(label: string, deliver: ImpDeliver): () => void {
    if (this.deliverers.has(label)) throw new Error(`deliverer already registered for label: ${label}`)
    this.deliverers.set(label, deliver)
    return () => {
      if (this.deliverers.get(label) === deliver) this.deliverers.delete(label)
    }
  }

  /** 按 label 投递；没有投递器时明确报错，不静默吞。 */
  async deliverTo(label: string, message: ImpOutboundMessage, route?: ImpRoute): Promise<ImpDeliveryResult> {
    if (message.silent === true) return { ok: true }
    const deliver = this.deliverers.get(label)
    if (deliver === undefined) return { ok: false, error: 'no-handler' }
    try {
      return await deliver(message, route)
    } catch (error) {
      this.log('warn', 'response-undeliverable', `${label}: ${errorText(error)}`)
      return { ok: false, error: 'delivery-failed' }
    }
  }

  /** 入向：一条平台消息 → 一条 issue 评论。 */
  async send(input: ImpInboundMessage): Promise<SendResult> {
    if (!validText(input.appId) || !validText(input.trackId)) return { ok: false, error: 'message-invalid' }
    const app = this.apps.get(input.appId)
    if (app === undefined) return { ok: false, error: 'app-not-found' }
    const track = this.tracks.getTrack(input.appId, input.trackId)
    if (track === undefined) return { ok: false, error: 'track-not-found' }

    if (input.msgId !== undefined && !this.tracks.markSeen(input.appId, input.trackId, input.msgId)) {
      this.log('info', 'message-deduped', `${input.appId}/${input.trackId} ${input.msgId}`)
      return { ok: true, duplicate: true }
    }

    const gateway = this.gateway
    if (gateway === undefined) return { ok: false, error: 'gateway-unavailable' }

    const ensured = await this.tracks.ensureIssue(input.appId, input.trackId)
    if (!ensured.ok) {
      return {
        ok: false,
        error: ensured.error === 'issue-failed' ? 'issue-failed' : ensured.error === 'app-not-found' ? 'app-not-found' : 'track-not-found',
        ...(ensured.detail === undefined ? {} : { detail: ensured.detail }),
      }
    }
    const issueId = ensured.result.issueId

    const attachments = input.attachments ?? []
    if (attachments.length > this.maxAttachments) {
      return { ok: false, error: 'attachment-limited' }
    }

    const body = composeBody(input, this.now())
    const comment = await gateway.addComment({
      issueId,
      body,
      role: 'assigner',
      authorType: 'agent',
    })
    if (!comment.ok) {
      this.log('warn', 'message-ingest-failed', `${issueId}: ${comment.error}`)
      return { ok: false, error: 'comment-failed', detail: comment.error }
    }

    const warnings: string[] = []
    for (const attachment of attachments) {
      if (attachment.path === undefined) {
        if (attachment.url !== undefined) continue // link：只留在正文里
        warnings.push(`附件 ${attachment.name ?? '?'} 没有本地路径，已跳过`)
        continue
      }
      const uploaded = await gateway.uploadAttachment({ issueId, commentId: comment.commentId, path: attachment.path })
      if (!uploaded.ok) {
        warnings.push(`附件上传失败：${attachment.name ?? attachment.path}`)
        this.log('warn', 'attachment-upload-failed', `${attachment.path}: ${uploaded.error}`)
      }
    }

    this.tracks.touchTurn(input.appId, input.trackId)
    this.log('info', 'message-ingested', `${input.appId}/${input.trackId} → ${issueId}`)
    return {
      ok: true,
      issueId,
      commentId: comment.commentId,
      ...(warnings.length > 0 ? { warnings } : {}),
    }
  }
}

/** `[发言人 HH:mm] 正文`；正文为空但有附件时写"发送了 N 个附件"。 */
export function composeBody(input: ImpInboundMessage, now: number): string {
  const at = input.at ?? now
  const speaker = input.author.displayName?.trim() || input.author.account
  const stamp = formatClock(at)
  const text = input.text?.trim() ?? ''
  if (text !== '') return `[${speaker} ${stamp}] ${text}`

  const attachments = input.attachments ?? []
  const images = attachments.filter(item => item.kind === 'image').length
  const files = attachments.filter(item => item.kind !== 'image' && item.kind !== 'link').length
  const links = attachments.filter(item => item.kind === 'link').length
  const parts: string[] = []
  if (images > 0) parts.push(`${String(images)} image(s)`)
  if (files > 0) parts.push(`${String(files)} file(s)`)
  if (links > 0) parts.push(`${String(links)} link(s)`)
  const summary = parts.length === 0 ? 'no content' : parts.join(', ')
  return `[${speaker} ${stamp}] sent ${summary}`
}

/** 本地时间的 HH:mm（评论里的时间戳；不做时区换算，就按本机）。 */
export function formatClock(ms: number): string {
  const date = new Date(ms)
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

function validText(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
