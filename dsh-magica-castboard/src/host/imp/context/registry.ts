/**
 * Custom context registry (design §6.4).
 *
 * Plugins only return `ImpXmlNode` data; imp wraps it in `<imp_<label>_context_<id>>`, escapes it, limits depth, and truncates.
 *
 * Constraints (§6.4):
 * - At most 8 top-level nodes, depth ≤2, per-node text ≤200, total ≤800 (over-limit gets `truncated="true"`)
 * - `id` collision: a later registration overrides the earlier one and logs `context-overridden`
 * - `render` throws: skip that item and log `context-render-failed`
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
 * **Soft threshold** for total character count: exceeding it only logs a warn, **nothing is
 * dropped or truncated**.
 *
 * It used to trim on four axes (node count / depth / per-node size / total) and discard the
 * whole context when over budget. Group-chat context rendered at about 889 characters against
 * a budget of 800, so every group session silently lost that block — visible only as "a
 * context block is missing". What is injected and how long it is are the registering plugin's
 * concern; imp does not decide for it.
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

  /** Render all custom context for one assistant/channel, grouped into before / after and sorted within each. */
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
   * Wrap in `<imp_<label>_context_<id>>`.
   *
   * **No content trimming**: what is injected and how long it is are the registering plugin's
   * concern; imp does not decide for it. This only renders to XML (invalid nodes are skipped
   * with a reason logged) and logs a warn when the result is clearly long.
   *
   * The earlier four-way trim (node count / depth / per-node size / total) discarded the whole
   * group-chat context (~889 characters), so group sessions silently lost a block with no hint
   * of what truncated it.
   */
  private wrap(label: string, id: string, nodes: readonly ImpXmlNode[]): string | undefined {
    const tag = `imp_${safeLabel(label)}_context_${id.replace(/-/g, '_')}`
    const rendered: string[] = []
    for (const node of nodes) {
      try {
        rendered.push(renderNode(node))
      } catch (error) {
        // An invalid node (non-compliant tag / attribute name) is a plugin bug: skip it, but do not break the other nodes in the same item.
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
