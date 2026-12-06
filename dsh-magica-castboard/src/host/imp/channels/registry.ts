/**
 * 自定义蒸馏通道与 persona 扩展块的注册表。
 *
 * 插件只给**数据**：通道的描述、目标路径、文档模板、以及两个渲染回调
 * （`renderProtocol` / `renderContext` 返回 `ImpXmlNode[]`，由 imp 统一转义）。
 *
 * @module dsh-magica-castboard/host/imp/channels/registry
 */
import { DEFAULT_CHANNELS } from '../notes/schema.ts'
import type { ImpChannelContext } from '@meiyukichan/dsh-magica-imp'
import { defaultChannels as defaultCuratorChannels, type CuratorChannel } from '../curator/schema.ts'
import { templateTagOf } from '../curator/context.ts'
import type { ImpXmlNode } from '../context/xml.ts'
import type { PersonaBlockView, PersonaChannelView } from '../context/persona-context.ts'

export interface ImpPersonaBlockContext {
  readonly appId: string
  readonly appName: string
  readonly label: string
  readonly libraryDir: string
}

export interface ImpPersonaBlockContent {
  readonly tag: string
  readonly attrs?: Readonly<Record<string, string>>
  readonly hint?: string
  readonly lines: readonly string[]
}

export interface ImpPersonaBlock {
  readonly id: string
  readonly labels: readonly string[]
  readonly order?: number
  readonly render: (ctx: ImpPersonaBlockContext) => ImpPersonaBlockContent | undefined
}

export interface ImpChannelSummary {
  readonly hint: string
  readonly entries: readonly { readonly name: string; readonly description: string }[]
}

export interface ImpDistillChannel {
  readonly id: string
  readonly labels: readonly string[]
  readonly label: { readonly zh: string; readonly en: string }
  /** 写入目标（相对助手根）；至少一个。 */
  readonly targets: readonly string[]
  readonly guidance: string
  readonly summary?: ImpChannelSummary
  /** 该通道的文档模板（注册时并入模板 JSON，加载后落 `scaffold/<id>/`）。 */
  readonly templates?: Readonly<Record<string, string>>
  readonly renderProtocol?: (input: ImpChannelContext) => readonly ImpXmlNode[] | undefined
  readonly renderContext?: (input: ImpChannelContext) => readonly ImpXmlNode[] | undefined
  readonly toolHint?: string
}

const ID = /^[a-z0-9][a-z0-9-]{0,31}$/
const TAG = /^[a-z][a-z0-9_]*$/
const MAX_TEMPLATE_FILES = 16
const MAX_TEMPLATE_BYTES = 32 * 1024
const MAX_SUMMARY_ENTRIES = 8

export type ChannelRegisterResult =
  | { ok: true; dispose: () => void }
  | { ok: false; error: string; detail?: string }

export class ChannelRegistry {
  private readonly channels = new Map<string, ImpDistillChannel>()
  private readonly blocks = new Map<string, ImpPersonaBlock>()
  private readonly listeners = new Set<() => void>()
  private readonly log: ((level: 'info' | 'warn', event: string, detail: string) => void) | undefined

  constructor(log?: (level: 'info' | 'warn', event: string, detail: string) => void) {
    this.log = log
  }

  /** 通道/扩展块变化时通知（装配层据此重建 `imp_note` 描述）。 */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private changed(): void {
    for (const listener of this.listeners) {
      try {
        listener()
      } catch {
        // 监听器失败不影响注册
      }
    }
  }

  registerChannel(channel: ImpDistillChannel): ChannelRegisterResult {
    const problem = validateChannel(channel, this.channels)
    if (problem !== undefined) return problem
    this.channels.set(channel.id, channel)
    this.changed()
    return {
      ok: true,
      dispose: () => {
        if (this.channels.get(channel.id) === channel) {
          this.channels.delete(channel.id)
          this.changed()
        }
      },
    }
  }

  registerPersonaBlock(block: ImpPersonaBlock): ChannelRegisterResult {
    if (!ID.test(block.id)) return { ok: false, error: 'invalid-block-id' }
    if (this.blocks.has(block.id)) return { ok: false, error: 'persona-block-taken' }
    if (block.labels.length === 0) return { ok: false, error: 'invalid-block-labels' }
    this.blocks.set(block.id, block)
    this.changed()
    return {
      ok: true,
      dispose: () => {
        if (this.blocks.get(block.id) === block) {
          this.blocks.delete(block.id)
          this.changed()
        }
      },
    }
  }

  /** 该 label 可用的**自定义**通道（按 id 排序）；内置三通道由 `curatorChannels` 单独拼。 */
  channelsFor(label: string): readonly ImpDistillChannel[] {
    const custom = [...this.channels.values()]
      .filter(channel => channel.labels.includes(label))
      .sort((a, b) => a.id.localeCompare(b.id))
    return custom
  }

  /** 馆长要处理的通道：默认三通道 + 全部已注册的自定义通道（由 labels 过滤）。 */
  curatorChannels(): readonly CuratorChannel[] {
    const custom = [...this.channels.values()].map(channel => ({
      id: channel.id,
      writes: channel.targets,
      guidance: channel.guidance,
      labels: channel.labels,
      // 透传每轮上下文扩展；输入换算成蒸馏侧认得的形状（app 三要素）。
      ...(channel.renderContext === undefined ? {} : {
        renderContext: (input: { appId: string; appName: string; cwd: string }) =>
          channel.renderContext?.({ app: { appId: input.appId, name: input.appName, libraryDir: input.cwd } }),
      }),
    })) satisfies readonly CuratorChannel[]
    return [...defaultCuratorChannels(), ...custom]
  }

  /** persona 扩展区里的通道摘要。 */
  summariesFor(ctx: ImpPersonaBlockContext): readonly PersonaChannelView[] {
    return this.channelsFor(ctx.label)
      .filter(channel => channel.summary !== undefined)
      .map(channel => ({
        name: channel.id,
        path: `${channel.id}\\`,
        hint: channel.summary?.hint ?? '',
        entries: (channel.summary?.entries ?? []).slice(0, MAX_SUMMARY_ENTRIES),
      }))
  }

  /** persona 扩展区里的插件块（按 order，同 order 按 id）。 */
  blocksFor(ctx: ImpPersonaBlockContext): readonly PersonaBlockView[] {
    return [...this.blocks.values()]
      .filter(block => block.labels.includes(ctx.label))
      .sort((a, b) => (a.order ?? 100) - (b.order ?? 100) || a.id.localeCompare(b.id))
      .flatMap(block => {
        try {
          const content = block.render(ctx)
          if (content === undefined) return []
          if (!TAG.test(content.tag)) return []
          return [{ tag: content.tag, attrs: content.attrs, hint: content.hint, lines: content.lines }]
        } catch (error) {
          this.log?.('warn', 'persona-block-failed', `${block.id}/${ctx.appId}: ${errorText(error)}`)
          return []
        }
      })
  }

  /**
   * protocol 的扩展节点（插在 `</relay>` 之后）。
   *
   * `label` 只用来挑出适用于该模板的通道；传给插件的 `ctx` 是契约里的 `ImpChannelContext`
   * （`{ app }`），插件不需要知道 label。
   */
  protocolExtras(label: string, ctx: ImpChannelContext): readonly ImpXmlNode[] {
    return this.channelsFor(label).flatMap(channel => {
      try {
        return channel.renderProtocol?.(ctx) ?? []
      } catch (error) {
        this.log?.('warn', 'channel-context-failed', `${channel.id}: ${errorText(error)}`)
        return []
      }
    })
  }

  /** 每轮上下文扩展（由馆长拼在标准字段之后）。 */
  contextExtras(channelId: string, ctx: ImpChannelContext): readonly ImpXmlNode[] {
    const channel = this.channels.get(channelId)
    if (channel === undefined) return []
    try {
      return channel.renderContext?.(ctx) ?? []
    } catch (error) {
      this.log?.('warn', 'channel-context-failed', `${channel.id}: ${errorText(error)}`)
      return []
    }
  }

  /** `imp_note` 描述里的通道行。 */
  toolLines(): readonly string[] {
    return [...this.channels.values()]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map(channel => `- ${channel.id} (${channel.label.zh}): ${channel.toolHint ?? channel.guidance.slice(0, 80)}`)
  }

  /** 通道是否存在且适用于这个 label。 */
  allows(channel: string, label: string): boolean {
    if ((DEFAULT_CHANNELS as readonly string[]).includes(channel)) return true
    return this.channels.get(channel)?.labels.includes(label) ?? false
  }

  get size(): number {
    return this.channels.size
  }

  /** 全部已注册通道（注册表导出/诊断用）。 */
  all(): readonly ImpDistillChannel[] {
    return [...this.channels.values()].sort((a, b) => a.id.localeCompare(b.id))
  }
}

function validateChannel(
  channel: ImpDistillChannel,
  existing: Map<string, ImpDistillChannel>,
): { ok: false; error: string; detail?: string } | undefined {
  if (!ID.test(channel.id)) return { ok: false, error: 'invalid-channel-id' }
  if ((DEFAULT_CHANNELS as readonly string[]).includes(channel.id)) return { ok: false, error: 'channel-id-taken', detail: 'reserved' }
  if (existing.has(channel.id)) return { ok: false, error: 'channel-id-taken' }
  if (channel.labels.length === 0) return { ok: false, error: 'invalid-channel-labels' }
  if (channel.targets.length === 0) return { ok: false, error: 'channel-targets-empty' }
  for (const target of channel.targets) {
    if (target === '' || target.includes('..') || target.startsWith('/') || target.startsWith('\\')) {
      return { ok: false, error: 'invalid-channel-target' }
    }
  }
  if (channel.guidance.trim() === '') return { ok: false, error: 'invalid-channel-guidance' }
  const templates = channel.templates ?? {}
  const entries = Object.entries(templates)
  if (entries.length > MAX_TEMPLATE_FILES) return { ok: false, error: 'invalid-channel-templates', detail: 'too many files' }
  // `<templates>` 的元素名由文件名推导（与内置通道同构）；推导撞名会让两个文件抢同一个标签。
  const tags = new Set<string>()
  for (const [path, content] of entries) {
    if (!safePath(path)) return { ok: false, error: 'invalid-channel-templates', detail: path }
    if (Buffer.byteLength(content, 'utf8') > MAX_TEMPLATE_BYTES) {
      return { ok: false, error: 'invalid-channel-templates', detail: `${path} too large` }
    }
    const tag = templateTagOf(path)
    if (!TAG.test(tag)) return { ok: false, error: 'invalid-channel-templates', detail: `bad tag: ${path}` }
    if (tags.has(tag)) return { ok: false, error: 'invalid-channel-templates', detail: `tag collision: ${tag}` }
    tags.add(tag)
  }
  if (channel.summary !== undefined && channel.summary.entries.length > MAX_SUMMARY_ENTRIES) {
    return { ok: false, error: 'invalid-channel-summary' }
  }
  return undefined
}

function safePath(path: string): boolean {
  if (path === '' || path.startsWith('/') || path.includes('\\') || path.includes('..')) return false
  return /^[A-Za-z0-9._/-]+$/.test(path)
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
