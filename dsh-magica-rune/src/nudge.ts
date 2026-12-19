/**
 * "Consecutive tool calls with no text output" nudge.
 *
 * Semantics (matching the design):
 * - **Counted per session** (`agent id === session id`), independent for each session;
 * - after every `everyToolCalls` (default 15) **consecutive** tool calls with no text output in
 *   between, send that session a short English reminder to give the user a few lines of status;
 * - **Subagents are ignored**: sessions with `session.header.origin === 'subagent'` or a
 *   `parentSession` are skipped outright;
 * - any text output resets the count (`assistant/message` with real text);
 * - the default is one reminder every 15 calls (7 was too frequent and interrupted normal
 *   multi-step tool chains in practice).
 *
 * Event source: `ctx.on('session/event', (session, event) => …)` is a **global bus** and each
 * event carries its session object. We want **all main sessions**, so there is no "pick a
 * specific agent" filtering: counters are bucketed by `session.id` (a Map) and counted
 * independently. The only exclusion is **subagents** (including forks).
 * Event types are in `packages/core/session`: `tool/call` / `assistant/message` / `step/*` / `turn/*`.
 */


/** Counting cadence. */
export interface NudgeTiming {
  /** How many consecutive tool calls trigger one reminder. */
  everyToolCalls: number
  /** How many more calls after the last reminder before another is allowed (prevents spamming). */
  remindEvery: number
}

/** Counters for a single session. */
export interface NudgeCounters {
  /** Number of tool calls since the last text output. */
  toolCalls: number
  /** The `toolCalls` value at the last reminder. */
  nudgedAt: number
  /** Highest processed event sequence number (replay/recovery can redeliver events). */
  lastSeq: number
  /** Which reminder **number** this is in the current run (controls tone strength); reset on text output. */
  level: number
}

export const EMPTY_COUNTERS: NudgeCounters = { toolCalls: 0, nudgedAt: 0, lastSeq: 0, level: 0 }

/** Minimal shape of a session event (only the fields used, to avoid depending on host types). */
export interface NudgeEvent {
  readonly type: string
  readonly seq?: number
  readonly data?: unknown
}

/** Minimal shape of a session. */
export interface NudgeSession {
  readonly id: string
  readonly header?: {
    readonly origin?: string
    readonly parentSession?: unknown
  }
}

/**
 * Reminder text: short, English, states only what to do.
 *
 * **Tone escalates with the count**: a reminder may not get a reply, so the count is not reset;
 * it only grows and gets more forceful. Only actual text output resets both count and tone.
 * @param toolCalls - Tool calls accumulated in this run.
 * @param level - Which reminder number this is in this run (1-based).
 */
export function nudgeText(toolCalls: number, level = 1): string {
  if (level <= 1) {
    return [
      `You have made ${toolCalls} consecutive tool calls without any text to the user.`,
      'They only see your messages, not tool output — send a brief progress note now, 1-3 sentences is enough.',
    ].join('\n')
  }
  if (level === 2) {
    return [
      `You have made ${toolCalls} consecutive tool calls without any text to the user, and the previous nudge was ignored.`,
      'Stop and write 1-3 sentences now — the user cannot tell what you are doing or whether you are stuck.',
    ].join('\n')
  }
  return [
    `Reminder #${level}: ${toolCalls} tool calls in a row and still no text to the user.`,
    'Write 1-3 sentences to the user right now, before any further tool call. This silence is a problem for the user.',
  ].join('\n')
}

/** Whether the session belongs to a subagent (subagents are not nudged). */
export function isSubagentSession(session: NudgeSession | undefined): boolean {
  const header = session?.header
  if (header === undefined) return false
  return header.origin === 'subagent' || header.parentSession !== undefined
}

/**
 * Whether the event contains **text meant for the user**.
 *
 * Mirrors spellbook's `extractAssistantText` (`dsh-magica-spellbook/src/sessions/core.ts:429`):
 * only `type === 'text'` blocks in `event.data.message.content` count, and their concatenation
 * must be non-empty after trimming.
 * No recursive scanning and no guessing fields — thinking/reasoning has a **different type** in
 * content and is naturally excluded; an earlier recursive search for a `text` field treated
 * thinking as a reply, resetting the count and preventing reminders forever.
 */
export function hasTextOutput(data: unknown): boolean {
  const message = (data as { message?: { content?: unknown } } | undefined)?.message
  const content = message?.content
  if (!Array.isArray(content)) return false
  const parts: string[] = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    const record = block as { type?: unknown; text?: unknown }
    if (record.type !== 'text') continue
    if (typeof record.text === 'string') parts.push(record.text)
  }
  return parts.join('').trim() !== ''
}

/**
 * Pure function: take one session event and return the new counters (plus reminder text to
 * deliver, if needed).
 *
 * Does not mutate inputs; `lastSeq` only grows and events with older sequence numbers are
 * ignored (session recovery/replay).
 */
export function advance(
  counters: NudgeCounters,
  event: NudgeEvent,
  timing: NudgeTiming,
): { counters: NudgeCounters; remind?: string } {
  const seq = typeof event.seq === 'number' ? event.seq : undefined
  if (seq !== undefined && seq <= counters.lastSeq) return { counters }
  const next: NudgeCounters = { ...counters, lastSeq: seq ?? counters.lastSeq }

  if (event.type === 'assistant/message' && hasTextOutput(event.data)) {
    // Real text was produced → reset both count and tone **together**
    next.toolCalls = 0
    next.nudgedAt = 0
    next.level = 0
    return { counters: next }
  }

  if (event.type !== 'tool/call') return { counters: next }

  next.toolCalls = counters.toolCalls + 1
  const every = Math.max(1, timing.everyToolCalls)
  const remindEvery = Math.max(1, timing.remindEvery)
  if (next.toolCalls < every) return { counters: next }
  if (next.toolCalls - next.nudgedAt < remindEvery) return { counters: next }

  next.nudgedAt = next.toolCalls
  next.level = counters.level + 1
  return { counters: next, remind: nudgeText(next.toolCalls, next.level) }
}

/** Named context message (same shape as spellbook's `buildPluginMessage`, the official dsh extension point). */
export function buildContextMessage(
  plugin: string,
  text: string,
  section: string,
): Record<string, unknown> {
  return {
    id: `msg_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: section,
      plugin,
      form: 'snapshot',
      sections: [{ name: section, text }],
    },
  }
}

/**
 * Minimal ctx shape needed by `installNudge` (only the members used are declared).
 *
 * Why `inject` is required: for a service not declared in `inject`, `ctx.get('agents')`
 * **throws**, and `deliver`'s try/catch swallows that into `false` — the symptom is "reminders
 * never get delivered and no error is shown".
 * So both the listener and the service lookup live in a `ctx.inject(['agents'], child => …)`
 * child context.
 */
export interface NudgeContext {
  effect(callback: () => () => void, label?: string): unknown
  on(event: 'session/event', listener: (session: NudgeSession, event: NudgeEvent) => void): () => void
  on(event: 'agent/disposed', listener: (payload: { agent?: { id?: string } }) => void): () => void
  get(name: 'agents'): unknown
  inject(services: readonly string[], callback: (child: NudgeContext) => void): unknown
}

export interface NudgeOptions extends NudgeTiming {
  readonly plugin: string
  /** Named section of the context (shown on the GUI's context row). */
  readonly section: string
  /** Skip subagent sessions (default true). */
  readonly skipSubagents: boolean
}

/** Deliver a named context message to a session (silently dropped if the agent is absent or finished). */
export function deliver(ctx: NudgeContext, sessionId: string, text: string, options: NudgeOptions): 'sent' | 'skip' | 'retry' {
  let agents: unknown
  try {
    agents = ctx.get('agents')
  } catch (error) {
    return 'retry'
  }
  const get = (agents as { get?: (id: string) => unknown } | undefined)?.get
  if (typeof get !== 'function') {
    return 'retry'
  }
  let agent: unknown
  try {
    agent = get.call(agents, sessionId)
  } catch (error) {
    return 'retry'
  }
  if (agent === undefined || agent === null) {
    return 'retry'
  }
  // Only handle **running** sessions: the point of the nudge is "it is still silently calling
  // tools", so only steering can take effect immediately. Idle/finished sessions are left
  // alone — the user is already waiting for the next message and does not need us to butt in.
  const live = agent as { status?: string; steer?: (message: unknown) => void }
  if (live.status !== 'running') {
    return 'skip'
  }
  if (typeof live.steer !== 'function') {
    return 'retry'
  }
  try {
    live.steer.call(agent, buildContextMessage(options.plugin, text, options.section))
    return 'sent'
  } catch (error) {
    return 'retry'
  }
}

/** Retry intervals for deferred delivery (ms); stops as soon as delivery succeeds. */
const DELIVERY_RETRY_DELAYS = [0, 60, 200, 500] as const

/**
 * Move delivery after the current append and steer **only running sessions**.
 *
 * `session/event` is dispatched while the session append is being published; calling
 * `agent.steer()` synchronously in the listener then throws
 * `session append cannot reenter while another append is being published`
 * (observed on 0.2.1, seq=134). Use setTimeout to leave the stack and then deliver, retrying a few
 * times at fixed intervals; if the session is not running (idle/finished), skip it — no followup,
 * no inject.
 */
export function scheduleDelivery(
  ctx: NudgeContext,
  sessionId: string,
  text: string,
  options: NudgeOptions,
  isDisposed: () => boolean,
  onSkip?: () => void,
): void {
  const attempt = (index: number): void => {
    if (isDisposed()) return
    const outcome = deliver(ctx, sessionId, text, options)
    if (outcome === 'sent') {
      return
    }
    if (outcome === 'skip') {
      // Session is not running right now → delivery failed, so roll back the "nudged" marker and
      // retry on the next tool call; otherwise windows like 10/20 are wasted and the user only
      // ever sees the one at 30.
      onSkip?.()
      return
    }
    if (index + 1 >= DELIVERY_RETRY_DELAYS.length) {
      return
    }
    setTimeout(() => attempt(index + 1), DELIVERY_RETRY_DELAYS[index + 1])
  }
  setTimeout(() => attempt(0), DELIVERY_RETRY_DELAYS[0])
}

/** Register listeners; `ctx.effect` handles unload cleanup (including counters). */
export function installNudge(ctx: NudgeContext, options: () => NudgeOptions): void {
  const counters = new Map<string, NudgeCounters>()
  // Listen in a child context that declares `agents`: otherwise `ctx.get('agents')` throws and delivery always fails.
  ctx.inject(['agents'], (child) => {
    installListener(child, counters, options)
  })
}

function installListener(ctx: NudgeContext, counters: Map<string, NudgeCounters>, options: () => NudgeOptions): void {
  ctx.effect(() => {
    let disposed = false
    const isDisposed = () => disposed
    const disposeEvent = ctx.on('session/event', (session, event) => {
      if (session === undefined || typeof session.id !== 'string' || session.id === '') return
      if (options().skipSubagents && isSubagentSession(session)) return
      const settings = options()
      const current = counters.get(session.id) ?? EMPTY_COUNTERS
      const outcome = advance(current, event, settings)
      counters.set(session.id, outcome.counters)
      if (outcome.remind !== undefined) {
        // Cannot inject synchronously during dispatch: `session/event` is dispatched while the
        // session append is being published, and re-entering append then throws
        // `session append cannot reenter while another append is being published`.
        // So defer delivery until after the current append, with bounded retries (another append
        // may be in flight).
        scheduleDelivery(ctx, session.id, outcome.remind, settings, isDisposed, () => {
          const latest = counters.get(session.id)
          if (latest === undefined) return
          counters.set(session.id, { ...latest, nudgedAt: Math.max(0, latest.nudgedAt - 1) })
        })
      }
    })
    const disposeGone = ctx.on('agent/disposed', ({ agent }) => {
      const id = agent?.id
      if (typeof id === 'string') counters.delete(id)
    })
    return () => {
      disposed = true
      disposeEvent()
      disposeGone()
      counters.clear()
    }
  }, 'dsh-magica-rune: nudge')
}
