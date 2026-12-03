/**
 * 自定义上下文注册表（设计 §6.4）。
 *
 * 插件只返回 `ImpXmlNode` 数据；imp 负责包 `<imp_<label>_context_<id>>`、转义、限深与截断。
 *
 * 约束（§6.4）：
 * - 顶层节点 ≤8、深度 ≤2、单节点文本 ≤200、合计 ≤800（超出标 `truncated="true"`）
 * - `id` 冲突：后注册覆盖前一个，记 `context-overridden`
 * - `render` 抛错：跳过该条，记 `context-render-failed`
 *
 * @module dsh-magica-imp/host/context/registry
 */
import { charLength, escapeXmlAttr, renderNode, truncateText, type ImpXmlNode } from './xml.ts'
import { customContextSectionOf, SECTION_ORDER } from './sections.ts'

export interface ImpContextInput {
  readonly app: { readonly appId: string; readonly name: string; readonly templateId: string; readonly libraryDir: string }
  readonly track: { readonly trackId: string; readonly label: string; readonly issueId?: string }
  readonly issueId: string
  readonly now: number
}

export interface ImpContextRegistration {
  readonly id: string
  readonly position?: 'before' | 'after'
  readonly order?: number
  readonly name?: string
  readonly templates?: readonly string[]
  readonly render: (input: ImpContextInput) => readonly ImpXmlNode[] | undefined
}

export interface RenderedContext {
  readonly id: string
  readonly name: string
  readonly text: string
}

const MAX_NODES = 8
const MAX_DEPTH = 2
const MAX_NODE_TEXT = 200
const MAX_TOTAL = 800
const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/

export class ContextRegistry {
  private readonly items = new Map<string, ImpContextRegistration>()
  private readonly log?: (level: 'info' | 'warn', event: string, detail: string) => void

  constructor(log?: (level: 'info' | 'warn', event: string, detail: string) => void) {
    this.log = log
  }

  register(registration: ImpContextRegistration): () => void {
    if (!ID_PATTERN.test(registration.id)) {
      throw new Error(`invalid context id: ${registration.id}`)
    }
    if (this.items.has(registration.id)) {
      this.log?.('info', 'context-overridden', registration.id)
    }
    this.items.set(registration.id, registration)
    return () => {
      if (this.items.get(registration.id) === registration) this.items.delete(registration.id)
    }
  }

  list(): readonly ImpContextRegistration[] {
    return [...this.items.values()]
  }

  /** 渲染某个助手/频道的全部自定义上下文，按 before / after 分组并各自排序。 */
  renderFor(input: ImpContextInput, label: string): { before: RenderedContext[]; after: RenderedContext[] } {
    const before: RenderedContext[] = []
    const after: RenderedContext[] = []
    for (const registration of this.items.values()) {
      if (registration.templates !== undefined && !registration.templates.includes(input.app.templateId)) continue
      let nodes: readonly ImpXmlNode[] | undefined
      try {
        nodes = registration.render(input)
      } catch (error) {
        this.log?.('warn', 'context-render-failed', `${registration.id}: ${error instanceof Error ? error.message : String(error)}`)
        continue
      }
      if (nodes === undefined || nodes.length === 0) continue
      const text = this.wrap(label, registration.id, nodes)
      if (text === undefined) continue
      const name = registration.name ?? customContextSectionOf(label, registration.id)
      const rendered = { id: registration.id, name, text }
      if (registration.position === 'before') before.push(rendered)
      else after.push(rendered)
    }
    const byOrder = (a: RenderedContext, b: RenderedContext): number => {
      const left = this.items.get(a.id)?.order ?? 100
      const right = this.items.get(b.id)?.order ?? 100
      return left - right
    }
    return { before: before.sort(byOrder), after: after.sort(byOrder) }
  }

  /** 包一层 `<imp_<label>_context_<id>>`，并做节点数/深度/文本/总量约束。 */
  private wrap(label: string, id: string, nodes: readonly ImpXmlNode[]): string | undefined {
    const tag = `imp_${safeLabel(label)}_context_${id.replace(/-/g, '_')}`
    const rendered: string[] = []
    let total = 0
    let clipped = nodes.length > MAX_NODES
    for (const node of nodes.slice(0, MAX_NODES)) {
      const result = clipNode(node, 1)
      if (result.clipped) clipped = true
      const xml = renderNode(result.node)
      const size = charLength(xml)
      // 超预算就连同这个节点一起丢：宁缺勿溢出，并标 truncated。
      if (total + size > MAX_TOTAL) {
        clipped = true
        break
      }
      total += size
      rendered.push(xml)
    }
    if (rendered.length === 0) return undefined
    if (clipped) {
      this.log?.('info', 'context-truncated', `${id}: ${String(total)} 字 / ${String(rendered.length)} 节点`)
    }
    const attrs = clipped ? ' truncated="true"' : ''
    return `<${tag}${attrs}>\n${rendered.join('\n')}\n</${tag}>`
  }
}

function safeLabel(label: string): string {
  const cleaned = label.toLowerCase().replace(/[^a-z0-9_]/g, '_')
  return cleaned === '' ? 'app' : cleaned
}

function clipNode(node: ImpXmlNode, depth: number): { node: ImpXmlNode; clipped: boolean } {
  if (depth > MAX_DEPTH) return { node: { tag: 'note', text: '' }, clipped: true }
  const text = node.text === undefined ? undefined : truncateText(node.text, MAX_NODE_TEXT)
  const lines = node.lines?.map(line => truncateText(line, MAX_NODE_TEXT))
  let clipped = text?.truncated === true || (lines ?? []).some(line => line.truncated)
  const children = node.children?.map(child => {
    const result = clipNode(child, depth + 1)
    if (result.clipped) clipped = true
    return result.node
  })
  return {
    clipped,
    node: {
      tag: node.tag,
      ...(node.attrs === undefined ? {} : { attrs: node.attrs }),
      ...(text === undefined ? {} : { text: text.text }),
      ...(lines === undefined ? {} : { lines: lines.map(line => line.text) }),
      ...(children === undefined ? {} : { children }),
    },
  }
}

/** `before` + persona + protocol + `after` 的最终注入顺序（§6.2 表）。 */
export const CONTEXT_POSITION_ORDER = {
  before: SECTION_ORDER.before,
  persona: SECTION_ORDER.persona,
  protocol: SECTION_ORDER.protocol,
  after: SECTION_ORDER.after,
} as const

export { escapeXmlAttr }
