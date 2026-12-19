/**
 * Registry for custom distillation channels and persona extension blocks.
 *
 * Plugins only supply **data**: channel description, target paths, document templates, and two
 * render callbacks (`renderProtocol` / `renderContext` return `ImpXmlNode[]`; imp escapes
 * uniformly).
 *
 * @module dsh-magica-castboard/host/imp/channels/registry
 */
import { DEFAULT_CHANNELS } from '../notes/schema.ts'
import type { ImpChannelContext, ImpChannelSummary, ImpDistillChannel } from '@meiyukichan/dsh-magica-imp'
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

/** Channel types come from the contract package: plugin-registered and package-registered channels must share one shape. */
export type { ImpChannelSummary, ImpDistillChannel }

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

  /** Notifies on channel/extension-block changes (the assembly layer rebuilds the `imp_note` description). */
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
        // A failing listener does not affect registration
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

  /** **Custom** channels available for this label (sorted by id); the three built-in channels are assembled separately by `curatorChannels`. */
  channelsFor(label: string): readonly ImpDistillChannel[] {
    const custom = [...this.channels.values()]
      .filter(channel => channel.labels.includes(label))
      .sort((a, b) => a.id.localeCompare(b.id))
    return custom
  }

  /** Channels the curator handles: the three defaults + all registered custom channels (filtered by labels). */
  curatorChannels(): readonly CuratorChannel[] {
    const custom = [...this.channels.values()].map(channel => ({
      id: channel.id,
      writes: channel.targets,
      guidance: channel.guidance,
      labels: channel.labels,
      // Pass through the per-turn context extension; convert input to the shape the distillation side knows (app's three fields).
      ...(channel.renderContext === undefined ? {} : {
        renderContext: (input: { appId: string; appName: string; cwd: string }) =>
          channel.renderContext?.({ app: { appId: input.appId, name: input.appName, libraryDir: input.cwd } }),
      }),
    })) satisfies readonly CuratorChannel[]
    return [...defaultCuratorChannels(), ...custom]
  }

  /** Channel summaries in the persona extension area. */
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

  /** Plugin blocks in the persona extension area (by order, then id). */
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
   * Extension nodes for protocol (inserted after `</relay>`).
   *
   * `label` only selects channels applicable to that template; the `ctx` passed to plugins is
   * the contract's `ImpChannelContext` (`{ app }`), so plugins do not need to know the label.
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

  /**
   * Per-turn context extension nodes for the channel.
   *
   * The curator passes `renderContext` through directly via `curatorChannels()` (it needs
   * `writes` / `guidance` too), so there is no production caller here — it is kept so the
   * registry can answer "what are this channel's extension nodes" on its own.
   */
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

  /** Channel lines in the `imp_note` description. */
  toolLines(): readonly string[] {
    return [...this.channels.values()]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map(channel => `- ${channel.id} (${channel.label.zh}): ${channel.toolHint ?? channel.guidance.slice(0, 80)}`)
  }

  /** Whether the channel exists and applies to this label. */
  allows(channel: string, label: string): boolean {
    if ((DEFAULT_CHANNELS as readonly string[]).includes(channel)) return true
    return this.channels.get(channel)?.labels.includes(label) ?? false
  }

  get size(): number {
    return this.channels.size
  }

  /** All registered channels (for registry export/diagnostics). */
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
  // `<templates>` element names are derived from filenames (isomorphic to built-in channels); a derived-name collision lets two files claim the same tag.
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
