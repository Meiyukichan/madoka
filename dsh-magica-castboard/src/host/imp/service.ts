/**
 * imp's host service: config, logging, registries.
 *
 * Later stages attach TrackRegistry / message router / interaction bridge / curator here.
 *
 * @module dsh-magica-castboard/host/imp/service
 */
import type { EventLogger } from '@meiyukichan/dsh-magica-spellbook'

import type { ResolvedConfig } from './config.ts'
import { AppRegistry } from './apps/registry.ts'
import { ChannelRegistry, type ImpDistillChannel, type ImpPersonaBlock } from './channels/registry.ts'
import { IntegrationRegistry } from './integrations/registry.ts'
import { ContextRegistry } from './context/registry.ts'
import { IssueProjection } from './issues/projection.ts'
import type { InteractionBridge } from './interactions/bridge.ts'
import { MessageRouter } from './messages/router.ts'
import type { MessageGateway } from './messages/types.ts'
import { writeChannelTemplates } from './scaffold.ts'
import { scaffoldDir } from './storage/paths.ts'
import { TemplateRegistry } from './templates/registry.ts'
import { TrackRegistry } from './tracks/registry.ts'

export interface ImpStatus {
  readonly ready: boolean
  readonly root: string
  readonly templates: number
  readonly apps: number
  readonly tracks: number
  readonly queued: number
}

export class ImpService {
  readonly config: ResolvedConfig
  readonly templates: TemplateRegistry
  readonly apps: AppRegistry
  readonly tracks: TrackRegistry
  readonly messages: MessageRouter
  readonly channels: ChannelRegistry
  readonly integrations: IntegrationRegistry
  readonly contexts: ContextRegistry
  /** Projection exists only after the shared-library client is connected. */
  projection: IssueProjection | undefined
  /** Interaction bridge (approvals / questions); integration plugins hook cards via `onInteraction(label, deliver)`. */
  interactions: InteractionBridge | undefined
  private ready = false
  private readonly log: EventLogger

  constructor(config: ResolvedConfig, log: EventLogger) {
    this.config = config
    this.log = log
    const write = (level: 'info' | 'warn', event: string, detail: string): void => {
      log.logEvent(level, event, detail)
    }
    this.templates = new TemplateRegistry({ root: config.root, log: write })
    this.apps = new AppRegistry({ root: config.root, templates: this.templates, log: write })
    this.tracks = new TrackRegistry({
      root: config.root,
      apps: this.apps,
      device: () => this.config.device,
      log: write,
    })
    this.messages = new MessageRouter({
      apps: this.apps,
      tracks: this.tracks,
      maxAttachments: config.maxAttachments,
      log: write,
    })
    this.channels = new ChannelRegistry(write)
    this.integrations = new IntegrationRegistry()
    this.contexts = new ContextRegistry(write)
  }

  /** Integration plugins register custom channels; returns an unregister function (throws on failure so plugin startup surfaces the problem). */
  readonly distillChannels = {
    register: (channel: ImpDistillChannel): (() => void) => {
      const result = this.channels.registerChannel(channel)
      if (!result.ok) throw new Error(`${result.error}${result.detail === undefined ? '' : `: ${result.detail}`}`)
      // Library-file templates land in `scaffold/<id>/`: copied into `partner/<appId>/` when creating an assistant.
      // Unregistering does **not delete** these files, consistent with scaffold's existing "do not delete extra files" policy.
      if (channel.templates !== undefined) {
        const synced = writeChannelTemplates(scaffoldDir(this.config.root), channel.id, channel.templates)
        if (synced.written > 0) {
          this.log.logEvent('info', 'channel-templates-written', `${channel.id}: ${String(synced.written)} 个文件`)
        }
      }
      return result.dispose
    },
    list: () => this.channels.all(),
  }

  /** Integration plugins register persona extension blocks. */
  readonly personaBlocks = {
    register: (block: ImpPersonaBlock): (() => void) => {
      const result = this.channels.registerPersonaBlock(block)
      if (!result.ok) throw new Error(`${result.error}`)
      return result.dispose
    },
  }

  /** Assemble the shared-library client: issue submit / comments / attachments, set in all three places at once. */
  useGateway(gateway: MessageGateway): void {
    this.tracks.setGateway(gateway)
    this.messages.setGateway(gateway)
    this.projection = new IssueProjection({
      root: this.config.root,
      apps: this.apps,
      tracks: this.tracks,
      gateway,
      log: (level, event, detail) => { this.log.logEvent(level, event, detail) },
    })
  }

  markReady(): void {
    this.ready = true
    const apps = this.apps.list()
    const tracks = apps.reduce((sum, app) => sum + this.tracks.tracksOf(app.appId).length, 0)
    this.log.logEvent('info', 'imp-ready',
      `root=${this.config.root} templates=${String(this.templates.list().length)} apps=${String(apps.length)} tracks=${String(tracks)}`)
  }

  /** Called after assembly: degrade when optional services are missing and log `imp-degraded` (§6 log list). */
  reportDegraded(missing: readonly string[]): void {
    if (missing.length === 0) return
    this.log.logEvent('warn', 'imp-degraded', `缺少可选服务: ${missing.join(', ')}`)
  }

  status(): ImpStatus {
    const apps = this.apps.list()
    const tracks = apps.reduce((sum, app) => sum + this.tracks.tracksOf(app.appId).length, 0)
    return {
      ready: this.ready,
      root: this.config.root,
      templates: this.templates.list().length,
      apps: apps.length,
      tracks,
      queued: 0,
    }
  }
}
