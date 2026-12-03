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

  // §6.3：正式会话由 castboard 创建，人设/协作规则跟它的 `castboard-task-protocol` 走同一条路——
  // 作为 prompt section 随会话创建交给 agent（进系统提示词、压缩后自动回来，第一轮就在）。
  const injectForSections = (ctx as {
    inject?: (names: readonly string[], callback: (scope: unknown) => void) => unknown
  }).inject
  if (typeof injectForSections === 'function') {
    injectForSections.call(ctx, ['castboard'], scope => {
      const castboard = (scope as { castboard?: { contexts?: { register?: (provider: unknown) => () => void } } }).castboard
      const register = castboard?.contexts?.register
      if (castboard?.contexts === undefined || typeof register !== 'function') {
        log.logEvent('info', 'castboard-contexts-unavailable', 'castboard 未提供 contexts 注册面')
        return
      }
      const contexts = castboard.contexts
      const off = register.call(contexts, (input: { issueId?: string }) =>
        handle.taskContextsOf(input?.issueId))
      log.logEvent('info', 'castboard-contexts-registered', '正式会话将带上 imp 的 persona/protocol')
      face.effect?.(() => () => { off() }, 'dsh-magica-imp: castboard contexts')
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
