/**
 * 装配：把注册表、上下文投递、工具、会话发现与馆长接起来。
 *
 * 所有副作用都收口在返回句柄的 `dispose()` 里（`ctx.effect` 在入口包一层）。
 * `wrapTool` 由入口注入——只有入口需要 import `@deepseek-ai/dsh-tools`，
 * 这样装配层与单测都不必拖 10 个基线 peer。
 *
 * @module dsh-magica-imp/host/assembly
 */
import { join } from 'node:path'

import type { EventLogger } from '@meiyukichan/dsh-magica-spellbook'

import type { ResolvedConfig } from './config.ts'
import { installContextDelivery, type ContextDeliveryHandle } from './context/delivery.ts'
import { buildPersonaXml } from './context/persona-context.ts'
import { loadPersonaContext, readDisciplineRules } from './context/persona-source.ts'
import { buildProtocolXml } from './context/protocol-context.ts'
import { personaSectionOf, protocolSectionOf } from './context/sections.ts'
import { Curator, type TickSummary } from './curator/service.ts'
import { CuratorSessionRunner } from './curator/session-runner.ts'
import { defaultChannels, type CuratorChannel } from './curator/schema.ts'
import { InteractionBridge, type InteractionClient } from './interactions/bridge.ts'
import { createHttpInteractionClient } from './interactions/client.ts'
import {
  createPreferringInteractionClient,
  createServiceInteractionClient,
  type CastboardInteractionsFace,
  type InteractionSource,
} from './interactions/service-client.ts'
import { appendNote } from './notes/queue.ts'
import { LinkWatcher } from './sessions/watcher.ts'
import { SessionRegistry } from './sessions/registry.ts'
import { castboardLinkFile, partnerRoot } from './storage/paths.ts'
import { ImpService } from './service.ts'
import { isStaleIssue } from './tracks/schema.ts'
import { buildImpNoteSpec, type ImpNoteSpec } from './tools/imp-note.ts'
import { buildImpResponseSpec, type ImpResponseSpec } from './tools/imp-response.ts'

export type ToolSpec = ImpResponseSpec | ImpNoteSpec

/** castboard 在本进程 web 服务上的挂载前缀（`dsh-magica-castboard` 写死的常量）。 */
export const CASTBOARD_BASE_PATH = '/api/castboard'

/**
 * 交互接口的默认 base URL：固定路径 + 本机 web 服务的 origin。
 * 取 `webServer.getOrigin()`（同进程，端口就是用户实际访问的那个），退化时用 `DSH_WEB_URL`。
 *//**
 * 取 castboard 提供的进程内交互面；没有就是 undefined（退回 HTTP）。
 */
export function castboardClientOf(ctx: unknown): ReturnType<typeof createServiceInteractionClient> | undefined {
  const face = ctx as { get?: (name: string) => unknown } | undefined
  try {
    const service = face?.get?.('castboard') as CastboardInteractionsFace | undefined
    const interactions = service?.interactions
    if (interactions === undefined) return undefined
    if (typeof interactions.list !== 'function') return undefined
    return createServiceInteractionClient(interactions)
  } catch {
    return undefined
  }
}

export function defaultInteractionBase(ctx: unknown): string | undefined {  const face = ctx as { get?: (name: string) => unknown } | undefined
  try {
    const server = face?.get?.('webServer') as { getOrigin?: () => string } | undefined
    const origin = server?.getOrigin?.()
    if (typeof origin === 'string' && origin !== '') return `${origin.replace(/\/+$/, '')}${CASTBOARD_BASE_PATH}`
  } catch {
    // 还没 listen：退化到环境变量
  }
  const fromEnv = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.['DSH_WEB_URL']
  return fromEnv === undefined || fromEnv === '' ? undefined : `${fromEnv.replace(/\/+$/, '')}${CASTBOARD_BASE_PATH}`
}

export interface AssemblyOptions {
  readonly ctx: unknown
  readonly config: ResolvedConfig
  readonly log: EventLogger
  /** 把纯规格包成 DSH 工具；入口注入，测试可用恒等函数。 */
  readonly wrapTool?: (spec: ToolSpec) => unknown
  /** 注册工具；缺省走 `ctx.tools.register`。 */
  readonly registerTool?: (tool: unknown) => void
  readonly setTimer?: (run: () => void | Promise<void>, ms: number) => unknown
  readonly clearTimer?: (handle: unknown) => void
  readonly channels?: readonly CuratorChannel[]
  /** 关掉馆长（测试或只读装配）。 */
  readonly curator?: boolean
  /** 交互轮询客户端；不传就不轮询（测试或未启用交互时）。 */
  readonly interactionClient?: InteractionClient
}

export interface AssemblyHandle {
  readonly service: ImpService
  readonly sessions: SessionRegistry
  /** 交互桥；没传 client 时为 undefined。 */
  readonly interactions?: InteractionBridge
  /** 触发器：关系表轮询 + 馆长定时器 + 交互轮询。 */
  start(): void
  /** 一次会话发现（测试直接调）。 */
  pollSessions(): ReturnType<LinkWatcher['poll']>
  /** 一次馆长（测试直接调）。 */
  tickCurator(): Promise<TickSummary>
  dispose(): void
}

export function assemble(options: AssemblyOptions): AssemblyHandle {
  const { config, log } = options
  const service = new ImpService(config, log)
  service.apps.ready()
  service.tracks.ready()

  const sessions = new SessionRegistry({
    apps: service.apps,
    templates: service.templates,
    tracks: service.tracks,
  })
  // §4.4 条件 3：issue 的会话没了就换单。
  service.tracks.setSessionOf(issueId => sessions.sessionOf(issueId))
  // §7.2：`sessionId → 助手频道` 的解析也归 imp（接入插件不必自己查关系表）。
  service.messages.setSessionResolver(sessionId => sessions.resolve(sessionId))
  // §7.1：出向/附件回调都按模板 label 注册，一个平台一份。
  service.messages.setLabelOf(appId => {
    const app = service.apps.get(appId)
    return app === undefined ? undefined : service.templates.get(app.templateId)?.label
  })

  const delivery: ContextDeliveryHandle = installContextDelivery({
    ctx: options.ctx,
    isOurs: sessionId => sessions.isOurs(sessionId),
    build: sessionId => buildSessionContext(service, sessions, sessionId),
    log: (level, event, detail) => { log.logEvent(level, event, detail) },
  })

  const watcher = new LinkWatcher({
    file: castboardLinkFile(config.root),
    registry: sessions,
    issueIds: () => service.tracks.allIssueIds(),
    log: (level, event, detail) => { log.logEvent(level, event, detail) },
    ...(options.setTimer === undefined ? {} : { setTimer: options.setTimer }),
    ...(options.clearTimer === undefined ? {} : { clearTimer: options.clearTimer }),
  })

  const channels = service.channels.curatorChannels()
  const runner = new CuratorSessionRunner({
    ctx: options.ctx,
    cwd: partnerRoot(config.root),
    protocolText: buildCuratorProtocol(),
    scaffoldDir: join(config.root, 'scaffold'),
    ...(config.curatorModel === undefined ? {} : { model: parseModel(config.curatorModel) }),
    log: (level, event, detail) => { log.logEvent(level, event, detail) },
    onCompacted: () => { void runner.drop() },
  })
  const curator = new Curator({
    root: config.root,
    apps: service.apps,
    templates: service.templates,
    channels,
    runner,
    log: (level, event, detail) => { log.logEvent(level, event, detail) },
  })

  registerTools(options, service, sessions, log)

  // 通道/扩展块变化 → 重建 `imp_note` 描述（旧注册先撤）
  let toolDisposers: Array<() => void> = []
  const rebuildTools = (): void => {
    for (const dispose of toolDisposers.splice(0)) {
      try {
        dispose()
      } catch {
        // 已卸载
      }
    }
    toolDisposers = registerTools(options, service, sessions, log)
    log.logEvent('info', 'imp-note-rebuilt', `channels=${String(service.channels.size)}`)
  }
  const offChannels = service.channels.onChange(rebuildTools)

  // 交互端点路径是固定的（castboard 的挂载前缀 + `/magica/*`），origin 取本进程自己的 web 服务，
  // 所以正常部署不需要任何配置；`interactionBaseUrl` 只作为覆盖（换端口/换实现时用）。
  const interactionBase = config.interactionBaseUrl ?? defaultInteractionBase(options.ctx)

  // §7.6：优先用 castboard 暴露的 Cordis 服务（同进程，无端口无鉴权）；宿主没提供时才退回 HTTP。
  const httpInteractions = interactionBase === undefined ? undefined : createHttpInteractionClient({ baseUrl: interactionBase })
  const interactionsClient = options.interactionClient
    ?? createPreferringInteractionClient({
        service: () => castboardClientOf(options.ctx),
        ...(httpInteractions === undefined ? {} : { fallback: httpInteractions }),
        onChange: (source: InteractionSource) => log.logEvent('info', 'interaction-source', source),
      })
  const interactions = interactionsClient === undefined
    ? undefined
    : new InteractionBridge({
        client: interactionsClient,
        sessions,
        log: (level, event, detail) => { log.logEvent(level, event, detail) },
      })

  let curatorTimer: unknown
  let interactionTimer: unknown
  let projectionTimer: unknown
  const setTimer = options.setTimer ?? ((run, ms) => setTimeout(() => { void run() }, ms))
  const clearTimer = options.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>))

  return {
    service,
    sessions,
    ...(interactions === undefined ? {} : { interactions }),
    start() {
      watcher.start()
      if (options.curator !== false) {
        curatorTimer = setTimer(() => {
          void curator.tick().catch(error => {
            log.logEvent('warn', 'curator-tick-failed', error instanceof Error ? error.message : String(error))
          })
        }, config.distillIntervalMs)
      }
      if (interactions !== undefined) {
        interactionTimer = setTimer(() => {
          void interactions.poll().catch(error => {
            log.logEvent('warn', 'interaction-poll-failed', error instanceof Error ? error.message : String(error))
          })
        }, config.interactionPollMs)
      }
      if (service.projection !== undefined) {
        projectionTimer = setTimer(() => {
          void service.projection?.tick().catch(error => {
            log.logEvent('warn', 'issues-projection-failed', error instanceof Error ? error.message : String(error))
          })
        }, config.projectionIntervalMs)
      }
    },
    pollSessions: () => watcher.poll(),
    tickCurator: () => curator.tick(),
    dispose() {
      watcher.stop()
      delivery.dispose()
      if (curatorTimer !== undefined) clearTimer(curatorTimer)
      if (interactionTimer !== undefined) clearTimer(interactionTimer)
      if (projectionTimer !== undefined) clearTimer(projectionTimer)
      void runner.dispose()
    },
  }
}

/** 会话 → 两条具名上下文（persona + protocol）。 */
function buildSessionContext(
  service: ImpService,
  sessions: SessionRegistry,
  sessionId: string,
): readonly { name: string; text: string }[] {
  const route = sessions.resolve(sessionId)
  if (route === undefined) return []
  const app = service.apps.get(route.appId)
  const track = service.tracks.getTrack(route.appId, route.trackId)
  if (app === undefined || track === undefined) return []
  const label = route.label
  const labelCtx = { appId: app.appId, appName: app.name, label, libraryDir: app.libraryDir }
  const personaInput = loadPersonaContext({
    app,
    templateLabel: label,
    templateName: service.templates.get(app.templateId)?.name.zh ?? label,
    disciplineRules: readDisciplineRules(join(app.libraryDir, 'persona', 'discipline.md')),
  })
  const persona = buildPersonaXml({
    ...personaInput,
    channels: service.channels.summariesFor(labelCtx),
    blocks: service.channels.blocksFor(labelCtx),
  })
  const protocol = buildProtocolXml({
    label,
    trackId: track.trackId,
    mainIssueId: track.issueId ?? '',
    issuesPath: 'issues.json',
    disciplinePath: 'persona\\discipline.md',
    extraBlocks: service.channels.protocolExtras({ label }),
  })
  const rendered = service.contexts.renderFor({
    app: { appId: app.appId, name: app.name, templateId: app.templateId, libraryDir: app.libraryDir },
    track: { trackId: track.trackId, label: track.label, ...(track.issueId === undefined ? {} : { issueId: track.issueId }) },
    issueId: track.issueId ?? '',
    now: Date.now(),
  }, label)
  return [
    ...rendered.before.map(item => ({ name: item.name, text: item.text })),
    { name: personaSectionOf(label), text: persona },
    { name: protocolSectionOf(label), text: protocol },
    ...rendered.after.map(item => ({ name: item.name, text: item.text })),
  ]
}

/** 馆长的静态 protocol：先给最小可用版本（P9 再接自定义通道的扩展）。 */
function buildCuratorProtocol(): string {
  return [
    '<imp_curator_protocol>',
    "<role>You distill queued notes into one assistant's libraries. You handle exactly one channel per turn.</role>",
    '<language><rules>',
    '- Write in the language the assistant uses with its users; do not mix languages inside one file.',
    '- Keep names, paths, commands, versions, and identifiers verbatim.',
    '</rules></language>',
    '<boundary><rules>',
    "- Write only to the paths given in this turn's target; never touch anything else.",
    '- Never modify persona/person.md: it belongs to the human.',
    '- Never modify issues.json: the host maintains it and will overwrite your edit.',
    '- Never delete the built-in section of persona/discipline.md.',
    '- Never ask the user anything. If you cannot decide, do not write.',
    '</rules></boundary>',
    '<method>Use exactly one subagent to read the batch and the existing documents; you do the summarizing. Re-read your own output before finishing.</method>',
    '<update_rules><rules>',
    '- Update existing documents in place: add new, drop stale, fix wrong; never rewrite from scratch.',
    '- Create new documents from the matching _template.md.',
    '- Read index.md before editing it; change only the entries this turn touches, leave every other row as it is.',
    '</rules></update_rules>',
    '<format><rules>',
    '- Markdown; no large verbatim quotes, no code dumps, no "I read ..." narration.',
    '- When a file is near its limit, merge before adding; never delete what the human wrote.',
    "- Keep each file's machine-readable header line intact.",
    '</rules></format>',
    '</imp_curator_protocol>',
  ].join('\n')
}

function registerTools(
  options: AssemblyOptions,
  service: ImpService,
  sessions: SessionRegistry,
  log: EventLogger,
): Array<() => void> {
  const register = options.registerTool ?? defaultRegister(options.ctx)
  const wrap = options.wrapTool ?? (spec => spec)
  const disposers: Array<() => void> = []
  const add = (tool: unknown): void => {
    const result = register(tool)
    if (typeof result === 'function') disposers.push(result as () => void)
  }

  const response = buildImpResponseSpec({
    respond: async (sessionId, message) => {
      const route = sessions.resolve(sessionId)
      if (route === undefined) return { ok: false, error: 'no-session' }
      // §7.2：换代后的旧 issue 不再接收回复，宁可不发也不发错地方。
      const track = service.tracks.getTrack(route.appId, route.trackId)
      if (isStaleIssue(track, route.issueId)) return { ok: false, error: 'issue-rotated' }
      return await service.messages.deliverTo(route.label, message, route)
    },
  })
  add(wrap(response))

  const note = buildImpNoteSpec({
    resolveSession: sessionId => {
      const route = sessions.resolve(sessionId)
      if (route === undefined) return undefined
      const track = service.tracks.getTrack(route.appId, route.trackId)
      return {
        appId: route.appId,
        trackId: route.trackId,
        ...(track?.issueId === undefined ? {} : { issueId: track.issueId }),
      }
    },
    isChannelAllowed: (channel, appId) => {
      const app = service.apps.get(appId)
      if (app === undefined) return false
      const label = service.templates.get(app.templateId)?.label
      if (label === undefined) return false
      return service.channels.allows(channel, label)
    },
    append: input => appendNote(service.config.root, input.appId, input.entry),
    channelLines: () => [
      ...defaultChannels().map(item => `- ${item.id}: ${item.guidance.slice(0, 80)}`),
      ...service.channels.toolLines(),
    ],
  })
  add(wrap(note))
  log.logEvent('info', 'tools-registered', 'imp_response, imp_note')
  return disposers
}

function defaultRegister(ctx: unknown): (tool: unknown) => unknown {
  return tool => {
    const face = ctx as { tools?: { register?: (value: unknown) => unknown } } | undefined
    return face?.tools?.register?.(tool)
  }
}

function parseModel(value: string): { provider: string; model: string } | undefined {
  const slash = value.indexOf('/')
  if (slash <= 0 || slash === value.length - 1) return undefined
  return { provider: value.slice(0, slash), model: value.slice(slash + 1) }
}
