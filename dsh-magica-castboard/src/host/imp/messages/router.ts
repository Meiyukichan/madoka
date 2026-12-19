/**
 * Inbound `send()` and outbound `onResponse()`.
 *
 * Inbound does only four things: dedup → ensure the main issue → write a `role:'assigner'` comment
 * → record `lastTurnAt`. **Never implement delivery itself**: castboard's inbox polls that comment
 * and feeds it into the session; calling followup yourself gets dropped by the driver.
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

/** Per-comment body limit (shared-library hard limit: 1..10000 characters). */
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
  /** Remind "subagent / child issue / imp_response" on the 1st user message and every 10 after; counted per channel. */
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
   * Injected by the host: the ability to attach annotations to comments (castboard's `comments.annotate`).
   * When not injected, reminders are skipped and no markers are stuffed into the comment body.
   */
  setCommentAnnotator(annotator: ImpCommentAnnotator | undefined): void {
    this.commentAnnotator = annotator
  }

  /** Outbound deliverer: one per label; duplicate registration errors. */
  onResponse(label: string, deliver: ImpDeliver): () => void {
    if (this.deliverers.has(label)) throw new Error(`deliverer already registered for label: ${label}`)
    this.deliverers.set(label, deliver)
    return () => {
      if (this.deliverers.get(label) === deliver) this.deliverers.delete(label)
    }
  }

  /** Inbound attachment downloader: one per label; duplicate registration errors (same granularity as `onResponse`). */
  onDownload(label: string, download: ImpAttachmentDownloader): () => void {
    if (this.downloaders.has(label)) throw new Error(`downloader already registered for label: ${label}`)
    this.downloaders.set(label, download)
    return () => {
      if (this.downloaders.get(label) === download) this.downloaders.delete(label)
    }
  }

  /** Platform capability probe (optional; unregistered means nothing is supported). */
  setCapabilities(label: string, capabilities: ImpPlatformCapabilities): () => void {
    this.capabilities.set(label, capabilities)
    return () => {
      if (this.capabilities.get(label) === capabilities) this.capabilities.delete(label)
    }
  }

  capabilitiesOf(label: string): ImpPlatformCapabilities {
    return this.capabilities.get(label) ?? {}
  }

  /** Injected after assembly: resolve "session → assistant channel" (castboard relation table). */
  setSessionResolver(resolve: (sessionId: string) => ImpRoute | undefined): void {
    this.resolver = resolve
  }

  /** `sessionId → { label, appId, trackId }`; returns undefined when unresolvable (§7.2). */
  resolveSession(sessionId: string): ImpRoute | undefined {
    return this.resolver?.(sessionId)
  }

  /** Deliver by label; errors explicitly when no deliverer exists, never swallowing silently. */
  async deliverTo(label: string, message: ImpOutboundMessage, route?: ImpRoute): Promise<ImpDeliveryResult> {
    if (message.silent === true) return { ok: true }
    const deliver = this.deliverers.get(label)
    if (deliver === undefined) return { ok: false, error: 'no-handler' }
    try {
      const result = await deliver(message, route)
      // A deliverer returning undefined (e.g. a plugin bailing out when there is no conversation to send to) is not success, nor should it bubble up as a TypeError.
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

  /** Inbound: one platform message → one issue comment. */
  async send(input: ImpInboundMessage): Promise<SendResult> {
    if (!validText(input.appId) || !validText(input.trackId)) return { ok: false, error: 'message-invalid' }
    // An integration plugin's `apply` may write the assistant/channel tables after this host reads them: re-read once by mtime,
    // otherwise it stays app-not-found / track-not-found (plugin load order is not guaranteed).
    this.apps.refreshIfChanged?.()
    this.tracks.refreshIfChanged()
    const app = this.apps.get(input.appId)
    if (app === undefined) return { ok: false, error: 'app-not-found' }
    const track = this.tracks.getTrack(input.appId, input.trackId)
    if (track === undefined) return { ok: false, error: 'track-not-found' }

    // Dedup only, no recording: markSeen only after the comment write succeeds, so a failed ingest can be rescued by a platform redelivery.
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
    // Reminders are not written into the comment body (the shared-library comment protocol is fixed):
    // they are attached as annotations on the last comment segment and rendered as siblings of
    // `<comment>` when castboard injects them. Cadence and text are per channel, and the count only
    // covers user messages — execution reports and handler-written comments do not go through here.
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
    // Download attachments locally first and pass them together when writing the comment (the gateway **attaches files first, then writes the comment**,
    // same order as castboard's comment tool; once the comment is visible, castboard's inbox can sync the attachments).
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
        // Preallocate the id only for the last segment: attach the annotations before publishing so the inbox does not pick up a comment without them.
        ...(last && annotationCommentId !== undefined ? { commentId: annotationCommentId } : {}),
        // Attachments go on the last comment segment: the gateway attaches files first, then writes the comment.
        ...(last && attachmentPaths.length > 0 ? { attachments: attachmentPaths } : {}),
      })
      if (!comment.ok) {
        undoAllAnnotations()
        this.log('warn', 'message-ingest-failed', `${input.appId}/${input.trackId} comment: ${comment.error}`)
        return { ok: false, error: 'comment-failed', detail: comment.error }
      }
      // In the rare case the gateway does not use the preallocated id: drop the old annotations and attach them to the real comment id.
      if (last && annotationCommentId !== undefined && comment.commentId !== annotationCommentId) {
        undoAllAnnotations()
        if (this.commentAnnotator !== undefined) {
          for (const annotation of annotations) {
            try {
              this.commentAnnotator(comment.commentId, annotation)
            } catch {
              // The comment has been sent; an annotation failure only affects that annotation, not the comment.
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

  /** Injected after assembly: "assistant app → template label"; callbacks are registered by template label, one per platform (§7.1). */
  setLabelOf(labelOf: (appId: string) => string | undefined): void {
    this.labelOfResolver = labelOf
  }

  private labelOf(appId: string, fallback: string): string {
    return this.labelOfResolver?.(appId) ?? fallback
  }

  /** When an attachment has no local path, hand it to the integration plugin to download (§7.3 ④). */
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

/** Split the body into multiple comments at `MAX_COMMENT_CHARS` (nothing dropped; split at newlines where possible). */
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
  // A link is not attached as an issue attachment; keep only the URL in the body and explain how to use it (§7.3 ④).
  const links = attachments.filter(item => item.kind === 'link' && item.url !== undefined && item.url !== '')
  const parts: string[] = []
  if (files.length > 0) parts.push(`发送了 ${String(files.length)} 个附件`)
  for (const link of links) parts.push(`链接：${link.url ?? ''}（用 playwright 打开看）`)
  return `[${speaker} ${stamp}] ${parts.length === 0 ? '(无内容)' : parts.join('\n')}`
}

/** Local-time HH:mm (comment timestamps; no timezone conversion, just this machine). */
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
