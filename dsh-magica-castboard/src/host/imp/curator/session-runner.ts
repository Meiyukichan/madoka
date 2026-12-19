/**
 * The curator's session implementation: spellbook `agent` contract + `followupNamedContext`.
 *
 * Follows castboard's `work-session`: static protocol travels via `sections` (it comes back
 * when the system prompt is rebuilt), and each turn sends "instruction +
 * `imp_curator_context`" as **one** named context; after compaction the caller swaps sessions.
 *
 * Tests can inject `open` (a fake executor); production uses `ensureAgentExecutor(ctx,'dsh')`.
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
 * First-turn wakeup message: once the session starts, only stand by for this tick's named context.
 *
 * "Wait" alone is not enough — the model sees the library directory and would browse the queue
 * and guess targets, so all actions are explicitly forbidden here.
 */
const CURATOR_IDLE_PROMPT = 'Standby. This message only wakes the session; it carries no task. '
  + 'Do nothing now: no reading, searching, listing, tool calls or writing. '
  + 'End the turn and wait for the named context that states this turn\u2019s channel.'

/** The only two things we use from the agent scope. */
interface AgentScopeLike {
  get?: (name: string) => unknown
  on?: (name: string, listener: (session: unknown, event: unknown) => void) => unknown
}

interface SystemPromptLike {
  section?: (section: { name: string; order: number; text: string }) => unknown
}

const SECTION_ALREADY_REGISTERED = 'already registered'

export interface CuratorOpenOptions {
  /** Resume the session from the ledger; omitted means create a new one. */
  readonly sessionId?: string
  readonly cwd: string
  readonly title: string
  readonly ttlMs: number
  /** User message that wakes the first turn (like castboard's `idlePrompt`). */
  readonly prompt?: string
  /** Static section: both the first-turn named context and an agent-scoped system prompt section. */
  readonly sections: readonly { name: string; order: number; text: string }[]
  readonly agentOptions: Readonly<Record<string, unknown>>
  readonly contextPlugin: string
  readonly setup: (agentCtx: unknown) => void
}

/** Like castboard's `ensureWorkSections`: use what is mounted; a duplicate registration means it is already mounted. */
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
  /** Static protocol: first-turn named context + agent-scoped section (mounted both ways, same as castboard). */
  private sections: CuratorOpenOptions['sections'] = []
  /** Agent-scoped system prompt face used to remount sections each turn. */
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
      // The first turn was already awaited when the session opened (see `openOnce`), so the handle can send the briefing directly.
      const handle = await this.ensureHandle(resumeSessionId)
      // Report as soon as the session opens, before the turn's outcome: the ledger records the id immediately so the next tick has a session to resume.
      onSession?.(handle.id, handle.resumed)
      // As in castboard: remount static sections each turn first (they must survive system prompt re-injection), then send this tick's briefing.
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

  /** Drop the session (triggered by the caller after compaction or repeated errors). */
  async drop(): Promise<void> {
    const handle = this.handle
    this.handle = undefined
    if (handle !== undefined) {
      try {
        await handle.dispose()
      } catch {
        // Already released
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
   * Open a session. `resumeSessionId` comes from the ledger: the executor reuses it when it can
   * resume, and creates a new one otherwise (same as castboard portrait sessions); either way
   * the real session id is reported back to the ledger.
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
      // As in castboard's `openWorkSession`: idlePrompt starts the first turn, and static content
      // is both passed as first-turn named context and mounted as an agent-scoped system prompt section in setup.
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

    // Warmup turn (as in castboard's `openWorkSession`): only starts the session. An ephemeral
    // session rejects later turns until the first one ends, so this must await it; otherwise the
    // briefing reports "agent handle not created yet". A failed warmup is not fatal: the real
    // cause surfaces later with this turn's target, which is more informative.
    const first = await handle.firstTurn
    const state = handle.getState?.() as { errorCode?: string; error?: string } | undefined
    if (!first.completed) {
      this.options.log?.('warn', 'curator-warmup-incomplete',
        `kind=${String(first.kind ?? 'none')}，errorCode=${String(state?.errorCode ?? 'none')}，error=${String(state?.error ?? 'none')}`)
      if (state?.errorCode === 'SESSION_LIVE') {
        // The session is still live in another process and cannot be taken over: release the handle and use a new session next tick.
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

/** Production implementation: resolve the executor through the spellbook agent contract and open a session. */
function defaultOpen(ctx: unknown): CuratorOpen {
  return async options => {
    const resolution = ensureAgentExecutor(ctx, 'dsh')
    const start: AgentStartOptions = {
      cwd: options.cwd,
      title: options.title,
      ttlMs: options.ttlMs,
      ...(options.prompt === undefined ? {} : { prompt: options.prompt }),
      // Same as castboard: static sections also go in as first-turn named context (visible + durable).
      context: options.sections.map(section => ({ name: section.name, text: section.text })),
      sections: options.sections,
      agentOptions: options.agentOptions,
      contextPlugin: options.contextPlugin,
      setup: options.setup,
    }
    return await resolution.executor.start(start)
  }
}
