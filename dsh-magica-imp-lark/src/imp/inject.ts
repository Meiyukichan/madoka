/**
 * after 上下文的注入辅助：section 名、宿主消息体、注入器。
 *
 * 与 imp 的约定保持一致（`SECTION_ORDER.after = 140`、`customContextSectionOf`），
 * 消息体采用 0.2 的 v4 源格式：`{ id, role, content, source:{ kind, form:'snapshot', sections } }`。
 *
 * @module dsh-magica-imp-lark/imp/inject
 */
import { randomUUID } from 'node:crypto'

import { buildLarkContext, type LarkXmlNode } from './context.ts'

export const LARK_AFTER_ORDER = 140
export const LARK_PLUGIN_NAME = '@meiyukichan/dsh-magica-imp-lark'

export function larkContextSection(id: 'dm' | 'group', label = 'lark'): string {
  return `imp-${label}-context-${id}`
}

/** 把 XML 节点渲染成纯文本（与 imp renderNode 的输出风格一致）。 */
export function renderNodes(nodes: readonly LarkXmlNode[]): string {
  return nodes.map(node => {
    const attrs = Object.entries(node.attrs ?? {})
      .map(([key, value]) => ` ${key}="${value.replace(/"/g, '&quot;')}"`)
      .join('')
    if (node.lines !== undefined && node.lines.length > 0) {
      return `<${node.tag}${attrs}>\n${node.lines.map(line => `- ${line}`).join('\n')}\n</${node.tag}>`
    }
    return `<${node.tag}${attrs}>${node.text ?? ''}</${node.tag}>`
  }).join('\n')
}

export interface HostContextMessage {
  readonly id: string
  readonly role: 'user'
  readonly content: readonly { readonly type: 'text'; readonly text: string }[]
  readonly source: {
    readonly kind: string
    readonly form: 'snapshot'
    readonly sections: readonly { readonly name: string; readonly text: string }[]
  }
}

/** 生成一条宿主可直接 inject 的上下文消息。 */
export function buildContextMessage(input: { sectionId: 'dm' | 'group'; label?: string; nodes: readonly LarkXmlNode[] }): HostContextMessage {
  const kind = larkContextSection(input.sectionId, input.label ?? 'lark')
  const text = renderNodes(input.nodes)
  return {
    id: `msg-${randomUUID()}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind, form: 'snapshot', sections: [{ name: kind, text }] },
  }
}

export interface AgentsFace {
  get(sessionId: string): { inject(message: unknown): void } | undefined
}

export interface LarkChatLike {
  readonly chatId: string
  readonly chatType: 'p2p' | 'group'
  readonly label: string
  readonly userName?: string
  readonly userId?: string
}

export interface ContextInjectorOptions {
  readonly agents: AgentsFace
  readonly resolveSession: (trackId: string) => Promise<{ sessionId: string } | undefined>
  readonly chatOfTrack: (trackId: string) => LarkChatLike | undefined
  readonly label?: string
  readonly log?: (level: 'info' | 'warn', event: string, detail: string) => void
}

export class ContextInjector {
  private readonly options: ContextInjectorOptions
  private readonly injected = new Set<string>()

  constructor(options: ContextInjectorOptions) {
    this.options = options
  }

  /** 注入一次；同一 session+section 只注入一次（压缩后由调用方 clear）。 */
  async injectForTrack(trackId: string): Promise<boolean> {
    const chat = this.options.chatOfTrack(trackId)
    if (chat === undefined) return false
    const resolved = await this.options.resolveSession(trackId)
    if (resolved === undefined) return false
    const sectionId = chat.chatType === 'group' ? 'group' : 'dm'
    const key = `${resolved.sessionId}|${sectionId}`
    if (this.injected.has(key)) return false
    const agent = this.options.agents.get(resolved.sessionId)
    if (agent === undefined) return false
    const message = buildContextMessage({
      sectionId,
      ...(this.options.label === undefined ? {} : { label: this.options.label }),
      nodes: buildLarkContext(chat),
    })
    agent.inject(message)
    this.injected.add(key)
    this.options.log?.('info', 'lark-context-injected', `${chat.chatId} ${sectionId}`)
    return true
  }

  /** 压缩后调用，允许重投。 */
  clear(sessionId?: string): void {
    if (sessionId === undefined) {
      this.injected.clear()
      return
    }
    for (const key of this.injected) {
      if (key.startsWith(`${sessionId}|`)) this.injected.delete(key)
    }
  }
}
