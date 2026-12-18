/**
 * 入向 `send()` 与出向 `onResponse()`。
 *
 * 入向只做四件事：去重 → 保证主 issue → 写一条 `role:'assigner'` 的评论 → 记 `lastTurnAt`。
 * **绝不实现投递**：castboard 的 inbox 会轮询到这条评论并送进会话；自己调 followup 反而会被驱动丢弃。
 *
 * @module dsh-magica-castboard/host/imp/messages/router
 */
import { randomUUID } from 'node:crypto'

import type { AppRegistry } from '../apps/registry.ts'
import type { TrackRegistry } from '../tracks/registry.ts'
import { ReminderTally, resolveReminder } from './reminder.ts'
import type {
  ImpAttachmentDownloader,
  ImpCommentAnnotation,
  ImpCommentAnnotator,
  ImpDeliveryResult,
  ImpInboundMessage,
  ImpOutboundMessage,
  ImpPlatformCapabilities,
  ImpRemoteAttachment,
  MessageGateway,
  SendError,
  SendResult,
} from './types.ts'

/** 单条评论的正文上限（共享库硬限制：1..10000 字符）。 */
export const MAX_COMMENT_CHARS = 10_000

export interface MessageRouterOptions {
  readonly apps: Pick<AppRegistry, 'get'> & { readonly refreshIfChanged?: () => void }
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
  private readonly apps: Pick<AppRegistry, 'get'> & { readonly refreshIfChanged?: () => void }
  private readonly tracks: TrackRegistry
  private readonly maxAttachments: number
  private readonly now: () => number
  private readonly log: (level: 'info' | 'warn', event: string, detail: string) => void
  private readonly deliverers = new Map<string, ImpDeliver>()
  private readonly downloaders = new Map<string, ImpAttachmentDownloader>()
  private readonly capabilities = new Map<string, ImpPlatformCapabilities>()
  private resolver: ((sessionId: string) => ImpRoute | undefined) | undefined
  private labelOfResolver: ((appId: string) => string | undefined) | undefined
  private gateway: MessageGateway | undefined
  private commentAnnotator: ImpCommentAnnotator | undefined
  /** 第 1 条，之后每 10 条用户消息提醒一次「子代理 / 子 issue / imp_response」；按频道分开计数。 */
  private readonly reminders = new ReminderTally()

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

  /**
   * 由宿主注入「给评论挂附注」的能力（castboard 的 `comments.annotate`）。
   * 没注入时提醒跳过，不往评论正文里塞任何标记。
   */
  setCommentAnnotator(annotator: ImpCommentAnnotator | undefined): void {
    this.commentAnnotator = annotator
  }

  /** 出向投递器：一个 label 一个；重复注册报错。 */
  onResponse(label: string, deliver: ImpDeliver): () => void {
    if (this.deliverers.has(label)) throw new Error(`deliverer already registered for label: ${label}`)
    this.deliverers.set(label, deliver)
    return () => {
      if (this.deliverers.get(label) === deliver) this.deliverers.delete(label)
    }
  }

  /** 入向附件下载器：一个 label 一个；重复注册报错（与 `onResponse` 同粒度）。 */
  onDownload(label: string, download: ImpAttachmentDownloader): () => void {
    if (this.downloaders.has(label)) throw new Error(`downloader already registered for label: ${label}`)
    this.downloaders.set(label, download)
    return () => {
      if (this.downloaders.get(label) === download) this.downloaders.delete(label)
    }
  }

  /** 平台能力探测（可选；没注册就当全部不支持）。 */
  setCapabilities(label: string, capabilities: ImpPlatformCapabilities): () => void {
    this.capabilities.set(label, capabilities)
    return () => {
      if (this.capabilities.get(label) === capabilities) this.capabilities.delete(label)
    }
  }

  capabilitiesOf(label: string): ImpPlatformCapabilities {
    return this.capabilities.get(label) ?? {}
  }

  /** 装配后注入「会话 → 助手频道」解析（castboard 关系表）。 */
  setSessionResolver(resolve: (sessionId: string) => ImpRoute | undefined): void {
    this.resolver = resolve
  }

  /** `sessionId → { label, appId, trackId }`；解析不到返回 undefined（§7.2）。 */
  resolveSession(sessionId: string): ImpRoute | undefined {
    return this.resolver?.(sessionId)
  }

  /** 按 label 投递；没有投递器时明确报错，不静默吞。 */
  async deliverTo(label: string, message: ImpOutboundMessage, route?: ImpRoute): Promise<ImpDeliveryResult> {
    if (message.silent === true) return { ok: true }
    const deliver = this.deliverers.get(label)
    if (deliver === undefined) return { ok: false, error: 'no-handler' }
    try {
      const result = await deliver(message, route)
      // 投递器返回 undefined（例如插件发现没有对话可发就早退）不能当成成功，也不能让它冒泡成 TypeError。
      if (result === undefined) {
        this.log('warn', 'response-undeliverable', `${label}: no-result`)
        return { ok: false, error: 'no-result' }
      }
      if (result.ok) {
        this.log('info', 'response-delivered', `${route?.trackId ?? label} ${result.deliveredTo ?? '-'}`)
      } else {
        this.log('warn', 'response-undeliverable', `${label}: ${result.error ?? 'unknown'}`)
      }
      return result
    } catch (error) {
      this.log('warn', 'response-undeliverable', `${label}: ${errorText(error)}`)
      return { ok: false, error: 'delivery-failed' }
    }
  }

  /** 入向：一条平台消息 → 一条 issue 评论。 */
  async send(input: ImpInboundMessage): Promise<SendResult> {
    if (!validText(input.appId) || !validText(input.trackId)) return { ok: false, error: 'message-invalid' }
    // 接入插件的 `apply` 可能在本宿主读盘之后才写助手表 / 频道表：按 mtime 补读一次，
    // 否则会一直 app-not-found / track-not-found（插件加载顺序不保证）。
    this.apps.refreshIfChanged?.()
    this.tracks.refreshIfChanged()
    const app = this.apps.get(input.appId)
    if (app === undefined) return { ok: false, error: 'app-not-found' }
    const track = this.tracks.getTrack(input.appId, input.trackId)
    if (track === undefined) return { ok: false, error: 'track-not-found' }

    // 只判重、不记账：写评论成功后才 markSeen，失败的 ingest 才能被平台重投救回来。
    if (input.msgId !== undefined && this.tracks.hasSeen(input.appId, input.trackId, input.msgId, input.at)) {
      this.log('info', 'message-deduped', `${input.appId}/${input.trackId} ${input.msgId}`)
      return { ok: true, duplicate: true }
    }

    const gateway = this.gateway
    if (gateway === undefined) return { ok: false, error: 'gateway-unavailable' }

    const ensured = await this.tracks.ensureIssue(input.appId, input.trackId)
    if (!ensured.ok) {
      this.log('warn', 'message-ingest-failed', `${input.appId}/${input.trackId} issue: ${ensured.error}`)
      const error: SendError = ensured.error === 'issue-failed'
        ? 'issue-failed'
        : ensured.error === 'app-not-found'
          ? 'app-not-found'
          : ensured.error === 'gateway-unavailable'
            ? 'gateway-unavailable'
            : 'track-not-found'
      return {
        ok: false,
        error,
        ...(ensured.detail === undefined ? {} : { detail: ensured.detail }),
      }
    }
    const issueId = ensured.result.issueId

    const attachments = input.attachments ?? []
    this.log('info', 'message-attachments', `${input.trackId}: ${String(attachments.length)}`)
    if (attachments.length > this.maxAttachments) {
      return { ok: false, error: 'attachment-limited' }
    }

    const body = composeBody(input, this.now())
    const chunks = splitBody(body)
    // 提醒不写进评论正文（共享库评论协议固定）：以附注挂在最后一段评论上，
    // 由 castboard 注入时渲染成与 `<comment>` 同级的节点。周期与文案按频道取，
    // 计数只覆盖用户消息——执行报告与 handler 写的评论不走这里。
    const setting = resolveReminder(this.tracks.reminderOf(input.appId, input.trackId))
    const channelKey = `${input.appId}/${input.trackId}`
    const reminderDue = this.reminders.due(channelKey, setting.every)
    const inboundAnnotations = input.annotations ?? []
    const annotations: ImpCommentAnnotation[] = [...inboundAnnotations]
    if (reminderDue) {
      this.log('info', 'assistant-reminder',
        `${channelKey} every=${String(setting.every)} after ${String(this.reminders.countOf(channelKey))}`)
      annotations.push({ tag: 'reminder', text: setting.text })
    }
    let annotationCommentId: string | undefined
    const undoAnnotations: (() => void)[] = []
    if (annotations.length > 0) {
      if (this.commentAnnotator === undefined) {
        if (reminderDue) {
          this.log('warn', 'assistant-reminder-unavailable', `${channelKey}: castboard comments.annotate 不可用`)
        }
        if (inboundAnnotations.length > 0) {
          this.log('warn', 'inbound-annotations-unavailable', `${channelKey}: castboard comments.annotate 不可用`)
        }
      } else {
        annotationCommentId = randomUUID()
        for (const annotation of annotations) {
          try {
            const undo = this.commentAnnotator(annotationCommentId, annotation)
            if (typeof undo === 'function') undoAnnotations.push(undo)
          } catch (error) {
            this.log('warn', 'assistant-annotation-unavailable',
              `${channelKey}: ${annotation.tag}: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
      }
    }
    const undoAllAnnotations = (): void => {
      for (const undo of undoAnnotations.splice(0)) {
        try {
          undo()
        } catch {
          // Best effort: the comment write already failed; a leaked annotation must not mask that.
        }
      }
    }
    // 附件先下载到本地：写评论时把它们一起传进去（gateway 会**先挂附件、再写评论**，
    // 与 castboard 的评论工具同序；评论一旦可见，castboard 的 inbox 就能同步到附件）。
    const warnings: string[] = []
    const attachmentPaths: string[] = []
    for (const attachment of attachments) {
      if (attachment.kind === 'link') continue
      const path = attachment.path ?? await this.download(this.labelOf(input.appId, track.label), attachment, warnings)
      if (path !== undefined) attachmentPaths.push(path)
    }
    let commentId: string | undefined
    for (const [index, chunk] of chunks.entries()) {
      const last = index === chunks.length - 1
      const comment = await gateway.addComment({
        issueId,
        body: chunk,
        role: 'assigner',
        authorType: 'agent',
        // 预分配 id 只给最后一段：附注在评论发布前挂好，避免 inbox 先拉到没附注的评论。
        ...(last && annotationCommentId !== undefined ? { commentId: annotationCommentId } : {}),
        // 附件挂在最后一段评论上：gateway 先挂附件、再写评论。
        ...(last && attachmentPaths.length > 0 ? { attachments: attachmentPaths } : {}),
      })
      if (!comment.ok) {
        undoAllAnnotations()
        this.log('warn', 'message-ingest-failed', `${input.appId}/${input.trackId} comment: ${comment.error}`)
        return { ok: false, error: 'comment-failed', detail: comment.error }
      }
      // 极端情况下 gateway 没采用预分配 id：撤销旧附注，补挂到真实评论 id 上。
      if (last && annotationCommentId !== undefined && comment.commentId !== annotationCommentId) {
        undoAllAnnotations()
        if (this.commentAnnotator !== undefined) {
          for (const annotation of annotations) {
            try {
              this.commentAnnotator(comment.commentId, annotation)
            } catch {
              // 评论已经发出；附注失败只影响该附注，不影响评论。
            }
          }
        }
      }
      commentId = comment.commentId
    }
    if (commentId === undefined) return { ok: false, error: 'comment-failed', detail: 'empty-body' }
    if (chunks.length > 1) {
      this.log('info', 'comment-split', `${issueId}: ${String(chunks.length)} 段（正文超过 ${String(MAX_COMMENT_CHARS)} 字）`)
    }


    this.tracks.touchTurn(input.appId, input.trackId)
    if (input.msgId !== undefined) this.tracks.markSeen(input.appId, input.trackId, input.msgId, input.at)
    this.log('info', 'message-ingested', `${input.appId}/${input.trackId} ${issueId} ${commentId}`)
    return {
      ok: true,
      issueId,
      commentId,
      ...(chunks.length > 1 ? { commentCount: chunks.length } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    }
  }

  /** 装配后注入「助手应用 → 模板 label」：回调按模板 label 注册，一个平台一份（§7.1）。 */
  setLabelOf(labelOf: (appId: string) => string | undefined): void {
    this.labelOfResolver = labelOf
  }

  private labelOf(appId: string, fallback: string): string {
    return this.labelOfResolver?.(appId) ?? fallback
  }

  /** 附件没带本地路径时交给接入插件下载（§7.3 ④）。 */
  private async download(
    label: string,
    attachment: ImpRemoteAttachment,
    warnings: string[],
  ): Promise<string | undefined> {
    const downloader = this.downloaders.get(label)
    if (downloader === undefined) {
      warnings.push(`附件 ${attachment.name ?? '?'} 没有本地路径，且平台未注册下载器，已跳过`)
      this.log('warn', 'attachment-download-unavailable', `${label}: ${attachment.name ?? '?'}`)
      return undefined
    }
    try {
      const local = await downloader(attachment)
      return local.path
    } catch (error) {
      warnings.push(`附件下载失败：${attachment.name ?? '?'}`)
      this.log('warn', 'attachment-download-failed', `${attachment.name ?? '?'}: ${errorText(error)}`)
      return undefined
    }
  }
}

/** 正文按 `MAX_COMMENT_CHARS` 切成多条评论（不丢内容，尽量在换行处切）。 */
export function splitBody(body: string, limit = MAX_COMMENT_CHARS): string[] {
  if (body === '') return []
  const chars = [...body]
  if (chars.length <= limit) return [body]
  const chunks: string[] = []
  let rest = chars
  while (rest.length > 0) {
    if (rest.length <= limit) {
      chunks.push(rest.join(''))
      break
    }
    const window = rest.slice(0, limit)
    let cut = limit
    for (let index = window.length - 1; index > limit / 2; index -= 1) {
      if (window[index] === '\n') {
        cut = index + 1
        break
      }
    }
    chunks.push(rest.slice(0, cut).join(''))
    rest = rest.slice(cut)
  }
  return chunks
}

/** `[id (Name) HH:mm] body`; an empty body with attachments says "sent N attachments" (§7.3 ⑤). */
export function composeBody(input: ImpInboundMessage, now: number): string {
  const at = input.at ?? now
  // The comment author is the shared-library account (the bridge's own identity; the
  // server rejects a custom author), so the real speaker goes into the body. Format is
  // `id (Name)`: the id is the stable identity key the model must compare against the
  // owner; the name is display only and may change at any time.
  const name = input.author.displayName?.trim() ?? ''
  const account = input.author.account
  const speaker = name === '' || name === account ? account : `${account} (${name})`
  const stamp = formatClock(at)
  const text = input.text?.trim() ?? ''
  if (text !== '') return `[${speaker} ${stamp}] ${text}`

  const attachments = input.attachments ?? []
  const files = attachments.filter(item => item.kind !== 'link')
  // link 不进 issue 附件，只把 URL 留在正文里，并提示怎么用（§7.3 ④）。
  const links = attachments.filter(item => item.kind === 'link' && item.url !== undefined && item.url !== '')
  const parts: string[] = []
  if (files.length > 0) parts.push(`发送了 ${String(files.length)} 个附件`)
  for (const link of links) parts.push(`链接：${link.url ?? ''}（用 playwright 打开看）`)
  return `[${speaker} ${stamp}] ${parts.length === 0 ? '(无内容)' : parts.join('\n')}`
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
