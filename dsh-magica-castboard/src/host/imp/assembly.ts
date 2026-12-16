/**
 * 装配：把注册表、上下文投递、工具、会话发现与馆长接起来。
 *
 * 所有副作用都收口在返回句柄的 `dispose()` 里（`ctx.effect` 在入口包一层）。
 * `wrapTool` 由入口注入——只有入口需要 import `@deepseek-ai/dsh-tools`，
 * 这样装配层与单测都不必拖 10 个基线 peer。
 *
 * @module dsh-magica-castboard/host/imp/assembly
 */
import { join } from 'node:path'

import type { EventLogger } from '@meiyukichan/dsh-magica-spellbook'

import type { ResolvedConfig } from './config.ts'
import {
  RememberedStore,
  insertAfterProtocol,
  rememberedContextEntry,
} from './context/assistant-memory.ts'
import { buildPersonaXml } from './context/persona-context.ts'
import { loadPersonaContext, readDisciplineRules } from './context/persona-source.ts'
import { buildProtocolXml } from './context/protocol-context.ts'
import { SECTION_ORDER, personaSectionOf, protocolSectionOf } from './context/sections.ts'
import { Curator, type TickSummary } from './curator/service.ts'
import { CuratorSessionRunner } from './curator/session-runner.ts'
import { defaultChannels, type CuratorChannel } from './curator/schema.ts'
import { InteractionBridge, type InteractionClient } from './interactions/bridge.ts'
import { createHttpInteractionClient } from './interactions/client.ts'
import { composeInteractionClients } from './interactions/compose.ts'
import { deferredInteractionClient } from './interactions/deferred.ts'
import { createApprovalDenier } from './interactions/approval-source.ts'
import { createNativeQuestionSource } from './interactions/native-source.ts'
import {
  createPreferringInteractionClient,
  createServiceInteractionClient,
  type CastboardInteractionsFace,
  type InteractionSource,
} from './interactions/service-client.ts'
import { appendNote } from './notes/queue.ts'
import { readLinkTable } from './sessions/link.ts'
import { LinkWatcher } from './sessions/watcher.ts'
import { SessionRegistry } from './sessions/registry.ts'
import { castboardLinkFile, partnerRoot, rememberTrackRelative } from './storage/paths.ts'
import { ImpService } from './service.ts'
import { isStaleIssue } from './tracks/schema.ts'
import { buildImpNoteSpec, type ImpNoteSpec } from './tools/imp-note.ts'
import { buildImpResponseSpec, type ImpResponseSpec } from './tools/imp-response.ts'

export type ToolSpec = ImpResponseSpec | ImpNoteSpec

/** castboard 在本进程 web 服务上的挂载前缀（`dsh-magica-castboard` 写死的常量）。 */
export const CASTBOARD_BASE_PATH = '/api/castboard'

/** 工作区标题重试：拍数与间隔（DSH 的工作区比助手表晚登记，启动那拍必然扑空）。 */
export const TITLE_RETRY_MS = 15_000
export const MAX_TITLE_RETRIES = 4

/**
 * 工作区标题对账（§4.8）：DSH 按 cwd 注册工作区，默认标题是目录名（appId）；
 * 一个助手一个库目录，所以标题应当就是助手名。缺 workspace 服务时只记 info。
 */
export async function syncWorkspaceTitles(ctx: unknown, service: ImpService, log: EventLogger): Promise<number> {
  const face = ctx as { get?: (name: string) => unknown } | undefined
  let workspaces: readonly { path?: unknown; title?: unknown; setTitle?: (title: string) => Promise<void> }[] = []
  try {
    // DSH 的服务名是 `workspaceRegistry`（`ctx.workspaceRegistry`）；`workspace` 只是老写法兜底。
    const workspace = (face?.get?.('workspaceRegistry') ?? face?.get?.('workspace')) as
      | { list?: () => readonly never[] }
      | undefined
    if (typeof workspace?.list !== 'function') {
      log.logEvent('info', 'workspace-title-skipped', '缺少可选服务: workspaceRegistry')
      return 0
    }
    workspaces = workspace.list()
  } catch (error) {
    log.logEvent('warn', 'workspace-title-skipped', error instanceof Error ? error.message : String(error))
    return 0
  }

  let retitled = 0
  for (const app of service.apps.list()) {
    const target = normalizePath(app.libraryDir)
    const hit = workspaces.find(item =>
      typeof item.path === 'string' && normalizePath(item.path) === target && typeof item.setTitle === 'function')
    if (hit === undefined || hit.title === app.name) continue
    try {
      await hit.setTitle?.(app.name)
      retitled += 1
      log.logEvent('info', 'workspace-retitled', `${String(hit.path)} → ${app.name}`)
    } catch (error) {
      log.logEvent('warn', 'workspace-retitle-failed', `${String(hit.path)}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return retitled
}

/**
 * DSH 的「已归档会话」集合（workspaceRegistry.archivedSessionIds）。
 * 归档等于把会话关掉，castboard 恢复不了，所以调用方要据此换单；服务没就绪时按空集处理。
 */
function archivedSessionIdsOf(ctx: unknown): ReadonlySet<string> {
  const face = ctx as { get?: (name: string) => unknown } | undefined
  const registry = (face?.get?.('workspaceRegistry') ?? face?.get?.('workspace')) as
    | { archivedSessionIds?: readonly unknown[] }
    | undefined
  const ids = registry?.archivedSessionIds
  return new Set(Array.isArray(ids) ? ids.map(String) : [])
}

/** 路径比较：Windows 上大小写不敏感，分隔符统一。 */
function normalizePath(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

/**
 * 把新标题同步到 DSH 的会话标题（侧栏那一行）。
 *
 * `retitle` 改的是共享库 issue 标题；会话标题在建会话时钉住，之后不会跟着变，
 * 所以群名改了必须在这里补一次。取不到会话/服务时静默跳过——标题是外观，不该影响主链路。
 *
 * @param ctx - 插件 ctx。
 * @param sessionId - 会话 id。
 * @param title - 新标题。
 * @param log - 日志出口。
 */
function renameSessionTitle(
  ctx: unknown,
  sessionId: string,
  title: string,
  log: { logEvent: (level: 'info' | 'warn', event: string, detail: string) => void },
): void {
  try {
    const face = ctx as { get?: (name: string) => unknown }
    const agents = face.get?.('agents') as
      | { get?: (id: string) => { session?: unknown } | undefined }
      | undefined
    const agent = agents?.get?.(sessionId)
    if (agent?.session === undefined) {
      // 会话没在运行（进程刚起、还没恢复）：记下来，重启后靠恢复流程再试。
      log.logEvent('warn', 'session-retitle-skipped', `${sessionId}: agent or session is not live`)
      return
    }
    const titles = face.get?.('sessionTitle') as
      | { rename?: (session: unknown, title: string) => unknown }
      | undefined
    if (titles?.rename === undefined) {
      log.logEvent('warn', 'session-retitle-skipped', `${sessionId}: sessionTitle service is unavailable`)
      return
    }
    titles.rename(agent.session, title)
    log.logEvent('info', 'session-retitled', `${sessionId}: ${title}`)
  } catch (error) {
    log.logEvent('warn', 'session-retitle-failed', `${sessionId}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * 取某个会话的 agent 作用域 ctx（挂提问接管、补段落都要用）。
 *
 * @param ctx - 插件 ctx。
 * @param sessionId - 会话 id。
 * @returns agent 作用域 ctx；会话不活跃时 undefined。
 */
function agentCtxOf(ctx: unknown, sessionId: string): unknown {
  try {
    const agents = (ctx as { get?: (name: string) => unknown }).get?.('agents') as
      | { get?: (id: string) => { ctx?: unknown } | undefined }
      | undefined
    return agents?.get?.(sessionId)?.ctx
  } catch {
    return undefined
  }
}

/**
 * 取 castboard 提供的进程内交互面；没有（或还没就位）就是 undefined，调用方退回 HTTP。
 */export function castboardClientOf(ctx: unknown): InteractionClient | undefined {
  const face = ctx as { get?: (name: string) => unknown } | undefined
  try {
    const service = face?.get?.('castboard') as CastboardInteractionsFace | undefined
    const interactions = service?.interactions
    if (interactions === undefined || typeof interactions.list !== 'function') return undefined
    return createServiceInteractionClient(interactions)
  } catch {
    return undefined
  }
}

/**
 * HTTP 兜底的 base URL：固定路径 + 本机 web 服务的 origin。
 * `getOrigin()` 给的就是用户实际访问的那个端口，所以换端口不用改配置；
 * 服务还没 listen 时退化到 `DSH_WEB_URL`。
 */
export function defaultInteractionBase(ctx: unknown): string | undefined {
  const face = ctx as { get?: (name: string) => unknown } | undefined
  try {
    const server = face?.get?.('webServer') as { getOrigin?: () => string } | undefined
    const origin = server?.getOrigin?.()
    if (typeof origin === 'string' && origin !== '') return `${origin.replace(/\/+$/, '')}${CASTBOARD_BASE_PATH}`
  } catch {
    // 还没 listen：退化到环境变量
  }
  const fromEnv = process.env['DSH_WEB_URL']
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
  /**
   * 同包内取 castboard 的交互来源（延迟求值：runtime 建好之后才有）。
   *
   * 合并后这是唯一来源——不再需要 `ctx.get('castboard')`，也不再需要 HTTP。
   */
  readonly castboardInteractions?: () => InteractionClient | undefined
}

export interface AssemblyHandle {
  readonly service: ImpService
  readonly sessions: SessionRegistry
  /** 交互桥；没传 client 时为 undefined。 */
  readonly interactions?: InteractionBridge
  /** 助手自己认领的那一路交互（注入 castboard 的待决表，让 DSH 侧也看得到）。 */
  readonly nativeInteractions: InteractionClient
  /** 触发器：关系表轮询 + 馆长定时器 + 交互轮询。 */
  start(): void
  /** 一次会话发现（测试直接调）。 */
  pollSessions(): ReturnType<LinkWatcher['poll']>
  /** 会话跑起来之后补一次标题（群名变更时会话常常还没起）。 */
  syncSessionTitle(sessionId: string): boolean
  /**
  /**
   * 给 castboard 的**正式会话**准备的具名上下文（按 issue 反查助手/频道）。
   * castboard 把它们并进 StartSessionOptions.context → 第一轮就有（与 task-protocol 同路）。
   */
  taskContextsOf(issueId: string | undefined): readonly {
    name: string
    text: string
    form?: 'instructions'
    /** 作为系统提示词 section 时的排序（sections 要求数字）。 */
    order?: number
  }[]

  /**
   * 工作区标题对账（§4.8）：DSH 工作区按 cwd 创建，默认标题是目录名（appId）；
   * imp 负责把它改成助手名。缺 workspace 服务时只记 info。
   */
  syncWorkspaceTitles(): Promise<number>

  /** 会话 → 我们的路由（助手 + 频道）；不是我们的会话返回 undefined。 */
  routeOfSession(sessionId: string): { readonly appId: string; readonly trackId: string } | undefined
  /**
   * 会话当前的具名上下文（每次现算，供重投用，§6.5）。
   * `afterCompaction: true` 时额外带上助手用 `imp_response remember:true` 留下的回复，
   * 并在渲染时消费、归档当前 remember 窗口。
   */
  contextsOfSession(sessionId: string, options?: { readonly afterCompaction?: boolean }): readonly {
    name: string
    text: string
    form?: 'instructions'
    order?: number
  }[]
  /** imp 已知的全部会话 id（系统提示词重建时逐个补挂段落）。 */
  sessionIds(): readonly string[]
  /**
   * 在该助手会话的 agent 作用域上挂交互认领（提问 + 审批）。
   *
   * 事件是 scope-filtered 的，只有作用域内的监听才稳定收得到；会话一出现调一次即可，幂等。
   *
   * @returns 这次是否新挂上了至少一项。
   */
  attachInteractionBridges(sessionId: string): boolean

  /** 一次馆长（测试直接调）。 */
  tickCurator(): Promise<TickSummary>
  dispose(): void
}

export function assemble(options: AssemblyOptions): AssemblyHandle {
  const { config, log } = options
  const service = new ImpService(config, log)
  const remembered = new RememberedStore({
    log: (level, event, detail) => { log.logEvent(level, event, detail) },
  })
  service.apps.ready()
  service.tracks.ready()

  const sessions = new SessionRegistry({
    apps: service.apps,
    templates: service.templates,
    tracks: service.tracks,
    // 归属实时算：我们的 issueId（imp-tracks）× castboard 关系表的 assigneeSessionId。
    issueIdsOf: () => service.tracks.allIssueIds(),
    linkTableOf: () => readLinkTable(castboardLinkFile(config.root)),
  })
  // §4.4 条件 3：issue 的会话没了就换单。
  // 换单判断要区分「关系表里没这条 issue」和「会话还没起来」：后者一律复用（文档 5.2）。
  service.tracks.setHasLink(issueId => sessions.hasLink(issueId))
  service.tracks.setSessionOf(issueId => sessions.sessionOf(issueId))
  // 会话被归档 = 被关掉：DSH 的 workspaceRegistry.archivedSessionIds 是唯一事实源。
  service.tracks.setIsArchivedSession(sessionId => archivedSessionIdsOf(options.ctx).has(sessionId))
  // 会话能不能真的打开：id 在、也没归档，但 awake / 续跑都失败时，只能换单重开。
  // 两个服务都可能不在（旧宿主）：都缺时返回 true（＝不干扰旧的复用行为）。
  service.tracks.setSessionOpenable(async sessionId => {
    const agents = (options.ctx as { get?: (key: string) => unknown }).get?.('agents') as
      | { get?: (id: string) => unknown }
      | undefined
    if (agents?.get !== undefined) return agents.get(sessionId) !== undefined
    const query = (options.ctx as { get?: (key: string) => unknown }).get?.('sessionQuery') as
      | { readSession?: (id: string) => unknown }
      | undefined
    if (query?.readSession === undefined) return true
    try {
      return query.readSession(sessionId) !== undefined
    } catch {
      return false
    }
  })
  // 群名/频道标签变了要重写 issue 标题，**也**要改会话标题（侧栏显示后者）。
  service.tracks.setRenameSession((issueId, title) => {
    const sessionId = sessions.sessionOf(issueId)
    if (sessionId === undefined) {
      // 关系表里还没有这条 issue 的会话（群刚建、会话还没起）：记下来，别静默。
      log.logEvent('warn', 'session-retitle-skipped', `${issueId}: no session in the link table`)
      return
    }
    renameSessionTitle(options.ctx, sessionId, title, log)
  })
  // §7.2：`sessionId → 助手频道` 的解析也归 imp（接入插件不必自己查关系表）。
  service.messages.setSessionResolver(sessionId => sessions.resolve(sessionId))
  // §7.1：出向/附件回调都按模板 label 注册，一个平台一份。
  service.messages.setLabelOf(appId => {
    const app = service.apps.get(appId)
    return app === undefined ? undefined : service.templates.get(app.templateId)?.label
  })

  // 上下文注入只有一条腿：随 castboard 建会话时作为**具名上下文**交进去
  // （`castboard` 服务的 `contexts.register`，与 `castboard-task-protocol` 同路）。
  // 运行时再 `inject`/`pre-step` 追加是重复的，已删除。
  const watcher = new LinkWatcher({
    file: castboardLinkFile(config.root),
    registry: sessions,
    issueIds: () => service.tracks.allIssueIds(),
    log: (level, event, detail) => { log.logEvent(level, event, detail) },
    ...(options.setTimer === undefined ? {} : { setTimer: options.setTimer }),
    ...(options.clearTimer === undefined ? {} : { clearTimer: options.clearTimer }),
  })

  // 惰性：接入插件在 apply 阶段才注册自定义通道，快照会让它们永远不参与蒸馏。
  const channelsOf = (): readonly CuratorChannel[] => service.channels.curatorChannels()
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
    channels: channelsOf,
    runner,
    log: (level, event, detail) => { log.logEvent(level, event, detail) },
  })

  registerTools(options, service, sessions, log, remembered)

  /** 装配期注册的监听器，卸载时统一注销。 */
  const disposers: Array<() => void> = []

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
    toolDisposers = registerTools(options, service, sessions, log, remembered)
    log.logEvent('info', 'imp-note-rebuilt', `channels=${String(service.channels.size)}`)
  }
  const offChannels = service.channels.onChange(rebuildTools)
  disposers.push(offChannels)

  // 交互来源：同包内直接取 castboard 的 `InteractionService`。
  // **必须延迟解析**：装配时 runtime 还没建，构造期判断「不存在」会把这条路整个砍掉。
  // 没有 HTTP 兜底——那条路会被 DSH 的连接鉴权挡成 401，且轮询有延迟。
  const castboardClient = options.interactionClient
    ?? (options.castboardInteractions === undefined
      ? undefined
      : deferredInteractionClient(() => options.castboardInteractions?.()))
  // 助手会话范围：imp 自己的 track 反查（link 表全量里还有普通任务会话，不能碰）。
  const assistantSessions = (): readonly string[] => service.tracks.allIssueIds()
    .map(issueId => sessions.sessionOf(issueId))
    .filter((sessionId): sessionId is string => sessionId !== undefined)

  // 两个来源并起来：
  // - imp 自己认领 `user-questions/request`（只认助手会话）——不管这一轮是谁驱动的都成立；
  // - castboard / agent-dsh 的待决表——它们的会话仍走那边。
  const nativeQuestions = createNativeQuestionSource({
    sessionIds: assistantSessions,
    log: (level, event, detail) => { log.logEvent(level, event, detail) },
  })
  // 审批没有待决投影，只能自己当 answerer；结果恒为拒绝，与 agent-dsh 抢到也无差别。
  const approvalDenier = createApprovalDenier({
    sessionIds: assistantSessions,
    log: (level, event, detail) => { log.logEvent(level, event, detail) },
  })
  // 根作用域兜底：会话还没被看见就发请求时，agent 作用域那份还没挂上，这两条能接住。
  nativeQuestions.attachGlobal(options.ctx)
  approvalDenier.attachGlobal(options.ctx)
  const interactionsClient: InteractionClient = composeInteractionClients([
    nativeQuestions.client,
    ...(castboardClient === undefined ? [] : [castboardClient]),
  ], {
    log: (level, event, detail) => { log.logEvent(level, event, detail) },
  })
  const interactions = new InteractionBridge({
    client: interactionsClient,
    sessions,
    log: (level, event, detail) => { log.logEvent(level, event, detail) },
  })
  // 接入插件从服务上取交互桥（`imp.interactions.onInteraction(...)`），与 doc 的 ImpService 面一致。
  service.interactions = interactions

  const setTimer = options.setTimer ?? ((run, ms) => setTimeout(() => { void run() }, ms))  /**
   * 周期任务：`setTimer` 是**一次性**的（默认就是 setTimeout），跑完必须自己续一次，
   * 否则整个定时链路只执行一拍（交互轮询/馆长/投影都踩过）。
   *
   * 续拍放到超时守卫之后：一次任务**卡住不返回**（底层 `list()` 挂死）不能把整条链路钉死，
   * 到点就记 `timer-task-hung` 并继续排下一拍。
   */
  let running = false
  /** 周期任务派出去的定时器句柄：卸载时要全部清掉（否则测试里 clearTimer 次数对不上）。 */
  const timerHandles = new Set<unknown>()
  /**
   * 周期任务：跑完后自动续下一拍。
   *
   * `firstMs` 是首拍延迟，之后每 `ms` 一拍——馆长启动后先跑一次，再按间隔重复
   * （与 castboard 肖像会话「启动补跑 + 每批结束再排」同义）。
   */
  const every = (run: () => void | Promise<void>, ms: number, label = 'timer', firstMs: number = ms): void => {
    if (!running) return
    let handle: unknown
    handle = setTimer(() => {
      timerHandles.delete(handle)
      if (!running) return
      let settled = false
      const guard = setTimer(() => {
        timerHandles.delete(guard)
        if (settled || !running) return
        settled = true
        log.logEvent('warn', 'timer-task-hung', `${label}: 超过 ${String(ms * 2)}ms 未返回，跳过本轮`)
        every(run, ms, label)
      }, Math.max(ms * 2, 15_000))
      timerHandles.add(guard)
      void Promise.resolve()
        .then(run)
        .catch(error => {
          log.logEvent('warn', 'timer-task-failed', `${label}: ${error instanceof Error ? error.message : String(error)}`)
        })
        .finally(() => {
          if (settled) return
          settled = true
          clearTimer(guard)
          every(run, ms, label)
        })
    }, firstMs)
    timerHandles.add(handle)
  }
  const clearTimer = options.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>))

  return {
    service,
    sessions,
    ...(interactions === undefined ? {} : { interactions }),
    /** 助手自己认领的那一路（提问/审批），注入 castboard 的 InteractionService 用。 */
    nativeInteractions: nativeQuestions.client,
    start() {
      running = true
      watcher.start()
      /**
       * 工作区标题对账（§4.8）：DSH 按 cwd 注册工作区、默认标题是目录名。
       *
       * 工作区是**会话第一次运行时**才登记的，比助手表晚，所以开关加载那拍常常扑空（测2 就卡在这）：
       * 每次加载先立刻试一次，再补几拍；抓到一次就停。`chainId` 保证同一时刻只有一条重试链
       * （助手表连续变化时，后一条直接把前一条顶掉）。
       */
      let chainId = 0
      const syncTitles = async (): Promise<number> => {
        try {
          return await syncWorkspaceTitles(options.ctx, service, log)
        } catch (error) {
          log.logEvent('warn', 'workspace-title-failed', error instanceof Error ? error.message : String(error))
          return 0
        }
      }
      const scheduleTitleRetries = (): void => {
        const id = ++chainId
        const tick = (remaining: number): void => {
          if (remaining <= 0 || id !== chainId) return
          let handle: unknown
          handle = setTimer(() => {
            // 句柄用完即摘：卸载时只剩真正还在等的那一个（测试也按这个数）。
            timerHandles.delete(handle)
            if (id !== chainId) return
            void syncTitles().then(renamed => {
              if (renamed === 0) tick(remaining - 1)
            })
          }, TITLE_RETRY_MS)
          timerHandles.add(handle)
        }
        tick(MAX_TITLE_RETRIES)
      }
      const offApps = service.apps.onChange(() => {
        void syncTitles()
        scheduleTitleRetries()
      })
      disposers.push(offApps)
      void syncTitles()
      scheduleTitleRetries()
      if (options.curator !== false) {
        // 启动后先蒸馏一次（首拍延迟），之后每小时一拍；用 `every` 保证每拍结束后会续下一拍。
        every(async () => { await curator.tick() }, config.distillIntervalMs, 'curator', config.distillFirstDelayMs)
      }
      log.logEvent('info', 'interaction-timer', `present=${String(interactions !== undefined)} ms=${String(config.interactionPollMs)}`)
      if (interactions !== undefined) {
        every(async () => {
          try {
            await interactions.poll()
          } catch (error) {
            log.logEvent('warn', 'interaction-poll-failed', error instanceof Error ? error.message : String(error))
          }
        }, config.interactionPollMs, 'interaction-poll')
      }
      if (service.projection !== undefined) {
        // `every`, not `setTimer`: the latter fires once, so the projection would be written
        // a single time (5s after start, usually before the shared library is reachable) and
        // every sub-issue status the model reads afterwards would stay stale.
        every(() => {
          void service.projection?.tick().catch(error => {
            log.logEvent('warn', 'issues-projection-failed', error instanceof Error ? error.message : String(error))
          })
        }, config.projectionIntervalMs, 'issues-projection')
      }
    },
    pollSessions: () => watcher.poll(),
    /**
     * 把「此会话应有的标题」同步到 DSH 的会话标题。
     *
     * 为什么需要独立入口：群名变更时（`syncChatLabel`）会话往往**还没起**，那一刻拿不到 agent，
     * 标题只能等会话真正运行起来再补——由 `agent/created` 调用这里。
     *
     * @param sessionId - 会话 id。
     * @returns 是否找到并尝试了同步。
     */
    syncSessionTitle: (sessionId: string): boolean => {
      const route = sessions.resolve(sessionId)
      if (route === undefined) return false
      const app = service.apps.get(route.appId)
      const track = service.tracks.getTrack(route.appId, route.trackId)
      if (app === undefined || track === undefined) return false
      renameSessionTitle(options.ctx, sessionId, `${app.name} - ${track.label}`, log)
      return true
    },
    taskContextsOf: (issueId) => {
      if (issueId === undefined) return []
      const found = service.tracks.trackOfIssue(issueId)
      if (found === undefined) return []
      const app = service.apps.get(found.appId)
      const label = app === undefined ? undefined : service.templates.get(app.templateId)?.label
      if (label === undefined) return []
      const sections = sectionsFor(service, { appId: found.appId, trackId: found.track.trackId, label })
      log.logEvent('info', 'task-contexts-lookup', `${issueId}: ${sections.length} sections`)
      // `order` 一起透出去：同一份内容还要当系统提示词 section 用（apply 里的 sections.register），
      // section 需要数字 order 才能排位；undefined 时不写字段，保持旧行为。
      return sections.map(item => ({
        name: item.name,
        text: item.text,
        form: 'instructions' as const,
        ...(item.order === undefined ? {} : { order: item.order }),
      }))
    },
    syncWorkspaceTitles: () => syncWorkspaceTitles(options.ctx, service, log),
    routeOfSession: (sessionId) => {
      const route = sessions.resolve(sessionId)
      return route === undefined ? undefined : { appId: route.appId, trackId: route.trackId }
    },
    contextsOfSession: (sessionId, contextOptions) => {
      const entries = sectionsOfSession(service, sessions, sessionId)
        .map(item => ({ name: item.name, text: item.text, form: 'instructions' as const }))
      if (contextOptions?.afterCompaction !== true) return entries
      const route = sessions.resolve(sessionId)
      if (route === undefined) return entries
      const app = service.apps.get(route.appId)
      if (app === undefined) return entries
      // 只取「上一次压缩 → 这一次压缩」之间的记录，取完即清空本区间；历史进归档。
      const messages = remembered.consume(app.libraryDir, route.trackId)
      if (messages.length === 0) return entries
      // `imp_response` 只会是 bot 自己发的：bot 用 persona 里 <assistant bot="..."> 的值；
      // 极端情况下助手表读不到 bot 时退回 appId，至少仍能辨认是哪条助手线。
      const bot = app.account.bot.trim() || route.appId
      const entry = rememberedContextEntry({ label: route.label, bot, messages })
      if (entry === undefined) return entries
      log.logEvent('info', 'imp-context-remembered',
        `${route.appId}/${route.trackId}: ${String(messages.length)} messages`)
      return insertAfterProtocol(entries, protocolSectionOf(route.label), entry)
    },
    /**
     * **助手（IM）会话**的 id：由 imp 自己的 track 反查，而不是 link 表全量。
     *
     * link 表里还有普通任务卡片的执行会话，那些不归 imp 管——补挂段落、读原生提问都不能碰它们。
     * track 只存在于助手频道上，所以按 track 的 issue 反查才是精确的助手会话集合。
     */
    sessionIds: () => service.tracks.allIssueIds()
      .map(issueId => sessions.sessionOf(issueId))
      .filter((sessionId): sessionId is string => sessionId !== undefined),
    attachInteractionBridges: (sessionId) => {
      const agentCtx = agentCtxOf(options.ctx, sessionId)
      const asked = nativeQuestions.attach(sessionId, agentCtx)
      const approval = approvalDenier.attach(sessionId, agentCtx)
      return asked || approval
    },
    tickCurator: () => curator.tick(),
    dispose() {
      running = false
      for (const handle of timerHandles) clearTimer(handle)
      timerHandles.clear()
      watcher.stop()
      nativeQuestions.dispose()
      approvalDenier.dispose()
      for (const off of disposers.splice(0)) {
        try {
          off()
        } catch {
          // 已卸载
        }
      }
      // 工具注册同样要还原：`rebuildTools` 每次重建会换掉这一批，卸载时最后一次得由这里收。
      for (const dispose of toolDisposers.splice(0)) {
        try {
          dispose()
        } catch {
          // 已卸载
        }
      }
      void runner.dispose()
    },
  }
}

/** 会话 → 两条具名上下文（persona + protocol）。 */
function sectionsOfSession(
  service: ImpService,
  sessions: SessionRegistry,
  sessionId: string,
): readonly { name: string; text: string }[] {
  const route = sessions.resolve(sessionId)
  if (route === undefined) return []
  return sectionsFor(service, route)
}

/**
 * 一条会话（助手 + 频道）的具名上下文：before → persona → protocol → after。
 *
 * 同一份结果有两处消费者：①注入（`agents.get(sessionId).inject`）；②作为 **prompt section**
 * 交给 castboard 的正式会话（`StartSessionOptions.sections`），与它自己的
 * `castboard-task-protocol` 走同一条路，这样第一轮就在系统提示词里、压缩后自动回来。
 */
function sectionsFor(
  service: ImpService,
  route: { readonly appId: string; readonly trackId: string; readonly label: string },
): readonly { name: string; text: string; order?: number }[] {
  const app = service.apps.get(route.appId)
  const track = service.tracks.getTrack(route.appId, route.trackId)
  if (app === undefined || track === undefined) return []
  const label = route.label
  const labelCtx = { appId: app.appId, appName: app.name, label, libraryDir: app.libraryDir }
  const personaInput = loadPersonaContext({
    app,
    templateLabel: label,
    templateId: app.templateId,
    templateName: service.templates.get(app.templateId)?.name.zh ?? label,
    disciplineRules: readDisciplineRules(join(app.libraryDir, 'persona', 'discipline.md')),
  })
  const persona = buildPersonaXml({
    ...personaInput,
    rememberPath: rememberTrackRelative(track.trackId),
    channels: service.channels.summariesFor(labelCtx),
    blocks: service.channels.blocksFor(labelCtx),
  })
  const protocol = buildProtocolXml({
    label,
    trackId: track.trackId,
    mainIssueId: track.issueId ?? '',
    issuesPath: 'issues.json',
    disciplinePath: 'persona/discipline.md',
    extraBlocks: service.channels.protocolExtras(label, {
      app: { appId: app.appId, name: app.name, libraryDir: app.libraryDir },
    }),
  })
  const rendered = service.contexts.renderFor({
    app: { appId: app.appId, name: app.name, templateId: app.templateId, libraryDir: app.libraryDir },
    track: { trackId: track.trackId, label: track.label, ...(track.issueId === undefined ? {} : { issueId: track.issueId }) },
    issueId: track.issueId ?? '',
    now: Date.now(),
  }, label)
  return [
    ...rendered.before.map(item => ({ name: item.name, text: item.text, order: SECTION_ORDER.before })),
    { name: personaSectionOf(label), text: persona, order: SECTION_ORDER.persona },
    { name: protocolSectionOf(label), text: protocol, order: SECTION_ORDER.protocol },
    ...rendered.after.map(item => ({ name: item.name, text: item.text, order: SECTION_ORDER.after })),
  ]
}

/** 馆长的静态 protocol：先给最小可用版本（P9 再接自定义通道的扩展）。 */
function buildCuratorProtocol(): string {
  return [
    '<imp_curator_protocol>',
    "<role>You distill queued notes into one assistant's libraries. You handle exactly one channel per turn.</role>",
    '<idle><rules>',
    '- Until a named context states this turn\u2019s channel (which assistant and which library), you are on standby: do nothing and end the turn.',
    '- On standby never read files, search, list directories, open queues, guess the target, call tools, or write anything.',
    '- The libraries you can see are not a task. Do not infer one from them.',
    '</rules></idle>',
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
  remembered: RememberedStore,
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
      const result = await service.messages.deliverTo(route.label, message, route)
      // 只有真的送出去了才记：没送到的回复不该在压缩后冒充「已经告诉过用户」。
      if (result.ok && message.remember === true && message.silent !== true) {
        const app = service.apps.get(route.appId)
        if (app === undefined) {
          log.logEvent('warn', 'remembered-app-missing', `${route.appId}/${route.trackId}`)
        } else {
          remembered.remember(app.libraryDir, route.trackId, message.text)
          log.logEvent('info', 'imp-response-remembered',
            `${route.trackId}: ${String(message.text.length)} chars`)
        }
      }
      return result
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
