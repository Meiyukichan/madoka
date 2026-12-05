/**
 * XML 转义、字数截断与"数据节点 → 子 XML"的统一渲染。
 *
 * 所有子 XML 都从这里出去：**builder 内部不手写转义**，插件也只给数据（`ImpXmlNode`），
 * 标签名与属性名走 `^[a-z][a-z0-9_]*$`。
 *
 * @module dsh-magica-castboard/host/imp/context/xml
 */
export const TAG_PATTERN = /^[a-z][a-z0-9_]*$/

/** 按码点计字（中文 1 字 = 1，emoji 也算 1）。 */
export function charLength(text: string): number {
  return [...text].length
}

/** 截到 `max` 个码点；返回是否截断。 */
export function truncateText(text: string, max: number): { text: string; truncated: boolean } {
  if (max <= 0) return { text: '', truncated: text.length > 0 }
  const chars = [...text]
  if (chars.length <= max) return { text, truncated: false }
  return { text: chars.slice(0, max).join(''), truncated: true }
}

/** 文本转义：`& < >`。 */
export function escapeXml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** 属性转义：在文本转义基础上再加 `"`。 */
export function escapeXmlAttr(text: string): string {
  return escapeXml(text).replace(/"/g, '&quot;')
}

/** 渲染单元：`text` / `lines` / `children` 三选一。 */
export interface ImpXmlNode {
  readonly tag: string
  readonly attrs?: Readonly<Record<string, string>>
  readonly text?: string
  readonly lines?: readonly string[]
  readonly children?: readonly ImpXmlNode[]
}

/**
 * 把一个节点渲染成单根 XML。非法标签抛错（由调用方转成 warn 并跳过该条）。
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

/** 渲染属性表；键做同样的合法性校验。 */
export function renderAttrs(attrs: Readonly<Record<string, string>> | undefined): string {
  if (attrs === undefined) return ''
  const parts: string[] = []
  for (const [key, value] of Object.entries(attrs)) {
    if (!TAG_PATTERN.test(key)) throw new Error(`invalid xml attribute: ${key}`)
    parts.push(`${key}="${escapeXmlAttr(value)}"`)
  }
  return parts.join(' ')
}

/** 自闭合元素（`<assistant … />`）。 */
export function selfClosing(tag: string, attrs: Readonly<Record<string, string>> = {}): string {
  const rendered = renderAttrs(attrs)
  return rendered === '' ? `<${tag} />` : `<${tag} ${rendered} />`
}
