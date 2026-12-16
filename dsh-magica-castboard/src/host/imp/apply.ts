/**
 * dsh-magica-imp host 入口：解析配置、落盘目录、装配服务。
 *
 * Host half only — the settings page lives in `src/client/imp`, and there is no HTTP
 * management surface (the IM adapter owns its own admin routes).
 * 只有这里 import `@deepseek-ai/dsh-tools`：装配层只产出纯规格。
 *
 * @module dsh-magica-castboard/host/imp
 */
import { createEventLogger } from '@meiyukichan/dsh-magica-spellbook'
import { IMP_SDK_VERSION, type ImpService as ImpServiceContract } from '@meiyukichan/dsh-magica-imp'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { DefineToolOptions, ParameterSchemaSpec, ValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

import { assemble } from './assembly.ts'
import { ContextReinjector, type AgentScope } from './context/reinject.ts'

/** 宿主 agents 服务的窄面：只要按会话取 agent。 */
interface AgentsFace {
  get(sessionId: string): AgentScope | undefined
}
import { createTeamworkGateway } from './gateway/teamwork.ts'
import type { ImpConfig } from './config.ts'
import type { InteractionClient } from './interactions/bridge.ts'
import { resolveConfig } from './config.ts'
import { syncScaffold } from './scaffold.ts'
import { ensureDir } from './storage/atomic.ts'
import { cleanStaleLocks } from './storage/lock.ts'
import { partnerRoot, scaffoldDir, templatesDir } from './storage/paths.ts'
import { createExternalInteractionSource } from './interactions/external-source.ts'
import { CASTBOARD_SERVICE } from '../exec/interaction-face.ts'
import type { ExternalInteractionSource } from '../exec/interactions.ts'

export type { ImpConfig }

/** castboard 侧提供给助手宿主的依赖（同包内直接拿，不走服务发现）。 */
export interface AssistantDeps {
  /** 交互来源：延迟求值，runtime 建好之后才有。 */
  readonly castboardInteractions?: () => InteractionClient | undefined
  /**
   * 把「助手认领的待决项」交给 castboard，并入它那份 `InteractionService.cache`。
   *
   * 这样问答在 DSH 侧（会话卡片 / 交互总览 / 侧栏徽标）与 IM 侧都能看到、都能答，
   * 谁先答谁生效。
   */
  readonly publishInteractions?: (source: ExternalInteractionSource) => void
  /**
   * 主 SDK 客户端（懒取）。
   *
   * 为什么必须复用：网关自建客户端没有鉴权，`client.accountId` 为空 → 建单直接
   * `owner-account-missing`。宿主在 `ready()` 之后才有它，所以是函数。
   */
  readonly teamworkClient?: () => unknown
  /** 本机实例标识（身份文件优先，见 `resolveSelfDevice`）。 */
  readonly instance?: () => string | undefined
}

/**
 * 助手宿主的装配入口：由 castboard 的 `apply` 调用。
 *
 * 合并前它是独立插件（`export const name` / `inject` / `apply`）；现在 castboard 就是宿主，
 * 服务名仍然是 `'imp'`（IM 接入插件靠 `ctx.get('imp')` 拿它），生命周期跟着 castboard。
 *
 * @param ctx - 宿主 ctx（与 castboard 同一个）。
 * @param config - 助手配置（来自 `config.imp`）。
 */
export function applyAssistant(ctx: unknown, config: ImpConfig = {}, deps: AssistantDeps = {}): void {
  const resolved = resolveConfig(config)
  const log = createEventLogger('dsh-magica-imp')

  for (const dir of [resolved.root, partnerRoot(resolved.root), templatesDir(resolved.root), scaffoldDir(resolved.root)]) {
    ensureDir(dir)
  }

  // 文档模板：随包发布、启动时落盘一次（内容相同就跳过）
  try {
    // 资源随包发布：`package.json` 的 `files` 里有 `resources`，产物在 `<pkg>/lib/`，
    // 所以从 `lib/` 回退一层到包根（多退一层会落到包外，目录不存在）。
    const packageScaffold = join(import.meta.dirname, '..', 'resources', 'assistant-scaffold')
    if (!existsSync(packageScaffold)) {
      // 静默跳过会让新环境的助手缺模板，而且只留一条 info 日志。
      log.logEvent('warn', 'scaffold-missing', packageScaffold)
    }
    const synced = syncScaffold(packageScaffold, resolved.root, scaffoldDir(resolved.root))
    log.logEvent('info',
      synced.written > 0 ? 'scaffold-written' : 'scaffold-skipped',
      `version=${synced.version}${synced.written > 0 ? ` files=${String(synced.written)}` : ''}`)
  } catch (error) {
    log.logEvent('warn', 'scaffold-failed', error instanceof Error ? error.message : String(error))
  }

  const stale = cleanStaleLocks(resolved.root, 10 * 60_000)
  if (stale > 0) log.logEvent('info', 'locks-cleaned', `清掉 ${String(stale)} 个过期锁`)

  const handle = assemble({
    ctx,
    config: resolved,
    log,
    wrapTool: spec => defineTool<ParameterSchemaSpec, ValueSchemaSpec>(
      spec as unknown as DefineToolOptions<ParameterSchemaSpec, ValueSchemaSpec>,
    ),
    ...(deps.castboardInteractions === undefined ? {} : { castboardInteractions: deps.castboardInteractions }),
  })

  const face = ctx as {
    provide?: (name: string, impl: unknown) => void
    effect?: (callback: () => unknown, label?: string) => unknown
    get?: (name: string) => unknown
  }
  // 本进程已经有一个 imp 服务：说明插件被加载了两次（例如 profile 里既有 imp 行、
  // 又通过 castboard 的 patch 再挂一行）。两个实例各自维护交互待决表，会互相看不见对方的
  // 提问——没有任何报错，只表现为「卡片有时收不到」，所以必须留痕。
  const existing = ((): unknown => {
    try {
      return face.get?.('imp')
    } catch {
      return undefined
    }
  })()
  if (existing !== undefined && existing !== null) {
    log.logEvent('warn', 'imp-duplicate-instance',
      '本进程已存在 imp 服务：插件被加载了两次，交互待决表会分裂（检查 profile 的行清单）')
  }
  // 实现必须满足 SDK 契约：签名漂移在这里就编译不过，不用等接入方运行时报错。
  const service: ImpServiceContract = handle.service
  face.provide?.('imp', Object.assign(service, { sdkVersion: IMP_SDK_VERSION }))

  // 默认共享库网关：imp 自带 teamwork 实现，接入插件无需知道共享库。
  try {
    handle.service.useGateway(createTeamworkGateway({
    log: (level, event, detail) => { log.logEvent(level, event, detail) },
    ...(deps.teamworkClient === undefined
      ? {}
      : { clientOf: () => deps.teamworkClient?.() as never }),
    ...(deps.instance === undefined ? {} : { instanceOf: () => deps.instance?.() }),
  }))
    log.logEvent('info', 'gateway-installed', 'teamwork')
  } catch (error) {
    log.logEvent('warn', 'gateway-install-failed', error instanceof Error ? error.message : String(error))
  }
  face.effect?.(() => () => {
    handle.dispose()
    log.logEvent('info', 'imp-stopped', '插件卸载')
    log.dispose()
  }, 'dsh-magica-imp: service')

  /**
   * §6.5 具名上下文重投：上下文是历史消息，压缩会摘要掉、系统提示词重建后也会与 section
   * 不同步，所以由 imp 盯自己的会话重投一次。投递走宿主的 `injectContext`（插件上下文消息），
   * 只追加到当前轮的下一步、不新开一轮。
   */
  const GLOBAL_LISTENER = { global: true } as const
  const runtime = ctx as unknown as {
    /**
     * 事件监听。**必须传 `global: true`**：`session/event` 从会话所属的 agent 作用域发出，
     * 不声明 global 会被上下文过滤掉，只有少数会话收得到（实测表现为部分助手会话漏挂）。
     */
    on?: (
      name: string,
      listener: (...args: never[]) => void,
      options?: { prepend?: boolean; global?: boolean },
    ) => (() => void) | undefined
    get?: (name: string) => unknown
  }
  const reinjector = new ContextReinjector({
    routeOf: sessionId => handle.routeOfSession(sessionId),
    render: (sessionId, options) => handle.contextsOfSession(sessionId, options),
    agentOf: sessionId => (runtime.get?.('agents') as AgentsFace | undefined)?.get(sessionId),
    log: (level, event, detail) => { log.logEvent(level, event, detail) },
  })
  face.effect?.(() => {
    // 助手会话第一次出现时：投一次上下文（档位 ③，界面上显示为「上下文注入 · <名字>」），
    // 并挂上该会话的提问/审批认领。压缩后的重投由 reinjector 自己在本会话作用域上监听。
    const offEvent = runtime.on?.('session/event', (session: { id?: string }) => {
      if (session.id === undefined) return
      // 两者内部都用 routeOf / track 过滤，普通任务会话不会被碰。
      reinjector.attach(session.id)
      handle.attachInteractionBridges(session.id)
    }, GLOBAL_LISTENER)
    /**
     * 会话恢复（`agent/created`，`source` 为 `resume` / `startup`）会让宿主重建系统提示词，
     * 这是「再检查一次」的确切时机：历史里缺就补，不缺就不动。
     *
     * 没有所谓「系统提示词注入完成」事件——`system-prompt/change` 是 Section 注册/注销时触发的，
     * `system-prompt/assemble` 每步都会跑；绑它们只会变成每个 step 重投一次。
     */
    const offCreated = runtime.on?.('agent/created', (payload: {
      agent?: { session?: { id?: string } }
      source?: string
    }) => {
      // `agent/created` is serial: a throwing listener fails the session creation itself.
      // Context rendering walks every registered node, so one plugin with an invalid tag
      // would otherwise stop the assistant from starting at all.
      try {
        const sessionId = payload?.agent?.session?.id
        if (sessionId === undefined) return
        // 记录触发频率与来源：这条日志能直接回答「会不会每轮都投」。
        log.logEvent('info', 'imp-context-recheck', `${sessionId}: ${payload.source ?? 'unknown'}`)
        reinjector.recheck(sessionId, payload.source)
        // 群名变更时会话常常还没起（标题只能先记 issue 侧），这里补一次会话标题。
        handle.syncSessionTitle(sessionId)
      } catch (error) {
        log.logEvent('warn', 'imp-context-recheck-failed',
          error instanceof Error ? error.message : String(error))
      }
    }, GLOBAL_LISTENER)
    return () => {
      offEvent?.()
      offCreated?.()
      reinjector.dispose()
    }
  }, 'dsh-magica-imp: context-reinject')

  handle.service.markReady()
  handle.start()

  // 把助手认领的待决项交给 castboard：一份数据，DSH 侧与 IM 侧共用（谁先答谁生效）。
  deps.publishInteractions?.(createExternalInteractionSource(handle.nativeInteractions))

  // §4.8：workspaceRegistry 可能比 imp 晚就绪（castboard 也是用 ctx.inject 等它），
  // 服务一出现就把工作区标题对账成助手名；之后助手表再变由 assembly 的 onChange 兜住。
  const inject = (ctx as {
    inject?: (names: readonly string[], callback: (scope: unknown) => void) => unknown
  }).inject
  if (typeof inject === 'function') {
    inject.call(ctx, ['workspaceRegistry'], () => {
      void handle.syncWorkspaceTitles().catch(error => {
        log.logEvent('warn', 'workspace-title-failed', error instanceof Error ? error.message : String(error))
      })
    })
  }

  // 上下文有**两条腿**，缺一条都会漏：
  //
  // ① 创建腿（这里）：向 castboard 注册 provider，它建会话时同步取一次。按 `issueId` 取，
  //    不依赖 `assigneeSessionId` 已在关系表里——而引擎的顺序正是「会话开跑 → 再写关系表」，
  //    所以只靠运行时那条腿时，新建会话的第一轮一条上下文都没有。
  // ② 运行时腿（上面的 reinjector）：负责恢复 / 压缩后的重投。
  //
  // 重复由 `deliveredKinds` 兜住：同名的 `source.kind` 在历史里出现过就不再投。
  //
  // **注意时序**：`castboard` 服务是在 `createRuntime()` 里 provide 的，而本函数在它之前跑，
  // 所以这里不能只 `ctx.get` 一次——必须用 `ctx.inject([CASTBOARD_SERVICE], …)` 等它出现。
  const providerOffs: Array<() => void> = []
  const registerProviders = (): boolean => {
    const castboard = (ctx as { get?: (key: string) => unknown }).get?.(CASTBOARD_SERVICE) as
      | {
          contexts?: { register: (provider: (input: { issueId?: string }) => readonly unknown[]) => () => void }
          sections?: { register: (provider: (input: { issueId?: string }) => readonly unknown[]) => () => void }
          comments?: {
            annotate: (commentId: string, annotation: { readonly tag: string; readonly text: string }) => () => void
          }
        }
      | undefined
    if (castboard?.contexts === undefined && castboard?.sections === undefined) return false
    if (castboard.contexts !== undefined) {
      providerOffs.push(castboard.contexts.register(input => {
        if (input?.issueId === undefined) return []
        return handle.taskContextsOf(input.issueId)
      }))
    }
    if (castboard.sections !== undefined) {
      providerOffs.push(castboard.sections.register(input => {
        if (input?.issueId === undefined) return []
        return handle.taskContextsOf(input.issueId).map(item => ({
          name: item.name,
          text: item.text,
          ...(item.order === undefined ? {} : { order: item.order }),
        }))
      }))
    }
    log.logEvent('info', 'imp-context-providers-registered',
      `contexts=${String(castboard.contexts !== undefined)} sections=${String(castboard.sections !== undefined)}`)
    return true
  }
  // 给评论挂 reminder 等结构化附注；castboard 不认识 imp，只暴露通用的 comments.annotate。
  const registerCommentAnnotator = (): boolean => {
    const castboard = (ctx as { get?: (key: string) => unknown }).get?.(CASTBOARD_SERVICE) as
      | {
          comments?: {
            annotate: (commentId: string, annotation: { readonly tag: string; readonly text: string }) => () => void
          }
        }
      | undefined
    if (castboard?.comments?.annotate === undefined) return false
    const comments = castboard.comments
    handle.service.messages.setCommentAnnotator((commentId, annotation) => comments.annotate(commentId, annotation))
    log.logEvent('info', 'imp-comment-annotator-registered', 'comments')
    return true
  }
  // 卸载时注销（`face.effect` 在 apply 阶段就能建，不必等服务出现）。
  face.effect?.(() => () => {
    handle.service.messages.setCommentAnnotator(undefined)
    for (const off of providerOffs.splice(0)) {
      try {
        off()
      } catch {
        // 服务可能已经随卸载拆掉
      }
    }
  }, 'dsh-magica-imp: context-provider-disposers')

  if (!registerCommentAnnotator()) {
    if (typeof inject === 'function') {
      inject.call(ctx, [CASTBOARD_SERVICE], () => {
        if (!registerCommentAnnotator()) {
          log.logEvent('info', 'imp-comment-annotator-missing', 'castboard 服务没有 comments 面，提醒附注将跳过')
        }
      })
    } else {
      log.logEvent('info', 'imp-comment-annotator-missing', '宿主不支持 ctx.inject，提醒附注将跳过')
    }
  }

  if (!registerProviders()) {
    if (typeof inject === 'function') {
      // 服务还没 provide：等它出现再注册（这是唯一正确的时机）。
      inject.call(ctx, [CASTBOARD_SERVICE], () => {
        if (!registerProviders()) {
          log.logEvent('info', 'imp-context-providers-missing', 'castboard 服务没有 contexts/sections 面，只走运行时投递')
        }
      })
    } else {
      log.logEvent('info', 'imp-context-providers-missing', '宿主不支持 ctx.inject，只走运行时投递')
    }
  }

  // 可选服务缺失时降级（不阻断启动）：agents 用于上下文注入，缺了就只能手动 deliver。
  // workspace 在 apply 阶段还没注册，imp 也不依赖它，所以不参与判定。
  const missing = (() => {
    try {
      return (ctx as { get?: (key: string) => unknown }).get?.('agents') === undefined ? ['agents'] : []
    } catch {
      return ['agents']
    }
  })()
  handle.service.reportDegraded(missing)
}
