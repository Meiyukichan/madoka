/**
 * Comment annotations: plugins can attach a structured node to a comment by commentId
 * (such as imp's `<reminder>`).
 *
 * The comment protocol itself is fixed plain text; annotations are in-process side-channel
 * metadata and never written to the shared-library body. castboard only knows `{ tag, text }`
 * and does not understand any specific plugin or tag meaning.
 *
 * @module dsh-magica-castboard/host/context/comment-annotation
 */
import { escapeXml } from './xml-escape.ts'

export interface CommentAnnotation {
  /** Valid XML tag name (lowercase, e.g. `reminder`). */
  readonly tag: string
  /** Node body; escaped per line when rendered. */
  readonly text: string
}

export interface CommentAnnotationsFace {
  /** Attach an annotation to a comment; returns an undo function. */
  annotate(commentId: string, annotation: CommentAnnotation): () => void
}

const TAG_PATTERN = /^[a-z][a-z0-9_]*$/
const MAX_COMMENTS = 500

export class CommentAnnotations {
  private readonly byComment = new Map<string, CommentAnnotation[]>()

  /** Narrow face exposed to other plugins (through the castboard service). */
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

/** Render as a sibling of `<comment>`; the tag keeps its structure and the body is escaped per line. */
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
