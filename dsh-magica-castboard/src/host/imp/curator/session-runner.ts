/**
 * 馆长的会话实现：spellbook `agent` 契约 + `followupNamedContext`。
 *
 * 照 castboard 的 `work-session`：静态 protocol 走 `sections`（随系统提示词重建回来），
 * 每轮把"指令 + `imp_curator_context`"合成**一条**具名上下文送进去；压缩后由调用方换会话。
 *
 * 测试可以注入 `open`（假 executor），生产走 `ensureAgentExecutor(ctx,'dsh')`。
 *
 * @module dsh-magica-castboard/host/imp/curator/session-runner
 */
import {
  ensureAgentExecutor,
  type AgentSessionHandle,
  type AgentStartOptions,
} from '@meiyukichan/dsh-magica-spellbook/agent'

import { CURATOR_CONTEXT_SECTION, CURATOR_PROTOCOL_SECTION, SECTION_ORDER } from '../context/sections.ts'
import { buildCuratorContext, curatorInstruction } from './context.ts'
import type { CuratorRunResult, CuratorRunner, CuratorTarget } from './service.ts'

/**
 * 首轮唤醒语：会话起来后只待机，等这一拍的具名上下文。
 *
 * 只说「等待」不够——模型看到库目录会自己去翻队列、猜目标，所以这里明确禁止任何动作。
 */
const CURATOR_IDLE_PROMPT = 'Standby. This message only wakes the session; it carries no task. '
  + 'Do nothing now: no reading, searching, listing, tool calls or writing. '
  + 'End the turn and wait for the named context that states this turn\u2019s channel.'

/** agent 作用域里我们只用到这两件事。 */
interface AgentScopeLike {
  get?: (name: string) => unknown
  on?: (name: string, listener: (session: unknown, event: unknown) => void) => unknown
}

interface SystemPromptLike {
  section?: (section: { name: string; order: number; text: string }) => unknown
}

const SECTION_ALREADY_REGISTERED = 'already registered'

export interface CuratorOpenOptions {
  /** 续跑上次台账里的会话；省略表示新建。 */
  readonly sessionId?: string
  readonly cwd: string
  readonly title: string
  readonly ttlMs: number
  /** 第一轮唤醒用的用户消息（照 castboard 的 `idlePrompt`）。 */
  readonly prompt?: string
  /** 静态 section：既作为首轮具名上下文，也挂进 agent 作用域的系统提示词。 */
  readonly sections: readonly { name: string; order: number; text: string }[]
  readonly agentOptions: Readonly<Record<string, unknown>>
  readonly contextPlugin: string
  readonly setup: (agentCtx: unknown) => void
}

/** 照 castboard 的 `ensureWorkSections`：挂在就用，重复注册等于已经挂过。 */
function ensureSections(prompt: SystemPromptLike | undefined, sections: CuratorOpenOptions['sections']): number {
  if (prompt?.section === undefined) return 0
  let mounted = 0
  for (const section of sections) {
    try {
      prompt.section({ name: section.name, order: section.order, text: section.text })
      mounted += 1
    } catch (error) {
      if (!String(error).includes(SECTION_ALREADY_REGISTERED)) throw error
    }
  }
  return mounted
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
  /** 静态 protocol：首轮具名上下文 + agent 作用域 section（两处都挂，与 castboard 一致）。 */
  private sections: CuratorOpenOptions['sections'] = []
  /** 每轮重挂用的 agent 作用域系统提示词面。 */
  private promptService: SystemPromptLike | undefined

  constructor(options: CuratorSessionRunnerOptions) {
    this.options = options
  }

  async run(
    target: CuratorTarget,
    resumeSessionId?: string,
    onSession?: (sessionId: string, resumed: boolean) => void,
  ): Promise<CuratorRunResult> {
    try {
      // 打开会话时已等过首轮（见 `openOnce`），这里的句柄可以直接发简报。
      const handle = await this.ensureHandle(resumeSessionId)
      // 会话一打开就报告出去，早于本轮成败：台账据此立刻记下 id，下一拍才有会话可续。
      onSession?.(handle.id, handle.resumed)
      // 照 castboard：每轮先自愈重挂静态 section（系统提示词重注入后仍要在），再送本拍简报。
      try {
        ensureSections(this.promptService, this.sections)
      } catch (error) {
        this.options.log?.('warn', 'curator-section-remount-failed', String(error))
      }
      const text = [
        curatorInstruction(target.channel),
        buildCuratorContext(target, this.options.scaffoldDir, target.extraBlocks ?? []),
      ].join('\n\n')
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
      const code = (error as { code?: unknown }).code
      return {
        completed: false,
        error: error instanceof Error ? error.message : String(error),
        ...(code === 'SESSION_LIVE' ? { code } : {}),
      }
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

  private async ensureHandle(resumeSessionId?: string): Promise<AgentSessionHandle> {
    if (this.handle !== undefined) return this.handle
    if (this.opening !== undefined) return await this.opening
    this.opening = this.openOnce(resumeSessionId)
    try {
      this.handle = await this.opening
      return this.handle
    } finally {
      this.opening = undefined
    }
  }

  /**
   * 打开会话。`resumeSessionId` 来自台账：执行器续得上就复用，续不上会自己新建
   * （与 castboard 肖像会话一致），两种情况都把真实会话 id 报回去落台账。
   */
  private async openOnce(resumeSessionId?: string): Promise<AgentSessionHandle> {
    const open = this.options.open ?? defaultOpen(this.options.ctx)
    const sections = [{ name: CURATOR_PROTOCOL_SECTION, order: SECTION_ORDER.persona, text: this.options.protocolText }]
    this.sections = sections
    this.promptService = undefined
    const handle = await open({
      ...(resumeSessionId === undefined || resumeSessionId === '' ? {} : { sessionId: resumeSessionId }),
      cwd: this.options.cwd,
      title: '我的助手馆长',
      ttlMs: this.options.ttlMs ?? DEFAULT_TTL_MS,
      // 照 castboard 的 `openWorkSession`：idlePrompt 起第一轮，静态内容既作为
      // 首轮具名上下文传进去，又在 setup 里挂成 agent 作用域的 system prompt section。
      prompt: CURATOR_IDLE_PROMPT,
      sections,
      agentOptions: {
        permission: 'workspace-write',
        ...(this.options.model === undefined ? {} : { model: this.options.model }),
      },
      contextPlugin: PLUGIN,
      setup: agentCtx => {
        const scope = agentCtx as AgentScopeLike
        try {
          const prompt = scope.get?.('systemPrompt') as SystemPromptLike | undefined
          if (prompt?.section === undefined) {
            this.options.log?.('warn', 'curator-section-unavailable', 'agent 作用域拿不到 systemPrompt.section')
          } else {
            this.promptService = prompt
            const mounted = ensureSections(prompt, sections)
            if (mounted > 0) this.options.log?.('info', 'curator-section-mounted', CURATOR_PROTOCOL_SECTION)
          }
        } catch (error) {
          this.options.log?.('warn', 'curator-section-failed', String(error))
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

    // 预热轮（照 castboard 的 `openWorkSession`）：只负责把会话带起来。临时会话在首轮结束前
    // 不接受后续轮次，所以这里必须等它结束；否则发简报时报「agent handle not created yet」。
    // 预热失败不致命：真正的原因会带着本轮目标在后面暴露，信息更全。
    const first = await handle.firstTurn
    const state = handle.getState?.() as { errorCode?: string; error?: string } | undefined
    if (!first.completed) {
      this.options.log?.('warn', 'curator-warmup-incomplete',
        `kind=${String(first.kind ?? 'none')}，errorCode=${String(state?.errorCode ?? 'none')}，error=${String(state?.error ?? 'none')}`)
      if (state?.errorCode === 'SESSION_LIVE') {
        // 会话还活在别的进程里，本进程接管不了：释放句柄，下一拍换新会话。
        await handle.dispose().catch(() => { /* best-effort */ })
        const error = new Error(`session "${handle.id}" is still live; retry resume after it is released`)
        Object.assign(error, { code: 'SESSION_LIVE' })
        throw error
      }
    }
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
      ...(options.prompt === undefined ? {} : { prompt: options.prompt }),
      // 与 castboard 相同：静态 section 首轮也作为具名上下文投一次（可见 + 耐久）。
      context: options.sections.map(section => ({ name: section.name, text: section.text })),
      sections: options.sections,
      agentOptions: options.agentOptions,
      contextPlugin: options.contextPlugin,
      setup: options.setup,
    }
    return await resolution.executor.start(start)
  }
}
