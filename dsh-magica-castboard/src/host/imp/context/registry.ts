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
 * @module dsh-magica-castboard/host/imp/context/registry
 */
import { charLength, renderNode, type ImpXmlNode } from './xml.ts'
import { customContextSectionOf } from './sections.ts'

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

/**
 * 总字数的**软阈值**：超过只记一条 warn，**不丢内容、也不裁剪**。
 *
 * 原先按节点数 / 深度 / 单节点字数 / 总量四重裁剪，超了就把整条上下文丢掉。群聊上下文渲染后
 * 约 889 字、旧预算 800，于是每个群会话都静默少了这一段——现象上只表现为「少了一段上下文」。
 * 注入什么、多长，是注册插件的行为，imp 不替它决定。
 */
const TOTAL_WARN = 1600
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

  /**
   * 包一层 `<imp_<label>_context_<id>>`。
   *
   * **不做内容裁剪**：注入什么、多长，是注册插件的行为，imp 不替它决定。这里只做两件事：
   * 渲染成 XML（非法节点跳过并记原因），以及在明显偏长时留一条 warn。
   *
   * 之前按节点数 / 深度 / 单节点字数 / 总量四重裁剪，结果群聊上下文（约 889 字）被整条丢掉，
   * 群会话静默少一段——从现象上根本看不出是被谁截的。
   */
  private wrap(label: string, id: string, nodes: readonly ImpXmlNode[]): string | undefined {
    const tag = `imp_${safeLabel(label)}_context_${id.replace(/-/g, '_')}`
    const rendered: string[] = []
    for (const node of nodes) {
      try {
        rendered.push(renderNode(node))
      } catch (error) {
        // 非法节点（tag / 属性名不合规）是插件 bug：跳过它，别拖垮同一条里的其它节点。
        this.log?.('warn', 'context-node-invalid',
          `${id}: ${error instanceof Error ? error.message : String(error)}（跳过该节点）`)
      }
    }
    if (rendered.length === 0) return undefined
    const total = charLength(rendered.join('\n'))
    if (total > TOTAL_WARN) {
      this.log?.('warn', 'context-long',
        `${id}: ${String(total)} 字，超过建议值 ${String(TOTAL_WARN)}（仍完整注入）`)
    }
    return `<${tag}>\n${rendered.join('\n')}\n</${tag}>`
  }
}

function safeLabel(label: string): string {
  const cleaned = label.toLowerCase().replace(/[^a-z0-9_]/g, '_')
  return cleaned === '' ? 'app' : cleaned
}
