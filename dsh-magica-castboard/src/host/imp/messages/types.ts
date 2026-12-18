/**
 * 消息协议的类型：入向 / 出向 / 投递结果。
 *
 * imp 不碰平台：附件在本机给路径，没给路径就由接入插件下载后给路径。
 *
 * @module dsh-magica-castboard/host/imp/messages/types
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

/** 接入插件下载好附件后交回的东西：本地绝对路径（其余字段只做展示）。 */
export interface ImpLocalAttachment {
  readonly path: string
  readonly name?: string
  readonly size?: number
  readonly mime?: string
}

/** 平台能力探测（是否支持群、图片、文件、链接）；只做展示与降级判断。 */
export interface ImpPlatformCapabilities {
  readonly group?: boolean
  readonly image?: boolean
  readonly file?: boolean
  readonly link?: boolean
}

/**
 * 入向附件的落地：频道自己下载/解密/签名 → 本地绝对路径。
 * 一个 label 一个（与 `onResponse` 同粒度）；抛错只影响这一条消息的这一个附件。
 */
export type ImpAttachmentDownloader = (attachment: ImpRemoteAttachment) => Promise<ImpLocalAttachment>

export interface ImpInboundMessage {
  readonly appId: string
  readonly trackId: string
  readonly author: ImpInboundAuthor
  readonly text?: string
  readonly attachments?: readonly ImpRemoteAttachment[]
  /** 去重键（平台消息 id）；没有就只保证"评论写成功"的至少一次。 */
  readonly msgId?: string
  readonly at?: number
  /** Extra annotations from the integration plugin (rendered as siblings of the written comment). */
  readonly annotations?: readonly ImpCommentAnnotation[]
}

export interface ImpOutboundMessage {
  readonly text: string
  readonly attachments?: readonly string[]
  readonly silent?: boolean
  /** 群聊里要 @ 的目标（open_id，或 `all`）；由平台适配器转成真正的 mention。 */
  readonly at?: string
  /** 成功送达后记住这条助手回复，上下文压缩后重新注入；默认 false。 */
  readonly remember?: boolean
}

/** 评论附注：渲染时作为该评论的同级 XML 节点（如 reminder）。 */
export interface ImpCommentAnnotation {
  readonly tag: string
  readonly text: string
}

export type ImpCommentAnnotator = (
  commentId: string,
  annotation: ImpCommentAnnotation,
) => (() => void) | void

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
  /** 正文超过单条评论上限时拆成几条（>1 表示拆过）。 */
  readonly commentCount?: number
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
    /**
     * 可选：客户端预分配的评论 id。传了必须按它写，便于在评论发布前挂结构化附注，
     * 避免 inbox 先拉到评论时附注还没生效。
     */
    readonly commentId?: string
    /**
     * 先挂到「即将写入」的评论 id 上的本地文件。
     *
     * 顺序与 castboard 的评论工具一致：附件就绪后才让评论可见，否则它的 inbox 同步不到
     * （评论先落库、附件晚一步挂上时，<issue_comments> 里就只有正文没有附件）。
     */
    readonly attachments?: readonly string[]
  }): Promise<{ ok: true; commentId: string } | { ok: false; error: string }>

  uploadAttachment(input: {
    readonly issueId: string
    readonly commentId: string
    readonly path: string
  }): Promise<{ ok: true } | { ok: false; error: string }>
}
