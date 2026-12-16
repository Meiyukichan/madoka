/**
 * The single renderer for `castboard-issue-comments`.
 *
 * The structure follows the raw host `lattice-issue-comments` shape, with only
 * the tool names adapted to this plugin:
 *
 * ```
 * <issue_comments count="N" issue_id="...">
 *   <reply role="assignee">...</reply>
 *   <comment role="..." by="..." at="..." author="...">body</comment>
 *   <!-- 插件注册的附注节点（例如 <reminder>），与 comment 同级 -->
 * </issue_comments>
 * ```
 *
 * @module dsh-magica-castboard/host/context/comment-context
 */
import type { ThreadComment } from '../model.ts'
import { commentAnnotationLines, type CommentAnnotation } from './comment-annotation.ts'
import { interactionLinesForComment } from './interaction-context.ts'
import { escapeXml, escapeXmlAttr } from './xml-escape.ts'
import { authorOf } from './speaker.ts'

export type CommentReplySide = 'assigner' | 'assignee'

/** One comment attachment that must be readable by the receiving session. */
export interface CommentAttachmentRef {
  readonly name: string
  readonly path: string
}

export type CommentAttachmentsOf = (commentId: string) => readonly CommentAttachmentRef[]

/**
 * Render a comment's attachment block. Kept in one place so the live comment context
 * and the task context cannot drift on path/name escaping or element shape.
 */
export function commentAttachmentLines(
  attachments: readonly CommentAttachmentRef[],
  indent = '    ',
): string[] {
  if (attachments.length === 0) return []
  return [
    `${indent}<attachments count="${attachments.length}">`,
    ...attachments.map(attachment =>
      `${indent}  <attachment name="${escapeXmlAttr(attachment.name)}" path="${escapeXmlAttr(attachment.path)}" />`,
    ),
    `${indent}</attachments>`,
  ]
}

/** 本批之外附带的历史窗口信息（见 `deliver.ts` 的 `HISTORY_LIMIT`）。 */
export interface CommentsXmlWindow {
  /** 窗口之前那条评论的时刻（毫秒）；窗口覆盖全部历史时不写。 */
  readonly since?: number
  /** 因窗口/上限被截断的条数。 */
  readonly omitted?: number
  /** 本批新投递的条数。 */
  readonly newCount?: number
  /** 附带的历史窗口条数。 */
  readonly historyCount?: number
}

export type CommentAnnotationsOf = (commentId: string) => readonly CommentAnnotation[]

export function commentsXml(
  anchorId: string,
  comments: readonly ThreadComment[],
  side: CommentReplySide = 'assignee',
  attachmentsOf?: CommentAttachmentsOf,
  window?: CommentsXmlWindow,
  annotationsOf?: CommentAnnotationsOf,
): string {
  const anchor = escapeXmlAttr(anchorId)
  // 三个计数分工（只写 count 时，读日志的人和模型都会把 `count="7"` 读成「7 条新消息」）：
  //   count   = 本元素里的评论总数（含附带的历史窗口）
  //   new     = 本次投递的新评论
  //   history = 附带的上下文窗口
  // since/omitted 与 lattice 的 <comments_since_last_execution> 同义，缺了会让模型把
  // 「窗口外的历史」读成「不存在」。
  const attrs = [
    `count="${comments.length}"`,
    ...(window?.newCount === undefined ? [] : [`new="${window.newCount}"`]),
    ...(window?.historyCount === undefined ? [] : [`history="${window.historyCount}"`]),
    `issue_id="${anchor}"`,
    ...(window?.since === undefined || window.since <= 0 ? [] : [`since="${new Date(window.since).toISOString()}"`]),
    ...(window?.omitted === undefined || window.omitted <= 0 ? [] : [`omitted="${window.omitted}"`]),
  ].join(' ')
  const lines: string[] = [
    `<issue_comments ${attrs}>`,
    `  <reply role="${side}">Reply with castboard_comment (capability="add"); this issue_id is the comment target.</reply>`,
  ]
  for (const comment of comments) {
    const interaction = interactionLinesForComment(comment, anchorId, side, '  ')
    if (interaction !== undefined) {
      lines.push(...interaction)
      continue
    }
    // 发言人优先取正文前缀里的名字（`[id name HH:mm]`）；云端 author 只是登录账号。
    const speaker = authorOf(comment.body, comment.author)
    const attrs = [
      ...(comment.role === null ? [] : [`role="${comment.role}"`]),
      `by="${comment.authorType}"`,
      `at="${new Date(comment.createdAt).toISOString()}"`,
      ...(speaker === undefined ? [] : [`author="${escapeXmlAttr(speaker)}"`]),
    ].join(' ')
    const attachments = attachmentsOf?.(comment.id) ?? []
    if (attachments.length === 0) {
      lines.push(`  <comment ${attrs}>${escapeXml(comment.body)}</comment>`)
    } else {
      lines.push(`  <comment ${attrs}>${escapeXml(comment.body)}`)
      lines.push(...commentAttachmentLines(attachments))
      lines.push('  </comment>')
    }
    const annotations = annotationsOf?.(comment.id) ?? []
    if (annotations.length > 0) lines.push(...commentAnnotationLines(annotations))
  }
  lines.push('</issue_comments>')
  return lines.join('\n')
}
