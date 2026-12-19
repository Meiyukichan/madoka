/**
 * Common wrapper for resident temporary sessions: one host session handle plus a fixed "run one turn" posture.
 *
 * Two use cases share it:
 *
 * | Use | cwd | Sandbox | Static guidance |
 * |---|---|---|---|
 * | Pending issue to card | `worklabs` | `read-only` | `castboard-issue-router` |
 * | Project portrait | `worklabs/workspaces` | `workspace-write` | `castboard-project-portrait` |
 *
 * ## Why static guidance travels on two legs
 *
 * 1. Injected when the session is created as named plugin context -- its name is visible in the GUI's "context injection" row;
 * 2. Registered in `setup` as an agent-scoped system prompt section -- it follows the system prompt and returns
 *    automatically when the prompt is rebuilt after compaction; each resident turn also re-checks that the
 *    section survived a system-prompt reinjection.
 *
 * The only cost is one extra copy on the first turn, in exchange for "visible + durable".
 *
 * ## Turn order (deliberate)
 *
 * `run()` sends one combined `followupNamedContext([{ name, text }])` per turn -- instruction and dynamic data
 * together, as a single named context. It must not be awaited before the turn starts, because its promise resolves
 * only at this turn's `turn/end`. The per-turn `contexts` passed to `run()` are already folded into that entry, so
 * their individual `name` / `form` / `summary` fields are not used.
 *
 * Session ids are minted by the host session facade (standard UUIDs); this module does not generate them or assume
 * any external naming shape.
 *
 * @module dsh-magica-castboard/host/pipeline/work-session
 */
import { eventLog } from '../shared/event-log.ts'
import { mkdir } from 'node:fs/promises'

import {
  type AgentQuiescenceOptions,
  type AgentSessionHandle,
  type AgentStartOptions,
  type AgentTurnSettlement,
} from '@meiyukichan/dsh-magica-spellbook/agent'

import type { ResolvedModel } from '../shared/default-model.ts'
import { DEFAULT_AGENT, resolveAgentExecutor } from '../exec/agent-sessions.ts'

/** Session permission accepted by the board; identical string union to the agent contract. */
export type SessionPermission = 'read-only' | 'workspace-write' | 'danger-full-access'

export interface WorkContext {
  readonly name: string
  readonly text: string
  /** Content form; defaults to snapshot. */
  readonly form?: 'snapshot' | 'instructions' | 'notice'
  /** Required for `notice`: a one-line description for the collapsed row. */
  readonly summary?: string
}

export type WorkTurnResult = { ok: true } | { ok: false; error: string }

export interface WorkSessionFace {
  /** Session id, possibly different from the one passed in. */
  readonly id: string
  readonly resumed: boolean
  /**
   * Run one turn: send the instruction, queue contexts, then await settlement.
   */
  run(instruction: string, contexts?: readonly WorkContext[]): Promise<WorkTurnResult>
  dispose(): Promise<void>
}

/** Static guidance section: goes into both the system prompt section and the first turn's named context. */
export interface WorkSection extends WorkContext {
  /** System prompt section order (tool guidance convention uses 100-199). */
  readonly order: number
}

/**
 * Per-turn limit for resident sessions: 2 hours.
 *
 * These sessions do heavy work ("read a large repository, then produce output"), so a turn taking several minutes is
 * normal and a very large project can take longer; 30 minutes would cut a turn into a "timeout failure" and restarting
 * wastes more. The limit cannot stay fully off either: an unattended turn that hangs would silently hold a serial slot and stall the pipeline.
 */
export const DEFAULT_WORK_TTL_MS = 2 * 60 * 60_000

/** Value meaning "no limit" (the facade treats `<= 0` that way). */
export const NO_TTL = 0

export function workSessionTtlMs(envName: string, env: Record<string, string | undefined> = process.env): number {
  const value = env[envName]
  if (value === undefined || value.trim() === '') return DEFAULT_WORK_TTL_MS
  const text = value.trim().toLowerCase()
  if (text === 'off' || text === 'false' || text === 'no') return NO_TTL
  const parsed = Number(text)
  if (!Number.isFinite(parsed)) return DEFAULT_WORK_TTL_MS
  return parsed <= 0 ? NO_TTL : Math.floor(parsed)
}

export interface WorkSessionOptions {
  readonly label: string
  /** Session cwd (must really exist; this function will mkdir it). */
  readonly cwd: string
  readonly sandbox: SessionPermission
  readonly sessionId?: string
  /** Display title pinned on create and every resume; omitted = leave the DSH title untouched. */
  readonly title?: string
  /** First-turn user prompt: wakes the session and lets context delivery append the static sections. */
  readonly idlePrompt: string
  /** Name of the per-turn followup context (must differ from any static section name). */
  readonly turnSection: string
  readonly sections?: readonly WorkSection[]
  /** Model route; `undefined` = omit it (the driver fails on persona interpolation, so always resolve it). */
  readonly model?: ResolvedModel
  readonly contextPlugin: string
  readonly ttlMs?: number
  /** Quiescence window after each turn; omitted = agent defaults. */
  readonly quiescence?: AgentQuiescenceOptions
  /**
   * Callback for when this session compacts its context -- the caller uses it to replace the session (dispose the current one, create anew next time).
   *
   * The listener is mounted only on the session's own agent scope: host event dispatch sends only this agent's session
   * events there, so no sessionId filter is needed and another session cannot trigger it by mistake.
   */
  readonly onCompacted?: () => void
}

function logWork(level: 'info' | 'warn', event: string, detail: string): void {
  eventLog(level, event, detail)
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Narrow face of an agent scope: just enough to mount system prompt sections and session events. */
interface AgentScopeLike {
  get?: (name: string) => unknown
  on?: (name: string, listener: (session: unknown, event: unknown) => void) => unknown
}

interface SystemPromptLike {
  section?: (section: { name: string; order: number; text: string }) => unknown
}

const SECTION_ALREADY_REGISTERED = 'already registered'

function isSectionAlreadyRegistered(error: unknown): boolean {
  return errorText(error).includes(SECTION_ALREADY_REGISTERED)
}

/**
 * Mount every static section that is not already present.
 *
 * `systemPrompt.section()` throws on a duplicate, which is the only supported way to
 * probe whether a section survived a system-prompt re-injection. Keeping this check at
 * the start of every resident turn means a router/portrait session that is re-injected
 * without being compacted or recreated gets its `castboard-*` section back.
 */
function ensureWorkSections(
  prompt: SystemPromptLike | undefined,
  sections: readonly WorkSection[],
  label: string,
): number {
  if (prompt?.section === undefined) return 0
  let mounted = 0
  for (const section of sections) {
    try {
      prompt.section({ name: section.name, order: section.order, text: section.text })
      mounted += 1
    } catch (error) {
      if (!isSectionAlreadyRegistered(error)) {
        logWork('warn', `${label}-section-failed`, `注册静态指导失败（会话照常跑）：${errorText(error)}`)
      }
    }
  }
  return mounted
}

interface SpawnOptions {
  sessionId?: string
  cwd: string
  sandbox: SessionPermission
  title?: string
  prompt?: string
  ttlMs: number
  model?: ResolvedModel
  context?: readonly WorkContext[]
  contextPlugin?: string
  setup?: (agentCtx: unknown) => void | Promise<void>
}

/**
 * Create the resident session through the agent registry.
 *
 * The board no longer carries its own copy of the session facade: the executor
 * owns session creation, and `setup` hands the caller the agent scope exactly
 * like the host session facade does.
 */
async function spawnSession(ctx: unknown, options: SpawnOptions): Promise<AgentSessionHandle> {
  // Router / portrait are board-owned sessions: they always run on the DSH agent,
  // never on the task's pinned agent. A misconfigured install fails loudly here.
  const resolution = resolveAgentExecutor(ctx, DEFAULT_AGENT)
  const agentOptions = {
    permission: options.sandbox,
    ...(options.model === undefined ? {} : { model: options.model }),
  }
  const input: AgentStartOptions = {
    ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
    cwd: options.cwd,
    agentOptions,
    ...(options.title === undefined ? {} : { title: options.title }),
    ttlMs: options.ttlMs,
    ...(options.prompt === undefined ? {} : { prompt: options.prompt }),
    ...(options.context === undefined || options.context.length === 0
      ? {}
      : { context: options.context }),
    ...(options.contextPlugin === undefined ? {} : { contextPlugin: options.contextPlugin }),
    ...(options.setup === undefined ? {} : { setup: options.setup }),
    metadata: {
      requestedAgent: resolution.requested,
      agentFallback: resolution.fellBack,
    },
  }
  return await resolution.executor.start(input)
}

export async function openWorkSession(ctx: unknown, options: WorkSessionOptions): Promise<WorkSessionFace> {
  const { label } = options
  await mkdir(options.cwd, { recursive: true }).catch(() => { /* If creation fails, the session facade reports it */ })
  const sections = options.sections ?? []
  const staticContexts: WorkContext[] = sections.map(section => ({
    name: section.name,
    text: section.text,
  }))
  const model = options.model
  logWork('info', `${label}-session-opening`,
    `${options.sessionId === undefined ? '新建' : `续跑 ${options.sessionId}`}`
    + `，cwd=${options.cwd}，sandbox=${options.sandbox}`
    + `，model=${model === undefined ? '（未解析到，将不带模型）' : `${model.provider}/${model.model}`}`)

  /**
   * Deregister function for the "this session finished compacting" listener.
   *
   * The listener is mounted on the agent scope (not the host's global session events); `setup` runs again when
   * resuming, so the existing one is removed before installing a new one. `dispose()` removes it again regardless.
   */
  let offCompaction: () => void = () => { /* not installed yet */ }
  /** Kept so each turn can re-check that the static section survived a prompt reinjection. */
  let promptService: SystemPromptLike | undefined

  // The idle prompt starts the first turn; the static sections travel as named context.
  const handle = await spawnSession(ctx, {
    ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
    cwd: options.cwd,
    sandbox: options.sandbox,
    ...(options.title !== undefined ? { title: options.title } : {}),
    ttlMs: options.ttlMs ?? DEFAULT_WORK_TTL_MS,
    ...(model !== undefined ? { model } : {}),
    prompt: options.idlePrompt,
    ...(staticContexts.length > 0 ? { context: staticContexts } : {}),
    contextPlugin: options.contextPlugin,
    setup: async (agentCtx): Promise<void> => {
      const scope = agentCtx as unknown as AgentScopeLike
      try {
        const prompt = scope.get?.('systemPrompt') as SystemPromptLike | undefined
        if (prompt?.section === undefined) {
          logWork('warn', `${label}-section-unavailable`, 'agent scope 里取不到 systemPrompt.section，静态指导未注入')
        } else {
          promptService = prompt
          const mounted = ensureWorkSections(prompt, sections, label)
          if (mounted > 0) {
            logWork('info', `${label}-section-mounted`,
              sections.map(section => `${section.name} @order ${String(section.order)}`).join('、'))
          }
        }
      } catch (error) {
        logWork('warn', `${label}-section-failed`, `注册静态指导失败（会话照常跑）：${errorText(error)}`)
      }
      if (options.onCompacted !== undefined) {
        offCompaction()
        offCompaction = () => { /* fall back to a no-op if the new mount fails */ }
        try {
          if (typeof scope.on !== 'function') {
            logWork('warn', `${label}-compaction-watch-unavailable`,
              'agent scope 不支持 on()，压缩后不会自动换会话（长跑可能累积内存）')
          } else {
            const off = scope.on('session/event', (_session, event) => {
              if ((event as { type?: unknown } | undefined)?.type !== 'compaction/end') return
              logWork('info', `${label}-compaction-detected`, '本会话的上下文压缩已完成，通知调用方换会话')
              options.onCompacted?.()
            })
            offCompaction = () => {
              try {
                if (typeof off === 'function') (off as () => void)()
              } catch { /* already removed */ }
            }
            logWork('info', `${label}-compaction-watched`, '压缩落地后换新会话（监听装在本会话的 agent scope 上）')
          }
        } catch (error) {
          logWork('warn', `${label}-compaction-watch-failed`, `装压缩监听失败（会话照常跑）：${errorText(error)}`)
        }
      }
    },
  })

  // Warm-up turn: only brings the session up. Failure is not fatal -- the real failure will surface in the dispatch
  // turn, which carries this turn's target and therefore more useful information.
  const first: AgentTurnSettlement = await handle.firstTurn
  const state = handle.getState?.() as { errorCode?: string; error?: string } | undefined
  if (!first.completed) {
    logWork('warn', `${label}-warmup-incomplete`,
      `kind=${first.kind ?? 'none'}，timedOut=${first.timedOut === true ? 'yes' : 'no'}`
      + `，errorCode=${state?.errorCode ?? 'none'}，error=${state?.error ?? 'none'}`)
    if (state?.errorCode === 'SESSION_LIVE') {
      // A live session cannot be taken over by this process; the caller drops the
      // saved id and creates a fresh session on the next tick.
      await handle.dispose().catch(() => { /* best-effort */ })
      const error = new Error(`session "${handle.id}" is still live; retry resume after it is released`)
      Object.assign(error, { code: 'SESSION_LIVE' })
      throw error
    }
  }
  logWork('info', `${label}-session-ready`, `${handle.id}（${handle.resumed ? '续跑' : '新建'}）`)

  return {
    id: handle.id,
    resumed: handle.resumed,
    async run(instruction, contexts) {
      const remounted = ensureWorkSections(promptService, sections, label)
      if (remounted > 0) {
        logWork('info', `${label}-section-remounted`,
          `静态指导缺失，已重新挂载 ${sections.map(section => section.name).join('、')}`)
      }
      const entries = [
        { name: options.turnSection, text: instruction },
        ...(contexts ?? []).map(entry => ({ name: entry.name, text: entry.text })),
      ]
      // One named-context message, not one per section: the GUI shows a single
      // "received execution request" event and the model still receives instruction + references.
      const combined = {
        name: options.turnSection,
        text: entries.map(entry => entry.text).join('\n\n'),
      }
      const settlement = await handle.followupNamedContext([combined])
      if (settlement.completed && handle.waitForQuiescence !== undefined) {
        // The parent turn may settle while a reading subagent is still running.
        const quiet = await handle.waitForQuiescence(options.quiescence)
        if (!quiet) {
          logWork('warn', `${label}-quiescence-timeout`, '主 turn 已结束，但子代理在超时内仍未全部静默')
        }
      }
      if (!settlement.completed) {
        const latest = handle.getState?.() as { error?: string } | undefined
        return {
          ok: false as const,
          error: `本轮未正常结束：kind=${settlement.kind ?? 'none'}`
            + `，error=${latest?.error ?? 'none'}`,
        }
      }
      return { ok: true as const }
    },
    async dispose() {
      offCompaction()
      await handle.dispose()
    },
  }
}
