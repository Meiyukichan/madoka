/**
 * 消息协议的类型：入向 / 出向 / 投递结果。
 *
 * imp 不碰平台：附件在本机给路径，没给路径就由接入插件下载后给路径。
 *
 * @module dsh-magica-imp/host/messages/types
 */
import type { IssueGateway } from '../tracks/schema.ts'

export type ImpAttachmentKind = 'image' | 'file' | 'link'

export interface ImpRemoteAttachment {
  readonly kind: ImpAttachmentKind
  readonly name?: string
  readonly url?: string
  /** 频道已经下载好时直接给绝对路径。 */
  readonly path?: string
  readonly size?: number
  readonly mime?: string
}

export interface ImpInboundAuthor {
  readonly account: string
  readonly displayName?: string
}

export interface ImpInboundMessage {
  readonly appId: string
  readonly trackId: string
  readonly author: ImpInboundAuthor
  readonly text?: string
  readonly attachments?: readonly ImpRemoteAttachment[]
  /** 去重键（平台消息 id）；没有就只保证"评论写成功"的至少一次。 */
  readonly msgId?: string
  readonly at?: number
}

export interface ImpOutboundMessage {
  readonly text: string
  readonly attachments?: readonly string[]
  readonly silent?: boolean
}

export interface ImpDeliveryResult {
  readonly ok: boolean
  readonly deliveredTo?: string
  readonly error?: string
}

export type SendError =
  | 'message-invalid'
  | 'app-not-found'
  | 'track-not-found'
  | 'gateway-unavailable'
  | 'issue-failed'
  | 'comment-failed'
  | 'attachment-limited'

export interface SendResult {
  readonly ok: boolean
  readonly duplicate?: boolean
  readonly issueId?: string
  readonly commentId?: string
  readonly warnings?: readonly string[]
  readonly error?: SendError
  readonly detail?: string
}

/** 共享库的消息面：写评论 + 挂附件。 */
export interface MessageGateway extends IssueGateway {
  addComment(input: {
    readonly issueId: string
    readonly body: string
    /** 必须是 `assigner`：这样评论才会被投给 assignee 会话。 */
    readonly role: 'assigner'
    readonly authorType: 'agent'
  }): Promise<{ ok: true; commentId: string } | { ok: false; error: string }>

  uploadAttachment(input: {
    readonly issueId: string
    readonly commentId: string
    readonly path: string
  }): Promise<{ ok: true } | { ok: false; error: string }>
}
