/**
 * dsh-magica-imp host 入口：解析配置、落盘目录、装配服务。
 *
 * host-only：没有 `client` 半边，也没有 HTTP 管理面（设置由接入插件自己的页面负责）。
 * 只有这里 import `@deepseek-ai/dsh-tools`：装配层只产出纯规格。
 *
 * @module dsh-magica-imp
 */
import { createEventLogger } from '@meiyukichan/dsh-magica-spellbook'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { DefineToolOptions, ParameterSchemaSpec, ValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import { join } from 'node:path'

import { assemble } from './host/assembly.ts'
import { ContextReinjector, type AgentScope } from './host/context/reinject.ts'

/** 宿主 agents 服务的窄面：只要按会话取 agent。 */
interface AgentsFace {
  get(sessionId: string): AgentScope | undefined
}
import { createTeamworkGateway } from './host/gateway/teamwork.ts'
import type { ImpConfig } from './host/config.ts'
import { resolveConfig } from './host/config.ts'
import { syncScaffold } from './host/scaffold.ts'
import { ensureDir } from './host/storage/atomic.ts'
import { cleanStaleLocks } from './host/storage/lock.ts'
import { partnerRoot, scaffoldDir, templatesDir } from './host/storage/paths.ts'

export const name = 'dsh-magica-imp'
/** 工具注册表是硬依赖：装配时要 `ctx.tools.register`。 */
export const inject = ['tools']

export type { ImpConfig }

/** 重导出 SDK 面（接入插件只 `import type` 与 `ctx.get('imp')`）。 */
export * from './sdk/index.ts'

export function apply(ctx: unknown, config: ImpConfig = {}): void {
  const resolved = resolveConfig(config)
  const log = createEventLogger('dsh-magica-imp')

  for (const dir of [resolved.root, partnerRoot(resolved.root), templatesDir(resolved.root), scaffoldDir(resolved.root)]) {
    ensureDir(dir)
  }

  // 文档模板：随包发布、启动时落盘一次（内容相同就跳过）
  try {
    const packageScaffold = join(import.meta.dirname, '..', 'resources', 'scaffold')
    const synced = syncScaffold(packageScaffold, resolved.root, scaffoldDir(resolved.root))
    log.logEvent(synced.written > 0 ? 'info' : 'info',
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
  face.provide?.('imp', handle.service)

  // 默认共享库网关：imp 自带 teamwork 实现，接入插件无需知道共享库。
  try {
    handle.service.useGateway(createTeamworkGateway({ log: (level, event, detail) => { log.logEvent(level, event, detail) } }))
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
    render: sessionId => handle.contextsOfSession(sessionId),
    agentOf: sessionId => (runtime.get?.('agents') as AgentsFace | undefined)?.get(sessionId),
    sessionIds: () => handle.sessionIds(),
    log: (level, event, detail) => { log.logEvent(level, event, detail) },
  })
  face.effect?.(() => {
    // 系统提示词段落挂在 agent 作用域上，一重建就没了：由 imp 自己补挂（不依赖 castboard）。
    // - `compaction/end`：压缩重建了提示词，补挂段落并补投一次具名上下文；
    // - `system-prompt/change`：宿主的全局重建通知，逐个会话补挂段落。
    const offEvent = runtime.on?.('session/event', (session: { id?: string }, event: { type?: string }) => {
      if (session.id === undefined) return
      // 助手会话一出现就做两件事：挂段落自查（每轮补段）、挂提问接管（飞书收得到）。
      // 两者内部都用 routeOf / track 过滤，普通任务会话不会被监听。
      reinjector.ensureSectionsWatch(session.id)
      handle.attachInteractionBridges(session.id)
      if (event.type !== 'compaction/end') return
      reinjector.onCompaction(session.id)
      reinjector.remountSections(session.id)
    }, GLOBAL_LISTENER)
    const offChange = runtime.on?.('system-prompt/change', () => {
      reinjector.remountAllSessions()
    }, GLOBAL_LISTENER)
    return () => {
      offEvent?.()
      offChange?.()
      reinjector.dispose()
    }
  }, 'dsh-magica-imp: context-reinject')

  handle.service.markReady()
  handle.start()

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

  // 正式会话是 castboard 建的，imp 的 persona/protocol 走**两条腿**（与 castboard 的
  // work-session 一致）：①建会话时作具名上下文（首轮可见）；②作系统提示词 section
  // （压缩/重建后自动回来）。两条腿内容相同，重复只在首轮一次——这是 castboard 的既定取舍。
  if (typeof inject === 'function') {
    inject.call(ctx, ['castboard'], scope => {
      const castboard = (scope as {
        castboard?: {
          contexts?: { register?: (provider: unknown) => () => void }
          sections?: { register?: (provider: unknown) => () => void }
        }
      }).castboard
      const provider = (input: { issueId?: string }) => handle.taskContextsOf(input?.issueId)
      const disposers: Array<() => void> = []
      const contexts = castboard?.contexts
      if (contexts !== undefined && typeof contexts.register === 'function') {
        disposers.push(contexts.register(provider))
        log.logEvent('info', 'castboard-contexts-registered', '正式会话首轮带上 imp 的 persona/protocol')
      } else {
        log.logEvent('info', 'castboard-contexts-unavailable', 'castboard 未提供 contexts 注册面')
      }
      const sections = castboard?.sections
      if (sections !== undefined && typeof sections.register === 'function') {
        disposers.push(sections.register(provider))
        log.logEvent('info', 'castboard-sections-registered', '正式会话的系统提示词带上 imp 的 persona/protocol')
      } else {
        log.logEvent('info', 'castboard-sections-unavailable', 'castboard 未提供 sections 注册面')
      }
      face.effect?.(() => () => {
        for (const off of disposers) off()
      }, 'dsh-magica-imp: castboard contexts')
    })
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
