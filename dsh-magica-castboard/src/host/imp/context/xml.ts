/**
 * XML escaping, text truncation, and unified rendering from data nodes to child XML.
 *
 * All child XML goes through here: **builders never escape by hand**, plugins only supply
 * data (`ImpXmlNode`), and tag and attribute names must match `^[a-z][a-z0-9_]*$`.
 *
 * @module dsh-magica-castboard/host/imp/context/xml
 */
export const TAG_PATTERN = /^[a-z][a-z0-9_]*$/

/** Count characters by code point (CJK character = 1, emoji also = 1). */
export function charLength(text: string): number {
  return [...text].length
}

/** Truncate to `max` code points; returns whether truncation happened. */
export function truncateText(text: string, max: number): { text: string; truncated: boolean } {
  if (max <= 0) return { text: '', truncated: text.length > 0 }
  const chars = [...text]
  if (chars.length <= max) return { text, truncated: false }
  return { text: chars.slice(0, max).join(''), truncated: true }
}

/** Escape text: `& < >`. */
export function escapeXml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** Escape attributes: text escaping plus `"`. */
export function escapeXmlAttr(text: string): string {
  return escapeXml(text).replace(/"/g, '&quot;')
}

/**
 * Render unit: exactly one of `text` / `lines` / `children`.
 *
 * The type comes from the contract package: plugins and this package render the same node
 * type, and defining it separately would drift on the next change.
 */
import type { ImpXmlNode } from '@meiyukichan/dsh-magica-imp'

export type { ImpXmlNode }

/**
 * Render one node as single-root XML. An invalid tag throws (the caller turns it into a warn and skips the item).
 */
export function renderNode(node: ImpXmlNode, depth = 0): string {
  if (depth > 2) throw new Error('xml node nesting exceeds 2 levels')
  if (!TAG_PATTERN.test(node.tag)) throw new Error(`invalid xml tag: ${node.tag}`)
  const attrs = renderAttrs(node.attrs)
  const head = attrs === '' ? `<${node.tag}>` : `<${node.tag} ${attrs}>`

  if (node.children !== undefined && node.children.length > 0) {
    const inner = node.children.map(child => renderNode(child, depth + 1)).join('\n')
    return `${head}\n${inner}\n</${node.tag}>`
  }
  if (node.lines !== undefined && node.lines.length > 0) {
    return `${head}\n${node.lines.map(line => `- ${escapeXml(line)}`).join('\n')}\n</${node.tag}>`
  }
  if (node.text !== undefined) return `${head}${escapeXml(node.text)}</${node.tag}>`
  return `${head}</${node.tag}>`
}

/** Render the attribute map; keys get the same validation. */
export function renderAttrs(attrs: Readonly<Record<string, string>> | undefined): string {
  if (attrs === undefined) return ''
  const parts: string[] = []
  for (const [key, value] of Object.entries(attrs)) {
    if (!TAG_PATTERN.test(key)) throw new Error(`invalid xml attribute: ${key}`)
    parts.push(`${key}="${escapeXmlAttr(value)}"`)
  }
  return parts.join(' ')
}

/** Self-closing element (`<assistant … />`). */
export function selfClosing(tag: string, attrs: Readonly<Record<string, string>> = {}): string {
  const rendered = renderAttrs(attrs)
  return rendered === '' ? `<${tag} />` : `<${tag} ${rendered} />`
}
