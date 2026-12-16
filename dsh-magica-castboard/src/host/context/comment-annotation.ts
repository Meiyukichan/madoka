/**
 * 评论附注：插件可以按 commentId 给某条评论挂结构化节点（如 imp 的 `<reminder>`）。
 *
 * 评论协议本身是固定的纯文本；附注是进程内的旁路元数据，不写进共享库正文。
 * castboard 只知道 `{ tag, text }`，不认识任何具体插件或标签含义。
 *
 * @module dsh-magica-castboard/host/context/comment-annotation
 */
import { escapeXml } from './xml-escape.ts'

export interface CommentAnnotation {
  /** 合法 XML 标签名（小写，如 `reminder`）。 */
  readonly tag: string
  /** 节点正文；渲染时逐行转义。 */
  readonly text: string
}

export interface CommentAnnotationsFace {
  /** 给评论挂一个附注；返回撤销函数。 */
  annotate(commentId: string, annotation: CommentAnnotation): () => void
}

const TAG_PATTERN = /^[a-z][a-z0-9_]*$/
const MAX_COMMENTS = 500

export class CommentAnnotations {
  private readonly byComment = new Map<string, CommentAnnotation[]>()

  /** 暴露给其他插件的窄面（通过 castboard service）。 */
  face(): CommentAnnotationsFace {
    return {
      annotate: (commentId, annotation) => this.annotate(commentId, annotation),
    }
  }

  annotate(commentId: string, annotation: CommentAnnotation): () => void {
    const text = annotation.text.trim()
    if (commentId === '' || text === '') return () => undefined
    if (!TAG_PATTERN.test(annotation.tag)) {
      throw new Error(`invalid comment annotation tag: ${annotation.tag}`)
    }
    const item: CommentAnnotation = { tag: annotation.tag, text }
    const list = this.byComment.get(commentId)
    if (list === undefined) {
      this.byComment.set(commentId, [item])
      while (this.byComment.size > MAX_COMMENTS) {
        const oldest = this.byComment.keys().next().value
        if (oldest === undefined) break
        this.byComment.delete(oldest)
      }
    } else {
      list.push(item)
    }
    return () => {
      const current = this.byComment.get(commentId)
      if (current === undefined) return
      const index = current.indexOf(item)
      if (index >= 0) current.splice(index, 1)
      if (current.length === 0) this.byComment.delete(commentId)
    }
  }

  get(commentId: string): readonly CommentAnnotation[] {
    return this.byComment.get(commentId) ?? []
  }

  clear(commentIds: readonly string[]): void {
    for (const commentId of commentIds) this.byComment.delete(commentId)
  }
}

/** 渲染成与 `<comment>` 同级的节点；标签保留结构，正文逐行转义。 */
export function commentAnnotationLines(annotations: readonly CommentAnnotation[], indent = '  '): string[] {
  const lines: string[] = []
  for (const annotation of annotations) {
    if (!TAG_PATTERN.test(annotation.tag)) continue
    lines.push(`${indent}<${annotation.tag}>`)
    for (const line of annotation.text.split(/\r?\n/)) lines.push(`${indent}  ${escapeXml(line)}`)
    lines.push(`${indent}</${annotation.tag}>`)
  }
  return lines
}
