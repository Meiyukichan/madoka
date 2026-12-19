/**
 * Message protocol types: inbound / outbound / delivery result.
 *
 * imp never touches the platform: attachments carry a local path; when none is given, the
 * integration plugin downloads them and supplies a path.
 *
 * @module dsh-magica-castboard/host/imp/messages/types
 */
import type { IssueGateway } from '../tracks/schema.ts'

export type ImpAttachmentKind = 'image' | 'file' | 'link'

export interface ImpRemoteAttachment {
  readonly kind: ImpAttachmentKind
  readonly name?: string
  readonly url?: string
  /** Give the absolute path directly when the channel has already downloaded it. */
  readonly path?: string
  readonly size?: number
  readonly mime?: string
}

export interface ImpInboundAuthor {
  readonly account: string
  readonly displayName?: string
}

/** What the integration plugin hands back after downloading an attachment: a local absolute path (other fields are display only). */
export interface ImpLocalAttachment {
  readonly path: string
  readonly name?: string
  readonly size?: number
  readonly mime?: string
}

/** Platform capability probe (groups, images, files, links); only for display and degradation decisions. */
export interface ImpPlatformCapabilities {
  readonly group?: boolean
  readonly image?: boolean
  readonly file?: boolean
  readonly link?: boolean
}

/**
 * Inbound attachment landing: the channel downloads/decrypts/signs → local absolute path.
 * One per label (same granularity as `onResponse`); a throw only affects this one attachment of
 * this one message.
 */
export type ImpAttachmentDownloader = (attachment: ImpRemoteAttachment) => Promise<ImpLocalAttachment>

export interface ImpInboundMessage {
  readonly appId: string
  readonly trackId: string
  readonly author: ImpInboundAuthor
  readonly text?: string
  readonly attachments?: readonly ImpRemoteAttachment[]
  /** Dedup key (platform message id); without it only "the comment is written at least once" is guaranteed. */
  readonly msgId?: string
  readonly at?: number
  /** Extra annotations from the integration plugin (rendered as siblings of the written comment). */
  readonly annotations?: readonly ImpCommentAnnotation[]
}

export interface ImpOutboundMessage {
  readonly text: string
  readonly attachments?: readonly string[]
  readonly silent?: boolean
  /** Target to @ in a group chat (open_id, or `all`); the platform adapter turns it into a real mention. */
  readonly at?: string
  /** Remember this assistant reply after successful delivery and re-inject it after context compaction; default false. */
  readonly remember?: boolean
}

/** Comment annotation: rendered as a sibling XML node of that comment (e.g. reminder). */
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
  /** How many comments the body was split into when over the single-comment limit (>1 means split). */
  readonly commentCount?: number
  readonly warnings?: readonly string[]
  readonly error?: SendError
  readonly detail?: string
}

/** Shared-library message face: write comments + attach files. */
export interface MessageGateway extends IssueGateway {
  addComment(input: {
    readonly issueId: string
    readonly body: string
    /** Must be `assigner` so the comment is delivered to the assignee session. */
    readonly role: 'assigner'
    readonly authorType: 'agent'
    /**
     * Optional: a comment id preallocated by the client. When passed, the comment must be written
     * under it, so structured annotations can be attached before publishing and the inbox does
     * not pick up the comment before the annotation takes effect.
     */
    readonly commentId?: string
    /**
     * Local files to attach first to the comment id that is about to be written.
     *
     * Same order as castboard's comment tool: make the comment visible only after attachments are
     * ready, otherwise its inbox cannot sync them (when the comment lands first and the attachment
     * is attached later, <issue_comments> has only the body and no attachments).
     */
    readonly attachments?: readonly string[]
  }): Promise<{ ok: true; commentId: string } | { ok: false; error: string }>

  uploadAttachment(input: {
    readonly issueId: string
    readonly commentId: string
    readonly path: string
  }): Promise<{ ok: true } | { ok: false; error: string }>
}
