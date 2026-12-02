/**
 * 馆长的会话实现：spellbook `agent` 契约 + `followupNamedContext`。
 *
 * 照 castboard 的 `work-session`：静态 protocol 走 `sections`（随系统提示词重建回来），
 * 每轮把"指令 + `imp_curator_context`"合成**一条**具名上下文送进去；压缩后由调用方换会话。
 *
 * 测试可以注入 `open`（假 executor），生产走 `ensureAgentExecutor(ctx,'dsh')`。
 *
 * @module dsh-magica-imp/host/curator/session-runner
 */
import {
  ensureAgentExecutor,
  type AgentSessionHandle,
  type AgentStartOptions,
} from '@meiyukichan/dsh-magica-spellbook/agent'

import { CURATOR_CONTEXT_SECTION, CURATOR_PROTOCOL_SECTION, SECTION_ORDER } from '../context/sections.ts'
import { buildCuratorContext, curatorInstruction } from './context.ts'
import type { CuratorRunResult, CuratorRunner, CuratorTarget } from './service.ts'

export interface CuratorOpenOptions {
  readonly sessionId?: string
  readonly cwd: string
  readonly title: string
  readonly ttlMs: number
  readonly sections: readonly { name: string; order: number; text: string }[]
  readonly agentOptions: Readonly<Record<string, unknown>>
  readonly contextPlugin: string
  readonly setup: (agentCtx: unknown) => void
}

export type CuratorOpen = (options: CuratorOpenOptions) => Promise<AgentSessionHandle>

export interface CuratorSessionRunnerOptions {
  readonly ctx?: unknown
  readonly cwd: string
  readonly protocolText: string
  readonly scaffoldDir: string
  readonly ttlMs?: number
  readonly model?: { provider: string; model: string }
  readonly open?: CuratorOpen
  readonly onCompacted?: () => void
  readonly log?: (level: 'info' | 'warn', event: string, detail: string) => void
}

const DEFAULT_TTL_MS = 2 * 60 * 60_000
const PLUGIN = '@meiyukichan/dsh-magica-imp'

export class CuratorSessionRunner implements CuratorRunner {
  private readonly options: CuratorSessionRunnerOptions
  private handle: AgentSessionHandle | undefined
  private opening: Promise<AgentSessionHandle> | undefined

  constructor(options: CuratorSessionRunnerOptions) {
    this.options = options
  }

  async run(target: CuratorTarget): Promise<CuratorRunResult> {
    try {
      const handle = await this.ensureHandle()
      const text = [curatorInstruction(target.channel), buildCuratorContext(target, this.options.scaffoldDir)].join('\n\n')
      const settlement = await handle.followupNamedContext([{ name: CURATOR_CONTEXT_SECTION, text }])
      if (settlement.completed && handle.waitForQuiescence !== undefined) {
        await handle.waitForQuiescence()
      }
      if (!settlement.completed) {
        const state = handle.getState?.()
        return { completed: false, error: state?.error ?? `turn ended as ${String(settlement.kind ?? 'unknown')}` }
      }
      return { completed: true }
    } catch (error) {
      return { completed: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  /** 丢弃会话（压缩后或连续异常时由调用方触发）。 */
  async drop(): Promise<void> {
    const handle = this.handle
    this.handle = undefined
    if (handle !== undefined) {
      try {
        await handle.dispose()
      } catch {
        // 已经释放
      }
    }
  }

  async dispose(): Promise<void> {
    await this.drop()
  }

  private async ensureHandle(): Promise<AgentSessionHandle> {
    if (this.handle !== undefined) return this.handle
    if (this.opening !== undefined) return await this.opening
    this.opening = this.openOnce()
    try {
      this.handle = await this.opening
      return this.handle
    } finally {
      this.opening = undefined
    }
  }

  private async openOnce(): Promise<AgentSessionHandle> {
    const open = this.options.open ?? defaultOpen(this.options.ctx)
    const sections = [{ name: CURATOR_PROTOCOL_SECTION, order: SECTION_ORDER.persona, text: this.options.protocolText }]
    const handle = await open({
      cwd: this.options.cwd,
      title: 'Curator',
      ttlMs: this.options.ttlMs ?? DEFAULT_TTL_MS,
      sections,
      agentOptions: {
        permission: 'workspace-write',
        ...(this.options.model === undefined ? {} : { model: this.options.model }),
      },
      contextPlugin: PLUGIN,
      setup: agentCtx => {
        const scope = agentCtx as {
          on?: (name: string, listener: (session: unknown, event: unknown) => void) => unknown
        }
        if (typeof scope.on !== 'function') return
        try {
          scope.on('session/event', (_session, event) => {
            if ((event as { type?: unknown } | undefined)?.type !== 'compaction/end') return
            this.options.log?.('info', 'curator-session-compacted', '下一拍换新会话')
            this.options.onCompacted?.()
          })
        } catch (error) {
          this.options.log?.('warn', 'curator-compaction-watch-failed', String(error))
        }
      },
    })
    this.options.log?.('info', 'curator-session', `${handle.id}（${handle.resumed ? '续跑' : '新建'}）`)
    return handle
  }
}

/** 生产实现：通过 spellbook agent 契约解析执行器并开会话。 */
function defaultOpen(ctx: unknown): CuratorOpen {
  return async options => {
    const resolution = ensureAgentExecutor(ctx, 'dsh')
    const start: AgentStartOptions = {
      cwd: options.cwd,
      title: options.title,
      ttlMs: options.ttlMs,
      sections: options.sections,
      agentOptions: options.agentOptions,
      contextPlugin: options.contextPlugin,
      setup: options.setup,
    }
    return await resolution.executor.start(start)
  }
}
